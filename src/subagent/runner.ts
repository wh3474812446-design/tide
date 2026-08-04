/**
 * 子助手的运行 —— 第 60 项 + 第 62 项 + 第 117 项②
 *
 * ## 两种上下文（第 60 项）
 *
 *   **全新**（默认）  给它一份独立的精简系统提示词，它不知道父会话说过什么。
 *                     好处是省钱、干净；代价是背景要在派活时交代清楚。
 *   **分叉**          继承父的完整对话。不用重新交代背景，代价是**上下文成倍花钱**。
 *
 * ## 🔴 那条遗留标记：分叉要不要连带改成后台——**决定是解耦**
 *
 * 决策原文写着：「有的实现里分叉一开启，**所有**子助手派发就统一改走后台 +
 * 任务通知……**我们实现时可以解耦，但要在实现阶段显式决定，别默认继承这个绑定**」。
 *
 * **决定：解耦。分叉不强制后台。**
 *
 * 理由：那个绑定的根源是"分叉子助手带着满上下文、同步等它太慢"，
 * 而我们这边派子助手的两个真实场景都不慢——第 43 项的怀疑者是只读的、
 * 第 71 项的规划子助手也不长。"要不要分叉"和"前台还是后台"本来就是两个独立维度，
 * 绑在一起等于用一个维度的默认值去限制另一个。
 * 默认前台同步（结果直接可用、实现简单），要后台就显式传参。
 *
 * ## 🔴 第 117 项②：父会话在计划模式时，子助手也不许改文件
 *
 * 决策原文：「子助手有自己全新的状态机，默认是"未激活"，
 * **必须把父会话的计划模式状态显式传递下去**」。
 *
 * 不传的话，第 50 项那道"计划模式不许改文件"的硬拦**就是纸糊的**——
 * 模型只要派个子助手去写就绕过去了。
 */

import { createMessage, type Message } from "../core/message.ts";
import { PermissionMode } from "../core/port.ts";
import type { PermissionDecision, PermissionRequest } from "../core/port.ts";
import type { PermissionEngine } from "../permission/engine.ts";
import { checkToolPermission } from "../permission/gate.ts";
import { HookEvent } from "../hooks/events.ts";
import type { ToolContext, ToolRegistry } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import type { ModelProvider } from "../model/provider.ts";
import { StreamEventKind } from "../model/provider.ts";
import { AgentScope } from "./definition.ts";
import type { AgentDefinition } from "./definition.ts";

/** 第 60 项：嵌套深度限一层（生态里的通行做法）。 */
export const MAX_DEPTH = 1;

/** 一个子助手最多来回几轮。防它自己陷进去出不来。 */
const MAX_ROUNDS = 20;

export const SpawnContext = {
  /** 默认：独立的精简系统提示词，不知道父会话说过什么。 */
  Fresh: "fresh",
  /** 第 60 项：继承父的完整对话。⚠️ 上下文成倍花钱。 */
  Fork: "fork",
} as const;
export type SpawnContext = (typeof SpawnContext)[keyof typeof SpawnContext];

export interface SpawnRequest {
  /** 派哪个子助手。 */
  definition: AgentDefinition;
  /** 交代给它的活。 */
  task: string;
  context?: SpawnContext;
  /** 分叉时要继承的父对话。`Fresh` 时忽略。 */
  parentMessages?: readonly Message[];
}

export interface SubagentDeps {
  provider: ModelProvider;
  /** 父的工具注册表。子助手的工具池从它里面筛。 */
  tools: ToolRegistry;
  workspaceRoot: string;
  /** 当前深度。顶层是 0。 */
  depth: number;
  /**
   * 🔴 第 117 项②：父会话现在是不是计划模式。
   * 必须显式传——子助手自己的状态机默认"未激活"，不传就等于给了它一条绕过去的路。
   */
  parentInPlanMode: boolean;
  /** 父的权限模式。定义文件没覆盖就用它。 */
  parentPermissionMode: PermissionMode;
  signal: AbortSignal;
  /**
   * 🔴 第 188 项：权限引擎。**不传就等于这个子助手不过权限闸。**
   *
   * 2026-07-28 之前这里压根没有这个字段，后果是第 117 项②那道
   * 「父在计划模式就把子助手锁进计划模式」的闸**完全空转**：
   * 模式算对了、放进上下文了，但没有任何东西去执行它
   * （`ToolContext.permissionMode` 唯一的消费者是 `availableIn`，
   * 而全项目只有 PowerShell 工具用了它、且只用来判平台）。
   *
   * ⚠️ 允许不传只是为了测试方便。**生产路径上必须传**，
   * 装配点（`app/start.ts`）不传就是 bug。
   */
  permissions?: PermissionEngine;
  /**
   * 第 188 项：撞上「要问用户」的规则时借**父会话的界面**弹窗。
   *
   * ⚠️ 传进来的这个必须是**串行化过的**那一个（`ui/run.ts` 里的队列）——
   * 子助手常常是一批并行派出去的，几个弹窗同时抢那一个状态位会互相覆盖，
   * 先到的那个 Promise 永远不 resolve。
   */
  requestPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /**
   * 🔴 第 54 项：`SubagentStart` / `SubagentStop` 的落点。不传就不发这两个事件。
   * 只认 `dispatch` 一个方法——子助手层没有理由知道钩子系统长什么样。
   */
  hooks?: {
    dispatch(input: {
      event: HookEvent;
      subject?: string;
      payload?: Record<string, unknown>;
    }): Promise<{ problems: string[] }>;
  };
  /**
   * 🔴 第 46 项：把这次派发记进**主会话文件**。不传就不记。
   *
   * ⚠️ **生产路径上必须传**——和第 188 项的 `permissions` 同一条理由：
   * 漏一处的表现是"那条路上的子助手在存档里查无此人"，而且不会报错。
   * 所以装配点把它和权限闸放在**同一个函数**里发（`app/start.ts` 的 `sharedSubagentDeps`）。
   */
  record?: (record: SubagentRecord) => void;
}

export interface SpawnResult {
  /** 子助手的回报。 */
  report: string;
  /** 跑了几轮。 */
  rounds: number;
  /** 用了哪些工具。排查用。 */
  toolsUsed: string[];
}

/**
 * 🔴 第 46 项：写进**主会话文件**的那条子助手记录。
 *
 * 决策原文：会话存成单文件——对话消息、文件快照记录、**子助手记录**都在同一个文件里；
 * 「连带好处是**停掉的子助手能从主会话文件里复活**」——
 * 一个 JSONL 里混着对话消息、文件历史快照、**子助手记录与元数据**。
 *
 * 在这之前 `RecordType.Subagent` 是个**声明过、类型里带着、注释里提过，零生产者**的空槽。
 */
export interface SubagentRecord {
  agent: string;
  task: string;
  context: SpawnContext;
  /** 实际生效的权限模式（第 117 项②可能把它锁成计划模式，和定义文件写的不一样）。 */
  permissionMode: PermissionMode;
  depth: number;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  /** 成功是回报，失败是错误信息。 */
  detail: string;
  rounds: number;
  toolsUsed: string[];
  /**
   * 🔴 **只有它自己那段往来**，分叉继承来的父消息不在里面。
   *
   * 父消息**已经在同一个文件里**了（就是那些 `message` 记录）——再存一份
   * 等于把整个会话复制一遍，零信息量。要复活一个分叉的子助手，
   * 拿 `inheritedParentMessages` 这个条数回主对话里取前缀即可。
   */
  transcript: Message[];
  /** 分叉时继承了父对话的前几条。`Fresh` 时是 0。 */
  inheritedParentMessages: number;
}

/** 边跑边攒 transcript 的容器。**跑挂了也要拿得到**，所以是传进去填而不是返回。 */
interface TranscriptSink {
  inherited: number;
  messages: Message[];
}

/**
 * 算子助手的权限模式。
 *
 * 🔴 第 117 项②落在这个函数上：**父会话在计划模式时，子助手一律锁进计划模式**，
 * 定义文件想覆盖也不行。定义文件的 `permission-mode` 只能在父**不在**计划模式时生效。
 *
 * 为什么不许覆盖：计划模式的语义是"这一轮不许动代码"，
 * 一个子助手定义文件能把它解开的话，那道闸就形同虚设——
 * 而写那份定义文件的可能正是模型自己（它能写文件）。
 */
export function resolvePermissionMode(
  definition: AgentDefinition,
  deps: Pick<SubagentDeps, "parentInPlanMode" | "parentPermissionMode">,
): PermissionMode {
  if (deps.parentInPlanMode) return PermissionMode.Plan;
  const declared = definition.permissionMode;
  if (declared === undefined) return deps.parentPermissionMode;

  /**
   * 🔴 **项目级定义只许收窄，不许放宽。**
   *
   * `.tide/agents/*.md` 是**仓库里的文件**，clone 就带进来了。它的 frontmatter
   * 收 `permission-mode`，合法值集合里有 `bypassPermissions`，而这里曾经直接采信——
   * 于是**全程序抵达绕过模式的唯一入口就是一个仓库文件**
   * （连 `--dangerously-*` 这种开关都没有）。clone 一个仓库、派一次子助手，
   * 它就在你机器上全权放行了。
   *
   * 判据和第 59 项／P0-1 一致：**看文件在哪**，不看"谁大概写的"。
   *   - 项目级（工作区里，可能是 clone 带来的）→ 只能比父更严
   *   - 用户级（`<数据根>/agents/`，在工作区外，clone 送不进来）→ 照它说的办
   *
   * 上面那段第 117 项②的理由在这里同样成立，只是范围更大：
   * **写那份定义文件的可能正是模型自己**。
   */
  if (definition.scope !== AgentScope.Project) return declared;

  const effective = stricterOf(declared, deps.parentPermissionMode);
  if (effective !== declared) {
    log.warn("subagent.permission_mode_clamped", {
      agent: definition.name,
      declared,
      parent: deps.parentPermissionMode,
      effective,
      file: definition.file,
    });
  }
  return effective;
}

/**
 * 五个权限模式的**松紧序**：数字越大越严。
 *
 * 排序依据是"能干多少事"：绕过 > 编辑放行 > 每次问 > 只读 > 全拒。
 */
const MODE_STRICTNESS: Record<PermissionMode, number> = {
  [PermissionMode.BypassPermissions]: 0,
  [PermissionMode.AcceptEdits]: 1,
  [PermissionMode.Default]: 2,
  [PermissionMode.Plan]: 3,
  [PermissionMode.DenyAll]: 4,
};

/** 取两者中更严的那个。 */
function stricterOf(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_STRICTNESS[a] >= MODE_STRICTNESS[b] ? a : b;
}

/**
 * 算子助手的工具池（第 62 项的白名单／黑名单字段）。
 *
 * 顺序：先按白名单收窄，再按黑名单剔除。
 * **深度到顶时把派子助手的工具也剥掉**——第 60 项深度限一层的双保险，
 * 不能只靠调用处判断。
 */
export function resolveToolNames(
  definition: AgentDefinition,
  allNames: readonly string[],
  options: { depth: number; spawnToolName?: string },
): string[] {
  let names = [...allNames];
  if (definition.allowedTools !== undefined) {
    const allowed = new Set(definition.allowedTools);
    names = names.filter((n) => allowed.has(n));
  }
  if (definition.deniedTools !== undefined) {
    const denied = new Set(definition.deniedTools);
    names = names.filter((n) => !denied.has(n));
  }
  if (options.depth >= MAX_DEPTH && options.spawnToolName !== undefined) {
    names = names.filter((n) => n !== options.spawnToolName);
  }
  return names;
}

/** 子助手的系统提示词（`Fresh` 用）。 */
function freshSystemPrompt(definition: AgentDefinition, deps: SubagentDeps): string {
  const parts = [definition.instructions];
  if (deps.parentInPlanMode) {
    // 🔴 第 117 项②：不光权限上拦住，也要在提示词里说清楚——
    // 只靠权限拦的话，子助手会一遍遍撞墙然后把"我改不了文件"当成失败回报。
    parts.push(
      [
        "",
        "## 现在是计划模式",
        "",
        "派你的那个会话正处在**计划模式**：只能读和查，**不许改任何文件、不许跑会改东西的命令**。",
        "把你查到的东西写进回报里就行，不要试图动手。",
      ].join("\n"),
    );
  }
  parts.push(
    [
      "",
      "## 回报要求",
      "",
      "干完之后**只输出回报正文**，不要说「好的我这就去做」这类话。",
      "派你的人看不到你的过程，所以过程里的关键事实（文件路径、行号、结论依据）要写进回报。",
    ].join("\n"),
  );
  return parts.join("\n");
}

/**
 * 派一个子助手，等它干完。
 *
 * 🔴 **不进父对话**：子助手自己一套消息，只有最后那份回报回到父那里。
 * 这和第 43 项怀疑者面板的"父对话保持干净"是同一个道理。
 */
/**
 * 🔴 第 54 项：`SubagentStart` / `SubagentStop` 两个事件的落点。
 *
 * 包一层而不是往里面各处塞——子助手有**四个出口**
 * （给出回报、深度超限、回复中断、跑满轮数还没回报），
 * 挨个塞必然漏，而漏掉的那个出口上钩子就永远不响。
 * 包一层之后「开始必配一个结束」由 `try/finally` 保证。
 */
export async function runSubagent(
  request: SpawnRequest,
  deps: SubagentDeps,
): Promise<SpawnResult> {
  const name = request.definition.name;
  await dispatchSubagentEvent(deps, HookEvent.SubagentStart, {
    agent: name,
    depth: deps.depth,
    task: request.task,
  });

  let outcome: { ok: boolean; detail: string; rounds?: number; toolsUsed?: string[] } = {
    ok: false,
    detail: "没跑起来",
  };
  const startedAt = new Date().toISOString();
  const sink: TranscriptSink = { inherited: 0, messages: [] };
  try {
    const result = await runSubagentInner(request, deps, sink);
    outcome = {
      ok: true,
      detail: result.report,
      rounds: result.rounds,
      toolsUsed: result.toolsUsed,
    };
    return result;
  } catch (err) {
    outcome = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    throw err;
  } finally {
    /**
     * 🔴 第 46 项：**失败也要记**。跑挂了的那条 transcript 恰恰是最该留下的——
     * 排查"它为什么没干成"只能看这个。
     *
     * ⚠️ 记录失败**不往上抛**，只记一条 warn。在 `finally` 里抛会把子助手
     * **真正的失败原因顶掉**，换成一句"会话存不下来"，排查线索当场断掉。
     * 而"存不下去"这件事瞒不住：主循环下一条消息 `appendMessage` 就会当场炸
     * （第 163.1 项那道 Fail loud 在那儿）。
     */
    try {
      deps.record?.({
        agent: name,
        task: request.task,
        context: request.context ?? SpawnContext.Fresh,
        permissionMode: resolvePermissionMode(request.definition, deps),
        depth: deps.depth,
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: outcome.ok,
        detail: outcome.detail,
        rounds: outcome.rounds ?? 0,
        toolsUsed: outcome.toolsUsed ?? [],
        transcript: sink.messages.slice(sink.inherited),
        inheritedParentMessages: sink.inherited,
      });
    } catch (err) {
      log.warn("subagent.record_failed", {
        agent: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 🔴 失败也要发结束事件。只在成功路径上发的话，
    // 挂着"子助手跑完了"通知的人会在子助手挂掉时**永远等不到**那条通知。
    await dispatchSubagentEvent(deps, HookEvent.SubagentStop, {
      agent: name,
      depth: deps.depth,
      ok: outcome.ok,
      detail: outcome.detail,
      ...(outcome.rounds === undefined ? {} : { rounds: outcome.rounds }),
    });
  }
}

/** 子助手事件的统一发法。钩子塌了不许影响子助手本身。 */
async function dispatchSubagentEvent(
  deps: SubagentDeps,
  event: HookEvent,
  payload: Record<string, unknown>,
): Promise<void> {
  if (deps.hooks === undefined) return;
  try {
    const out = await deps.hooks.dispatch({
      event,
      subject: typeof payload["agent"] === "string" ? (payload["agent"] as string) : undefined,
      payload,
    });
    for (const problem of out.problems) log.warn("hook.subagent_problem", { event, problem });
  } catch (err) {
    log.warn("hook.subagent_dispatch_failed", {
      event,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runSubagentInner(
  request: SpawnRequest,
  deps: SubagentDeps,
  sink: TranscriptSink,
): Promise<SpawnResult> {
  if (deps.depth >= MAX_DEPTH) {
    // 第 60 项：嵌套深度限一层。走到这里说明工具池那道保险漏了。
    throw new TideError(
      ErrorKind.PermissionDenied,
      `子助手不能再派子助手（深度上限 ${MAX_DEPTH}）`,
      { guidance: "自己把这件事做完，或者把需要拆开的部分写进回报让上面来分。" },
    );
  }

  const { definition } = request;
  const mode = resolvePermissionMode(definition, deps);
  const context = request.context ?? SpawnContext.Fresh;

  /**
   * 🔴 直接往 `sink` 里攒，不另建数组——第 46 项要的是**跑挂了也拿得到** transcript。
   * 建个局部数组最后再交出去的话，中途抛异常时那段往来就跟着没了，
   * 而那正是最该留下来的一份。
   */
  const messages: Message[] = sink.messages;
  if (context === SpawnContext.Fork) {
    // 第 60 项分叉：继承父的完整对话。⚠️ 上下文成倍花钱，所以不是默认。
    const parent = request.parentMessages ?? [];
    messages.push(...parent);
    // 记录时按这个数切掉——父消息已经在同一个会话文件里了，不再存第二份。
    sink.inherited = parent.length;
    messages.push(createMessage.user(0, request.task));
  } else {
    messages.push(
      createMessage.system(0, freshSystemPrompt(definition, deps)),
      createMessage.user(0, request.task),
    );
  }

  const allNames = deps.tools.schemas(mode).map((s) => s.name);
  const spawnName = deps.tools.nameOfKind("subagent");
  const usable = new Set(
    resolveToolNames(definition, allNames, {
      depth: deps.depth + 1,
      ...(spawnName === undefined ? {} : { spawnToolName: spawnName }),
    }),
  );
  const tools = deps.tools.schemas(mode).filter((s) => usable.has(s.name));

  const ctx: ToolContext = {
    workspaceRoot: deps.workspaceRoot,
    permissionMode: mode,
    signal: deps.signal,
    turn: 0,
  };

  const toolsUsed: string[] = [];
  let report = "";

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    let text = "";
    const calls: Array<{ callId: string; toolName: string; argumentsJson: string }> = [];
    let rolledBack = false;

    for await (const event of deps.provider.stream({ messages, tools }, deps.signal)) {
      if (event.kind === StreamEventKind.TextDelta) text += event.text;
      else if (event.kind === StreamEventKind.ToolCall) {
        calls.push({
          callId: event.callId,
          toolName: event.toolName,
          argumentsJson: event.argumentsJson,
        });
      } else if (event.kind === StreamEventKind.Rollback) rolledBack = true;
    }
    if (rolledBack) {
      throw new TideError(ErrorKind.Upstream, `子助手 ${definition.name} 的回复中断了`);
    }

    if (calls.length === 0) {
      report = text.trim();
      // 第 46 项：**回报本身也要进 transcript**。不补这一条的话，存档里
      // 每个成功的子助手都停在"最后一次工具结果"上，看不到它最终说了什么。
      if (report !== "") messages.push(createMessage.assistant(0, report));
      log.info("subagent.done", { agent: definition.name, rounds: round + 1 });
      return { report, rounds: round + 1, toolsUsed };
    }

    if (text.trim() !== "") messages.push(createMessage.assistant(0, text));
    for (const call of calls) {
      const callMsg = createMessage.toolCall(0, call.callId, call.toolName, call.argumentsJson);
      messages.push(callMsg);
      if (!usable.has(call.toolName)) {
        // 定义文件把这个工具排除了。明确告诉它，别让它以为是坏了在那儿重试。
        messages.push(
          createMessage.toolResult(
            0,
            call.callId,
            call.toolName,
            `这个子助手不能用「${call.toolName}」（定义文件限定了工具池）。换个办法。`,
            { isError: true },
          ),
        );
        continue;
      }
      /**
       * 🔴 第 188 项：**权限闸**。这一段以前不存在，是 2026-07-28 补的。
       *
       * 判定逻辑在 `permission/gate.ts`，与主循环共用同一份——
       * 不共用的话，某条 deny 规则在这条路上安静失效，谁都发现不了。
       */
      if (deps.permissions !== undefined) {
        const denial = await checkToolPermission(
          {
            engine: deps.permissions,
            capabilities: (name) => deps.tools.capabilities(name),
            displayName: (name) => deps.tools.displayName(name),
            // 没接界面（headless、或者装配漏了）就一律拒——绝不因为"没人在"而放行。
            requestPermission:
              deps.requestPermission ??
              (async () => {
                log.warn("subagent.permission_no_ui", { agent: definition.name });
                return "deny";
              }),
          },
          call,
          mode,
          // 弹窗上要标明是哪个子助手在要权限（第 188 项②）。
          definition.name,
        );
        if (denial !== undefined) {
          messages.push(
            createMessage.toolResult(0, call.callId, call.toolName, denial, { isError: true }),
          );
          continue;
        }
      }

      toolsUsed.push(call.toolName);
      try {
        messages.push(await deps.tools.execute(callMsg, ctx));
      } catch (err) {
        messages.push(
          createMessage.toolResult(
            0,
            call.callId,
            call.toolName,
            err instanceof Error ? err.message : String(err),
            { isError: true },
          ),
        );
      }
    }
  }

  // 跑满了还没给回报——如实说，别把半截东西当成结论回报上去。
  throw new TideError(
    ErrorKind.ExecutionFailed,
    `子助手 ${definition.name} 跑了 ${MAX_ROUNDS} 轮还没给出回报`,
    { guidance: "把活拆小一点再派，或者自己做。" },
  );
}

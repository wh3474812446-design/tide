/**
 * 钩子派发与决策合并 —— 第 54 项 + 第 42 项
 *
 * ## 这一层把"跑了几条钩子"变成"所以现在怎么办"
 *
 * 第 54 项要的是**可编程中间件**：钩子能改工具入参、注入上下文、
 * 代答权限、叫停整个回合。钩子有两种取向——中间件和门卫，
 * 我们选的是中间件那条路，所以这里的返回值比"放行/拦下"复杂得多。
 *
 * ## 钩子怎么表达它的决定
 *
 * 两条路，都沿用生态里的既有约定：
 *
 *   ① **退出码**：0 = 过；2 = stderr 喂给模型并阻断；其余 = 只给用户看
 *   ② **stdout 里输出一段 JSON**：能表达退出码表达不了的东西——
 *      改写入参、注入上下文、叫停回合
 *
 * 两条同时用时，**JSON 优先**——它更明确。
 *
 * ## 🔴 多条钩子的合并规则：拒绝优先
 *
 * 一个事件上挂了三条钩子，一条说拒绝、两条说放行 → **拒绝**。
 * 和第 26 项权限规则那条「拒绝 > 询问 > 允许」同一个取向：
 * 安全边界不许被"多数票"放宽。
 */

import { log } from "../log/logger.ts";
import { ruleMatches } from "../permission/rules.ts";
import type { CompiledHook } from "./config.ts";
import { HookEvent } from "./events.ts";
import { matches } from "./matcher.ts";
import { runHook, type ExecutorDeps, type HookRunResult } from "./executors.ts";

/** 钩子对这次事件的最终裁决。 */
export interface HookDecision {
  /** 第 54 项：允许／拒绝／问用户。不写就是没意见。 */
  permission?: "allow" | "deny" | "ask";
  /** 拒绝的理由。会喂给模型（第 42 项：错误文本紧跟工具结果回灌）。 */
  reason?: string;
  /** 🔴 第 54 项：直接改写工具入参。 */
  updatedInput?: Record<string, unknown>;
  /** 第 54 项：往对话里塞一段上下文。 */
  additionalContext?: string[];
  /** 第 54 项：`continue: false` 叫停**整个回合**。 */
  stop?: boolean;
  stopReason?: string;
  /** 🔴 跑钩子时出的问题（超时、崩溃、没接的执行器）。fail-open 但必须报出来。 */
  problems: string[];
}

/** 钩子在 stdout 里能写的 JSON。 */
interface HookJsonOutput {
  permissionDecision?: string;
  decision?: string;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
  continue?: boolean;
  stopReason?: string;
}

function parseJsonOutput(stdout: string): HookJsonOutput | undefined {
  const text = stdout.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(text) as HookJsonOutput;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    // 不是合法 JSON 就当普通输出——钩子作者随手 echo 一句话不该被当成协议错误。
    return undefined;
  }
}

/**
 * 把一条钩子的原始结果读成决策片段。
 *
 * 导出是为了能单独测：这套解读规则（JSON 优先、退出码语义、拒绝优先）是钩子的
 * 协议核心，而想通过"真跑一条命令输出 JSON"来测它，会被 shell 的引号规则绊住——
 * `echo {\"a\":1}` 在 cmd.exe 和 POSIX sh 里输出**不一样**，
 * 测试就变成在测 shell 而不是在测这套规则。真实命令那条路由退出码那几个用例守着。
 */
/** 三档权限结论的松紧序：数字越大越严。 */
const PERMISSION_STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;

/**
 * 取两者中更严的那个。`undefined`（还没人表态）永远输给任何明确表态。
 */
function stricterPermission(
  current: "allow" | "deny" | "ask" | undefined,
  incoming: "allow" | "deny" | "ask",
): "allow" | "deny" | "ask" {
  if (current === undefined) return incoming;
  return PERMISSION_STRICTNESS[incoming] > PERMISSION_STRICTNESS[current] ? incoming : current;
}

export function interpret(result: HookRunResult, decision: HookDecision): void {
  if (result.problem !== undefined) decision.problems.push(result.problem);

  const json = parseJsonOutput(result.stdout);
  if (json !== undefined) {
    const raw = json.permissionDecision ?? json.decision;
    if (raw === "allow" || raw === "deny" || raw === "ask") {
      /**
       * 🔴 **拒绝 > 询问 > 允许**——这个文件头声明的就是这个顺序，
       * 但代码曾经只保护了 `deny`：`if (decision.permission !== "deny")`。
       *
       * 于是「第一条钩子说 ask，第二条说 allow」时 **ask 被翻案成 allow**——
       * 一条本该弹窗的调用直接放行了。想拦的那条钩子只要**排在前面**就失效，
       * 而钩子的先后顺序对写它的人来说完全不是一件显式的事。
       *
       * 合并规则和第 26 项那套跨来源排序一致：**只许往严的方向走**。
       */
      decision.permission = stricterPermission(decision.permission, raw);
    }
    if (typeof json.reason === "string" && json.reason.trim() !== "") {
      decision.reason = json.reason.trim();
    }
    if (json.updatedInput !== undefined && typeof json.updatedInput === "object") {
      decision.updatedInput = json.updatedInput;
    }
    if (typeof json.additionalContext === "string" && json.additionalContext.trim() !== "") {
      decision.additionalContext ??= [];
      decision.additionalContext.push(json.additionalContext.trim());
    }
    if (json.continue === false) {
      decision.stop = true;
      if (typeof json.stopReason === "string") decision.stopReason = json.stopReason;
    }
    return;
  }

  // 没给 JSON 就按退出码解读。
  if (result.exitCode === 2) {
    // 🔴 第 42 项那张王牌：退出码 2 → stderr 喂给模型并阻断。
    decision.permission = "deny";
    decision.reason = result.stderr.trim() || `钩子 ${result.hook.name} 拦下了这次操作`;
    return;
  }
  if (result.exitCode === 0) {
    // stdout 有话就当上下文注入（也就是进 transcript）。
    if (result.stdout.trim() !== "") {
      decision.additionalContext ??= [];
      decision.additionalContext.push(result.stdout.trim());
    }
    return;
  }
  // 其余退出码：**不阻断**，stderr 只给用户看。
  if (result.stderr.trim() !== "") {
    decision.problems.push(`钩子 ${result.hook.name}（退出码 ${result.exitCode}）：${result.stderr.trim()}`);
  }
}

export interface DispatchInput {
  event: HookEvent;
  /** 参与 matcher 匹配的东西：工具事件传工具名，通知类传通知类型。 */
  subject?: string;
  /** `if` 预过滤要用的参数文本（权限规则语法是按"工具名 + 参数"匹配的）。 */
  argText?: string;
  /** 一起塞进事件 JSON 的额外字段。 */
  payload?: Record<string, unknown>;
}

export class HookDispatcher {
  private readonly hooks: CompiledHook[];
  private readonly deps: ExecutorDeps;

  constructor(hooks: readonly CompiledHook[], deps: ExecutorDeps) {
    this.hooks = [...hooks];
    this.deps = deps;
  }

  /** 这个事件上有没有挂钩子。没有就连事件 JSON 都不用拼。 */
  has(event: HookEvent): boolean {
    return this.hooks.some((h) => h.event === event && !(h.spec.once === true && h.fired));
  }

  /**
   * 选出该跑的钩子。三道筛：事件对得上、matcher 匹配、`if` 预过滤放行。
   *
   * `if` 那道用的是**权限规则语法**（第 54 项）——不匹配连钩子进程都不启动。
   * 钩子是每次工具调用都要过的路径，省下的启动开销是实打实的。
   */
  private select(input: DispatchInput): CompiledHook[] {
    return this.hooks.filter((hook) => {
      if (hook.event !== input.event) return false;
      if (hook.spec.once === true && hook.fired) return false;
      if (!matches(hook.matcher, input.subject ?? "")) return false;
      if (hook.ifRule !== undefined) {
        if (!ruleMatches(hook.ifRule, input.subject ?? "", input.argText ?? "")) return false;
      }
      return true;
    });
  }

  /**
   * 跑一个事件上的所有钩子，合并成一个决策。
   *
   * 同一事件的多条钩子**并行跑**——它们互相独立，串行只是白等。
   * 但决策合并是按注册顺序做的，保证结果可复现。
   */
  async dispatch(input: DispatchInput): Promise<HookDecision> {
    const decision: HookDecision = { problems: [] };
    const selected = this.select(input);
    if (selected.length === 0) return decision;

    const settled = await Promise.allSettled(
      selected.map((hook) => runHook(hook, this.deps, input.payload ?? {})),
    );

    for (const [i, item] of settled.entries()) {
      const hook = selected[i] as CompiledHook;
      if (hook.spec.once === true) hook.fired = true;
      if (item.status === "rejected") {
        // fail-open：钩子自己炸了不该把用户的活带走，但**必须留痕**。
        decision.problems.push(
          `钩子 ${hook.name} 执行失败：${item.reason instanceof Error ? item.reason.message : String(item.reason)}`,
        );
        continue;
      }
      interpret(item.value, decision);
    }

    if (decision.problems.length > 0) {
      log.warn("hook.problems", { event: input.event, problems: decision.problems });
    }
    if (decision.permission === "deny" || decision.stop === true) {
      log.info("hook.blocked", {
        event: input.event,
        subject: input.subject,
        stop: decision.stop === true,
      });
    }
    return decision;
  }

  /** `/hooks` 要列出来的东西。 */
  list(): readonly CompiledHook[] {
    return this.hooks;
  }
}

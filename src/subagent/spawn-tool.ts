/**
 * 派子助手的工具 —— 第 60 项 + 第 62 项 + 第 117 项②
 *
 * `ToolKind.Subagent` 从阶段 4 就占好位了，到这里才有东西填。
 *
 * ## 🔴 第 62 项那条纪律在这里最要紧
 *
 * 派一个不存在的子助手、或者定义文件解析失败 → **直接让派发失败**。
 * 不许"找不到就用通用的顶上"——那会让你以为派出去的是配了只读工具池的审查员，
 * 实际派出去的是个全权限的通用助手，而它已经开始改文件了。
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import type { Message } from "../core/message.ts";
import type { ToolDefinition } from "../tools/define.ts";
import { GENERAL_AGENT, type AgentDefinition } from "./definition.ts";
import {
  runSubagent,
  SpawnContext,
  type SpawnRequest,
  type SubagentDeps,
} from "./runner.ts";

export interface SpawnToolDeps {
  /** 可派的子助手（含内置的 `general`）。 */
  agents(): readonly AgentDefinition[];
  /** 加载时解析失败的那些。派到它们头上时要能说清为什么。 */
  problems(): readonly string[];
  /** 分叉模式要拿父的完整对话。 */
  parentMessages(): readonly Message[];
  /** 组装子助手运行时要的东西（父的 provider、工具表、计划模式状态…）。 */
  buildDeps(ctx: ToolContext): SubagentDeps;
  /**
   * 第 61 项：在 git 隔离副本里跑一个子助手，返回给模型看的回报。
   *
   * 不接就是这个会话没有隔离能力，工具会**明确报错**而不是悄悄退回"就地干"——
   * 后者会让"派几个候选各写一版"变成它们互相覆盖同一批文件。
   */
  runIsolated?(spawn: SpawnRequest, ctx: ToolContext): Promise<string>;
  /**
   * 🔴 第 163 项：占坑预算用完、子助手**转后台**之后，它干完了怎么把回报送回来。
   *
   * **不接就不转后台**——老老实实等到底。
   * 理由：转了后台却没人接回报，等于把这次派活的结果**悄悄扔掉**，
   * 那比"父回合被占着"更糟。装配点（`app/start.ts`）必须接上。
   */
  onBackgroundReport?(text: string): void;
  /**
   * 第 163 项那个占坑预算，毫秒。不传就用 `AWAIT_BUDGET_MS`（600 秒）。
   *
   * 存在的理由：**测试要把它调到几十毫秒**——真等 600 秒的测试没人会跑。
   */
  awaitBudgetMs?: number;
}

/**
 * 🔴 第 163 项：**前台派子助手的占坑预算**。
 *
 * 决策原文：「前台派子助手最多占坑 **600 秒**，超时**非破坏性转后台**
 * （子助手不死、父回合解放）」。
 *
 * 🔴 **关键词是"非破坏性"**：超时**不取消**子助手，只是把父回合放开。
 * 取消它等于把已经烧掉的那些模型调用全部作废。
 *
 * ⚠️ 这个值本可以做成环境变量可调，但决策原文没提这一条，
 * 这里先写死。要可调再说。
 */
export const AWAIT_BUDGET_MS = 600_000;

/**
 * 等一个 Promise，最多等 `budgetMs`。
 *
 * 🔴 **内部那个 `settled` 永远不会 reject**——这不是洁癖：
 * 超时返回之后原来那个 Promise 还在跑，它要是失败了而没人接，
 * 就是一个**未捕获的 rejection**，在 Node 里会把整个进程带走（P0-13 踩过）。
 */
async function awaitWithBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<
  | { timedOut: false; settled: Promise<{ ok: true; value: T } | { ok: false; error: unknown }> }
  | { timedOut: true; settled: Promise<{ ok: true; value: T } | { ok: false; error: unknown }> }
> {
  const settled: Promise<{ ok: true; value: T } | { ok: false; error: unknown }> = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), budgetMs);
    // 别让这个定时器把进程钉住——子助手先回来的话它就没用了。
    timer.unref?.();
  });

  try {
    const winner = await Promise.race([settled.then(() => "done" as const), timeout]);
    return winner === "done" ? { timedOut: false, settled } : { timedOut: true, settled };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 🔴 第 163 项：花掉占坑预算。
 *
 * 预算内跑完 → 照常返回结果。
 * 预算用完 → **不取消**子助手，把父回合放开，并挂上"干完了送回来"的回调。
 *
 * 没接 `onBackgroundReport` 时**老老实实等到底**——
 * 转了后台却没人接回报，等于把这次派活的结果悄悄扔掉，比占着父回合更糟。
 */
async function spendAwaitBudget<T>(
  deps: SpawnToolDeps,
  agentName: string,
  running: Promise<T>,
): Promise<{ backgrounded: false; value: T } | { backgrounded: true; notice: string }> {
  const notify = deps.onBackgroundReport;
  if (notify === undefined) {
    log.warn("subagent.no_background_channel", { agent: agentName });
    return { backgrounded: false, value: await running };
  }

  const budgetMs = deps.awaitBudgetMs ?? AWAIT_BUDGET_MS;
  const race = await awaitWithBudget(running, budgetMs);
  if (!race.timedOut) {
    const done = await race.settled;
    if (done.ok) return { backgrounded: false, value: done.value };
    throw done.error;
  }

  // ── 非破坏性转后台 ──
  log.warn("subagent.moved_to_background", { agent: agentName, budgetMs });
  void race.settled.then((done) => {
    if (done.ok) {
      const report =
        typeof done.value === "string"
          ? done.value
          : `子助手「${agentName}」的回报：\n\n${(done.value as { report: string }).report}`;
      notify(`转后台的子助手「${agentName}」干完了。\n\n${report}`);
      return;
    }
    // 🔴 失败也要说。只在成功时通知的话，一个后台挂掉的子助手就**彻底无声无息**了。
    notify(
      `转后台的子助手「${agentName}」失败了：` +
        `${done.error instanceof Error ? done.error.message : String(done.error)}`,
    );
  });

  return {
    backgrounded: true,
    notice: [
      `子助手「${agentName}」跑了 ${Math.round(budgetMs / 1000)} 秒还没完，**已经转到后台**。`,
      "它没有被取消，还在接着干；干完（或者失败）会主动告诉你。",
      "",
      "🔴 **别再派一个一样的**——那会变成两个子助手做同一件事。",
      "先去做别的，或者告诉用户这件事还在跑。",
    ].join("\n"),
  };
}

export function makeSpawnTool(deps: SpawnToolDeps): ToolDefinition {
  return {
    kind: ToolKind.Subagent,
    name: "spawn_subagent",
    displayName: "派子助手",
    // 第 78a 项：描述精瘦。可派的名单是**会变的**，按第 78c 项不能写进描述
    //（写进去每加一个子助手就烧一次前缀缓存），所以只说怎么查。
    description: [
      "把一件独立的活交给子助手去做，它干完回报结论。",
      "子助手有自己的上下文，**看不到我们这边说过的话**——所以背景要在 task 里交代清楚。",
      "适合：范围明确、要翻不少文件、结论能一段话说清的活。",
      "不适合：需要和用户来回确认的事（子助手问不了用户）。",
      "不知道有哪些可派的，把 agent 留空调一次，我会把名单给你。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "派哪个子助手。留空则列出可派的名单",
        },
        task: {
          type: "string",
          description: "交代给它的活。背景、目标、要什么结论，都写清楚",
        },
        context: {
          type: "string",
          enum: ["fresh", "fork"],
          description:
            "fresh（默认）= 全新上下文，省钱；fork = 继承我们这边的完整对话，不用重新交代背景但**成倍花钱**",
        },
        isolation: {
          type: "string",
          enum: ["none", "worktree"],
          description:
            "none（默认）= 直接在当前工作区干活；" +
            "worktree = 在一份 git 隔离副本里干活，改动**不落到工作区**，" +
            "而是抓成一个补丁文件回报给你。" +
            "要让几个子助手**各写一版同样的东西再比较**时必须用它——不隔离就是互相覆盖。",
        },
      },
    },
    // 子助手会调工具、可能改文件，一律按最保守算。
    capabilities: { readOnly: false, concurrencySafe: false },

    async execute(args, ctx) {
      const available = deps.agents();
      const wanted = typeof args["agent"] === "string" ? args["agent"].trim() : "";

      if (wanted === "") {
        const lines = available.map((a) => `- ${a.name}：${a.description}`);
        const problems = deps.problems();
        const tail =
          problems.length === 0
            ? ""
            : `\n\n⚠️ 另有 ${problems.length} 份定义文件加载失败：\n${problems.map((p) => `  - ${p}`).join("\n")}`;
        return `可派的子助手：\n${lines.join("\n")}${tail}\n\n再调一次，把 agent 和 task 填上。`;
      }

      const definition = available.find((a) => a.name === wanted);
      if (definition === undefined) {
        // 🔴 第 62 项：找不到就**失败**，绝不拿通用的顶上。
        const problems = deps.problems();
        const hint = problems.find((p) => p.includes(wanted));
        throw new TideError(
          ErrorKind.NotFound,
          hint ?? `没有叫「${wanted}」的子助手`,
          {
            guidance:
              hint === undefined
                ? `可派的：${available.map((a) => a.name).join("、")}`
                : "这份定义文件有问题，修好它再派。",
          },
        );
      }

      const task = args["task"];
      if (typeof task !== "string" || task.trim() === "") {
        throw new TideError(ErrorKind.InvalidArgument, "派子助手要写 task", {
          guidance: "子助手看不到我们这边的对话，背景和目标都要在 task 里写清楚。",
        });
      }

      const context =
        args["context"] === "fork" ? SpawnContext.Fork : SpawnContext.Fresh;

      const spawn = {
        definition,
        task: task.trim(),
        context,
        ...(context === SpawnContext.Fork ? { parentMessages: deps.parentMessages() } : {}),
      };

      // 第 61 项：要隔离就走隔离那条路（建 worktree、抓补丁、撤副本）。
      if (args["isolation"] === "worktree") {
        if (deps.runIsolated === undefined) {
          // Fail loud：装配没接隔离能力，就别让模型以为它拿到了隔离。
          throw new TideError(
            ErrorKind.Configuration,
            "这个会话没接 git 隔离副本能力，isolation: worktree 用不了",
            { guidance: "改用 isolation: none，或者告诉用户这件事需要在 git 仓库里做。" },
          );
        }
        log.info("subagent.spawning", { agent: definition.name, context, isolation: "worktree" });
        // 隔离那条路同样受占坑预算约束——它一样是前台阻塞，一样能把父回合钉死。
        const isolated = await spendAwaitBudget(deps, definition.name, deps.runIsolated(spawn, ctx));
        return isolated.backgrounded ? isolated.notice : isolated.value;
      }

      log.info("subagent.spawning", { agent: definition.name, context });
      const outcome = await spendAwaitBudget(
        deps,
        definition.name,
        runSubagent(spawn, deps.buildDeps(ctx)),
      );
      // 转后台了：这一轮到此为止，父回合解放。回报以后从后台送回来。
      if (outcome.backgrounded) return outcome.notice;
      const result = outcome.value;

      if (result.report.trim() === "") {
        // Fail loud：空回报是失败，不是"没什么好说的"。
        throw new TideError(
          ErrorKind.ExecutionFailed,
          `子助手 ${definition.name} 跑完了但没给出回报`,
          { guidance: "把活说得更具体一点再派，或者自己做。" },
        );
      }

      const used =
        result.toolsUsed.length === 0
          ? ""
          : `\n（它用了这些工具：${[...new Set(result.toolsUsed)].join("、")}）`;
      return `子助手「${definition.name}」的回报：\n\n${result.report}${used}`;
    },
  };
}

/** 装配时把内置的通用子助手和定义文件里的合到一起。 */
export function allAgents(loaded: readonly AgentDefinition[]): AgentDefinition[] {
  // 定义文件里同名的胜出——用户想换掉内置的通用助手就该能换。
  const byName = new Map<string, AgentDefinition>([[GENERAL_AGENT.name, GENERAL_AGENT]]);
  for (const agent of loaded) byName.set(agent.name, agent);
  return [...byName.values()];
}

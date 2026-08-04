/**
 * 内置命令 —— 第 85 项那份清单 + 第 158／159 项
 *
 * 第 85 项的清单是**从已拍板的决策倒推出来的**：每一条都对应一项已定能力，不多不少。
 * 所以这个文件里不该出现"顺手加一个挺有用的命令"——那等于绕过决策加功能。
 *
 * ## 第 159 项那道硬隐藏门在这里的用法
 *
 * 能力还没做的命令**注册了但 `available()` 返回 false**，
 * 所以补全里没有、敲全了也认不出。
 *
 * 为什么要注册一个用不了的命令？因为第 32 项的保留字是**名字层面**的约定：
 * 现在不占住 `/mcp` 这个名字，将来某个技能就能占掉它，等 MCP 做出来那天就撞车。
 * `isReserved()` 看的是全部已注册的名字，`get()` 看的是可见的——两者故意不同。
 *
 * ⚠️ **这段注释此前点名的 `/hooks`、`/mcp`、`/skills` 三个都早就做完了**
 * （2026-07-31 全量 review 查出）——`makeHooksCommand`／`makeMcpCommand`／
 * `makeSkillsCommand` 全是完整实现、在 `start.ts` 正常注册。
 * 🔴 **2026-08-01 再次更正：现在硬隐藏门底下一个都不剩了。**
 * 上面那句「只剩 `/model` 一个」在第 230 项做完 `/model` 的当天就过期了，
 * 而 `makeNotYetCommand` **全项目已无生产调用点**（只剩它自己的测试）。
 * 同一份注释**过期两次**，所以这次连数量也不写了——
 * 要知道现在有几个，去 `start.ts` 搜 `makeNotYetCommand(`。
 *
 * 机制本身留着（第 159 项定的，测试也在）：以后真有"占住名字但没做"的命令还用得上。
 */

import type { Conversation } from "../core/conversation.ts";
import { MessageKind, type Message } from "../core/message.ts";
import { DEFAULT_COMPACTION_THRESHOLD, estimateTokens } from "../model/tokens.ts";
import type { PlanModeTracker } from "../plan/state.ts";
import { PlanState } from "../plan/state.ts";
import type { PermissionMode } from "../core/port.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

// ── /help ───────────────────────────────────────────────────────────

export function makeHelpCommand(deps: { list(): SlashCommand[] }): SlashCommand {
  return {
    name: "help",
    summary: "列出能用的命令",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      // 只列**可见的**（第 159 项）：藏起来的命令连存在都不该让人知道，
      // 否则等于告诉用户"有这么个东西但你用不了"，比没有更烦。
      const lines = deps
        .list()
        .map((c) => `  /${c.name.padEnd(10)} ${c.summary}`)
        .join("\n");
      return {
        kind: "notice",
        text: `能用的命令：\n${lines}\n\n直接打字就是跟我说话，不用加任何前缀。`,
      };
    },
  };
}

// ── /clear（第 46 项）───────────────────────────────────────────────

export function makeClearCommand(deps: {
  conversation: Conversation;
  /** 清完通知一声，界面要把上面滚过的内容也清掉。 */
  onCleared?(): void;
}): SlashCommand {
  return {
    name: "clear",
    summary: "清空当前对话，重新开始（系统提示词保留）",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const all = deps.conversation.all();
      const system = all.filter((m) => m.kind === MessageKind.System);
      const cleared = all.length - system.length;
      if (cleared === 0) return { kind: "notice", text: "对话本来就是空的。" };

      // 🔴 系统提示词必须原样留着（第 16 项：整个会话搭一次不再变）。
      // 清对话不等于换一个新的系统提示词——那会把前缀缓存整个烧掉，
      // 而且第 17 项定了连压缩都不换它。
      deps.conversation.replaceAll(system);
      deps.onCleared?.();
      return { kind: "notice", text: `清掉了 ${cleared} 条消息。系统提示词还在。` };
    },
  };
}

// ── /context（第 80 项）─────────────────────────────────────────────

/** 把一条消息归到哪个占用分类里。 */
function bucketOf(message: Message): string {
  switch (message.kind) {
    case MessageKind.System:
      return "系统提示词";
    case MessageKind.User:
      return "你说的话";
    case MessageKind.Assistant:
      return "我说的话";
    case MessageKind.Thinking:
      return "思考过程";
    case MessageKind.ToolCall:
      return "工具调用";
    case MessageKind.ToolResult:
      return "工具结果";
    case MessageKind.Injection:
      return `注入·${message.source}`;
    default:
      return "其它";
  }
}

export function makeContextCommand(deps: {
  conversation: Conversation;
  /**
   * 🔴 第 230 项：**惰性取值**。`/model` 换过去的模型窗口可能完全不同，
   * 装配时捕获一个数的话，`/context` 会一直按老模型的窗口报百分比——
   * 一个看起来精确、实际错的数字。
   */
  contextWindow: () => number;
  /** 服务端报的全量 token（第 175 项的锚）。没有就只显示本地估算。 */
  serverTotal?(): number;
}): SlashCommand {
  return {
    name: "context",
    summary: "看上下文被什么占满了",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const messages = deps.conversation.all();
      const byBucket = new Map<string, { tokens: number; count: number }>();
      let total = 0;
      for (const message of messages) {
        const text = "text" in message ? message.text : (message.argumentsJson ?? "");
        const tokens = estimateTokens(text);
        total += tokens;
        const bucket = bucketOf(message);
        const prev = byBucket.get(bucket) ?? { tokens: 0, count: 0 };
        byBucket.set(bucket, { tokens: prev.tokens + tokens, count: prev.count + 1 });
      }

      const rows = [...byBucket.entries()]
        .sort((a, b) => b[1].tokens - a[1].tokens)
        .map(([name, v]) => {
          const pct = total === 0 ? 0 : Math.round((v.tokens / total) * 100);
          return `  ${name.padEnd(16)} ${String(v.tokens).padStart(7)}  ${String(pct).padStart(3)}%  （${v.count} 条）`;
        });

      const server = deps.serverTotal?.() ?? 0;
      const used = server > 0 ? server : total;
      // 🔴 第 230 项：**取一次、就地用**——`/model` 可能刚换过模型，
      // 而报出去的百分比和分母必须是同一个数，不能一个新一个旧。
      const window = deps.contextWindow();
      const pctOfWindow = window > 0 ? Math.round((used / window) * 100) : 0;

      const lines = [
        `上下文占用：${used} / ${window}（${pctOfWindow}%）`,
        server > 0
          ? `（这个数是服务端报的实数；下面各项是本地估算，用来看比例）`
          : `（还没调过模型，全是本地估算）`,
        "",
        ...rows,
        "",
        // 🔴 阈值从 `model/tokens.ts` 那个唯一常量算，别在文案里再写死一遍
        //    （2026-08-04 第四轮）：`ui/app.ts:219` 自己写着「两处各写各的迟早对不上，
        //    而对不上在界面上看不出来」——那句话本来就是在说这一行。
        `共 ${messages.length} 条消息。压缩线是 ${Math.round(DEFAULT_COMPACTION_THRESHOLD * 100)}%（第 11 项），到了会自动压。`,
      ];
      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

// ── /compact（第 11 项）─────────────────────────────────────────────

export function makeCompactCommand(deps: {
  /**
   * 触发一次全量压缩。回合正在跑时应当拒绝。
   * @param instruction 第 165 项④：用户交代的"这次重点保留什么"。
   */
  compact(instruction?: string): Promise<{ ok: boolean; detail: string }>;
}): SlashCommand {
  return {
    name: "compact",
    summary: "立刻压缩上下文，腾出空间（可以带一句「重点保留什么」）",
    kind: CommandKind.Local,
    async run(args): Promise<CommandOutcome> {
      // 第 165 项④：带指令的那半条。指令拼在第 164 项那份九段结构**之后**，
      // 不替换它——九段是压缩质量的保证，不能被一句话顶掉。
      const instruction = args.trim();
      const result = await deps.compact(instruction === "" ? undefined : instruction);
      const note =
        result.ok && instruction !== "" ? `
（按你交代的重点压的：${instruction}）` : "";
      return { kind: result.ok ? "notice" : "error", text: result.detail + note };
    },
  };
}

// ── /plan（第 68–69 项）─────────────────────────────────────────────

export function makePlanCommand(deps: {
  tracker: PlanModeTracker;
  turnRunning(): boolean;
  currentMode(): PermissionMode;
}): SlashCommand {
  return {
    name: "plan",
    summary: "进／退计划模式（先商量方案，不动代码）",
    kind: CommandKind.Local,
    run(args): CommandOutcome {
      const arg = args.trim().toLowerCase();
      const state = deps.tracker.state;
      /**
       * 🔴 **判据必须和权限闸的判据一致**（2026-08-04 第三轮审出来的 P0）。
       *
       * 这里原来漏了 `ExitPending`（四档只列了两档），而 `state.ts` 的 `syncMode`
       * 里那道闸写的是 `Active || ExitPending`——**两处口径相反**。
       *
       * 后果不止说错话：`ExitPending` 时敲 `/plan`，这里以为"没开"、
       * 于是走 `userEnable(turnRunning, currentMode)`，把**当时已经是 `Plan` 的模式**
       * 记成了 `prePlanMode`，真退出时按它还原 → **权限闸永久卡在计划模式**。
       * （那一头也已经做成结构上不可能，见 `state.ts` 的 `rememberPreMode`。）
       *
       * `ExitPending` 算不算"开着"？**算**——那一档权限闸是合着的，
       * 用户此刻确实改不了代码。界面说的必须是闸的真实状态，不是状态机的名字。
       */
      const on =
        state === PlanState.Active ||
        state === PlanState.Pending ||
        state === PlanState.ExitPending;

      if (arg !== "" && arg !== "on" && arg !== "off") {
        return { kind: "error", text: "只认 `/plan`、`/plan on`、`/plan off`。" };
      }
      const wantOn = arg === "" ? !on : arg === "on";

      if (wantOn === on) {
        // 🔴 待退出这一档要说全：只说「已经在计划模式里了」是半句真话——
        //    这一回合说完它就退出去了，而用户敲 `/plan on` 多半正是想留下。
        if (state === PlanState.ExitPending) {
          return {
            kind: "notice",
            text: "还在计划模式里，但这一回合说完就会退出（你刚才敲过 /plan off）。",
          };
        }
        return { kind: "notice", text: on ? "已经在计划模式里了。" : "本来就不在计划模式。" };
      }

      if (wantOn) {
        // 第 68 项那道边角：回合进行中拨开，激活提醒先缓存、等回合末尾投递。
        deps.tracker.userEnable(deps.turnRunning(), deps.currentMode());
        return {
          kind: "notice",
          text: deps.turnRunning()
            ? "计划模式开了。当前这一回合说完就生效。"
            : "计划模式开了。现在只能读和写计划文件，动不了代码。",
        };
      }

      deps.tracker.userDisable(deps.turnRunning());
      return {
        kind: "notice",
        text: deps.turnRunning() ? "这一回合说完就退出计划模式。" : "退出计划模式了。",
      };
    },
  };
}

// ── /exit ───────────────────────────────────────────────────────────

export function makeExitCommand(): SlashCommand {
  return {
    name: "exit",
    summary: "退出 Tide",
    kind: CommandKind.Local,
    run: (): CommandOutcome => ({ kind: "exit" }),
  };
}

// ── 第 159 项门①：占住名字但藏起来 ──────────────────────────────────

/**
 * 能力还没做的命令：**注册但不可见**。
 *
 * 🔴 不是"注册了敲了报错"——第 159 项定的硬隐藏是**当它完全不存在**。
 * 注册的唯一目的是占住这个名字当保留字（第 32 项），防止技能占掉。
 */
export function makeNotYetCommand(name: string, summary: string): SlashCommand {
  return {
    name,
    summary,
    kind: CommandKind.Local,
    available: () => false,
    run: (): CommandOutcome => ({
      // 走到这里说明可见性门漏了——不该发生，所以说清楚而不是装作没事。
      kind: "error",
      text: `/${name} 对应的能力还没做。看到这条消息说明命令可见性判断出了问题，请报一下。`,
    }),
  };
}

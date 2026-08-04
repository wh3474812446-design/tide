/**
 * 程序化调用（headless）—— 第 86 项 + 第 124 项
 *
 * ## 这个文件是什么
 *
 * `tide -p "问题"`：不开界面、跑完一次就退，给脚本／定时任务／别的 agent 调用。
 *
 * 🔴 它**实现的是 `ui/run.ts` 里那个 `RunningUi` 的同一个形状**，
 * 所以 `app/start.ts` 那 600 行装配一行都不用动——只在"起界面"那一步换个实现。
 * 装配点仍然唯一（那是 start.ts 存在的意义），不存在第二份"谁依赖谁"的知识。
 *
 * ## 这一套接口定死的形状
 *
 * - 三种输出格式 `plain｜json｜streaming-json`
 * - json 带 text／stopReason／**sessionId**／usage／成本
 * - streaming-json 是逐行事件流，**`end` 恒为最后一个事件且带 spend**
 * - 输入 token 只算未命中缓存的、缓存读取单列、total 才是全量
 * - **成本不完整就把所有成本字段整体省略**
 * - 整数刻度（1 元 = 10^10 ticks）保证求和能与服务端对账
 * - `num_turns` 只数**主** agent 的模型轮次
 * - 退出码 130／143 区分 SIGINT／SIGTERM
 *
 * ## 🔴 headless 里没有人
 *
 * 权限弹窗、计划审批、问用户——这三件事都要人。没人的时候**一律不许假装有人**：
 * 权限按规则判，判不出来就**拒绝**（不是放行）；审批和问用户**如实报错**。
 * 静默放行是这个文件唯一不可接受的失败方式：它会让一次自动化调用
 * 悄悄做掉一件本该有人过目的事。
 */

import { TurnState, type CoreEvent, type PermissionDecision, type PermissionRequest, type UiPort } from "../core/port.ts";
import { UsageLedger } from "../core/usage-ledger.ts";
import { log } from "../log/logger.ts";
import type { PickerRequest } from "../commands/commands.ts";

/** 第 86 项：三种输出格式。 */
export const OutputFormat = {
  /** 只把模型最后说的话打到 stdout。默认。 */
  Plain: "plain",
  /** 一个 JSON 对象：正文 + 会话 id + 用量 + 成本。 */
  Json: "json",
  /** 逐行 JSON 事件流（一行一个事件）。 */
  StreamingJson: "streaming-json",
} as const;

export type OutputFormat = (typeof OutputFormat)[keyof typeof OutputFormat];

export function parseOutputFormat(raw: string | undefined): OutputFormat {
  if (raw === undefined) return OutputFormat.Plain;
  const all: string[] = [OutputFormat.Plain, OutputFormat.Json, OutputFormat.StreamingJson];
  if (all.includes(raw)) return raw as OutputFormat;
  throw new Error(`--output-format 只能是 ${all.join(" / ")}，你给的是「${raw}」`);
}

/**
 * 成本刻度和那本账都在 `core/usage-ledger.ts`——**界面那条「本回合 …」用的是同一本**
 * （第 80 项）。这里原样转出去，`-p` 的既有导入面不变。
 */
export { COST_TICKS_PER_YUAN } from "../core/usage-ledger.ts";

export interface HeadlessRequest {
  /** `-p` 后面那句话。 */
  prompt: string;
  format: OutputFormat;
  /** 第 124 项：输出要长成什么形状（JSON Schema 的一个子集，见 `validateAgainstSchema`）。 */
  outputSchema?: Record<string, unknown>;
  /** 第 86 项：`--check` 追加验证循环（复用第 43 项验收流水线）。 */
  check?: boolean;
  /** 第 86 项：`--best-of-n` 同任务跑 N 路取最优。已钳在 2–10。 */
  bestOfN?: number;
  /** 第 86 项：`--max-turns`。 */
  maxTurns?: number;
}

/** 第 86 项：候选数量的上下限——`clamp(2, 10)`。 */
export const BEST_OF_N_MIN = 2;
export const BEST_OF_N_MAX = 10;

export function clampBestOfN(n: number): number {
  return Math.min(BEST_OF_N_MAX, Math.max(BEST_OF_N_MIN, Math.trunc(n)));
}

/**
 * 第 86 项 `--best-of-n`：拼给模型的那段指令。
 *
 * ## 这是提示词层的功能，不是独立引擎
 *
 * `--best-of-n` 就是**把一份内置技能正文插到提问前面**，
 * 由模型自己去派 N 个子助手、评比、采纳。不是另写一套并行执行引擎。
 *
 * ## 两处刻意的取舍
 *
 * ① **不让模型"从胜者的 worktree 里搬改动"，改成"每个候选交一个补丁文件"。**
 *    理由：我们没有第 87 项那套后台任务，副本留着没人负责回收（5 个候选 = 5 份工作目录
 *    躺在磁盘上）。派子助手工具在隔离模式下抓完补丁就撤副本，模型拿到的是文件路径。
 * ② **不走"后台跑 + 等任务"那一套**，靠第 5 项那条
 *    「一批里多个工具并行执行」——在同一轮里发 N 个派子助手调用即可，不需要后台任务。
 *
 * 评比标准是正确性 → 代码质量 → 安全性，并且**必须先摆对照表再宣布结论**。
 */
export function bestOfNInstruction(n: number): string {
  return [
    "# 这一次要跑「多路候选取最优」",
    "",
    `同一件活让 **${n} 个候选**各写一版，评比之后采纳最好的那一版。`,
    "",
    "## 步骤",
    "",
    `1. **在同一轮里**一次发出 ${n} 个「派子助手」调用（并行，别一个一个来）。每个都要：`,
    "   - `isolation` 设成 `worktree`——**这条不能省**。不隔离的话几个候选会改同一批文件、互相覆盖。",
    "   - `task` 里写清完整的活，并加一句「你是 N 个独立实现里的第 i 个，独立完成，做完说清你的做法和改了什么」。",
    "2. 每个子助手回来时会给你一个**补丁文件路径**。用读文件工具把它们都读出来。",
    "3. 按下面的标准评比。",
    /**
     * 🔴 **先 `--check` 试一遍，再真应用**（2026-07-31 牵连复查补的）。
     *
     * `start.ts` 那条姊妹路径（子助手交回补丁时给模型的指令）已经补过 `--check`，
     * **这一条漏了**——同一个形状、同一句指令，只修了撞见的那一处。
     * 护栏的出处是 `subagent/worktree.ts` 里那个（有意不用的）`applyDiff`，
     * 它的注释写着：「直接应用失败会留下一个**改了一半的工作区**」。
     *
     * 让模型自己跑 git 是**有意的**：那样才过权限闸，Tide 代劳会绕过整道闸。
     */
    "4. 采纳胜者：**先试后应用**（失败会留下改了一半的工作区）：",
    "   `git apply --check --3way \"<那份补丁的路径>\"`   ← 先试，报错就别往下走",
    "   `git apply --3way \"<那份补丁的路径>\"`           ← 试过了再真应用",
    "   应用完**自己再读一遍改动**，把遗留问题收拾干净。",
    "5. 最后一行写 `胜者：<编号>`。",
    "",
    "## 评比标准（按重要性排序）",
    "",
    "1. **正确性**——真的把活干成了吗？需求覆盖全不全？有没有逻辑错、类型错、引用错？",
    "2. **代码质量**——干净可读吗？跟周围代码的写法一致吗？有没有不必要的复杂度？",
    "3. **安全性**——有没有引入 bug、安全问题、破坏已有功能？",
    "",
    "## 怎么定",
    "",
    "- **正确性优先。** 一个把活干完、只有点风格问题的版本，胜过一个写得漂亮但没做完或做错的版本。",
    "- 几版正确性相当时，选代码更干净、跟代码库融合更好的那版。",
    "- **超出任务范围的多余改动要算减分。**",
    "- 全都不行也要选一个最不差的，并说清它差在哪。",
    "",
    "## 宣布之前先摆对照表",
    "",
    "先给一张表（每行一个维度，每列一个候选，格子里写一句话结论），",
    "再列关键发现（问题 / 严重程度 / 各候选怎么处理的），**然后**说你选了哪个、为什么。",
    "",
    "---",
    "",
    "下面是这一次要干的活：",
    "",
  ].join("\n");
}

/** 一次 headless 调用怎么收场。 */
export const StopReason = {
  /** 模型自己说完了。 */
  Done: "done",
  /** 撞了回合上限（第 6 项）。 */
  TurnLimit: "turn_limit",
  Cancelled: "cancelled",
  Failed: "failed",
  /** 第 124 项：输出没能按结构说明成型。 */
  SchemaViolation: "schema_violation",
} as const;

export type StopReason = (typeof StopReason)[keyof typeof StopReason];

/**
 * 退出码。沿用 `sysexits.h` 的惯例。
 *
 * 🔴 **区分"被谁杀"**是第 86 项点名要的：脚本要能分辨
 * "我自己按了 Ctrl+C"（130）、"被系统 kill 了"（143）、"它自己失败了"（1）。
 * 全都返 1 的话，CI 里根本判不出该重试还是该报警。
 */
export const ExitCode = {
  Ok: 0,
  /** 自己失败了（模型报错、工具炸了）。 */
  Failure: 1,
  /** 参数不对。 */
  Usage: 64,
  /** 输入／环境不对（比如非交互又没给 -p）。 */
  DataError: 65,
  /** 第 124 项：输出没按结构说明成型。 */
  SchemaViolation: 66,
  /** 撞回合上限，活儿没干完。 */
  TurnLimit: 70,
  /** SIGINT：128 + 2。 */
  Interrupted: 130,
  /** SIGTERM：128 + 15。 */
  Terminated: 143,
} as const;

export interface HeadlessResult {
  exitCode: number;
  stopReason: StopReason;
}

export interface HeadlessUi {
  ui: UiPort;
  /** 和 `RunningUi` 同名同义，`start.ts` 靠这一层不用分叉。 */
  waitUntilExit: () => Promise<void>;
  notice: (text: string) => void;
  openPicker: (picker: PickerRequest) => void;
  /** 跑完之后拿结果。 */
  result: () => HeadlessResult;
}

export interface HeadlessDeps {
  request: HeadlessRequest;
  sessionId: string;
  /** 把提问送进核心。装配好 loop 之后由 `start.ts` 接上。 */
  submit: (text: string) => void;
  /** 取消当前回合（收到信号时用）。 */
  cancel: () => void;
  /** 往哪写。测试里换掉。 */
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export function runHeadlessUi(deps: HeadlessDeps): HeadlessUi {
  const out = deps.stdout ?? ((chunk: string) => void process.stdout.write(chunk));
  const err = deps.stderr ?? ((chunk: string) => void process.stderr.write(chunk));
  const { format } = deps.request;

  const ledger = new UsageLedger();

  /**
   * 🔴 P1-e：**子助手的开销归不上账，就必须显式标脏**（第 115 项）。
   *
   * `UsageLedger` 只收主 agent 的 usage 事件——子助手和怀疑者跑在自己的循环里，
   * 它们的 token 一分都不进这本账。而 `--best-of-n 5` 的钱**绝大部分花在子助手上**，
   * `--check` 的怀疑者面板同理。
   *
   * 于是账单会报一个"看起来很便宜"的数字，而那不是这次调用真花的钱——
   * 直接违反第 115 项那句「无法归账必须显式标脏，不默默按零算」。
   *
   * 在真能把子助手用量收上来之前，**只要这次调用会派子助手，就先把脏标上**：
   * 输出里的成本字段整体省略，并附 `usageIsIncomplete: true`。
   * 报一个"我算不准"比报一个偏低的确切数字诚实得多。
   */
  if (deps.request.bestOfN !== undefined || deps.request.check === true) {
    ledger.markIncomplete(
      deps.request.bestOfN !== undefined
        ? `--best-of-n ${deps.request.bestOfN} 会派子助手，它们的开销这本账收不到`
        : "--check 的怀疑者面板会派子助手，它们的开销这本账收不到",
    );
  }
  /** 模型这一次说的话，攒起来最后一起输出。 */
  let text = "";
  let stopReason: StopReason = StopReason.Done;
  let failDetail: string | undefined;
  /** 被信号杀的时候记下是哪个信号——退出码要靠它。 */
  let signalExit: number | undefined;
  let finished: (() => void) | undefined;
  let done = false;

  const emitLine = (event: Record<string, unknown>): void => {
    if (format !== OutputFormat.StreamingJson) return;
    out(`${JSON.stringify(event)}\n`);
  };

  const ui: UiPort = {
    emit(event: CoreEvent): void {
      switch (event.kind) {
        case "assistant_delta":
          text += event.text;
          emitLine({ type: "text", text: event.text });
          break;

        case "thinking_delta":
          // 思考过程只在事件流里给，`plain`／`json` 不带——
          // 那两种是给脚本消费的，思考增量对它们是噪音。
          emitLine({ type: "thought", text: event.text });
          break;

        case "tool_started":
          emitLine({ type: "tool_started", toolName: event.toolName, summary: event.summary });
          break;

        case "tool_finished":
          emitLine({ type: "tool_finished", callId: event.callId });
          break;

        case "usage":
          ledger.add(event.usage);
          break;

        case "todos_changed":
          emitLine({ type: "todos", count: event.todos.length });
          break;

        case "turn_state":
          handleTurnState(event.state, event.detail);
          break;
      }
    },

    /**
     * 🔴 headless 里没人能点这个弹窗。
     *
     * 走到这里说明权限引擎判不出结论（规则没覆盖），交互模式下会弹窗问人。
     * **一律拒绝。** 要放行就在命令行上用 `--allow` 写明规则——
     * 那是显式授权，和"因为没人在所以放过去"是两件完全不同的事。
     */
    async requestPermission(request: PermissionRequest): Promise<PermissionDecision> {
      log.warn("headless.permission_denied", {
        tool: request.toolName,
        summary: request.summary,
        immune: request.immune,
      });
      err(
        `⚠ 拒绝了一个需要人确认的操作：${request.summary}\n` +
          `  程序化调用里没人能确认。要放行就用 --allow 写一条规则。\n`,
      );
      return "deny";
    },

    /*
     * ⚠️ 这里原来还有一个 `requestPlanApproval`（硬返回 reject）。
     * 它和 port 上那个方法一起清掉了（2026-08-02 拍板）——全项目零调用。
     *
     * 🔴 **「程序化调用里没人能批计划」这条性质仍然成立，只是靠的是另一条机制**：
     * 计划审批实际走 `plan-tools.ts` 的 `deps.requestApproval`
     * → `start.ts` 的 `openApprovalPanel` → `running.openPicker(...)`，
     * 而 headless 的 `openPicker`（见下）**走 `onCancel`**，
     * 审批面板的取消解析成 `dismissed`——**既不是批准也不是放弃，什么都不改**。
     *
     * ⚠️ 我第一版在这里写的是「headless 根本不装 plan 那组工具」——**那句是错的**，
     * headless 和交互走的是同一个装配点，`plan` 工具无条件注册。
     * 查实之后改的（2026-08-02）。这一节下面那条测试盯的就是真实那条路。
     */
  };

  function handleTurnState(state: TurnState, detail: string | undefined): void {
    if (state === TurnState.HitTurnLimit) {
      stopReason = StopReason.TurnLimit;
      failDetail = detail;
      return;
    }
    if (state === TurnState.Cancelled) {
      stopReason = StopReason.Cancelled;
      return;
    }
    if (state === TurnState.Failed) {
      stopReason = StopReason.Failed;
      failDetail = detail;
      return;
    }
    if (state === TurnState.RolledBack) {
      // 第 8 项：吐了半截才失败要撤回。**界面也得清掉**——
      // 这里的"界面"就是攒着的那段文字，不清的话半截内容会跟着重发的内容一起输出。
      text = "";
      emitLine({ type: "rolled_back" });
      return;
    }
    // `Idle` 是 `drainQueue` 排空之后发的，那才是"全都跑完了"。
    if (state === TurnState.Idle && !done) {
      done = true;
      finished?.();
    }
  }

  /** 收尾：把最终结果按格式写出去，算好退出码。 */
  function finish(): HeadlessResult {
    const trimmed = text.trim();

    // 第 124 项：要求了结构就必须**真校验**，不合就是不合。
    let schemaProblem: string | undefined;
    if (deps.request.outputSchema !== undefined && stopReason === StopReason.Done) {
      const checked = extractAndValidate(trimmed, deps.request.outputSchema);
      if (checked.ok) {
        // 校验过了就输出**规范化后的 JSON**（剥掉模型可能加的 ``` 围栏和寒暄）。
        text = JSON.stringify(checked.value);
      } else {
        stopReason = StopReason.SchemaViolation;
        schemaProblem = checked.problem;
      }
    }

    const cost = ledger.costFields();
    const usage = {
      // 第 86 项：输入只算未命中缓存的。
      inputTokens: ledger.inputTokens,
      // 缓存读取单列。
      cacheReadTokens: ledger.cacheReadTokens,
      outputTokens: ledger.outputTokens,
      // total 才是全量。
      totalTokens: ledger.totalTokens,
      // 只数主 agent 的轮次。
      modelCalls: ledger.modelCalls,
      // 🔴 归不上账就把这个标出来（第 115 项）。**连原因一起给**——
      // 只给一个布尔值，用户没法判断这笔账偏了多少、要不要在意。
      ...(ledger.incomplete
        ? {
            usageIsIncomplete: true,
            ...(ledger.incompleteReasons.length === 0
              ? {}
              : { usageIncompleteReasons: ledger.incompleteReasons }),
          }
        : {}),
    };

    const exitCode =
      signalExit ??
      (stopReason === StopReason.Done
        ? ExitCode.Ok
        : stopReason === StopReason.SchemaViolation
          ? ExitCode.SchemaViolation
          : stopReason === StopReason.TurnLimit
            ? ExitCode.TurnLimit
            : stopReason === StopReason.Cancelled
              ? ExitCode.Interrupted
              : ExitCode.Failure);

    if (format === OutputFormat.Json) {
      out(
        `${JSON.stringify(
          {
            text: text.trim(),
            stopReason,
            sessionId: deps.sessionId,
            usage,
            // 🔴 成本不完整时**整块不出现**，不是出现成 0——
            // 出现成 0 会被下游当成"这次没花钱"。
            ...(cost === undefined ? {} : { cost }),
            ...(failDetail === undefined ? {} : { error: failDetail }),
            ...(schemaProblem === undefined ? {} : { schemaProblem }),
            byModel: Object.fromEntries(ledger.byModel),
          },
          null,
          2,
        )}\n`,
      );
    } else if (format === OutputFormat.StreamingJson) {
      // 🔴 `end` **恒为最后一个事件，且带 spend**。
      emitLine({
        type: "end",
        stopReason,
        sessionId: deps.sessionId,
        usage,
        ...(cost === undefined ? {} : { spend: cost }),
        ...(failDetail === undefined ? {} : { error: failDetail }),
        ...(schemaProblem === undefined ? {} : { schemaProblem }),
      });
    } else {
      // plain：只给正文。
      if (text.trim() !== "") out(`${text.trim()}\n`);
    }

    // 非零收场的原因必须进 stderr——脚本可能只看 stderr。
    if (stopReason === StopReason.TurnLimit) {
      err(`⚠ 撞了回合上限，活儿可能没干完${failDetail ? `：${failDetail}` : ""}\n`);
    } else if (stopReason === StopReason.Failed) {
      err(`✗ 失败${failDetail ? `：${failDetail}` : ""}\n`);
    } else if (stopReason === StopReason.SchemaViolation) {
      err(`✗ 输出不符合 --output-schema：${schemaProblem}\n`);
    }

    log.info("headless.finished", { stopReason, exitCode, modelCalls: ledger.modelCalls });
    return { exitCode, stopReason };
  }

  let result: HeadlessResult | undefined;

  return {
    ui,

    notice(text: string): void {
      // 启动提示（技能预算、钩子问题、信任闸）在 headless 里走 stderr：
      // stdout 是给脚本消费的结果，混进提示会把 JSON 弄脏。
      if (format === OutputFormat.StreamingJson) emitLine({ type: "notice", text });
      else err(`${text}\n`);
    },

    /**
     * 🔴 headless 里弹不出选择器——**这里必须把发起方放走，不能只写一句 stderr。**
     *
     * 曾经这个方法只 `err(...)` 就返回了。可发起方（`ask_user`、计划审批）
     * 是在 `await` 一个只有 `onChoose`/`onCancel` 才会兑现的 Promise：
     * 没人调它 = **进程永久挂起**。`tide -p` 里模型一调「问用户」就卡死，
     * 全链路无超时，无人值守的 cron／CI 直接停在那儿——不是降级，是挂死。
     *
     * 现在走 `onCancel()`：语义上等同"没人回答"，
     * 和用户按 Esc 是同一条路径（`AskCancelled`），下游早就会处理了。
     */
    openPicker(picker: PickerRequest): void {
      log.error("headless.picker_unsupported", { title: picker.title });
      err(`⚠ 程序化调用里没人能回答「${picker.title}」，按"用户没有回答"处理。\n`);
      if (picker.onCancel === undefined) {
        // Fail loud：这条面板没给取消口子，发起方一定会挂死。
        // 报出来比静默挂死强——挂死连堆栈都没有。
        log.error("headless.picker_no_cancel", { title: picker.title });
        err(`⚠ 而且「${picker.title}」没给取消回调，发起它的那个工具会卡住。这是 Tide 的 bug。\n`);
        return;
      }
      picker.onCancel();
    },

    async waitUntilExit(): Promise<void> {
      // 信号处理：区分被谁杀（第 86 项）。
      const onSigint = (): void => {
        signalExit = ExitCode.Interrupted;
        deps.cancel();
      };
      const onSigterm = (): void => {
        signalExit = ExitCode.Terminated;
        deps.cancel();
      };
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);

      try {
        await new Promise<void>((resolve) => {
          finished = resolve;
          // 第 86 项：`--best-of-n` 的指令**放在提问前面**——它讲的是"这一次怎么干"，
          // 要先立规矩再给活；而第 124 项的结构说明放**后面**，因为它讲的是"结果长什么样"。
          const head =
            deps.request.bestOfN === undefined ? "" : bestOfNInstruction(deps.request.bestOfN);
          // 第 124 项：要求了输出结构，就把结构说明拼在提问后面。
          // 拼在这里而不是命令行解析处：**提交的和校验的必须是同一份 schema**，
          // 分两处写迟早会出现"教的是 A、验的是 B"。
          const tail =
            deps.request.outputSchema === undefined
              ? ""
              : schemaInstruction(deps.request.outputSchema);
          const prompt = head + deps.request.prompt + tail;
          // 装配全好了才提交——提前提交的话，回合可能在 finished 接上之前就跑完，
          // 那样这个 Promise 永远不会 resolve（挂死）。
          deps.submit(prompt);
        });
      } finally {
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
      }

      result = finish();
    },

    result(): HeadlessResult {
      // 没跑完就问结果是调用方的 bug，如实报而不是编一个 0。
      return result ?? { exitCode: ExitCode.Failure, stopReason: StopReason.Failed };
    },
  };
}

// ── 第 124 项：结构化输出 ────────────────────────────────────────────

/**
 * 从模型的回答里抠出 JSON 并按结构说明校验。
 *
 * 模型常会在 JSON 外面套一层 ``` 围栏或加一句寒暄，所以先抠再校验。
 */
export function extractAndValidate(
  raw: string,
  schema: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; problem: string } {
  const json = extractJson(raw);
  if (json === undefined) {
    return { ok: false, problem: "回答里找不到一段能解析的 JSON" };
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (e) {
    return { ok: false, problem: `JSON 解析失败：${e instanceof Error ? e.message : String(e)}` };
  }
  const problem = validateAgainstSchema(value, schema, "$");
  return problem === undefined ? { ok: true, value } : { ok: false, problem };
}

/** 抠出最外层的那个 JSON 对象／数组。 */
function extractJson(raw: string): string | undefined {
  const text = raw.trim();
  // 先试整段。
  if (text.startsWith("{") || text.startsWith("[")) return text;
  // ``` 围栏。
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(text);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  // 兜底：从第一个 { 或 [ 到最后一个 } 或 ]。
  const start = text.search(/[[{]/);
  if (start === -1) return undefined;
  const lastBrace = text.lastIndexOf("}");
  const lastBracket = text.lastIndexOf("]");
  const end = Math.max(lastBrace, lastBracket);
  if (end <= start) return undefined;
  return text.slice(start, end + 1);
}

/**
 * 一个**JSON Schema 子集**的校验器：`type`／`required`／`properties`／`items`／`enum`。
 *
 * 🔴 **碰到不支持的关键字要明说，不能默默当通过。**
 * 静默放过的后果是：调用方以为"校验过了"，其实那条约束从来没生效——
 * 这正是 Fail loud 那条规矩针对的情况。
 *
 * ⚠️ 故意不引 ajv 这类完整实现：那是个大依赖（见《施工顺序.md》坑 9），
 * 而第 124 项要的是"输出保证是我要的形状"，上面这几个关键字够用了。
 * 真需要完整 JSON Schema 那天再说。
 */
export function validateAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
): string | undefined {
  const known = new Set([
    "type",
    "required",
    "properties",
    "items",
    "enum",
    "description",
    "title",
    "additionalProperties",
  ]);
  for (const key of Object.keys(schema)) {
    if (!known.has(key)) {
      return `${path}：结构说明里的「${key}」这个关键字本工具还不支持（支持的是 ${[...known].join("、")}）。宁可报错也不假装校验过了。`;
    }
  }

  const type = schema["type"];
  if (typeof type === "string") {
    const actual = jsonTypeOf(value);
    // integer 是 number 的子集，单独判。
    if (type === "integer") {
      if (actual !== "number" || !Number.isInteger(value)) {
        return `${path}：要 integer，实际是 ${actual}${actual === "number" ? "（有小数）" : ""}`;
      }
    } else if (actual !== type) {
      return `${path}：要 ${type}，实际是 ${actual}`;
    }
  }

  const enumValues = schema["enum"];
  if (Array.isArray(enumValues)) {
    if (!enumValues.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
      return `${path}：只能是 ${enumValues.map((v) => JSON.stringify(v)).join(" / ")} 之一，实际是 ${JSON.stringify(value)}`;
    }
  }

  if (type === "object" || (schema["properties"] !== undefined && jsonTypeOf(value) === "object")) {
    if (jsonTypeOf(value) !== "object") return `${path}：要 object，实际是 ${jsonTypeOf(value)}`;
    const obj = value as Record<string, unknown>;

    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !(key in obj)) {
          return `${path}：少了必填字段「${key}」`;
        }
      }
    }

    const properties = schema["properties"];
    if (properties !== null && typeof properties === "object") {
      for (const [key, sub] of Object.entries(properties as Record<string, unknown>)) {
        if (!(key in obj)) continue; // 缺了由 required 管，这里只管在的那些。
        if (sub === null || typeof sub !== "object") {
          return `${path}.${key}：结构说明本身不是对象`;
        }
        const problem = validateAgainstSchema(
          obj[key],
          sub as Record<string, unknown>,
          `${path}.${key}`,
        );
        if (problem !== undefined) return problem;
      }
    }

    // `additionalProperties: false` 时多出来的字段要报。
    if (schema["additionalProperties"] === false && properties !== null && typeof properties === "object") {
      const allowed = new Set(Object.keys(properties as Record<string, unknown>));
      const extra = Object.keys(obj).filter((k) => !allowed.has(k));
      if (extra.length > 0) return `${path}：多了不该有的字段 ${extra.join("、")}`;
    }
  }

  if (type === "array" || (schema["items"] !== undefined && Array.isArray(value))) {
    if (!Array.isArray(value)) return `${path}：要 array，实际是 ${jsonTypeOf(value)}`;
    const items = schema["items"];
    if (items !== null && typeof items === "object" && !Array.isArray(items)) {
      for (let i = 0; i < value.length; i += 1) {
        const problem = validateAgainstSchema(
          value[i],
          items as Record<string, unknown>,
          `${path}[${i}]`,
        );
        if (problem !== undefined) return problem;
      }
    }
  }

  return undefined;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "number") return "number";
  if (t === "boolean") return "boolean";
  if (t === "string") return "string";
  if (t === "object") return "object";
  return t;
}

/**
 * 第 124 项：把结构说明拼成一段给模型的指令。
 *
 * 挂在用户提问后面。**要说清"只输出 JSON"**——否则模型会习惯性加一句
 * "好的，下面是结果："，那段寒暄会让下游的解析失败。
 * （抠 JSON 那一步能兜住围栏和寒暄，但少一次返工总是更好。）
 */
export function schemaInstruction(schema: Record<string, unknown>): string {
  return [
    "",
    "## 输出格式（硬要求）",
    "",
    "把你的最终回答输出成**一个 JSON 对象**，符合下面这份结构说明：",
    "",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
    "",
    "规矩：",
    "- **只输出那个 JSON**，前后不要加寒暄、说明、markdown 围栏。",
    "- 每个必填字段都要有。拿不到某个值就填一个明确表示「没有」的值，别把字段省掉。",
    "- 这份输出要被程序解析，格式错了整次调用就白跑了。",
  ].join("\n");
}

/**
 * 重试与恢复 —— 第 7.1 / 7.2 / 7.3 / 7.4 项 + 第 8 项 + 第 9 项
 *
 * 第 7.1 项：重试逻辑**按场景散在调用路径上**，不做集中的纯函数分类器。
 * 换来的是场景覆盖更全（长跑保活、输出上限自适应调小、限流与过载分流）。
 *
 * 🔴 **这条选择欠了一笔债，本文件就是来还的**（决策记录 + 遗留标记表）：
 *    「散着写难写单测、难改；**因此必须另有一个统一的地方兜住"总重试预算"**，
 *      否则用户『迭代设硬预算』的规则会被稀释。」
 *    → 那个统一的地方就是 `RetryBudget`。任何一处重试都必须先跟它要额度，
 *      **要不到就停**。这是硬预算，不是建议值。
 *
 * 第 7.3 项：服从服务端的重试指令；**上下文超限判为确定性错误绝不重试**。
 * 第 7.4 项：不做「复读死循环」自动恢复——它依赖服务端在流里下发一个专用信号，
 * 而 OpenAI 兼容协议里没有这个信号，我们接不到。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";

/** 默认预算。都是硬上限，用尽立即停下展示现状（项目主人 的「迭代设硬预算」规则）。 */
export const DEFAULT_RETRY_LIMITS = {
  /** 单次模型调用最多重试几次。 */
  perCall: 3,
  /** 一个回合内所有调用加起来最多重试几次。 */
  perTurn: 8,
  /** 整个会话最多重试几次——防"每回合都在重试"这种慢性失血。 */
  perSession: 60,
  /** 单次退避的上限（毫秒）。 */
  maxBackoffMs: 30_000,
} as const;

export interface RetryLimits {
  perCall: number;
  perTurn: number;
  perSession: number;
  maxBackoffMs: number;
}

export interface BudgetRefusal {
  granted: false;
  /** 为什么不给——要能原样说给用户听。 */
  reason: string;
  scope: "call" | "turn" | "session";
}

export type BudgetVerdict = { granted: true; attempt: number } | BudgetRefusal;

/**
 * 🔴 第 7.1 项欠的债：**统一的总重试预算**。
 *
 * 散在各处的重试逻辑都必须经过这里要额度。它是唯一知道"总共已经重试了多少次"的对象，
 * 所以也是唯一能守住硬预算的地方。
 */
export class RetryBudget {
  private readonly limits: RetryLimits;
  private sessionUsed = 0;
  private turnUsed = 0;

  constructor(limits: Partial<RetryLimits> = {}) {
    this.limits = { ...DEFAULT_RETRY_LIMITS, ...limits };
  }

  /**
   * 第 165 项②：这一回合是**后台来源**唤醒的吗。
   *
   * 后台来源撞上服务过载**直接放弃不重试**——理由是防容量雪崩：
   * 服务已经过载了，而后台任务（monitor、定时任务）是**周期性反复来**的，
   * 它们排队重试等于持续加压，而且没有人在等这个结果。
   * 用户亲手发起的那一轮该重试，因为有人在等。
   */
  private backgroundSourced = false;

  /** 每个回合开始时清零回合额度。会话额度不清——那是慢性失血的闸。 */
  beginTurn(options: { backgroundSourced?: boolean } = {}): void {
    this.turnUsed = 0;
    this.backgroundSourced = options.backgroundSourced === true;
  }

  get used(): { turn: number; session: number } {
    return { turn: this.turnUsed, session: this.sessionUsed };
  }

  /**
   * 申请一次重试额度。`callAttempt` 是这次调用**已经**重试过的次数。
   * 拿到 granted 才可以重试；拿不到就必须停下来把现状摆给用户。
   */
  request(callAttempt: number, isOverload = false): BudgetVerdict {
    // 🔴 第 165 项②：后台来源 + 服务过载 = 直接放弃，一次都不重试。
    // 这是第 7.1 项那套重试策略的**例外条款**，写在这里而不是调用处，
    // 是因为这里是所有重试的唯一闸口——写在调用处漏一个就等于没这条规矩。
    if (this.backgroundSourced && isOverload) {
      return {
        granted: false,
        scope: "call",
        reason:
          "这一轮是后台任务唤醒的，而服务正过载——按规矩直接放弃，不重试" +
          "（后台任务会周期性再来，排队重试只会给已经过载的服务持续加压）",
      };
    }
    if (callAttempt >= this.limits.perCall) {
      return {
        granted: false,
        scope: "call",
        reason: `这次调用已经重试 ${callAttempt} 次（上限 ${this.limits.perCall}）`,
      };
    }
    if (this.turnUsed >= this.limits.perTurn) {
      return {
        granted: false,
        scope: "turn",
        reason: `这一回合已经重试 ${this.turnUsed} 次（上限 ${this.limits.perTurn}）`,
      };
    }
    if (this.sessionUsed >= this.limits.perSession) {
      return {
        granted: false,
        scope: "session",
        reason: `这次会话已经重试 ${this.sessionUsed} 次（上限 ${this.limits.perSession}）`,
      };
    }
    this.turnUsed += 1;
    this.sessionUsed += 1;
    return { granted: true, attempt: callAttempt + 1 };
  }

  /**
   * 退避时长。指数退避 + 抖动，封顶。
   * 🔴 第 7.3 项：**服务端说了等多久就等多久**，它的指令优先于我们自己算的。
   */
  backoffMs(attempt: number, serverHintSeconds?: number): number {
    if (serverHintSeconds !== undefined && serverHintSeconds > 0) {
      return Math.min(serverHintSeconds * 1000, this.limits.maxBackoffMs);
    }
    const base = Math.min(1000 * 2 ** attempt, this.limits.maxBackoffMs);
    // 抖动：多个请求同时被限流时，别让它们踩着同一个节拍一起回来。
    return Math.floor(base * (0.7 + Math.random() * 0.6));
  }
}

/**
 * 从错误里抠出服务端的重试指令（第 7.3 项：服从服务端）。
 * OpenAI 兼容各家的表达不统一，认几种常见形态。
 */
export function serverRetryHintSeconds(err: TideError): number | undefined {
  /**
   * 🔴 **先看 `Retry-After` 头**（2026-08-04 第三轮补的）。
   *
   * 这个函数原来只扫正文，而标准写法是 HTTP 头 —— 于是第 7.3 项
   * 「服务端说了等多久就等多久」**在生产上从未生效过**：
   * `classifyHttpError` 只收 `(status, bodyText)`，全仓库 `headers.get` 零命中。
   * 头现在由 `classifyHttpError` 归一化成秒数放进 `context.retryAfterSeconds`。
   *
   * 正文那一路留着：各家表达不统一，有些确实把它写在 JSON 正文里。
   */
  const fromHeader = err.context?.["retryAfterSeconds"];
  if (typeof fromHeader === "number" && Number.isFinite(fromHeader) && fromHeader > 0) {
    return fromHeader;
  }

  const body = err.context?.["body"];
  if (typeof body !== "string") return undefined;
  const match = /retry[- _]?after["'\s:]+(\d+(?:\.\d+)?)/i.exec(body);
  if (match?.[1]) {
    const seconds = Number.parseFloat(match[1]);
    if (Number.isFinite(seconds)) return seconds;
  }
  return undefined;
}

// ── 第 7.2 项：自动换备用模型（最简版）────────────────────────────

/**
 * 第 7.2 项：**连续 N 次过载就换到配置里的备用模型**，撤回半截消息重发。
 * 不做主／备／小／顾问那种四角色体系。
 *
 * ⚠️ 决策记录点名的坑：**换模型时思维链签名可能跨模型失效**，
 * 撤回半截消息时要一并处理——由第 8 项的撤回路径负责剥签名。
 */
export class FallbackTracker {
  private consecutiveOverloads = 0;
  private readonly threshold: number;
  private switched = false;

  constructor(threshold = 2) {
    this.threshold = threshold;
  }

  /** 报告一次结果。返回 true 表示"该换备用模型了"。 */
  record(err: TideError | undefined): boolean {
    if (err === undefined) {
      this.consecutiveOverloads = 0;
      return false;
    }
    const isOverload = err.kind === ErrorKind.Upstream && err.retryable;
    if (!isOverload) {
      this.consecutiveOverloads = 0;
      return false;
    }
    this.consecutiveOverloads += 1;
    if (this.consecutiveOverloads >= this.threshold && !this.switched) {
      this.switched = true;
      return true;
    }
    return false;
  }

  /*
   * ⚠️ 这里原来有个 `get hasSwitched()`。
   * 2026-08-01 查实**生产零调用点、测试也零**，2026-08-02 拍板删掉。
   * 换没换过备用模型，调用方都是从 `switchTo()` 的返回值当场拿的。
   */
}

// ── 第 9 项：暂扣与恢复梯队 ────────────────────────────────────────

/**
 * 第 9 项定的可恢复三类。
 * 「暂扣」的意思是：流中途出这三类错**先不上报**，等流结束后按梯队试着自己修，
 * 都修不好才把错误放出来。
 *
 * 为什么要"先不上报"：**提前泄漏会让调用方直接杀掉会话**。
 */
export const RecoverableKind = {
  /** 提示太长——压缩后重试。 */
  PromptTooLong: "prompt_too_long",
  /** 媒体太大——驱逐图片后重试。 */
  MediaTooLarge: "media_too_large",
  /** 输出上限到了——升档或注入"接着写"。 */
  OutputLimitReached: "output_limit_reached",
} as const;

export type RecoverableKind = (typeof RecoverableKind)[keyof typeof RecoverableKind];

/** 上游写进 `context.recoverable` 的值必须是这几个之一——认不出的一律当没写。 */
const RECOVERABLE_VALUES = new Set<string>(Object.values(RecoverableKind));

/**
 * 🔴 **上游已经判明白的，直接读；别让同一件事在两处各拿一套正则去猜**
 * （2026-08-04 第四轮审出来的）。
 *
 * ## 病灶
 *
 * `classifyHttpError` 只凭 `status === 413` 就判「上下文超出模型窗口」，
 * 而这里靠**英文** `context` + `length/exceed` 去嗅。两处口径对不上，后果是：
 *
 * ```
 * 服务端回 413（正文是 nginx 的 request entity too large，或者干脆是空的、中文的）
 *   classifyHttpError  → 「上下文超出模型窗口（HTTP 413）」   ← 中文，且不含 context
 *   classifyRecoverable → undefined                          ← 嗅不到
 *   → 第 9 项那套「压缩后重试」的恢复梯队一次都不触发，整回合直接报废
 * ```
 *
 * 上游拿着状态码，是**知道**答案的；这里再从人话里猜一遍，纯属把确定的信息丢掉再找回来。
 * 所以 `classifyHttpError` 现在把结论写进 `context.recoverable`，这里认它。
 * 文本嗅探留着当兜底——不是所有错误都经过 `classifyHttpError`。
 */
export function classifyRecoverable(err: TideError): RecoverableKind | undefined {
  const declared = err.context?.["recoverable"];
  if (typeof declared === "string" && RECOVERABLE_VALUES.has(declared)) {
    return declared as RecoverableKind;
  }

  const body = typeof err.context?.["body"] === "string" ? (err.context["body"] as string) : "";
  const text = `${err.message} ${body}`.toLowerCase();

  if (text.includes("context") && (text.includes("length") || text.includes("exceed"))) {
    return RecoverableKind.PromptTooLong;
  }
  if (text.includes("image") || text.includes("media")) {
    if (text.includes("large") || text.includes("size") || text.includes("exceed")) {
      return RecoverableKind.MediaTooLarge;
    }
  }
  if (text.includes("max_tokens") || text.includes("output limit")) {
    return RecoverableKind.OutputLimitReached;
  }
  return undefined;
}

/**
 * 恢复动作由调用方（agent 循环）提供——压缩、驱逐图片这些动作要动对话，
 * 不该由模型层来做。返回 true 表示"已经处理好了，可以重试"。
 */
export interface RecoveryLadder {
  onPromptTooLong?: () => Promise<boolean>;
  onMediaTooLarge?: () => Promise<boolean>;
  onOutputLimitReached?: () => Promise<boolean>;
}

/**
 * 第 9 项：按恢复梯队试着自己修。
 *
 * 🔴 **每成功恢复一次，都要在界面上留一行痕迹**（第 9 项原文）——
 * 暂扣不是吞掉，但静默修好等于观感上被吞了，那就违背 Fail loud 了。
 * 留痕由 `onRecovered` 回调负责。
 */
export async function tryRecover(
  err: TideError,
  ladder: RecoveryLadder,
  onRecovered: (kind: RecoverableKind) => void,
): Promise<boolean> {
  const kind = classifyRecoverable(err);
  if (kind === undefined) return false;

  const handler =
    kind === RecoverableKind.PromptTooLong
      ? ladder.onPromptTooLong
      : kind === RecoverableKind.MediaTooLarge
        ? ladder.onMediaTooLarge
        : ladder.onOutputLimitReached;

  if (handler === undefined) return false;

  const ok = await handler();
  if (ok) {
    log.info("model.recovered", { kind });
    onRecovered(kind); // 🔴 留痕
  }
  return ok;
}

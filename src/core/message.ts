/**
 * 内部消息模型 —— 第 2.1 项 + 第 2.2 项 + 第 155 项
 *
 * 第 2.1 项：**内部用自己一套消息格式**（思维链、工具调用独立成条），
 * 发给模型前再转成对应家的线上格式。
 * 理由直接绑第 0.3 项（OpenAI 兼容协议，一套接口通吃多家）：内部若直接存某一家的
 * 原生格式，"换模型只改配置"就会打折——各家思维链和工具调用形状不同。
 * 代价是多写一层转换（在 `src/model/` 里）。
 *
 * 「**独立成条**」是这一项的要害：思维链和工具调用**不是塞进 assistant 消息的
 * content 数组**，而是各自成为一条消息。这样修剪历史、回放、按类统计时，
 * 不用去拆某条消息的内部结构。
 *
 * 第 2.2 项：运行时塞进对话的每条内容都带**结构化来源标签**（固定枚举）。
 * 下游（修剪历史、回放、统计）不用读文字就知道这条是谁塞的。
 * 🔴 并配一条版本兼容写法：**认不出的标签一律归到"未知"**，
 * 保证以后加新标签时旧存档还读得进来。
 */

import { randomUUID } from "node:crypto";

// ── 第 155 项：塞进对话的东西的完整清单 ──────────────────────────────
//
// 第 2.2 项定了"每条注入都带标签（固定枚举）"，但那个枚举从没列全过。
// 这里就是**枚举值的唯一定义处**（第 155 项原文）。没有清单就没法保证不重不漏。
//
// 🔴 **第 203 项：第 155 项后半那张「窗口紧张时先丢谁」的优先级表已撤销。**
// 撤的理由不是"没做完"，是**做了就是错的**：
//   ① 那张表**查无一手出处**——没有任何依据支持"注入按优先级丢弃"这件事
//      （now/next/later 那三档讲的是「用户排队输入什么时候投递」，
//        我们已经做了，就是 `core/port.ts` 的 `InterjectionPriority`，是另一回事）；
//   ② **成熟实现都刻意不做**，理由是：按重要性动态重排会改写前缀、
//      **打穿 prompt cache**。而我们没有显式缓存管理（见 `compaction.ts` 文件头），
//      隐式命中是唯一省钱手段，这条在我们身上比在别处更成立。
// 通行的做法是**布尔白名单 + 按新旧丢**，我们照此办理：
// 「插话算关键资产」是一条布尔判断，落在 `compaction.ts` 的 `collectKeyAssets` 里。

export const InjectionSource = {
  /** 用户干活途中插的话（第 37 项）。等同用户原话。 */
  Interjection: "interjection",
  /** 压缩说明（第 12–14 项）。丢了模型会不知道上下文为什么断了。 */
  CompactionNotice: "compaction_notice",
  /** 子助手干完回报（第 60 项）。 */
  SubagentReport: "subagent_report",
  /** 被外部改过的文件（第 41、174 项）。 */
  ExternalFileChange: "external_file_change",
  /** 改完文件跑的检查命令的诊断（第 40 项）。 */
  CheckDiagnostics: "check_diagnostics",
  /** 钩子注入的上下文（第 54 项）。 */
  HookContext: "hook_context",
  /** 计划模式提醒（第 68、74 项）。 */
  PlanModeReminder: "plan_mode_reminder",
  /** 待办催办（第 45.2、148 项）。 */
  TodoNudge: "todo_nudge",
  /**
   * 验收流水线的缺口回灌（第 43 项：怀疑者找出的缺口**每轮重新注入**直到补完）。
   *
   * ⚠️ 这一类是**第 155 项那份清单制定时漏掉的**——当时验收流水线还没开工。
   * 补进来而不是挂到别的标签下：挂 `todo_nudge` 语义就错了（催办是"你还有待办没做"，
   * 缺口是"怀疑者读了真实改动发现你差这几样"），挂 `unknown` 更不行，
   * 那是给读不认识的旧存档用的兼容出口，不是给新东西用的。
   */
  VerificationGap: "verification_gap",
  /** 自动继续（第 6 项撞上限之外的续跑场景）。 */
  AutoContinue: "auto_continue",
  /** 防跑偏提醒（第 75 项）。 */
  DriftReminder: "drift_reminder",
  /** 记忆召回（第 65 项）。 */
  MemoryRecall: "memory_recall",
  /** 技能发现（第 56 项）。 */
  SkillDiscovery: "skill_discovery",
  /**
   * 后台任务的动静（第 87 项）：monitor 抓到的输出行、定时任务到点、后台命令跑完。
   *
   * ⚠️ 这一类和 `VerificationGap` 一样是**第 155 项那份清单制定时没有的**——
   * 当时后台任务还没开工。按那一条的先例补进来，并说清为什么不复用现有标签：
   *   · 挂 `AutoContinue` 语义就错了（那是"接着上一轮往下做"，
   *     后台动静是"外面发生了一件新事，你可能要理它"）；
   *   · 挂 `SubagentReport` 也不对（子助手是我们主动派出去等回报的，
   *     后台任务是**它自己**在某个时刻冒出来的）；
   *   · 挂 `Unknown` 更不行，那是读旧存档时的兼容出口，不是给新东西用的。
   */
  BackgroundTask: "background_task",
  /**
   * 🔴 **第 214 项：工具结果附带的图片**（读文件读到 .png 那类）。
   *
   * 它**只出现在发给模型的线上消息里**，不进对话存档——存档里图片挂在
   * `ToolResultMessage.images` 上，是 `openai-provider` 转线上格式时才拆出这一条。
   *
   * 为什么单列一类而不复用现有标签：
   *   · 挂 `AtMention` 语义就错了（那是**用户**用 `@` 指过来的，
   *     这个是**模型自己**调工具要来的）；
   *   · 不包标签更不行——那条消息的 `role` 是 `user`，
   *     不区分的话模型会把"这是你要读的图"当成用户的新指令。
   */
  ToolImage: "tool_image",
  /**
   * 用户在消息里 `@` 引用的内容（第 36 + 160 + 161 项）。
   *
   * 第 161 项原文点名要"**注入时包在带来源标签的块里**"，所以它必须有自己的标签，
   * 不能拼进用户消息正文——拼进去就和用户自己说的话再也分不开了。
   *
   * ⚠️ 和 `VerificationGap`／`BackgroundTask` 一样是**第 155 项那份清单制定时没有的**
   * （当时 @ 引用还没开工）。按那两条的先例补进来，并说清为什么不复用现有标签：
   *   · 挂 `HookContext` 不对（那是钩子塞进来的，@ 是用户自己敲的）；
   *   · 挂 `Interjection` 更不对（那是"用户干活途中插的话"，等同用户原话，
   *     而 @ 的内容是**文件正文**，不是用户说的话）；
   *   · 挂 `Unknown` 不行，那是读旧存档时的兼容出口。
   */
  AtMention: "at_mention",
  /** 🔴 第 2.2 项要求的兼容出口：读到不认识的标签一律落到这里，不许丢消息、不许崩。 */
  Unknown: "unknown",
} as const;

export type InjectionSource = (typeof InjectionSource)[keyof typeof InjectionSource];

const KNOWN_SOURCES = new Set<string>(Object.values(InjectionSource));

/**
 * 第 2.2 项的版本兼容出口：把任意字符串规整成合法标签。
 * 🔴 认不出的归 `unknown`，**不抛错**——旧存档里可能有新版本才有的标签，
 * 读不出来就崩会让整个会话打不开。
 */
export function normalizeInjectionSource(raw: unknown): InjectionSource {
  if (typeof raw === "string" && KNOWN_SOURCES.has(raw)) {
    return raw as InjectionSource;
  }
  return InjectionSource.Unknown;
}

// ── 消息 ────────────────────────────────────────────────────────────

export const MessageKind = {
  /** 系统提示词。整个对话开头一条（第 16 项：前缀字节必须稳定）。 */
  System: "system",
  /** 用户说的话。 */
  User: "user",
  /** 模型说的话。 */
  Assistant: "assistant",
  /** 思维链。**独立成条**（第 2.1 项）。 */
  Thinking: "thinking",
  /** 模型要调工具。**独立成条**（第 2.1 项）。 */
  ToolCall: "tool_call",
  /** 工具跑完的结果。 */
  ToolResult: "tool_result",
  /** 运行时塞进去的东西。**必须带来源标签**（第 2.2 项）。 */
  Injection: "injection",
} as const;

export type MessageKind = (typeof MessageKind)[keyof typeof MessageKind];

/** 图片块（第 83 项：粘贴即存盘给路径；能看图的模型直接传图片块）。 */
export interface ImageRef {
  /** 存盘后的绝对路径。 */
  path: string;
  /** MIME 类型。 */
  mediaType: string;
}

interface MessageBase {
  id: string;
  /** 第 2.3 项：回滚按**回合序号**一刀截断，所以每条消息都要知道自己属于第几回合。 */
  turn: number;
  /** ISO 时间戳。 */
  ts: string;
}

export interface SystemMessage extends MessageBase {
  kind: typeof MessageKind.System;
  text: string;
}

export interface UserMessage extends MessageBase {
  kind: typeof MessageKind.User;
  text: string;
  images?: ImageRef[];
  /**
   * 第 157 项：「这是直通命令」用**结构化字段**标，不用文本前缀。
   * 界面上你仍然敲 `!`，但转成消息时是这个字段——
   * 这样不会跟正文里以感叹号开头的句子打架，第 37 项的插话队列重放时也能精确识别。
   */
  passthrough?: boolean;
  /**
   * 第 35 项：大段粘贴**真替换成占位符**，提交给模型时才展开。
   * 这里存的是展开**前**的形态，第 37 项要求队列里的消息保留完整形态、重放时不失真。
   */
  rawText?: string;
  /** 第 2.3 项：记下这条消息当时的权限模式，回滚时一并还原。 */
  permissionMode?: string;
}

export interface AssistantMessage extends MessageBase {
  kind: typeof MessageKind.Assistant;
  text: string;
}

export interface ThinkingMessage extends MessageBase {
  kind: typeof MessageKind.Thinking;
  text: string;
  /**
   * 思维链签名（有的服务端会带）。
   * 🔴 第 16 项铁律①：**按模型产出的原始顺序原样存回、原样传回**，一个字节都不许改，
   * 否则前缀缓存作废。第 7.2 项还提醒：换模型时签名可能失效，撤回时要一并处理。
   */
  signature?: string;
}

export interface ToolCallMessage extends MessageBase {
  kind: typeof MessageKind.ToolCall;
  /** 服务端给的调用 ID，用来和 ToolResult 配对。 */
  callId: string;
  /** 暴露给模型的工具名（第 131 项：与内部标识符解耦）。 */
  toolName: string;
  /** 原始参数 JSON 串。存串而不是对象，是为了原样回传、不因序列化差异改动字节。 */
  argumentsJson: string;
}

export interface ToolResultMessage extends MessageBase {
  kind: typeof MessageKind.ToolResult;
  callId: string;
  toolName: string;
  /** 给模型看的结果正文。 */
  text: string;
  /** 是不是错误结果（第 130 项：给模型的是分类 + 怎么修）。 */
  isError: boolean;
  /**
   * 第 24 项：输出太大就落盘换预览，这里记全量文件的路径。
   */
  spilloverPath?: string;
  /**
   * 🔴 **第 214 项：这个工具结果要带给模型看的图片**（读文件读到 .png 那类）。
   *
   * 只存路径，不存 base64——存 base64 会把第 46 项那个单文件存档撑爆。
   *
   * ⚠️ **协议上图片进不了 `role:"tool"` 的消息**（OpenAI 兼容协议里工具结果只能是
   * 纯字符串），所以真正的递交发生在 `openai-provider.ts` 的 `toWireMessages`：
   * 它会在这条工具消息后面**紧跟一条带图的 user 消息**。
   * 那是我们自己合出来的做法——厂商私有协议可以把视觉块直接塞进工具结果里，
   * 我们走的 OpenAI 兼容协议不允许，只能这么近似。见第 214 项。
   */
  images?: ImageRef[];
}

export interface InjectionMessage extends MessageBase {
  kind: typeof MessageKind.Injection;
  /** 🔴 第 2.2 项：必须带。 */
  source: InjectionSource;
  text: string;
}

/**
 * 🔴 **哪些消息档能带图片——这是唯一一份清单。**
 *
 * 加一个带 `images` 的新档时**必须同步加进来**，否则「图太大就驱逐图片」
 * 那一档（`agent-loop.ts` 的 `onMediaTooLarge`）会**静默漏掉它**：
 * 找不到图可驱逐 → 恒返回 false → 恢复梯队对那个档等于没有。
 *
 * 2026-08-01 就栽过一次：驱逐写死了只看 `User`，而第 214 项的图挂在
 * `ToolResultMessage.images` 上，于是**模型 `read_file` 读到的图一张也驱逐不掉**。
 *
 * `message.test.ts` 有一条**结构性测试**盯着这件事：本文件里凡是声明了
 * `images?:` 字段的接口，它的 `kind` 都必须出现在这个集合里。
 * 用文本扫描而不是类型断言，是因为"忘了加"在类型上完全看不出来。
 */
export const IMAGE_BEARING_KINDS: ReadonlySet<MessageKind> = new Set([
  MessageKind.User,
  MessageKind.ToolResult,
]);

export type Message =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ThinkingMessage
  | ToolCallMessage
  | ToolResultMessage
  | InjectionMessage;

// ── 构造 ────────────────────────────────────────────────────────────

function base(turn: number): MessageBase {
  return { id: randomUUID(), turn, ts: new Date().toISOString() };
}

export const createMessage = {
  system(turn: number, text: string): SystemMessage {
    return { ...base(turn), kind: MessageKind.System, text };
  },
  user(turn: number, text: string, extra: Partial<Omit<UserMessage, keyof MessageBase | "kind" | "text">> = {}): UserMessage {
    return { ...base(turn), kind: MessageKind.User, text, ...extra };
  },
  assistant(turn: number, text: string): AssistantMessage {
    return { ...base(turn), kind: MessageKind.Assistant, text };
  },
  thinking(turn: number, text: string, signature?: string): ThinkingMessage {
    return signature === undefined
      ? { ...base(turn), kind: MessageKind.Thinking, text }
      : { ...base(turn), kind: MessageKind.Thinking, text, signature };
  },
  toolCall(turn: number, callId: string, toolName: string, argumentsJson: string): ToolCallMessage {
    return { ...base(turn), kind: MessageKind.ToolCall, callId, toolName, argumentsJson };
  },
  toolResult(
    turn: number,
    callId: string,
    toolName: string,
    text: string,
    options: { isError?: boolean; spilloverPath?: string; images?: ImageRef[] } = {},
  ): ToolResultMessage {
    const msg: ToolResultMessage = {
      ...base(turn),
      kind: MessageKind.ToolResult,
      callId,
      toolName,
      text,
      isError: options.isError ?? false,
      ...(options.images && options.images.length > 0 ? { images: options.images } : {}),
    };
    return options.spilloverPath === undefined
      ? msg
      : { ...msg, spilloverPath: options.spilloverPath };
  },
  injection(turn: number, source: InjectionSource, text: string): InjectionMessage {
    return { ...base(turn), kind: MessageKind.Injection, source, text };
  },
} as const;

// ── 读存档时的规整 ──────────────────────────────────────────────────

/**
 * 从存档读回一条消息时用。
 * 🔴 第 2.2 项的兼容要求在这里落地：**认不出的来源标签归 unknown，不丢消息**。
 * 返回 undefined 表示这条彻底认不出来（连 kind 都不对），由调用方决定怎么办——
 * 第 10 项定了数据修复散在异常路径上，这里只负责如实报告"这条读不了"。
 */
export function reviveMessage(raw: unknown): Message | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const kind = obj["kind"];
  if (typeof kind !== "string") return undefined;
  if (typeof obj["id"] !== "string" || typeof obj["ts"] !== "string") return undefined;
  const turn = typeof obj["turn"] === "number" ? obj["turn"] : 0;

  /**
   * 🔴 **各档必备的字段要真查一遍再强转**（2026-07-31 安全审出来的）。
   *
   * 原来只查 `kind`／`id`／`ts` 就 `as unknown as Message`——类型系统在这里
   * **完全被绕过**，而下游一律按"字段都在"写。一份手改过（或写盘写了一半）的存档里
   * 少一个 `text`，`--resume` 读得进来，然后在 `estimateTokens` 那儿抛 `TypeError`——
   * 报错点离病灶隔着十万八千里，谁也想不到是存档里少了个字段。
   *
   * 认不出就返回 undefined：调用方 `Conversation.fromSerialized` 会**计数并报给用户**
   * （见那里的注释），符合 Fail loud——丢了几条要出现在界面上，不是埋进日志。
   */
  const str = (key: string): boolean => typeof obj[key] === "string";

  switch (kind) {
    case MessageKind.System:
    case MessageKind.User:
    case MessageKind.Assistant:
    case MessageKind.Thinking:
      if (!str("text")) return undefined;
      return { ...(obj as unknown as Message), turn };
    case MessageKind.ToolCall:
      // 这三个字段少任何一个，这条调用都没法回填给模型（线上格式要求配对）。
      if (!str("callId") || !str("toolName") || !str("argumentsJson")) return undefined;
      return { ...(obj as unknown as Message), turn };
    case MessageKind.ToolResult:
      if (!str("callId") || !str("toolName") || !str("text")) return undefined;
      /**
       * ⚠️ **`isError` 归一化，不作为丢弃判据。**
       *
       * 它在类型上是必填的，一度想跟着一起查——**那是错的，判据搞反了**。
       * 这个函数收紧的理由是「缺了会让下游抛 `TypeError`」（比如 `text` 缺了，
       * `estimateTokens` 当场炸）。而 `isError` 缺了**下游一个都不会炸**：
       * 所有消费者都是 `=== true` 或真值判断，缺失和 `false` 行为完全一样。
       *
       * 这时候丢掉整条消息**比容忍严重得多**——旧版本写的存档会平白少几条对话。
       * 所以按同一个函数里 `turn` 和 `source` 的先例：**给个确定的值，不丢消息**。
       */
      return { ...(obj as unknown as ToolResultMessage), turn, isError: obj["isError"] === true };
    case MessageKind.Injection:
      if (!str("text")) return undefined;
      return {
        ...(obj as unknown as InjectionMessage),
        turn,
        // 这里就是兼容出口。
        source: normalizeInjectionSource(obj["source"]),
      };
    default:
      return undefined;
  }
}

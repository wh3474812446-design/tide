/**
 * 核心 ↔ 界面的界线 —— 第 0.5 项 + 第 1.1 项 + 第 1.2 项
 *
 * 第 0.5 项：单进程，但**核心不碰屏幕不碰键盘**。以后要拆成后台常驻服务，
 * 换个界面实现即可，核心不动。
 *
 * 第 1.1 项：这道界线是**完整的双向窗口**，共 11 个口子：
 *   核心往外吐 7 种：说话增量块、思考增量块、工具开跑、工具跑完带结果、
 *                   回合状态变化、用量花费、待办清单变化
 *   界面往里递 2 种：用户新消息（含插话）、取消当前回合
 *   一问一答   2 种：权限审批、计划审批
 *
 * **"一问一答"那两个决定了界线不能只是单向水管**——这是选完整形状而不是
 * "只开一个出口、其余直接调函数"的根本原因。后者看着省事，以后要拆等于重做。
 *
 * 形状的依据（第 1.1 项原文）：同一套消息形状既能进程内直接传对象、
 * 也能跨进程传文字——本地直连和远程遥控共用同一套消息类型是可行的。
 * 所以**现在进程内直接传对象**，以后拆服务时只需把传输换掉，核心一行不改。
 *
 * 🔴 第 1.2 项：**防刷屏的节流归界面管**，核心吐出来就不管。
 * 核心保持纯粹；"多快算刷屏"本来就是显示层的事。
 * ——所以本文件里**不许**出现任何节流、合并、定时冲刷的代码。
 */

import type { ImageRef, ToolResultMessage } from "./message.ts";

// ── 出向：核心 → 界面（7 种）────────────────────────────────────────

export const CoreEventKind = {
  AssistantDelta: "assistant_delta",
  ThinkingDelta: "thinking_delta",
  ToolStarted: "tool_started",
  ToolFinished: "tool_finished",
  TurnState: "turn_state",
  Usage: "usage",
  TodosChanged: "todos_changed",
} as const;

export type CoreEventKind = (typeof CoreEventKind)[keyof typeof CoreEventKind];

/** 回合状态（第 6 项：撞上限就停下摆出现状等发话）。 */
export const TurnState = {
  Idle: "idle",
  Thinking: "thinking",
  Streaming: "streaming",
  RunningTools: "running_tools",
  Compacting: "compacting",
  /**
   * 正在过怀疑者面板（第 43 项）。detail 里带上派了几个、在核什么。
   *
   * 和 `Compacting` 一样是「后台重活占着回合」的状态：派几个怀疑者读 diff
   * 要花好几秒，界面不给个说法用户会以为卡死了。
   */
  Verifying: "verifying",
  /**
   * 正在重试（第 7.1 项）。detail 里带上「第几次／为什么」——
   * 第 9 项要求每次自动恢复都在界面上留一行痕迹，靠的就是这个。
   */
  Retrying: "retrying",
  /**
   * 第 8 项：吐了半截才失败，**一律撤回，界面也清掉**。
   * 界面收到这个状态就把本轮已经显示的内容抹掉。
   */
  RolledBack: "rolled_back",
  /** 撞回合上限，停下等用户发话（第 6 项）。 */
  HitTurnLimit: "hit_turn_limit",
  Cancelled: "cancelled",
  Failed: "failed",
  Done: "done",
} as const;

export type TurnState = (typeof TurnState)[keyof typeof TurnState];

/** 待办三态（第 82 项）。 */
export const TodoStatus = {
  Pending: "pending",
  InProgress: "in_progress",
  Completed: "completed",
  /**
   * 🔴 第 148 项：**取消是一个独立状态，不许当成完成显示。**
   *
   * 曾经 `TodoStore.forUi()` 把 `cancelled` 映射成 `Completed`，
   * 于是「这条我不做了，因为 X」在界面上长得和「做完了」一模一样，
   * **取消原因用户永远看不到**——第 148 项那句"不许装死"的全部意义就没了。
   */
  Cancelled: "cancelled",
} as const;

export type TodoStatus = (typeof TodoStatus)[keyof typeof TodoStatus];

export interface Todo {
  id: string;
  /** 主题。 */
  title: string;
  description?: string;
  /** 进行时短语，给转圈动画显示用（第 82 项那个实用细节）。 */
  activeForm?: string;
  status: TodoStatus;
}

/**
 * 一次模型调用的用量。
 * 🔴 第 115 项：**无法归账时必须显式标脏**，不许默默按零算——
 * 这是 Fail loud 规则在花钱这件事上的落地。界面要能显示
 * 「今日 ¥X（其中 ¥Y 未能归账，已标脏）」。
 */
export interface UsageReport {
  /** 未命中缓存的输入 token（第 86 项计费字段语义）。 */
  inputTokens: number;
  /** 缓存读取的 token，**单列**。 */
  cacheReadTokens: number;
  outputTokens: number;
  /** 全量（服务端口径），压缩触发线以它为锚（第 11 项 + 第 175 项）。 */
  totalTokens: number;
  /** 折算成钱。**归不上账时留 undefined 并把 incomplete 置 true**，不要填 0。 */
  costCny?: number;
  /** 🔴 第 115 项的标脏位。 */
  incomplete: boolean;
  /** 哪个模型花的（第 115 项：按模型分账）。 */
  modelAlias: string;
}

export type CoreEvent =
  | { kind: typeof CoreEventKind.AssistantDelta; text: string }
  | { kind: typeof CoreEventKind.ThinkingDelta; text: string }
  | { kind: typeof CoreEventKind.ToolStarted; callId: string; toolName: string; summary: string }
  | { kind: typeof CoreEventKind.ToolFinished; callId: string; result: ToolResultMessage }
  | { kind: typeof CoreEventKind.TurnState; state: TurnState; detail?: string }
  | { kind: typeof CoreEventKind.Usage; usage: UsageReport }
  | { kind: typeof CoreEventKind.TodosChanged; todos: Todo[] };

// ── 一问一答：核心 ↔ 界面（2 种）────────────────────────────────────

/** 权限模式（第 26 项：5 个模式，这已经是行业通行的那套划分）。 */
export const PermissionMode = {
  /** 每次都问。 */
  Default: "default",
  /** 编辑自动放行，其余照问。 */
  AcceptEdits: "acceptEdits",
  /** 计划模式：只读（第 68 项）。 */
  Plan: "plan",
  /** 全放行。⚠️ 第 26 项那道免疫层在这个模式下**仍然生效**。 */
  BypassPermissions: "bypassPermissions",
  /** 全部拒绝（供子助手等场景锁死）。 */
  DenyAll: "denyAll",
} as const;

export type PermissionMode = (typeof PermissionMode)[keyof typeof PermissionMode];

/**
 * 🔴 第 215 项：权限模式的中文名。**唯一一份**，状态栏和别处都从这里取。
 *
 * 两份的下场是它们慢慢说不一样的话，而用户看的是同一件事——
 * 尤其这一格显示错了（比如实际在计划模式、状态栏写着"接受编辑"）比不显示更坏（坑 20）。
 */
export const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  [PermissionMode.Default]: "每次确认",
  [PermissionMode.AcceptEdits]: "接受编辑",
  [PermissionMode.Plan]: "计划模式",
  [PermissionMode.BypassPermissions]: "全放行",
  [PermissionMode.DenyAll]: "全拒",
};

export interface PermissionRequest {
  toolName: string;
  /** 给人看的一句话摘要。 */
  summary: string;
  /** 结构化的细节，界面据此渲染差异、命令文本等。 */
  detail?: Record<string, unknown>;
  /**
   * 命中的规则模式（如 `跑命令(npm run test:*)`），用于「一直允许」时写进授权记录。
   * 第 156 项：这个前缀由**便宜小模型**提取，配 200 条缓存。
   */
  rulePattern?: string;
  /**
   * 🔴 第 26 项的免疫层：关键路径（`.git`、配置目录、shell 配置文件）
   * 任何模式、哪怕钩子已放行也必须弹窗。置 true 时界面**不许**自作主张跳过。
   */
  immune: boolean;
  /**
   * 🔴 **这一条不许给「一直允许」那一档**（危险命令、全拒模式等）。
   *
   * 以前它是塞在无类型的 `detail` 里传的，界面两处各自
   * `detail?.["forbidAlways"] as boolean | undefined ?? false` 断言取回。
   * **失败方向是错的**：字段名打错、上游忘了塞、类型变了——统统悄悄退成 `false`，
   * 而 `false` 的含义是「可以一直允许」，于是**危险命令的弹窗上会多出「一直允许」那一档**。
   * 旁边的 `immune` 本来就是类型化字段，同一个接口里两种写法也是自相矛盾。
   */
  forbidAlways: boolean;
  /** 判定理由，界面直接展示（"命中危险命令表"、"当前处于全拒模式"…）。 */
  reason: string;
}

/** 第 27 项：确认弹窗**三档**。 */
export const PermissionDecision = {
  AllowOnce: "allow_once",
  AllowAlways: "allow_always",
  Deny: "deny",
} as const;

export type PermissionDecision = (typeof PermissionDecision)[keyof typeof PermissionDecision];

/*
 * ⚠️ 这里原来还有 `PlanApprovalRequest` / `PlanDecision` / `PlanApprovalResult` 三个类型。
 * 它们**只服务于上面那个已清掉的 `requestPlanApproval`**，随它一起走
 * （2026-08-02）。真正在用的同名类型在 `commands/plan-approval.ts`，
 * 形状不同、是另一套——**别把这段注释当成"那边那个也没人用"**。
 */

/**
 * 界面必须实现的这一侧。核心只认这个接口，不认任何具体的渲染实现（第 0.5 项）。
 */
export interface UiPort {
  /** 7 种出向事件都从这里出去。**核心不做节流**（第 1.2 项）。 */
  emit(event: CoreEvent): void;
  /**
   * 一问一答：权限审批（第 26、27 项）。
   *
   * ⚠️ **这里原来还有第二个：`requestPlanApproval`（第 1.1 项列的 11 个口子之一）。**
   * 2026-08-02 拍板清掉——它**全项目零调用**，而两处实现都硬返回 `reject`。
   * 计划审批实际走的是另一条路（`commands/plan-approval.ts` 的选择器 +
   * `start.ts` 的 `openApprovalPanel`），功能是好的，只是这个口子从没接上。
   *
   * 🔴 清掉的理由不是"少几行代码"：一个**看起来能用、实际永远返回拒绝**的接口
   * 比没有更危险——下一个人会照着它接，然后发现计划永远批不过，
   * 而两处实现里那句"在阶段 10 接上"的注释会把他引到一条早就不存在的路上。
   */
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
}

// ── 入向：界面 → 核心（2 种）────────────────────────────────────────

/**
 * 第 37 项：干活时插话走**三档显式优先级**，控制权在用户手上。
 */
export const InterjectionPriority = {
  /** 立刻打断。 */
  Immediate: "immediate",
  /** 当前工具跑完就递。 */
  AfterCurrentTool: "after_current_tool",
  /** 整个回合结束再说。 */
  AfterTurn: "after_turn",
} as const;

export type InterjectionPriority = (typeof InterjectionPriority)[keyof typeof InterjectionPriority];

export interface SubmitOptions {
  /** 不填就是普通提交（当前没在跑回合）。在跑的时候必须填，否则不知道该多快递进去。 */
  interjection?: InterjectionPriority;
  /** 第 157 项：直通命令用结构化字段标，不用文本前缀。 */
  passthrough?: boolean;
  /** 第 35 项：展开前的原始文本（含粘贴占位符），重放时不失真。 */
  rawText?: string;
  /**
   * 第 36 + 160 + 161 项：`@` 引用展开出来的附件正文。
   *
   * 🔴 **不许拼进 `text` 里。** 第 161 项原文要求「注入时包在带来源标签的块里」，
   * 第 160 项要求「用户原话在前，附件跟在后面」——两条合起来就是这个字段：
   * 核心把它记成一条 `at_mention` 注入，排在用户消息**之后**。
   *
   * 拼进正文的后果：附件和用户自己说的话再也分不开，压缩时没法单独让位，
   * 模型也分不清哪句是用户说的、哪段是文件正文。
   */
  attachments?: string;
  /**
   * 🔴 第 83 项：粘贴进来的图片（已经存盘了，这里带的是路径）。
   *
   * 决策原文：「粘贴即**存盘并给模型路径**；当前模型能看图就直接传图片块；
   * 看不了图就先调一个有视觉能力的模型把图描述成文字」。
   * 主循环把它挂到用户消息的 `images` 上，provider 那侧再决定怎么发。
   */
  images?: ImageRef[];
  /**
   * 第 87 项：这一条是**后台任务唤醒**，不是用户发话。
   *
   * 置 true 时主循环把它记成一条 `background_task` 注入而不是用户消息，
   * 也不建检查点——用户没说过这句话，`/rewind` 里不该出现它。
   */
  background?: boolean;
}

/**
 * 核心必须实现的这一侧。界面只认这个接口。
 */
export interface CorePort {
  /** 入向之一：用户新消息（含插话，第 37 项）。 */
  submitUserMessage(text: string, options?: SubmitOptions): void;
  /**
   * 入向之二：取消当前回合。
   * 第 39.1 项：干活时 Ctrl+C **只停当前回合，程序不退**。
   */
  cancelTurn(): void;
}

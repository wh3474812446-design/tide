/**
 * 钩子事件 —— 第 54 项（27 个事件）
 *
 * ## 为什么是 27 个
 *
 * 第 54 项取的是生态里的事件全集。关键判断是：
 * **常见的那 14 个事件是这 27 个的严格子集，且命名逐字相同**——
 * 所以取全集不会有冲突，别处写的配置搬过来也能直接读。
 *
 * 两种取向的差别是：**一种把钩子当中间件，一种把钩子当门卫**。
 * 门卫那 14 个里只有 `PreToolUse` 能说不，其余全是旁观者；
 * 中间件那套能改工具参数、改返回结果、往对话里塞上下文、替用户答权限、叫停整个回合。
 * 第 54 项选的是中间件那条路。
 *
 * ## 🔴 有几个事件是**定义了但永远不会触发**的
 *
 * 第 54 项原文写明了这一点：「有若干事件（工作树、任务、队友空闲）对应的功能
 * 已在 B 类砍掉，那些事件先留空」。
 *
 * 留着它们而不是删掉，理由是**配置兼容**：用户从别处搬一份 settings 过来，
 * 里面写了 `TeammateIdle` 的钩子，我们该**安静地不触发**，而不是报"不认识这个事件"。
 * 但 `/hooks` 会把这类事件标出来——写了不会响，得让人知道。
 */

export const HookEvent = {
  // ── 生态里通用的那 14 个（命名逐字相同）────────────────────────
  SessionStart: "SessionStart",
  UserPromptSubmit: "UserPromptSubmit",
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  PostToolUseFailure: "PostToolUseFailure",
  PermissionDenied: "PermissionDenied",
  Stop: "Stop",
  StopFailure: "StopFailure",
  Notification: "Notification",
  SubagentStart: "SubagentStart",
  SubagentStop: "SubagentStop",
  PreCompact: "PreCompact",
  PostCompact: "PostCompact",
  SessionEnd: "SessionEnd",

  // ── 中间件那套才有的 13 个 ──────────────────────────────────────
  PermissionRequest: "PermissionRequest",
  Setup: "Setup",
  TeammateIdle: "TeammateIdle",
  TaskCreated: "TaskCreated",
  TaskCompleted: "TaskCompleted",
  Elicitation: "Elicitation",
  ElicitationResult: "ElicitationResult",
  ConfigChange: "ConfigChange",
  WorktreeCreate: "WorktreeCreate",
  WorktreeRemove: "WorktreeRemove",
  InstructionsLoaded: "InstructionsLoaded",
  CwdChanged: "CwdChanged",
  FileChanged: "FileChanged",
} as const;
export type HookEvent = (typeof HookEvent)[keyof typeof HookEvent];

export const ALL_HOOK_EVENTS: readonly HookEvent[] = Object.values(HookEvent);

/** `SubagentEnd` 是 `SubagentStop` 的别名（生态里的共同约定）。 */
const EVENT_ALIASES: Record<string, HookEvent> = {
  SubagentEnd: HookEvent.SubagentStop,
};

/** 认事件名（含别名）。认不出返回 undefined，由调用方报错。 */
export function resolveEventName(raw: string): HookEvent | undefined {
  const name = raw.trim();
  if ((ALL_HOOK_EVENTS as readonly string[]).includes(name)) return name as HookEvent;
  return EVENT_ALIASES[name];
}

/**
 * 🔴 第 170 项：**纯生命周期事件拒绝 matcher**。
 *
 * 这些事件压根没有"工具名"可以匹配，允许写 matcher 只会让人以为筛生效了——
 * 实际上要么恒匹配、要么恒不匹配，两种都是坑。所以配置里写了就**直接报错**。
 */
export const LIFECYCLE_EVENTS: readonly HookEvent[] = [
  HookEvent.SessionStart,
  HookEvent.SessionEnd,
  HookEvent.Stop,
  HookEvent.StopFailure,
  HookEvent.UserPromptSubmit,
  HookEvent.Setup,
  HookEvent.PreCompact,
  HookEvent.PostCompact,
  HookEvent.SubagentStart,
  HookEvent.SubagentStop,
  HookEvent.TeammateIdle,
  HookEvent.ConfigChange,
  HookEvent.CwdChanged,
  HookEvent.InstructionsLoaded,
];

export function acceptsMatcher(event: HookEvent): boolean {
  return !LIFECYCLE_EVENTS.includes(event);
}

/**
 * 🔴 定义了但**当前版本永远不会触发**的事件。
 *
 * 分两类：
 *   ① 第 54 项原文点名的——对应功能已在 B 类砍掉（组队、工作树、任务）
 *   ② 依赖还没做的层（MCP 问询、文件监听、配置热重载这些）
 *
 * `/hooks` 要把这些标出来。写了不会响，不说的话用户会一直等一个永远不来的回调。
 *
 * 🔴 **这张表和真实触发点必须对得上。**
 * 2026-07-28 的审查抓到过反面例子：`SessionStart`／`SessionEnd`／`PermissionRequest`／
 * `PermissionDenied`／`StopFailure`／`SubagentStart`／`SubagentStop`
 * **七个既没有触发点、也不在这张表上**——用户配了它们，`/hooks` 一声不吭，
 * 而它们永远不会响。**那比不支持更坏：界面主动给了假的肯定答复**（坑 20）。
 *
 * 那七个已于 2026-07-29 全部接上真实触发点（决策原文只允许 B 类砍掉的那些留空）。
 * `hooks.test.ts` 里有一条**结构性测试**盯着这件事：
 * 每个事件要么有触发点、要么在这张表上，**两头都没有就挂**。
 */
export const NEVER_FIRED: Partial<Record<HookEvent, string>> = {
  [HookEvent.TeammateIdle]: "组队功能在 B 类已砍掉，这个事件永远不会触发",
  [HookEvent.WorktreeCreate]: "工作树功能在 B 类已砍掉",
  [HookEvent.WorktreeRemove]: "工作树功能在 B 类已砍掉",
  [HookEvent.TaskCreated]: "任务系统在 B 类已砍掉（待办是另一回事，第 82 项）",
  [HookEvent.TaskCompleted]: "任务系统在 B 类已砍掉",
  [HookEvent.Elicitation]: "MCP 的问询要等阶段 11 第⑤块",
  [HookEvent.ElicitationResult]: "MCP 的问询要等阶段 11 第⑤块",
  [HookEvent.FileChanged]: "文件监听（SessionStart 的 watchPaths）还没接",
  [HookEvent.Setup]: "首启向导的钩子位还没接",
  [HookEvent.ConfigChange]: "配置热重载的钩子位还没接",
  [HookEvent.CwdChanged]: "工作目录切换的钩子位还没接",
  [HookEvent.InstructionsLoaded]: "规则文件加载的钩子位还没接",
  [HookEvent.Notification]: "通知系统还没接",
};

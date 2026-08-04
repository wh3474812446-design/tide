/**
 * 工具注册表的契约 —— 第 128 项 + 第 131 项 + 第 132 项 + 第 25 项
 *
 * 主循环只认这个接口，不认具体工具。工具实现在阶段 4。
 *
 * 第 131 项：**内部标识符与暴露给模型的工具名解耦**（注册时可改名）。
 * 第 128 项：**能力位默认取保守值**——不显式声明就当它"会写文件、不可并发"。
 * 第 25 项：被禁用的工具**从清单里摘掉**，发给模型前就移除。
 */

import type { ImageRef, ToolCallMessage, ToolResultMessage } from "./message.ts";
import type { PermissionMode } from "./port.ts";
import type { ToolSchema } from "../model/provider.ts";

/**
 * 工具的**种类** —— 第 131 项那道解耦的落脚点，第 51 项的模板变量靠它。
 *
 * 工具有三个名字，各管一摊，别混：
 *   - `kind`（这里）——**内部标识符**，永不变。提示词模板写 `${{ tools.by_kind.read }}`。
 *   - `name`——发给模型的 ASCII 名，可以改（改了模板里的引用自动跟随，这就是第 51 项要的）。
 *   - `displayName`——给人看的中文名，界面/日志/权限弹窗用。
 *
 * 枚举值就是第 18 项那份清单（后经第 109 项从 13 个增到 15 个）。
 * 🔴 **这里必须列全 15 个，包括还没实现的**——第 52 项的守卫测试要靠
 * "所有种类都在册"来判断一个 `${% if tools.has.x %}` 守卫是不是写对了；
 * 少列一个，模板里引用它就会在渲染时才炸，而不是在测试里炸。
 */
export const ToolKind = {
  Read: "read",
  Edit: "edit",
  Write: "write",
  Glob: "glob",
  Search: "search",
  Shell: "shell",
  PowerShell: "powershell",
  Todo: "todo",
  Subagent: "subagent",
  Skill: "skill",
  AskUser: "ask_user",
  EnterPlan: "enter_plan",
  ExitPlan: "exit_plan",
  WebFetch: "web_fetch",
  /**
   * 🔴 第 186 项：**网页搜索不做**（两家都是各自服务商的服务端能力，
   * 我们第 0.3 项定的 OpenAI 兼容协议里没有）。这个种类**故意留着不删**：
   * 提示词模板里 `${{ tools.has.web_search }}` 要靠它判假，
   * 而且留着比删掉更能说明"为什么有种类没有工具"。
   */
  WebSearch: "web_search",
  /** 第 87 项：盯长驻命令的实时输出。 */
  Monitor: "monitor",
  /** 第 87 项：周期性检查。 */
  ScheduleTask: "schedule_task",
  /** 第 163 项：批量等待，等到第一个做完就回来。 */
  WaitAny: "wait_any",
  /** 第 163 项：批量等待，等到全部做完才回来。 */
  WaitAll: "wait_all",

  // ── 第 58／103 项：MCP 带进来的四个 ──────────────────────────────
  //
  // ⚠️ 这四个和**上面那批**性质不同，别混着理解：
  //（原来这里写死「上面 15 个」，而第 87／163 项加了 monitor／schedule_task／
  //  wait_any／wait_all 之后实际是 19 个——2026-08-01 全量 review 查出。
  //  改成不写数字：这一段要说的是"性质不同"，数字对它没有意义，
  //  写了就只是多一个会过期的断言。）
  // 上面那些是第 18 项那份固定清单，一个种类对应一个具体工具，模板靠 kind 引用它们。
  // 下面这些是 MCP 的落点——尤其 `McpTool`，**同一个 kind 会有很多个工具**
  // （接几个服务器就有几十个），所以它在注册表里**不占 `byKind` 那张表**（见 define.ts）。
  /** 一个 MCP 服务器上的一个函数。名字是 `服务器名__工具名`（第 170 项那个拼法）。 */
  McpTool: "mcp_tool",
  /** 第 103 项那个检索工具：按名字／关键词取回 MCP 工具的说明书。 */
  McpLookup: "mcp_lookup",
  /** 第 58 项资源那一类：列。 */
  McpResources: "mcp_resources",
  /** 第 58 项资源那一类：读。 */
  McpReadResource: "mcp_read_resource",
} as const;

export type ToolKind = (typeof ToolKind)[keyof typeof ToolKind];

export const ALL_TOOL_KINDS: readonly ToolKind[] = Object.values(ToolKind);

/**
 * 🔴 **可以有多个实例的种类**。
 *
 * 目前只有 `McpTool`：接一个 MCP 服务器就多出一批工具，它们共用这一个种类。
 * 注册表对这些种类**不做"一个种类只能有一个工具"的检查**，也不把它们登记进
 * `byKind`——模板里 `${{ tools.by_kind.mcp_tool }}` 本来就没有意义（指哪一个？）。
 */
export const MULTI_INSTANCE_KINDS: ReadonlySet<ToolKind> = new Set([ToolKind.McpTool]);

/**
 * 工具的能力位（第 128 项）。
 * 🔴 **默认必须是保守值**：一个工具不显式声明，就当它会写文件、不可并发。
 * 反过来（默认只读可并发）意味着写漏一个声明就可能让写操作被并发执行。
 */
export interface ToolCapabilities {
  /** 只读工具不用过写权限的闸，也可以并发。默认 false。 */
  readOnly: boolean;
  /** 可以和别的工具同时跑。默认 false。 */
  concurrencySafe: boolean;
}

export const CONSERVATIVE_CAPABILITIES: ToolCapabilities = {
  readOnly: false,
  concurrencySafe: false,
};

/**
 * 第 47 项：**动一个文件之前先把它的旧内容备份下来**，回滚才有得回。
 *
 * 这里只露出工具真正需要的那一个方法，不是整个检查点仓库——
 * 工具没有理由知道检查点是怎么存的、上限多少、怎么淘汰。
 */
export interface CheckpointBackup {
  recordBeforeChange(path: string): Promise<void>;
}

/**
 * 第 137 项：写记忆卡片之前的那道查重闸。
 * 只对记忆目录里的写入生效，别的文件一律放行。
 */
export interface MemoryWriteCheck {
  check(path: string, content: string, turn: number): { ok: boolean; reason?: string };
  /**
   * 第 178 项①的**主／后台互斥**：主模型这一回合自己写过记忆没有。
   * 后台抽取开跑前问这一句，写过就跳过——同一段对话绝不产两份记忆。
   */
  modelWroteMemoryThisTurn?(turn: number): boolean;
}

export interface ToolContext {
  workspaceRoot: string;
  permissionMode: PermissionMode;
  signal: AbortSignal;
  turn: number;
  /** 第 137 项的查重闸。没接就是没开记忆——只该在测试里这样。 */
  memory?: MemoryWriteCheck;
  /**
   * 第 47 项的备份钩子。没接检查点系统时是 undefined——**只该在测试里出现**。
   * 生产路径上它一定在，因为没有它，改文件就是不可回滚的。
   */
  checkpoints?: CheckpointBackup;
  /**
   * 🔴 **第 214 项：把图片挂到这次工具结果上，让模型直接看见。**
   *
   * 由 `Registry.execute` 注入，工具调它就行。挂上的图会由
   * `openai-provider.ts` 在工具消息后面**紧跟一条带图的 user 消息**递出去
   *（OpenAI 兼容协议的 `role:"tool"` 只能是纯字符串，图片进不去）。
   *
   * ⚠️ 调它之前**必须先确认当前模型看得了图**——把 `image_url` 发给一个没有视觉的
   * 模型，服务端会拒掉**整条请求**，表现是"读个图把这一轮搞挂了"。
   *
   * 没接就是 undefined（测试里直接构造 ctx 时会这样），工具用 `?.` 调。
   */
  attachImages?(images: readonly ImageRef[]): void;
}

/**
 * 第 132 项：**通用的「结果尾巴挂提醒」底座**。
 *
 * 每次工具调用完成后，把注册的提醒逐个收集、包上提醒标签、拼在工具输出后面。
 * 第 40 项（改完文件同步内联检查结果）正是靠这层——不建这层，同步内联就只能
 * 在编辑工具里写死一份，以后想给别的工具挂提醒就得再写一遍。
 * 第 45.2 项的待办催办、第 116 项的缓存归因告警也都挂这上面。
 */
export interface ResultReminder {
  /** 提醒的名字，出现在标签里，便于排查是谁挂的。 */
  name: string;
  /** 返回 undefined 表示这次不挂。 */
  produce(
    call: ToolCallMessage,
    result: ToolResultMessage,
    ctx: ToolContext,
  ): Promise<string | undefined> | string | undefined;
}

export interface ToolRegistry {
  /** 给模型的工具说明书。第 25 项：已被禁用的不在里面。 */
  schemas(mode: PermissionMode): ToolSchema[];
  capabilities(toolName: string): ToolCapabilities;
  execute(call: ToolCallMessage, ctx: ToolContext): Promise<ToolResultMessage>;
  /**
   * 第 131 项：给人看的中文名。权限弹窗、界面、日志都用它。
   * 是契约的一部分而不是可选探测——弹窗上显示 `edit_file` 而不是「改文件」，
   * 对不懂英文缩写的人就是一道无谓的门槛。
   */
  displayName(toolName: string): string;
  /**
   * 第 51 项：种类 → 当前发给模型的名字。**没注册的种类不出现在里面。**
   * 提示词模板拿它解析 `${{ tools.by_kind.read }}`。
   */
  nameOfKind(kind: ToolKind): string | undefined;
}

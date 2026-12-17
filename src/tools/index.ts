/**
 * 工具注册的组装点 —— 第 18 项那份清单
 *
 * 第 18 项定的第一批工具（第 109 项从 13 个增到 15 个，第 186 项又砍回 **14 个**）：
 *   读文件、改文件、写文件、跑命令、PowerShell、按名找文件、按内容搜、
 *   待办清单、子助手、技能、问用户、进计划模式、退计划模式、网页抓取
 *
 * 🔴 **第 186 项：网页搜索不做。** 同类产品的网页搜索都是各自服务商的服务端能力，
 * 绑在自家协议的专用接口上，而我们第 0.3 项定的 OpenAI 兼容 chat completions
 * 里没有这个东西。
 * 模型要搜索走「跑命令」调本机的搜索 CLI（第 109.1 项已定这条路）。
 *
 * 🔴 第 18 项沿用的一条成本工程纪律：**工具清单要有唯一事实源且尽量别动**——
 * 清单一变前缀就变，提示词缓存全丢。这个文件就是那个唯一事实源。
 *
 * 各工具的落地阶段（见《施工顺序.md》）：
 *   ✅ 阶段 4：读文件、改文件、写文件、跑命令、PowerShell、按名找文件、按内容搜
 *   ✅ 阶段 10：待办清单
 *   ✅ 阶段 10：进计划模式、退计划模式
 *   ✅ 阶段 11：技能
 *   ✅ 阶段 12：子助手
 *   ✅ 阶段 13：问用户、网页抓取
 */

import { Registry } from "./define.ts";
import { FileStateTracker } from "./file-state.ts";
import {
  makeEditFileTool,
  makeReadFileTool,
  makeWriteFileTool,
  type ReadFileToolDeps,
} from "./file-tools.ts";
import { makeGlobTool, makeSearchTool } from "./search-tools.ts";
import { makePowerShellTool, makeRunCommandTool } from "./shell-tools.ts";
import { makeTodoTool } from "./todo-tools.ts";
import { makeEnterPlanTool, makeExitPlanTool, type PlanToolDeps } from "./plan-tools.ts";
import { makeSkillTool, type SkillToolDeps } from "../skills/skill-tool.ts";
import { makeSpawnTool, type SpawnToolDeps } from "../subagent/spawn-tool.ts";
import { makeAskUserTool, type AskUserToolDeps } from "./ask-tools.ts";
import { makeWebFetchTool, type WebFetchToolDeps } from "./web-tools.ts";
import {
  makeMonitorTool,
  makeScheduleTool,
  makeWaitAllTool,
  makeWaitAnyTool,
} from "../background/background-tools.ts";
import type { BackgroundTasks } from "../background/tasks.ts";
import type { TodoStore } from "../todo/store.ts";
import { buildPromptContext, type PromptEnvironment } from "../prompt/context.ts";
import type { PromptContextTree } from "../prompt/engine.ts";

export interface BuiltRegistry {
  registry: Registry;
  /** 第 41/174/12 项都要用它，所以要露出来。 */
  fileState: FileStateTracker;
  /**
   * 渲染上下文。**主提示词必须复用这一份**，不要另搭一份——
   * 两份上下文只要有一个字段不同（比如各自算了一次日期），
   * 工具描述和主提示词就会对不上，而且第 169 项那条确定性断言测不出来。
   */
  promptContext: PromptContextTree;
}

/**
 * 组装工具注册表。
 *
 * 🔴 **顺序是这个函数存在的意义**（第 51 项）：
 *   先把所有工具注册进去 → 再搭渲染上下文 → 最后统一渲染描述。
 * 描述里互相引用（"别用这个，用 ${{ tools.by_kind.search }}"），
 * 谁先注册就先渲染谁的话，先注册的那几个会引用到还不存在的种类、当场炸。
 */
export function createRegistry(
  env: PromptEnvironment & {
    todos?: TodoStore;
    plan?: PlanToolDeps;
    skills?: SkillToolDeps;
    subagent?: SpawnToolDeps;
    askUser?: AskUserToolDeps;
    webFetch?: WebFetchToolDeps;
    /** 第 126 + 83 项：读图片要的解说员位。没传就只是读图片时报错，别的照常。 */
    readFile?: ReadFileToolDeps;
    /** 第 87 项：后台任务总台。没传就不注册那两个工具。 */
    background?: BackgroundTasks;
  },
): BuiltRegistry {
  const fileState = new FileStateTracker();
  const registry = new Registry();

  registry
    .register(makeReadFileTool(fileState, env.readFile ?? {}))
    .register(makeEditFileTool(fileState))
    .register(makeWriteFileTool(fileState))
    .register(makeGlobTool())
    .register(makeSearchTool())
    // 第 129 项：后台运行。没接总台时这两个工具的 `background` 参数会明确报错。
    .register(makeRunCommandTool(env.background));

  // PowerShell 只属于 Windows。以前虽然在 schemas() 里用 availableIn 摘掉了它，
  // 但注册表里仍留着这个种类，提示词上下文便会误以为当前平台有 powershell 工具。
  // 只在 Windows 注册，让工具清单和提示词里的能力判断保持一致。
  if (process.platform === "win32") {
    registry.register(makePowerShellTool(env.background));
  }

  // 第 82 项：待办清单。没传 store 就不注册这个工具（测试里会这样）。
  if (env.todos) registry.register(makeTodoTool(env.todos));

  // 第 68–70 项：计划模式两个工具。没传 deps 就不注册（测试里会这样）。
  if (env.plan) {
    registry.register(makeEnterPlanTool(env.plan)).register(makeExitPlanTool(env.plan));
  }

  // 第 107 项：技能正文靠这个工具按需取回来（不做透传）。
  if (env.skills) registry.register(makeSkillTool(env.skills));

  // 第 60/62 项：派子助手。没传 deps 就不注册（测试里会这样）。
  if (env.subagent) registry.register(makeSpawnTool(env.subagent));

  // 第 18 项：问用户。要界面在，所以没传 deps 就不注册（headless 和测试里会这样）。
  if (env.askUser) registry.register(makeAskUserTool(env.askUser));

  // 第 109 + 187 项：网页抓取。
  // ⚠️ 这里**必须无条件注册**（只要传了 deps），不能因为"没配 smallModel"就不注册——
  // 那样模型看不到这个工具，只会以为 Tide 压根不能上网；而真实情况是"能上网但缺配置"。
  // 第 187 项定的是**调用时明确报错**，那句话里带着怎么修。
  if (env.webFetch) registry.register(makeWebFetchTool(env.webFetch));

  // 第 87 项：盯输出 + 定时任务；第 163 项：批量等待两个。
  // 🔴 **四个必须一起注册**——它们的描述两两互相引用
  //（"这个管实时流、那个管周期检查"／"等一个还是等全部"），少装一个就会引用到不存在的种类。
  if (env.background) {
    registry
      .register(makeMonitorTool(env.background))
      .register(makeScheduleTool(env.background))
      .register(makeWaitAnyTool(env.background))
      .register(makeWaitAllTool(env.background));
  }

  const promptContext = buildPromptContext(registry, env);
  registry.renderDescriptions(promptContext);

  return { registry, fileState, promptContext };
}

export { Registry } from "./define.ts";
export { FileStateTracker } from "./file-state.ts";

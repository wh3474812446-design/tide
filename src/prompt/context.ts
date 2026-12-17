/**
 * 提示词模板的变量体系 —— 第 51 项 + 第 78b 项
 *
 * 模板里能用的变量就这四类，别的都会在渲染时炸（engine.ts 是 fail loud 的）：
 *
 *   tools.has.<种类>        这个种类的工具装了没有（15 个种类全在册，值是 true/false）
 *   tools.by_kind.<种类>    这个种类当前发给模型的名字（**没装的种类不在里面**）
 *   params.<种类>.<参数名>  这个工具的参数名（写错或参数被改名会当场炸）
 *   env.*                   平台与环境信息
 *
 * ## `tools.has` 为什么要列全 15 个、`by_kind` 却只列装了的
 *
 * 这不是随手定的，是第 52 项①那道守卫测试的支点：
 *   - `by_kind` 只放装了的 ⇒ 模板漏写守卫、直接引用一个没装的工具，**渲染时炸**。
 *   - `has` 全列 ⇒ `${% if tools.has.subagent %}` 在子助手还没做的阶段也能正常求值成 false，
 *     不会因为"字段不存在"炸掉。
 * 两条合起来的效果是：**漏守卫必炸，写了守卫必对**。
 *
 * ## 第 78b 项：平台三兄弟
 *
 * `env.is_windows` / `env.shell_uses_semicolon` / `env.has_unix_utilities`——
 * 把平台适配做成模板的一等公民，而不是在 Windows 上加一行提示了事。
 * 我们就在 Windows 上，这三个变量直接省掉「模型写出跑不了的命令 → 报错 → 重试」的回合。
 */

import { platform, release } from "node:os";
import { ALL_TOOL_KINDS, ToolKind } from "../core/tool-registry.ts";
import type { PromptContextTree } from "./engine.ts";
import type { Registry } from "../tools/define.ts";

/** 第 78b 项那个「超时数值动态插值」要用的默认值来源。 */
import { DEFAULT_COMMAND_TIMEOUT_MS } from "../tools/shell.ts";

/**
 * 提示词里那几段**要不要出现**的开关。
 *
 * 🔴 **为什么要有这层**：主提示词里有几段讲的是记忆、项目规则文件、后台任务。
 * 这次会话没有那样东西却把段落写进去，等于**对模型撒谎**——它会去调不存在的
 * 记忆工具、去找不存在的规则文件，然后把失败当成自己的问题反复重试。
 * 所以段落照第 77 项写全、写好，由开关决定渲不渲染。
 *
 * ⚠️ **这段注释原来写的是「还没做完的功能开关」**（2026-07-31 全量 review 查出）：
 * 三样此前都还没落地，开关是一直关着的。**现在三样都做完了**，
 * 开关的含义随之变成**"这次会话有没有它"**——记忆是用户配没配（默认开）、
 * 项目规则是这个仓库有没有规则文件、后台任务恒为 true。
 */
export interface PromptFeatures {
  /** 记忆（第 63–67 项）。用户可以关（`settings.memory: false`），默认开。 */
  memory: boolean;
  /** 项目规则文件（第 76a–d 项）。这个项目有规则文件才为 true。 */
  projectRules: boolean;
  /**
   * 后台任务（第 87、129 项）。做完了，生产上恒为 true。
   *
   * 这个开关是有来历的：阶段 7 之前，「跑命令」的描述教模型传 `background: true`，
   * 而 execute 里对这个参数**一律抛错**（后台还没接）。
   * 说明书教的做法百分之百失败，模型只会反复撞同一堵墙。
   * 现在描述随开关走——关着的时候直接告诉它"这个参数别传"。
   */
  backgroundTasks: boolean;
}

/**
 * 三个开关**全关**的那一档。
 *
 * ⚠️ 这个常量原来叫 `NO_FEATURES_YET`（"功能还没做"），**名字在 2026-07-31
 * 之前就已经过期了**：记忆和项目规则文件早就做完并且默认开着
 * （`start.ts` 里 `memory: memoryEnabled`／`projectRules: … !== undefined`，
 * 而 `memoryEnabled` 的默认值是**开**）。三个开关现在表达的是
 * **"这次会话有没有这些东西"**（配没配记忆、这个项目有没有规则文件），
 * 不是"这个功能做没做"。
 *
 * 它的两个用处都是**兜底基线**：`start.ts` 拿它当展开基底（紧接着逐个覆盖），
 * `buildPromptContext` 在调用方没传 `features` 时拿它当默认值。
 */
export const ALL_FEATURES_OFF: PromptFeatures = {
  memory: false,
  projectRules: false,
  backgroundTasks: false,
};

export interface PromptEnvironment {
  /** 工作区根目录。 */
  workspaceRoot: string;
  /**
   * 当天日期，`YYYY-MM-DD`。
   *
   * 🔴 由调用方传进来、**整个会话只算一次**（第 16 项：前缀字节稳定）。
   * 不在这里现算的理由是第 169 项：渲染必须是纯函数，函数里一调时钟，
   * 「同输入渲染两次逐字节相同」这条断言就永远测不出真问题。
   */
  today: string;
  /** 当前默认模型的名字，给模型自报家门用。 */
  model: string;
  /** 不传就是三个开关全关（`ALL_FEATURES_OFF`）。 */
  features?: PromptFeatures;
  /**
   * 第 65 项：记忆目录页整份进系统提示。
   *
   * 🔴 **整个会话只取一次**——本次会话里新写的记忆下次会话才生效。
   * 理由是第 16 项铁律②③：注入过的东西不许中途替换，
   * 换一次前缀缓存就全废，长会话里那一下很贵。
   */
  memory?: MemoryPromptInput;
}

export interface MemoryPromptInput {
  /** 记忆目录（写给模型看的路径）。 */
  dir: string;
  /** 目录页正文。空表示还没有任何记忆。 */
  index: string;
  /** 目录页被截断了（第 65 项那两个硬顶）——要在提示里明说。 */
  indexTruncated: boolean;
}

/**
 * 搭出渲染上下文。**纯函数**（除了读 os.platform/os.release 这类进程内常量）。
 *
 * 同一个进程里用同样的 env 调两次，结果逐字节相同——第 169 项那条断言靠这个成立。
 */
export function buildPromptContext(registry: Registry, env: PromptEnvironment): PromptContextTree {
  const has: Record<string, boolean> = {};
  const byKind: Record<string, string> = {};
  const params: Record<string, Record<string, string>> = {};

  // 按 ALL_TOOL_KINDS 的固定顺序遍历，不遍历 Map——第 169 项要的确定性。
  for (const kind of ALL_TOOL_KINDS) {
    const name = registry.nameOfKind(kind);
    has[kind] = name !== undefined;
    if (name === undefined) continue;
    byKind[kind] = name;
    params[kind] = collectParamNames(registry.parametersOf(name));
  }

  const isWindows = platform() === "win32";
  const osName = isWindows ? "Windows" : platform() === "darwin" ? "macOS" : platform();
  const features = env.features ?? ALL_FEATURES_OFF;
  const memory = env.memory ?? { dir: "", index: "", indexTruncated: false };

  return {
    tools: { has, by_kind: byKind },
    params,
    features: {
      memory: features.memory,
      project_rules: features.projectRules,
      background_tasks: features.backgroundTasks,
    },
    memory: {
      has_index: memory.index.trim() !== "",
      index: memory.index,
      index_truncated: memory.indexTruncated,
    },
    env: {
      workspace: env.workspaceRoot,
      today: env.today,
      model: env.model,
      os: `${osName}（${release()}）`,
      // 第 78b 项那三个平台开关。
      is_windows: isWindows,
      /** 这个 shell 是不是要用 `;` 串命令（cmd.exe 用 `&&`，所以是 false）。 */
      shell_uses_semicolon: false,
      /** 有没有 grep/sed/awk 这些 Unix 工具。Windows 上没有。 */
      has_unix_utilities: !isWindows,
      /** 第 78b 项：超时数值动态插值，别在文案里写死。 */
      command_timeout_seconds: String(Math.round(DEFAULT_COMMAND_TIMEOUT_MS / 1000)),
      /** 第 64 项：记忆目录，模型要照这个路径写卡片。 */
      memory_dir: memory.dir,
    },
  };
}

/**
 * 从 JSON Schema 里抽出参数名，做成 `params.<种类>.<参数名>`。
 *
 * 值就是参数名本身——看着像同义反复，但它换来一件实事：
 * **描述里提到的参数一旦被改名或删掉，渲染当场炸**，
 * 而不是留下一句指着不存在参数的说明书把模型带沟里。
 * 这与第 51 项要解决的「说明书提到的工具不存在」是同一个病。
 */
function collectParamNames(schema: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const properties = schema?.["properties"];
  if (typeof properties !== "object" || properties === null) return out;
  for (const key of Object.keys(properties as Record<string, unknown>)) {
    out[key] = key;
  }
  return out;
}

export { ToolKind };

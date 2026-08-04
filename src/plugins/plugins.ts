/**
 * 插件 —— 第 88 项（最小形态）
 *
 * ## 插件就是一个文件夹
 *
 * 里面按约定目录装东西，**清单文件可选**：
 *
 * ```
 * 我的插件/
 *   plugin.json        可选。写了就用里面的 name/description
 *   skills/<名字>/SKILL.md
 *   hooks/hooks.json
 *   .mcp.json
 * ```
 *
 * ## 为什么只做最小形态
 *
 * 第 88 项原文：**不做市场、不做自动更新、不做依赖解析**。
 * 完整那套（五种市场源、官方市场、仿冒名黑名单、版本管理、安装量统计）
 * 是**发行商需求**，单人自用用不上。最小形态解决的是真实需求——
 * **在多个项目间搬一套配置**。
 *
 * ## 🔴 信任双门对插件同样生效（第 59 + 88 项）
 *
 *   用户级插件（`<数据根>/plugins/`）  **自动信任**——是你自己放进去的
 *   项目级插件（`<工作区>/.tide/plugins/`）  **要过信任闸**
 *
 * 而且门是分层的：没信任时，插件里的**技能（纯文本）照常加载**，
 * **钩子和 MCP（会跑代码）不加载**。这正是第 59 项"enable ≠ trust"的意思。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { paths, workspaceLayout } from "../paths.ts";

export const PluginScope = {
  /** `<数据根>/plugins/`——你自己放的，自动信任。 */
  User: "user",
  /** `<工作区>/.tide/plugins/`——仓库带的，要过信任闸。 */
  Project: "project",
} as const;
export type PluginScope = (typeof PluginScope)[keyof typeof PluginScope];

export interface Plugin {
  name: string;
  description?: string;
  dir: string;
  scope: PluginScope;
  /** 有没有 `skills/` 目录。 */
  skillsDir?: string;
  /** 有没有 `hooks/hooks.json`。🔴 会跑代码，要过信任闸。 */
  hooksFile?: string;
  /** 有没有 `.mcp.json`。🔴 会跑代码，要过信任闸。 */
  mcpFile?: string;
}

export interface PluginLoadResult {
  plugins: Plugin[];
  problems: string[];
}

function readManifest(dir: string): { name?: string; description?: string } {
  const file = join(dir, "plugin.json");
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: { name?: string; description?: string } = {};
    if (typeof parsed["name"] === "string") out.name = parsed["name"];
    if (typeof parsed["description"] === "string") out.description = parsed["description"];
    return out;
  } catch (err) {
    log.warn("plugin.manifest_unreadable", {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
    // 清单坏了不该让整个插件废掉——第 88 项定了清单本来就是**可选**的，
    // 读不了就当没有，按约定目录发现。
    return {};
  }
}

function scanScope(root: string, scope: PluginScope, result: PluginLoadResult): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    if (!statSync(root).isDirectory()) return;
    entries = readdirSync(root).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    result.problems.push(
      `插件目录读不了：${root}（${err instanceof Error ? err.message : String(err)}）`,
    );
    return;
  }

  for (const entry of entries) {
    const dir = join(root, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }

    const manifest = readManifest(dir);
    const plugin: Plugin = {
      name: manifest.name ?? basename(dir),
      dir,
      scope,
    };
    if (manifest.description !== undefined) plugin.description = manifest.description;

    // 按约定目录发现（第 88 项：清单可选）。
    const skills = join(dir, "skills");
    if (existsSync(skills)) plugin.skillsDir = skills;
    const hooks = join(dir, "hooks", "hooks.json");
    if (existsSync(hooks)) plugin.hooksFile = hooks;
    const mcp = join(dir, workspaceLayout.mcpServers);
    if (existsSync(mcp)) plugin.mcpFile = mcp;

    if (
      plugin.skillsDir === undefined &&
      plugin.hooksFile === undefined &&
      plugin.mcpFile === undefined
    ) {
      // 空插件——报出来。用户大概是目录结构写错了（比如把技能直接放插件根下）。
      result.problems.push(
        `插件「${plugin.name}」里什么都没有（${dir}）。技能放 skills/、钩子放 hooks/hooks.json、外部工具放 .mcp.json`,
      );
      continue;
    }

    result.plugins.push(plugin);
  }
}

export interface DiscoverPluginsOptions {
  workspaceRoot: string;
  includeUser?: boolean;
}

export function discoverPlugins(options: DiscoverPluginsOptions): PluginLoadResult {
  const result: PluginLoadResult = { plugins: [], problems: [] };
  if (options.includeUser !== false) {
    scanScope(join(paths.dataRoot, "plugins"), PluginScope.User, result);
  }
  scanScope(join(options.workspaceRoot, ".tide", "plugins"), PluginScope.Project, result);
  log.info("plugins.discovered", { count: result.plugins.length });
  return result;
}

/**
 * 🔴 这个插件里**会跑代码的部分**能不能加载。
 *
 * 用户级自动信任（是你自己放进去的）；项目级要这个工作区被授了信任。
 * 纯文本部分（技能）不受这道门管——那是第 59 项 "enable ≠ trust" 的分界。
 */
export function pluginCodeAllowed(plugin: Plugin, workspaceTrusted: boolean): boolean {
  return plugin.scope === PluginScope.User || workspaceTrusted;
}

/**
 * 读插件里的钩子配置（原始 JSON，解析交给 hooks 模块）。
 *
 * 🔴 **读不动就抛，不返回 `undefined`。** 返回 `undefined` 的语义已经被
 * "这个插件根本没有 hooks 文件" 占了——调用方那一行是 `if (raw === undefined) return;`，
 * 两种情况走同一条路，于是**配错的钩子表现成"安静地不触发"**，
 * 正是 `start.ts` 自己注释里点名的那种最难排查的失败。
 *
 * 抛出来才能进 `hookProblems` 被 `/plugins` 显示出来——
 * 和姊妹分支 `parseHooks` 抛错的处理方式一致（惯例大于新颖）。
 */
export function readPluginHooks(plugin: Plugin): unknown {
  if (plugin.hooksFile === undefined) return undefined;
  let text: string;
  try {
    text = readFileSync(plugin.hooksFile, "utf8");
  } catch (err) {
    throw new TideError(
      ErrorKind.Configuration,
      `插件 ${plugin.name} 的钩子文件读不出来：${plugin.hooksFile}`,
      { cause: err, context: { plugin: plugin.name, file: plugin.hooksFile } },
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new TideError(
      ErrorKind.Configuration,
      `插件 ${plugin.name} 的钩子文件不是合法 JSON：${plugin.hooksFile}`,
      { cause: err, context: { plugin: plugin.name, file: plugin.hooksFile } },
    );
  }
  // 两种写法都认：外层包一个 `hooks` 键，或者直接就是事件表。
  return parsed["hooks"] ?? parsed;
}

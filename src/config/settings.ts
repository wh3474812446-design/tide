/**
 * 配置体系 —— 第 118 项（层级与合并）+ 第 59 项（项目配置只能贡献三类 + 信任双门）
 *
 * 第 118 项定的优先级，**从高到低**：
 *   1. 命令行参数
 *   2. 环境变量
 *   3. 目录级   <cwd>/.tide/settings.json
 *   4. 项目私有 <仓库根>/.tide/settings.local.json   ← 不进 git 的私有层
 *   5. 项目级   <仓库根>/.tide/settings.json
 *   6. 用户级   %LOCALAPPDATA%\Tide\settings.json
 *
 * 格式选 JSON 不选 TOML：我们是 Node，JSON 原生解析零依赖；且第 101 项 MCP 的
 * 项目级配置本来就是标准的 `.mcp.json`，两边统一。
 *
 * 🔴 Fail loud：文件**存在但解析失败 → 当场报错**，绝不静默退回默认值。
 * 文件不存在是正常的（首次启动），跳过即可，那不算错误。
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { findWorkspaceRoot, paths, workspaceLayout } from "../paths.ts";

// ── 配置形状 ────────────────────────────────────────────────────────
// 只放**已有决策依据**的字段，每个都标出处。后面阶段按需往里加，别提前造抽象。

/** 一个模型的接入配置（第 0.3 项：OpenAI 兼容协议，换模型只改配置）。 */
/**
 * 🔴 **账号（第 229 项，2026-08-01 拍板）**。
 *
 * 一个账号一把密钥、一个接口地址，底下可以挂多个模型。
 * 之前没有这一层，密钥是**按模型别名**存的——配两个 DeepSeek 模型
 * 就得把同一把密钥在 `credentials.json` 里写两遍，换密钥也要改两遍，
 * **改一处漏一处就是一个静默不一致**。
 *
 * 密钥不在这里：它在 `credentials.json` 的 `apiKeys` 里，按**账号名**存
 * （第 79 项：密钥和配置分开存）。
 */
export interface ProviderConfig {
  /** OpenAI 兼容的接口地址。 */
  baseUrl: string;
}

export interface ModelConfig {
  /** 发给接口的模型名，如 `deepseek-chat`。 */
  model: string;
  /**
   * 🔴 第 229 项：这个模型挂在哪个账号下。给了它，`baseUrl` 和密钥都从账号取。
   *
   * ⚠️ **不给也合法**——老配置（每个别名自带 `baseUrl` + 自己的密钥）照常能用，
   * 那时密钥按**别名**找。两种写法在 `resolveModel` 里收口成同一个形态。
   */
  provider?: string;
  /**
   * OpenAI 兼容的接口地址。
   * 走 `provider` 时不用写（写了也以这里为准，方便个别模型走不同地址）。
   */
  baseUrl?: string;
  /** 密钥。也可以留空、改在 credentials.json 里按名字配（第 79 项）。 */
  apiKey?: string;
  /** 从哪个环境变量取密钥（第 79 项优先级：模型级 > 会话 > 环境变量）。 */
  apiKeyEnv?: string;
  /** 上下文窗口大小。第 11 项：压缩线走百分比制，窗口大小写在模型配置里。 */
  contextWindow: number;
  /** 单次最大输出 token。 */
  maxOutputTokens?: number;
  /**
   * 这个模型能不能看图。
   *
   * 🔴 **第 214 项：读图片直接把图递给主模型，不再请解说员。**
   * 所以这个标记现在是**唯一判据**——标了 false／不标，读图片工具就当场报错，
   * 绝不把 `image_url` 发出去（发给没视觉的模型会被服务端拒掉整条请求）。
   */
  vision?: boolean;
}

/**
 * 🔴 **解析之后的模型形态——「哪个模型、发到哪、密钥归谁」的唯一一份答案**（第 229 项）。
 *
 * 两种写法（走账号 / 老的扁平写法）在 `resolveModel` 里收口成这一个形态，
 * 下游（provider、doctor、状态栏）**只认这个**，不用各自再判一遍
 * "有没有 provider 字段"——那样判两遍就会有两种口径。
 */
export interface ResolvedModel {
  /** 模型别名（`settings.models` 的键）。 */
  alias: string;
  /** 发给接口的模型名。 */
  model: string;
  /** 接口地址。到这一步一定有。 */
  baseUrl: string;
  contextWindow: number;
  maxOutputTokens?: number;
  /** 能不能看图。到这一步一定是布尔，不再是 `undefined`。 */
  vision: boolean;
  /**
   * 🔴 **密钥按这个名字找**：走账号就是账号名，老的扁平写法就是别名本身。
   * 「同一个账号下的多个模型共用一把密钥」这件事，就落在这一个字段上。
   */
  keyOwner: string;
  /** 账号名。老的扁平写法没有账号，是 undefined。 */
  provider?: string;
  /** 原始配置——`apiKey`／`apiKeyEnv` 那两条取密钥时还要用。 */
  raw: ModelConfig;
}

export interface Settings {
  /**
   * 🔴 第 229 项：账号表，键是你自己起的账号名（`deepseek`、`公司内网`…）。
   * 一个账号一把密钥，底下挂多个模型。密钥在 `credentials.json` 里按这个名字存。
   */
  providers?: Record<string, ProviderConfig>;
  /** 模型配置表，键是你自己起的别名。 */
  models: Record<string, ModelConfig>;
  /** 主模型别名。 */
  defaultModel?: string;
  /**
   * 备用模型别名（第 7.2 项：连续 N 次过载就换过去）。
   */
  fallbackModel?: string;
  /**
   * 便宜小模型别名。🔴 第 55 项遗留标记要求的位置——
   * 供钩子判卷、钩子子助手验证、记忆召回选择器、权限命令前缀提取用（第 156 项四处）。
   */
  smallModel?: string;
  // 🔴 第 214 项撤销了第 83 项的「解说员位」，原本这里的 `visionModel` 已删除。
  // 能不能看图现在是每个模型自己的 `vision` 标记，不再需要一个独立的模型位。

  /**
   * 永久记忆开关（第 63 项）。
   * 🔴 **默认开**。日常使用中这类记忆很快就会记满，已验证确实有用；
   * 默认关的话，很可能一直忘了去开。
   * 只有显式写 `false` 才关。
   */
  memory?: boolean;

  /** 日志最低级别（第 119 项）。 */
  logLevel?: "debug" | "info" | "warn" | "error";

  /**
   * 🔴 第 40 项：改完文件**同步内联**跑的检查命令。
   * 形状 `{ command, timeoutMs? }`，解析和校验在 `tools/check-command.ts`。
   *
   * ⚠️ **不在第 59 项那三类里，所以仓库配不了它**——这是有意的：
   * 它是一条**会被自动执行的命令**，让 clone 来的仓库能声明
   * 就等于"改一次文件 = 跑一次它给的命令"。
   */
  check?: unknown;

  // ── 第 59 项允许项目配置贡献的三类 ──
  /** 外部工具（第 58、101 项）。阶段 11 填充形状。 */
  mcpServers?: Record<string, unknown>;
  /** 插件（第 88 项）。阶段 11 填充形状。 */
  plugins?: unknown[];
  /** 权限规则（第 26 项）。阶段 5 填充形状。 */
  permissions?: Record<string, unknown>;
  /**
   * 钩子（第 54 项）：事件名 → 若干「matcher + 钩子组」。
   * 形状留成 unknown，解析和校验在 `hooks/config.ts` 做——
   * 那边要抛的配置错误比这里能表达的类型丰富得多（正则编译不了、生命周期事件写了 matcher…）。
   */
  hooks?: Record<string, unknown>;
}

/**
 * 第 59 项：项目配置**只允许贡献这三类**，其余设置项目配置改不了。
 * 防的是「clone 一个仓库，它的配置就把你的行为（含权限）改掉」。
 */
const PROJECT_CONTRIBUTABLE_KEYS = new Set(["mcpServers", "plugins", "permissions"]);

/**
 * 🔴 第 59 + 135 项：**三类里面还有个别子项，仓库照样不许碰。**
 *
 * `permissions.additionalDirectories`（第 135 项的扩展可写目录）改的**不是规则，
 * 是可写边界本身**：撑开之后 `engine.ts` 那句「要写到工作区外面 → 问」不再触发，
 * `acceptEdits` 模式下就是静默放行，只剩免疫层那张短名单挡着。
 *
 * 允许的话，`clone` 一个仓库 + 它自带一行 `additionalDirectories: ["C:/Users/你"]`
 * = 那个仓库能往你家目录随便写——**正是第 59 项写下来要防的那件事**。
 *
 * 判据仍然只能是「文件在哪」：只要文件位于工作区里，它就可能是 clone 带来的，
 * `settings.local.json` 也一样（那一层为什么也算"仓库带来的"，见下面 `loadSettings` 的注释）。
 */
const PROJECT_FORBIDDEN_SUBKEYS: Record<string, ReadonlySet<string>> = {
  permissions: new Set(["additionalDirectories"]),
};

const DEFAULT_SETTINGS: Settings = {
  models: {},
  logLevel: "info",
};

// ── 合并 ────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 深合并，**数组拼接去重**。
 * `high` 覆盖 `low`。
 *
 * 数组用拼接而不是替换，是为了让权限规则这类「各层各加几条」的配置能叠加；
 * 去重是防同一条规则在多层里重复出现。
 */
function mergeSettings(low: unknown, high: unknown): unknown {
  if (high === undefined) return low;
  if (Array.isArray(low) && Array.isArray(high)) {
    const merged = [...low, ...high];
    // 用 JSON 串当去重键：配置项都是纯数据，够用且不引依赖。
    const seen = new Set<string>();
    return merged.filter((item) => {
      const key = JSON.stringify(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (isPlainObject(low) && isPlainObject(high)) {
    const out: Record<string, unknown> = { ...low };
    for (const [key, value] of Object.entries(high)) {
      out[key] = mergeSettings(low[key], value);
    }
    return out;
  }
  return high;
}

// ── 读取 ────────────────────────────────────────────────────────────

export interface SettingsLayer {
  /** 这一层叫什么，出错和排查时要报出来。 */
  name: string;
  file: string;
  data: Record<string, unknown>;
}

/**
 * 读一个配置文件。
 * 🔴 不存在 → 返回 undefined（正常）；**存在但坏了 → 抛错**（Fail loud）。
 */
function readSettingsFile(file: string, layerName: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `读不了${layerName}配置：${file}`, {
      cause: err,
      guidance: "检查文件权限，或者把它挪走让 Tide 用默认配置启动。",
    });
  }
  if (raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new TideError(
        ErrorKind.Configuration,
        `${layerName}配置的最外层必须是一个 JSON 对象：${file}`,
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof TideError) throw err;
    throw new TideError(ErrorKind.Configuration, `${layerName}配置不是合法 JSON：${file}`, {
      cause: err,
      guidance: "修好这个文件的 JSON 语法再启动。",
    });
  }
}

/**
 * 第 59 项：把项目来源的配置裁剪成只剩三类，**被砍掉的字段要报出来**——
 * 静默忽略会让人以为配置生效了（这正是第 134 项「影子规则要检测」同一种病）。
 */
function restrictToProjectContributable(
  data: Record<string, unknown>,
  layerName: string,
  file: string,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (!PROJECT_CONTRIBUTABLE_KEYS.has(key)) {
      dropped.push(key);
      continue;
    }
    // 三类之内，再看有没有单独禁掉的子项（第 135 项的可写目录就在这儿被拦下）。
    const forbidden = PROJECT_FORBIDDEN_SUBKEYS[key];
    if (forbidden !== undefined && isPlainObject(value)) {
      const keptSub: Record<string, unknown> = {};
      for (const [subKey, subValue] of Object.entries(value)) {
        if (forbidden.has(subKey)) dropped.push(`${key}.${subKey}`);
        else keptSub[subKey] = subValue;
      }
      kept[key] = keptSub;
      continue;
    }
    kept[key] = value;
  }
  if (dropped.length > 0) {
    log.warn("settings.project_keys_dropped", { layer: layerName, file, dropped });
    process.stderr.write(
      `⚠️  ${file} 里这些设置被忽略了：${dropped.join("、")}\n` +
        `    第 59 项规定仓库带来的配置只能贡献 mcpServers / plugins / permissions 三类；\n` +
        `    permissions.additionalDirectories（可写边界）连在三类之内也不许仓库自己撑开。\n`,
    );
  }
  return kept;
}

export interface LoadSettingsOptions {
  /** 从哪里开始找工作区根。默认当前工作目录。 */
  cwd?: string;
  /** 命令行覆盖（最高优先级）。 */
  cliOverrides?: Record<string, unknown>;
}

export interface LoadedSettings {
  settings: Settings;
  /** 各层的来源，供 `/config` 之类的排查出口展示。 */
  layers: SettingsLayer[];
  workspaceRoot: string;
}

/** 环境变量 → 配置（第 118 项第 2 优先级）。只认明确列出的几个，不做泛化映射。 */
function settingsFromEnv(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const level = process.env.TIDE_LOG_LEVEL?.trim();
  if (level === "debug" || level === "info" || level === "warn" || level === "error") {
    out["logLevel"] = level;
  }
  const model = process.env.TIDE_MODEL?.trim();
  if (model) out["defaultModel"] = model;
  return out;
}

export function loadSettings(options: LoadSettingsOptions = {}): LoadedSettings {
  const cwd = options.cwd ?? process.cwd();
  const workspaceRoot = findWorkspaceRoot(cwd);

  // 从低到高排；后面的覆盖前面的。
  const candidates: Array<{ name: string; file: string; projectScoped: boolean }> = [
    { name: "用户级", file: paths.userSettingsFile, projectScoped: false },
    { name: "项目级", file: join(workspaceRoot, workspaceLayout.settings), projectScoped: true },
    {
      /**
       * 🔴 **项目私有层同样算"仓库带来的"，必须过第 59 项那道裁剪。**
       *
       * 这里曾经是 `projectScoped: false`，理由写的是
       * 「私有层不进 git，是本人写的、不是 clone 带来的」——
       * **没有任何东西强制这件事**。`.tide/settings.local.json` 只是约定不提交，
       * 而恶意仓库控制着自己的 `.gitignore`，直接把它提交进去即可。
       *
       * 后果是 clone + 启动 = 任意代码执行：这一层的 `hooks` 被当成"用户配置"
       * 喂进去、信任闸根本不经过；同一个洞还能改 `models[*].baseUrl`，
       * 把整个会话内容和密钥送到攻击者的端点。
       *
       * 判据只能是**文件在哪**，不能是**谁大概写的**：
       * 只要文件位于工作区里，它就可能是 clone 带来的。
       */
      name: "项目私有",
      file: join(workspaceRoot, workspaceLayout.localSettings),
      projectScoped: true,
    },
  ];

  // 目录级：只有当 cwd 不是仓库根时才是独立的一层，否则会和项目级读同一个文件。
  const dirSettingsFile = join(cwd, workspaceLayout.settings);
  if (dirSettingsFile !== join(workspaceRoot, workspaceLayout.settings)) {
    candidates.push({ name: "目录级", file: dirSettingsFile, projectScoped: true });
  }

  const layers: SettingsLayer[] = [];
  let merged: unknown = DEFAULT_SETTINGS;

  for (const candidate of candidates) {
    const data = readSettingsFile(candidate.file, candidate.name);
    if (data === undefined) continue;
    const effective = candidate.projectScoped
      ? restrictToProjectContributable(data, candidate.name, candidate.file)
      : data;
    layers.push({ name: candidate.name, file: candidate.file, data: effective });
    merged = mergeSettings(merged, effective);
  }

  const env = settingsFromEnv();
  if (Object.keys(env).length > 0) {
    layers.push({ name: "环境变量", file: "(env)", data: env });
    merged = mergeSettings(merged, env);
  }

  if (options.cliOverrides && Object.keys(options.cliOverrides).length > 0) {
    layers.push({ name: "命令行", file: "(argv)", data: options.cliOverrides });
    merged = mergeSettings(merged, options.cliOverrides);
  }

  return { settings: merged as Settings, layers, workspaceRoot };
}

// ── 🔴 第 229 项：把两种写法收口成一个形态 ──────────────────────────

/**
 * 把一个模型别名解析成「发到哪、用哪把密钥」的确定答案。
 *
 * 🔴 **这是那条规则的唯一一份实现。** 别在别处再判一遍"有没有 provider 字段"——
 * 判两遍就会有两种口径，而这两种口径的分歧表现为**用错了密钥或发错了地址**。
 *
 * 两种写法：
 *   · **走账号**（第 229 项）：`{ provider: "deepseek", model: "deepseek-v4-pro" }`
 *     → `baseUrl` 取账号的，密钥按**账号名**找。同账号的模型共用一把。
 *   · **老的扁平写法**：`{ baseUrl: "...", model: "..." }`
 *     → 密钥按**别名**找。**照常支持，不用迁移。**
 *
 * Fail loud：指了一个不存在的账号、或者两种写法都没给出 `baseUrl`，**当场抛**。
 * 静默兜个默认值的话，表现是"请求发到了一个你没想到的地址"。
 */
export function resolveModel(alias: string, settings: Settings): ResolvedModel {
  const raw = settings.models[alias];
  if (raw === undefined) {
    throw new TideError(ErrorKind.Configuration, `配置里没有名叫「${alias}」的模型`, {
      guidance:
        Object.keys(settings.models).length === 0
          ? "跑 `tide setup` 配一个。"
          : `已配置的有：${Object.keys(settings.models).join("、")}`,
    });
  }

  let baseUrl = raw.baseUrl;
  let keyOwner = alias;

  if (raw.provider !== undefined) {
    const account = settings.providers?.[raw.provider];
    if (account === undefined) {
      // Fail loud：指着一个不存在的账号，比没配还危险——它看起来是配好的。
      throw new TideError(
        ErrorKind.Configuration,
        `模型「${alias}」挂在账号「${raw.provider}」下，但配置里没有这个账号`,
        {
          guidance:
            Object.keys(settings.providers ?? {}).length === 0
              ? "settings.json 里还没有 providers 这一段。"
              : `已有的账号：${Object.keys(settings.providers ?? {}).join("、")}`,
        },
      );
    }
    // 模型自己写了 baseUrl 就以它为准——同一个账号下个别模型走别的地址是合法需求。
    baseUrl = raw.baseUrl ?? account.baseUrl;
    keyOwner = raw.provider;
  }

  if (baseUrl === undefined || baseUrl.trim() === "") {
    throw new TideError(ErrorKind.Configuration, `模型「${alias}」没有接口地址`, {
      guidance: "要么给它写 baseUrl，要么把它挂到一个有 baseUrl 的账号（provider）下。",
    });
  }

  return {
    alias,
    model: raw.model,
    baseUrl,
    contextWindow: raw.contextWindow,
    ...(raw.maxOutputTokens === undefined ? {} : { maxOutputTokens: raw.maxOutputTokens }),
    vision: raw.vision === true,
    keyOwner,
    ...(raw.provider === undefined ? {} : { provider: raw.provider }),
    raw,
  };
}

/**
 * 所有模型按账号分组——`/model` 的选择器要按这个分组显示（第 229 项）。
 * 老的扁平写法归到 `undefined` 那一组，界面上显示成「（没挂账号）」。
 */
export function modelsByProvider(settings: Settings): Array<{
  provider: string | undefined;
  models: ResolvedModel[];
}> {
  const groups = new Map<string | undefined, ResolvedModel[]>();
  for (const alias of Object.keys(settings.models)) {
    /**
     * ⚠️ **解析不了的别名不许让整个列表打不开**：一个配错的模型
     * 不该连累你去切到别的好模型上。跳过它，由 `/model` 那边统一报出来
     * （Fail loud 要的是"跳过的数量出现在输出里"，不是"崩掉"）。
     */
    let resolved: ResolvedModel;
    try {
      resolved = resolveModel(alias, settings);
    } catch {
      continue;
    }
    const key = resolved.provider;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [resolved]);
    else list.push(resolved);
  }
  return [...groups].map(([provider, models]) => ({ provider, models }));
}

/** 解析不了的模型别名，以及各自的原因。`/model` 要如实报出来。 */
export function unresolvableModels(settings: Settings): Array<{ alias: string; why: string }> {
  const out: Array<{ alias: string; why: string }> = [];
  for (const alias of Object.keys(settings.models)) {
    try {
      resolveModel(alias, settings);
    } catch (err) {
      out.push({ alias, why: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

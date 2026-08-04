/**
 * MCP 服务器配置 —— 第 101 项 + 第 102 项
 *
 * ## 三级作用域（第 101 项）
 *
 *   用户级   `<数据根>/mcp.json`
 *   项目级   `<仓库根>/.mcp.json`      ← MCP 标准格式，生态里通行
 *   目录级   `<当前目录>/.mcp.json`
 *
 * 🔴 **同名服务器整体替换，不合并字段**。
 * 合并字段听起来更"聪明"，实际是灾难：项目级只想换个 `url`，结果继承了用户级的
 * `env` 里那份旧密钥，排查时你会盯着项目配置文件看半天——那里根本没写 env。
 *
 * ## 为什么砍到三级三种（第 101 项原文）
 *
 * 完整做法有七种传输、五级作用域，但 `sse-ide`／`ws-ide`／`sdk` 是给编辑器集成
 * 和 SDK 用的（**B.7 已砍编辑器接入**），`enterprise` 级是企业管控（**B.1 已砍**），
 * `dynamic` 是 SDK 运行时注入。砍完正好落在三种传输、三级作用域上。
 *
 * ## `${变量}` 展开（第 102 项）
 *
 * 支持 `${VAR}` 和 `${VAR:-默认值}`。**这条必须有**——否则密钥只能明文写进
 * 一个可提交的配置文件里（`.mcp.json` 就在仓库根上）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../log/logger.ts";
import { paths, workspaceLayout } from "../paths.ts";

/** 第 101 项：三种传输。 */
export const McpTransport = {
  /** 拉起本地进程走标准输入输出。 */
  Stdio: "stdio",
  Http: "http",
  Sse: "sse",
} as const;
export type McpTransport = (typeof McpTransport)[keyof typeof McpTransport];

export const McpScope = {
  User: "user",
  Project: "project",
  Directory: "directory",
} as const;
export type McpScope = (typeof McpScope)[keyof typeof McpScope];

export interface McpServerConfig {
  name: string;
  transport: McpTransport;
  scope: McpScope;
  /** 这份配置从哪个文件来的。`/mcp` 和报错要用。 */
  source: string;

  // ── stdio ──
  command?: string;
  args?: string[];
  env?: Record<string, string>;

  // ── http / sse ──
  url?: string;
  headers?: Record<string, string>;

  /** 第 102 项：单工具调用超时可**逐工具覆盖**（毫秒）。 */
  toolTimeouts?: Record<string, number>;
  /**
   * 第 103 项那个豁免标记：这个服务器的工具**不延迟加载**，开场就给全套说明书。
   * 留给那些几乎每次都要用的工具。
   */
  alwaysLoad?: boolean;
  /** 关掉但保留配置。 */
  disabled?: boolean;
}

/**
 * 展开 `${VAR}` 与 `${VAR:-默认值}`（第 102 项）。
 *
 * 取不到又没默认值的，**原样留着**并记一笔——不换成空字符串。
 * 换成空的话，一个拼错的变量名会让服务器拿着空 token 去连，
 * 报出来的错是"认证失败"，而真正的原因是配置里写错了一个字。
 */
export function expandVars(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (whole, name: string, fallback?: string) => {
      const actual = env[name];
      if (actual !== undefined && actual !== "") return actual;
      if (fallback !== undefined) return fallback;
      missing.push(name);
      return whole;
    },
  );
  return { text, missing };
}

function expandDeep(
  value: unknown,
  env: NodeJS.ProcessEnv,
  missing: string[],
): unknown {
  if (typeof value === "string") {
    const out = expandVars(value, env);
    missing.push(...out.missing);
    return out.text;
  }
  if (Array.isArray(value)) return value.map((v) => expandDeep(v, env, missing));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandDeep(v, env, missing);
    return out;
  }
  return value;
}

export interface McpLoadProblem {
  file: string;
  message: string;
}

export interface McpLoadResult {
  servers: McpServerConfig[];
  /** 🔴 加载问题。必须报出来——配错了的表现是"这个服务器就是不出现"。 */
  problems: McpLoadProblem[];
}

function parseOne(
  name: string,
  raw: unknown,
  scope: McpScope,
  source: string,
  problems: McpLoadProblem[],
): McpServerConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    problems.push({ file: source, message: `服务器 ${name}：配置要写成一个对象` });
    return undefined;
  }
  const obj = raw as Record<string, unknown>;

  const str = (key: string): string | undefined =>
    typeof obj[key] === "string" && (obj[key] as string).trim() !== ""
      ? (obj[key] as string)
      : undefined;

  const url = str("url");
  const command = str("command");
  // 传输没写就按有没有 url 猜——`.mcp.json` 标准格式里很多服务器不写 type。
  const declared = str("type") ?? str("transport");
  let transport: McpTransport;
  if (declared === "http" || declared === "sse" || declared === "stdio") {
    transport = declared;
  } else if (url !== undefined) {
    transport = McpTransport.Http;
  } else {
    transport = McpTransport.Stdio;
  }

  if (transport === McpTransport.Stdio && command === undefined) {
    problems.push({ file: source, message: `服务器 ${name}：stdio 传输要写 command` });
    return undefined;
  }
  if (transport !== McpTransport.Stdio && url === undefined) {
    problems.push({ file: source, message: `服务器 ${name}：${transport} 传输要写 url` });
    return undefined;
  }

  const config: McpServerConfig = { name, transport, scope, source };
  if (command !== undefined) config.command = command;
  if (url !== undefined) config.url = url;
  if (Array.isArray(obj["args"])) {
    config.args = obj["args"].filter((a): a is string => typeof a === "string");
  }
  for (const key of ["env", "headers"] as const) {
    const value = obj[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      if (key === "env") config.env = out;
      else config.headers = out;
    }
  }
  const timeouts = obj["toolTimeouts"] ?? obj["tool_timeouts"];
  if (typeof timeouts === "object" && timeouts !== null && !Array.isArray(timeouts)) {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(timeouts as Record<string, unknown>)) {
      // 外部配置里这个值是按秒写的（`tool_timeouts = { slow_op = 120 }`），统一收成毫秒。
      if (typeof v === "number" && v > 0) out[k] = v * 1000;
    }
    config.toolTimeouts = out;
  }
  if (obj["alwaysLoad"] === true || obj["always_load"] === true) config.alwaysLoad = true;
  if (obj["disabled"] === true) config.disabled = true;

  return config;
}

/** 读一个配置文件里的 `mcpServers` 段。 */
function readFile(
  file: string,
  scope: McpScope,
  result: McpLoadResult,
  env: NodeJS.ProcessEnv,
): McpServerConfig[] {
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    result.problems.push({
      file,
      message: `JSON 读不了：${err instanceof Error ? err.message : String(err)}`,
    });
    return [];
  }

  const missing: string[] = [];
  const expanded = expandDeep(parsed, env, missing) as Record<string, unknown>;
  if (missing.length > 0) {
    // Fail loud：取不到的变量原样留着，但必须说出来。
    result.problems.push({
      file,
      message: `这些环境变量没取到值，占位符原样留着了：${[...new Set(missing)].join("、")}`,
    });
  }

  const section = expanded["mcpServers"];
  if (section === undefined) return [];
  if (typeof section !== "object" || section === null || Array.isArray(section)) {
    result.problems.push({ file, message: "`mcpServers` 要写成一个对象（服务器名 → 配置）" });
    return [];
  }

  const out: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(section as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      // 服务器名会拼进工具名（`服务器名__工具名`），带奇怪字符会让工具名不合法。
      result.problems.push({
        file,
        message: `服务器名「${name}」不合法：只能用字母数字下划线短横（它要拼进工具名里）`,
      });
      continue;
    }
    const config = parseOne(name, raw, scope, file, result.problems);
    if (config !== undefined) out.push(config);
  }
  return out;
}

export interface LoadMcpOptions {
  workspaceRoot: string;
  currentDir: string;
  includeUser?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * 第 88 项：插件带来的 `.mcp.json`。
   *
   * 作用域按插件自己的来——用户级插件的算 `user`（自动信任），
   * 项目级插件的算 `project`（要过第 59 项那道信任闸）。
   */
  extraFiles?: ReadonlyArray<{ file: string; scope: McpScope }>;
}

/**
 * 按第 101 项那三级作用域读配置。
 *
 * 🔴 **同名整体替换**：后读到的整个替换掉先读到的，不合并任何字段。
 * 顺序：用户级 → 项目级 → 目录级，所以目录级优先级最高。
 */
export function loadMcpConfig(options: LoadMcpOptions): McpLoadResult {
  const result: McpLoadResult = { servers: [], problems: [] };
  const env = options.env ?? process.env;
  const byName = new Map<string, McpServerConfig>();

  const layers: Array<[string, McpScope]> = [];
  if (options.includeUser !== false) {
    layers.push([join(paths.dataRoot, "mcp.json"), McpScope.User]);
  }
  layers.push([join(options.workspaceRoot, workspaceLayout.mcpServers), McpScope.Project]);
  // 目录级：当前目录和仓库根是同一个时别读两遍。
  if (options.currentDir !== options.workspaceRoot) {
    layers.push([join(options.currentDir, workspaceLayout.mcpServers), McpScope.Directory]);
  }
  // 第 88 项：插件带的放最后——同名时插件的胜出，和别处"越后越胜出"一致。
  for (const extra of options.extraFiles ?? []) layers.push([extra.file, extra.scope]);

  for (const [file, scope] of layers) {
    for (const config of readFile(file, scope, result, env)) {
      const previous = byName.get(config.name);
      if (previous !== undefined) {
        log.info("mcp.server_overridden", {
          name: config.name,
          from: previous.scope,
          to: config.scope,
        });
      }
      // 🔴 整体替换，不是 { ...previous, ...config }。
      byName.set(config.name, config);
    }
  }

  result.servers = [...byName.values()];
  return result;
}

/** 配置里明确禁用的不算数。 */
export function enabledServers(servers: readonly McpServerConfig[]): McpServerConfig[] {
  return servers.filter((s) => s.disabled !== true);
}

/** 工具名的拼法（第 170 项 matcher 已经认这个格式）。 */
export function mcpToolName(serverName: string, toolName: string): string {
  return `${serverName}__${toolName}`;
}

/** 从拼好的名字拆回来。拆不出返回 undefined。 */
export function splitMcpToolName(full: string): { server: string; tool: string } | undefined {
  const index = full.indexOf("__");
  if (index <= 0 || index + 2 >= full.length) return undefined;
  return { server: full.slice(0, index), tool: full.slice(index + 2) };
}

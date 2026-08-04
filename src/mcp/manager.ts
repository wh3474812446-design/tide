/**
 * MCP 服务器的连接与生命周期 —— 第 58 / 102 / 104 / 185 项
 *
 * ## 分工（第 185 项）
 *
 * **官方 SDK 管协议**：JSON-RPC 编解码、`initialize` 握手、三种传输、版本协商、SSE 重连。
 * **这里管治理**：启动超时、stderr 落盘、挂了重启并留痕、结果截断与溢写、逐工具超时。
 *
 * ## 🔴 第 104 项：挂了自动拉起，而且**要留痕**
 *
 * 决策原文的理由：外部工具进程挂了不自动拉，表现是
 * **"某个能力突然消失且没有任何提示"**，排查起来很费时间。
 * 重启要在滚动区留一行——和第 9 项「自动恢复也要留一行痕迹」同一条 Fail loud 纪律。
 */

import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";
import { McpTransport, type McpServerConfig } from "./config.ts";
import { planLaunch } from "./launch.ts";

/** 第 102 项：启动超时 30 秒。 */
export const STARTUP_TIMEOUT_MS = 30_000;

/** 第 102 项：单工具调用超时默认很大（6000 秒），可逐工具覆盖。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 6_000_000;

/** 第 102 项：结果超 20KB 截断，全文溢写到会话目录。 */
export const RESULT_LIMIT_BYTES = 20 * 1024;

/** 第 104 项：最多自动重启几次。无限重启会把一个坏服务器变成 CPU 火炉。 */
const MAX_RESTARTS = 3;

export const ServerState = {
  Idle: "idle",
  Connecting: "connecting",
  Ready: "ready",
  Failed: "failed",
} as const;
export type ServerState = (typeof ServerState)[keyof typeof ServerState];

export interface McpToolInfo {
  /** 服务器上的原名。 */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ManagedServer {
  config: McpServerConfig;
  state: ServerState;
  client?: Client;
  tools: McpToolInfo[];
  /** 🔴 失败原因。要能报给用户，不能只进日志。 */
  error?: string;
  restarts: number;
}

export interface McpManagerDeps {
  /** 会话目录——超大结果溢写到这底下的 `mcp/`（第 102 项）。 */
  sessionDir: string;
  /** 🔴 第 104 项：重启要在滚动区留一行。 */
  notice(text: string): void;
}

/**
 * 🔴 **SDK 按需加载，不在模块顶层 import**。
 *
 * 实测：`@modelcontextprotocol/sdk` 那几个入口 import 一遍要 **2.2 秒**。
 * 放在顶层的话，**没配任何 MCP 服务器的用户每次启动都白等这 2 秒**
 * ——冒烟测试当场就抓到了（它的时限是 3 秒，直接超时）。
 *
 * 放这儿的代价只有一次动态 import 的语法开销，而收益是
 * "不用 MCP 就完全不为它付启动时间"。连接本来就是异步、不 await 的，
 * 这 2 秒落在后台，用户无感。
 */
async function loadSdk(): Promise<{
  Client: typeof import("@modelcontextprotocol/sdk/client/index.js").Client;
  StdioClientTransport: typeof import("@modelcontextprotocol/sdk/client/stdio.js").StdioClientTransport;
  SSEClientTransport: typeof import("@modelcontextprotocol/sdk/client/sse.js").SSEClientTransport;
  StreamableHTTPClientTransport: typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js").StreamableHTTPClientTransport;
  getDefaultEnvironment: typeof import("@modelcontextprotocol/sdk/client/stdio.js").getDefaultEnvironment;
}> {
  const [client, stdio, sse, http] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/client/sse.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]);
  return {
    Client: client.Client,
    StdioClientTransport: stdio.StdioClientTransport,
    SSEClientTransport: sse.SSEClientTransport,
    StreamableHTTPClientTransport: http.StreamableHTTPClientTransport,
    getDefaultEnvironment: stdio.getDefaultEnvironment,
  };
}

type Sdk = Awaited<ReturnType<typeof loadSdk>>;

/** 建一条传输。SDK 负责协议，我们只负责把配置翻译成它要的参数。 */
function buildTransport(
  config: McpServerConfig,
  sdk: Sdk,
): {
  transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;
  stderrPath?: string;
} {
  const { StdioClientTransport, SSEClientTransport, StreamableHTTPClientTransport, getDefaultEnvironment } = sdk;
  if (config.transport === McpTransport.Stdio) {
    // 🔴 第 102 项那条老坑的正解：Windows 上先把裸 `npx` 解析成 `.cmd` 真身。
    const plan = planLaunch(config.command as string, config.args ?? []);
    const stderrPath = join(paths.mcpLogsDir, `${config.name}.stderr.log`);
    mkdirSync(dirname(stderrPath), { recursive: true });

    /**
     * 🔴 **不把整份 `process.env` 交给 MCP 服务器**（2026-07-31 安全审出来的）。
     *
     * MCP 服务器是**第三方进程**，口径要和第 59 项对钩子／技能的一样：
     * 「它藏个钩子，你一启动就在你机器上执行了」。原来这里写的是
     * `{ ...process.env, ...config.env }`——**恰好把 SDK 自带的过滤白名单覆盖掉了**
     * （`getDefaultEnvironment()` 只放 PATH／HOME／APPDATA 这十来个）。
     * 于是环境里的 `GITHUB_TOKEN`／`AWS_SECRET_ACCESS_KEY`／公司内网变量
     * 全都随手交给了每一个接进来的服务器。
     *
     * 原注释「子进程要继承 PATH 之类，不然什么都跑不起来」是对的，
     * **但 SDK 的白名单里本来就有 PATH**——它解决的正是这个需求。
     * 服务器真需要别的变量，走 `config.env` **显式**声明，
     * 那也正是配置里有这个字段的原因。
     *
     * 失败方向：少一个变量 → 那个服务器起不来、`/mcp` 上看得见；
     * 而反过来是**每个第三方进程都拿到你全部的密钥**。和第 217 项同一个权衡。
     */
    const transport = new StdioClientTransport({
      command: plan.command,
      args: plan.args,
      env: { ...getDefaultEnvironment(), ...(config.env ?? {}) },
      // 第 102 项：stderr 落盘。"pipe" 才拿得到流。
      stderr: "pipe",
    });
    return { transport, stderrPath };
  }

  const url = new URL(config.url as string);
  const headers = config.headers ?? {};
  if (config.transport === McpTransport.Sse) {
    return {
      transport: new SSEClientTransport(url, { requestInit: { headers } }),
    };
  }
  return {
    transport: new StreamableHTTPClientTransport(url, { requestInit: { headers } }),
  };
}

export class McpManager {
  private readonly deps: McpManagerDeps;
  private readonly servers = new Map<string, ManagedServer>();

  constructor(deps: McpManagerDeps) {
    this.deps = deps;
  }

  list(): ManagedServer[] {
    return [...this.servers.values()];
  }

  get(name: string): ManagedServer | undefined {
    return this.servers.get(name);
  }

  /** 已经连上的服务器的全部工具，名字已拼成 `服务器名__工具名`。 */
  readyTools(): Array<{ server: ManagedServer; tool: McpToolInfo }> {
    const out: Array<{ server: ManagedServer; tool: McpToolInfo }> = [];
    for (const server of this.servers.values()) {
      if (server.state !== ServerState.Ready) continue;
      for (const tool of server.tools) out.push({ server, tool });
    }
    return out;
  }

  /**
   * 连一批服务器。
   *
   * **并行连**——一个慢服务器不该把别的都拖住。
   * 连不上的**不抛**：记进 `error` 让 `/mcp` 显示。一个 MCP 服务器坏了
   * 不该让整个 Tide 起不来。
   */
  async connectAll(configs: readonly McpServerConfig[]): Promise<void> {
    await Promise.all(configs.map((config) => this.connectOne(config)));
  }

  private async connectOne(config: McpServerConfig): Promise<void> {
    const existing = this.servers.get(config.name);
    const server: ManagedServer = existing ?? {
      config,
      state: ServerState.Idle,
      tools: [],
      restarts: 0,
    };
    server.config = config;
    server.state = ServerState.Connecting;
    delete server.error;
    this.servers.set(config.name, server);

    try {
      const sdk = await loadSdk();
      const { transport, stderrPath } = buildTransport(config, sdk);
      const client = new sdk.Client(
        { name: "tide", version: "2.0.0" },
        // 第 58 项：三类能力全支持，所以三个都声明。
        { capabilities: {} },
      );

      // 第 104 项：进程挂了自动拉起。挂在 transport 上而不是轮询——
      // 进程一没就知道，不用等下一次调用失败才发现。
      transport.onclose = (): void => {
        void this.handleClose(config.name);
      };
      transport.onerror = (error: Error): void => {
        log.warn("mcp.transport_error", { server: config.name, error: error.message });
      };

      // 第 102 项：启动超时 30 秒。SDK 的 connect 不带超时，自己套一层。
      await withTimeout(
        client.connect(transport),
        STARTUP_TIMEOUT_MS,
        `MCP 服务器 ${config.name} 启动超过 ${STARTUP_TIMEOUT_MS / 1000} 秒`,
      );

      // stderr 落盘（第 102 项）。connect 之后 stderr 流才在。
      if (stderrPath !== undefined && "stderr" in transport && transport.stderr !== null) {
        const sink = createWriteStream(stderrPath, { flags: "a" });
        transport.stderr.pipe(sink);
      }

      const listed = await client.listTools();
      server.client = client;
      server.tools = listed.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
      }));
      server.state = ServerState.Ready;
      log.info("mcp.connected", { server: config.name, tools: server.tools.length });
    } catch (err) {
      server.state = ServerState.Failed;
      server.error = err instanceof Error ? err.message : String(err);
      server.tools = [];
      // Fail loud：连不上要说出来。静默的话表现就是"这个服务器的工具凭空消失了"。
      log.warn("mcp.connect_failed", { server: config.name, error: server.error });
      this.deps.notice(`⚠️ MCP 服务器 ${config.name} 连不上：${server.error}`);
    }
  }

  /** 第 104 项：挂了自动拉起 + 留痕。 */
  private async handleClose(name: string): Promise<void> {
    const server = this.servers.get(name);
    if (server === undefined || server.state === ServerState.Idle) return;
    // 已经是 Failed 说明是连接阶段就没成，别在这儿再重启一遍。
    if (server.state === ServerState.Failed) return;

    server.state = ServerState.Failed;
    server.tools = [];
    delete server.client;

    if (server.restarts >= MAX_RESTARTS) {
      const text = `⚠️ MCP 服务器 ${name} 又挂了，已经重启过 ${MAX_RESTARTS} 次，不再自动拉起。`;
      log.warn("mcp.restart_exhausted", { server: name });
      this.deps.notice(text);
      return;
    }

    server.restarts += 1;
    // 🔴 留痕：与第 9 项「自动恢复也要留一行痕迹」同一条纪律。
    this.deps.notice(`MCP 服务器 ${name} 挂了，正在第 ${server.restarts} 次自动拉起…`);
    log.info("mcp.restarting", { server: name, attempt: server.restarts });
    await this.connectOne(server.config);
    // 重新从表里读——`connectOne` 改的是同一个对象，但 TS 的控制流分析看不出来。
    if (this.servers.get(name)?.state === ServerState.Ready) {
      this.deps.notice(`MCP 服务器 ${name} 已恢复。`);
    }
  }

  /**
   * 调一个 MCP 工具。
   *
   * 治理三条（第 102 项）：逐工具超时、结果 20KB 截断、全文溢写会话目录。
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; spilloverPath?: string }> {
    const server = this.servers.get(serverName);
    if (server === undefined) throw new Error(`没有叫 ${serverName} 的 MCP 服务器`);
    if (server.state !== ServerState.Ready || server.client === undefined) {
      throw new Error(
        `MCP 服务器 ${serverName} 现在不可用（${server.state}）${server.error === undefined ? "" : `：${server.error}`}`,
      );
    }

    const timeout = server.config.toolTimeouts?.[toolName] ?? DEFAULT_TOOL_TIMEOUT_MS;
    const result = await withTimeout(
      server.client.callTool({ name: toolName, arguments: args }),
      timeout,
      `MCP 工具 ${serverName}__${toolName} 超时（${Math.round(timeout / 1000)} 秒）`,
    );

    const text = renderToolResult(result);
    return this.clip(text, `${serverName}__${toolName}`);
  }

  /** 第 102 项：超 20KB 截断，全文溢写到会话目录的 `mcp/` 下。 */
  private clip(text: string, label: string): { text: string; spilloverPath?: string } {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes <= RESULT_LIMIT_BYTES) return { text };

    const dir = join(this.deps.sessionDir, "mcp");
    mkdirSync(dir, { recursive: true });
    const spilloverPath = join(dir, `${label}-${Date.now()}.txt`);
    try {
      writeFileSync(spilloverPath, text, "utf8");
    } catch (err) {
      log.warn("mcp.spill_failed", { label, error: String(err) });
      return { text: `${text.slice(0, RESULT_LIMIT_BYTES)}\n…（结果太长被截断，全文也没能存下来）` };
    }

    log.info("mcp.result_spilled", { label, bytes, path: spilloverPath });
    return {
      // 截断这件事要写在结果里让模型看见，并告诉它全文在哪——它可以自己去读。
      text:
        `${text.slice(0, RESULT_LIMIT_BYTES)}\n\n` +
        `…（结果共 ${bytes} 字节，超过 ${RESULT_LIMIT_BYTES} 的上限被截断。` +
        `全文在 ${spilloverPath}，需要的话用读文件工具去看。）`,
      spilloverPath,
    };
  }

  /** 第 58 项：资源一类。 */
  async listResources(): Promise<Array<{ server: string; uri: string; name: string }>> {
    const out: Array<{ server: string; uri: string; name: string }> = [];
    for (const server of this.servers.values()) {
      if (server.state !== ServerState.Ready || server.client === undefined) continue;
      try {
        const listed = await server.client.listResources();
        for (const resource of listed.resources) {
          out.push({
            server: server.config.name,
            uri: resource.uri,
            name: resource.name ?? resource.uri,
          });
        }
      } catch {
        // 这个服务器不支持资源——正常，跳过。不是每个服务器都实现三类能力。
        continue;
      }
    }
    return out;
  }

  async readResource(serverName: string, uri: string): Promise<{ text: string }> {
    const server = this.servers.get(serverName);
    if (server?.client === undefined || server.state !== ServerState.Ready) {
      throw new Error(`MCP 服务器 ${serverName} 现在不可用`);
    }
    const result = await server.client.readResource({ uri });
    // 资源内容是"文本或二进制"的联合，要判别一下再取。
    const parts = result.contents.map((c) =>
      "text" in c && typeof c.text === "string"
        ? c.text
        : `（二进制内容，${c.mimeType ?? "未知类型"}）`,
    );
    return this.clip(parts.join("\n\n"), `${serverName}-resource`);
  }

  /** 第 58 项：提示词模板一类。 */
  async listPrompts(): Promise<Array<{ server: string; name: string; description: string }>> {
    const out: Array<{ server: string; name: string; description: string }> = [];
    for (const server of this.servers.values()) {
      if (server.state !== ServerState.Ready || server.client === undefined) continue;
      try {
        const listed = await server.client.listPrompts();
        for (const prompt of listed.prompts) {
          out.push({
            server: server.config.name,
            name: prompt.name,
            description: prompt.description ?? "",
          });
        }
      } catch {
        continue;
      }
    }
    return out;
  }

  async getPrompt(
    serverName: string,
    promptName: string,
    args: Record<string, string>,
  ): Promise<string> {
    const server = this.servers.get(serverName);
    if (server?.client === undefined || server.state !== ServerState.Ready) {
      throw new Error(`MCP 服务器 ${serverName} 现在不可用`);
    }
    const result = await server.client.getPrompt({ name: promptName, arguments: args });
    return result.messages
      .map((m) => ("text" in m.content && typeof m.content.text === "string" ? m.content.text : ""))
      .filter((t) => t !== "")
      .join("\n\n");
  }

  /** 收摊。退出前调，免得留下一堆孤儿进程。 */
  async closeAll(): Promise<void> {
    for (const server of this.servers.values()) {
      // 先标 Idle，免得 onclose 触发自动重启（我们是主动关的）。
      server.state = ServerState.Idle;
      try {
        await server.client?.close();
      } catch {
        // 关不掉也就算了，进程退出时系统会收。
      }
    }
  }
}

/** SDK 的工具结果转成给模型看的文本。 */
function renderToolResult(result: unknown): string {
  if (typeof result !== "object" || result === null) return String(result);
  const obj = result as { content?: unknown; isError?: boolean };
  if (!Array.isArray(obj.content)) return JSON.stringify(result);

  const parts: string[] = [];
  for (const item of obj.content) {
    if (typeof item !== "object" || item === null) continue;
    const block = item as { type?: string; text?: string; mimeType?: string };
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else parts.push(`（${block.type ?? "未知"} 内容，${block.mimeType ?? "无类型"}）`);
  }
  const text = parts.join("\n");
  return obj.isError === true ? `工具报错：${text}` : text;
}

/** 给一个 promise 套超时。SDK 的调用不带超时，治理参数要靠这个落地。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

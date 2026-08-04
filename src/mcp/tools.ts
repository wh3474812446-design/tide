/**
 * 把 MCP 的三类能力变成工具 —— 第 58 项 + 第 103 项
 *
 * ## 三类能力怎么落地（第 58 项）
 *
 *   函数（tools）      → 注册成工具，名字 `服务器名__工具名`
 *   数据资源（resources）→ 两个内置工具：列资源、读资源
 *   提示词模板（prompts）→ 每项变成一条斜杠命令（在 `prompt-commands.ts`）
 *
 * 名字拼成 `服务器名__工具名` 不是随手定的：第 170 项已经定了
 * **「经 MCP 来的工具以 `服务器名__工具名` 参与钩子 matcher 匹配」**，
 * 两边必须是同一个拼法，否则用户写的钩子 matcher 匹配不上。
 *
 * ## 🔴 第 103 项：延迟加载走"先报名字、按需取说明书"这条路
 *
 * MCP 工具**默认全部延迟**：开场只在上下文里报名字，模型用一个检索工具
 * 按名字或关键词取回说明书，**取回后直呼工具本名**。
 *
 * 决策原文说清了为什么不走另一条路——二段式转发：
 * **「转发层是永久成本，每次调用都多一跳、多一层参数包装，
 * 而延迟加载本来就是为了省上下文，不该拿运行时开销去换。」**
 *
 * 所以这里的做法是：所有 MCP 工具**都注册进注册表**（这样能直呼本名），
 * 但**说明书暂时是一句占位**；模型调过检索工具之后，`revealed` 里就有它了，
 * 下次渲染工具清单时给出完整说明书。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import type { ToolDefinition } from "../tools/define.ts";
import { mcpToolName, splitMcpToolName } from "./config.ts";
import type { McpManager } from "./manager.ts";

/** 延迟状态下给模型看的占位说明书。 */
function lazyDescription(server: string, tool: string, summary: string): string {
  const head = summary.trim() === "" ? "" : `${summary.split("\n")[0]?.slice(0, 80) ?? ""}\n`;
  return (
    `${head}（来自 MCP 服务器「${server}」。参数说明还没加载——` +
    `先用 ${MCP_SEARCH_TOOL_NAME} 取回 ${mcpToolName(server, tool)} 的说明书，再直接调它。）`
  );
}

export const MCP_SEARCH_TOOL_NAME = "mcp_lookup";

/**
 * 记着哪些 MCP 工具的说明书已经取回来了（第 103 项）。
 *
 * 放在一个对象里而不是模块级变量：一个进程里可能有多个会话（测试就是）。
 */
export class McpRevealState {
  private readonly revealed = new Set<string>();

  reveal(fullName: string): void {
    this.revealed.add(fullName);
  }

  isRevealed(fullName: string): boolean {
    return this.revealed.has(fullName);
  }
}

export interface McpToolsDeps {
  manager: McpManager;
  reveal: McpRevealState;
}

/**
 * 为一个 MCP 工具造工具定义。
 *
 * 🔴 参数 schema **不做延迟**——只延迟描述文字。
 * 理由：schema 是模型拼参数的依据，缺了它模型只能瞎猜，
 * 而 schema 通常比描述短得多，省不下多少。第 103 项省的是"说明书"，不是"能不能调"。
 */
export function makeMcpTool(
  serverName: string,
  tool: { name: string; description: string; inputSchema: Record<string, unknown> },
  deps: McpToolsDeps,
  alwaysLoad: boolean,
): ToolDefinition {
  const full = mcpToolName(serverName, tool.name);
  return {
    // 所有 MCP 工具共用 ToolKind.McpTool——种类是给模板引擎按"功能"引用的，
    // 而 MCP 工具没有固定功能。名字才是它的身份。
    kind: ToolKind.McpTool,
    name: full,
    displayName: `${serverName}／${tool.name}`,
    get description(): string {
      // 每次读都重新判断：模型取回说明书之后，下一轮渲染就该给全文。
      return alwaysLoad || deps.reveal.isRevealed(full)
        ? tool.description
        : lazyDescription(serverName, tool.name, tool.description);
    },
    set description(_value: string) {
      // 模板引擎会往回写渲染结果（`renderDescriptions`）。MCP 的描述是服务器给的、
      // 不含模板变量，所以这里**故意忽略**——不忽略的话会把 getter 的动态行为写死。
    },
    parameters: tool.inputSchema,
    // MCP 工具能干什么全看服务器，一律按最保守算（第 128 项）。
    capabilities: { readOnly: false, concurrencySafe: false },

    async execute(args, _ctx: ToolContext) {
      const result = await deps.manager.callTool(serverName, tool.name, args);
      return result.text;
    },
  };
}

/**
 * 第 103 项那个检索工具：按名字或关键词取回 MCP 工具的说明书。
 */
export function makeMcpLookupTool(deps: McpToolsDeps): ToolDefinition {
  return {
    kind: ToolKind.McpLookup,
    name: MCP_SEARCH_TOOL_NAME,
    displayName: "查 MCP 工具说明书",
    description: [
      "取回 MCP 工具的完整说明书。",
      "开场只报了 MCP 工具的名字，参数怎么传没给你——要用哪个先用这个查一下。",
      "查到之后**直接调那个工具本名**，不用再经过我。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "工具名（如 `db__query`）或关键词。留空就列出全部可用的 MCP 工具",
        },
      },
    },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args) {
      const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : "";
      const all = deps.manager.readyTools();
      if (all.length === 0) {
        return "现在没有可用的 MCP 工具（没接服务器，或者服务器都没连上——敲 /mcp 看详情）。";
      }

      const hits = all.filter(({ server, tool }) => {
        if (query === "") return true;
        const full = mcpToolName(server.config.name, tool.name).toLowerCase();
        return full.includes(query) || tool.description.toLowerCase().includes(query);
      });

      if (hits.length === 0) {
        const names = all
          .map(({ server, tool }) => mcpToolName(server.config.name, tool.name))
          .join("、");
        return `没有匹配「${query}」的 MCP 工具。现有这些：${names}`;
      }

      const blocks = hits.map(({ server, tool }) => {
        const full = mcpToolName(server.config.name, tool.name);
        // 🔴 取回来了就标上——下一轮渲染工具清单时给全文说明书。
        deps.reveal.reveal(full);
        return [
          `## ${full}`,
          tool.description || "（这个工具没写说明）",
          `参数：${JSON.stringify(tool.inputSchema)}`,
        ].join("\n");
      });

      return [
        `找到 ${hits.length} 个。**直接用上面的名字调它们**，不用再经过我。`,
        "",
        ...blocks,
      ].join("\n");
    },
  };
}

/** 第 58 项资源那一类：列出来。 */
export function makeListResourcesTool(deps: McpToolsDeps): ToolDefinition {
  return {
    kind: ToolKind.McpResources,
    name: "mcp_list_resources",
    displayName: "列 MCP 资源",
    description: "列出 MCP 服务器提供的数据资源（文档、配置、数据集这类只读的东西）。",
    parameters: { type: "object", properties: {} },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute() {
      const resources = await deps.manager.listResources();
      if (resources.length === 0) return "没有可用的 MCP 资源。";
      return resources.map((r) => `- ${r.server}：${r.uri}（${r.name}）`).join("\n");
    },
  };
}

/** 第 58 项资源那一类：读一个。 */
export function makeReadResourceTool(deps: McpToolsDeps): ToolDefinition {
  return {
    kind: ToolKind.McpReadResource,
    name: "mcp_read_resource",
    displayName: "读 MCP 资源",
    description: "读一个 MCP 资源的内容。先用列资源工具拿到 uri。",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "哪个 MCP 服务器" },
        uri: { type: "string", description: "资源的 uri" },
      },
      required: ["server", "uri"],
    },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args) {
      const server = args["server"];
      const uri = args["uri"];
      if (typeof server !== "string" || typeof uri !== "string") {
        throw new TideError(ErrorKind.InvalidArgument, "读 MCP 资源要给 server 和 uri", {
          guidance: "先用 mcp_list_resources 列一下，那里有现成的 server 和 uri。",
        });
      }
      const result = await deps.manager.readResource(server, uri);
      return result.text;
    },
  };
}

/** 拆名字的小工具，给权限层和钩子用。 */
export { mcpToolName, splitMcpToolName };

/**
 * 把连上的 MCP 服务器的工具注册进工具注册表 —— 第 58 项 + 第 103 项
 *
 * 单独一个文件是因为它的**时机很特别**：其余工具都在启动时一次注册完
 * （`createRegistry` 那个组装点，第 18 项的唯一事实源），
 * 而 MCP 工具要等服务器连上——那可能是启动之后好几秒的事。
 *
 * 🔴 **注册完必须重新渲染一次描述**。第 51 项那条"注册完再渲染"的顺序在这里同样成立：
 * 新工具的描述里可能有 `${{ }}` 变量（虽然 MCP 的描述来自服务器、通常没有），
 * 更要紧的是 `mcp_lookup` 这类我们自己写的工具，它的描述里就有模板变量。
 */

import { log } from "../log/logger.ts";
import type { PromptContextTree } from "../prompt/engine.ts";
import type { Registry } from "../tools/define.ts";
import type { McpManager } from "./manager.ts";
import {
  makeListResourcesTool,
  makeMcpLookupTool,
  makeMcpTool,
  makeReadResourceTool,
  type McpRevealState,
} from "./tools.ts";

export interface RegisterMcpOptions {
  registry: Registry;
  manager: McpManager;
  reveal: McpRevealState;
  promptContext: PromptContextTree;
}

export interface McpRegisterResult {
  /** 真的进了注册表的服务器工具数（不含三个辅助工具）。 */
  added: number;
  /**
   * 🔴 **被跳过的每一条：哪个服务器、哪个工具、为什么。**
   *
   * Fail loud：跳过数**必须出现在输出里**，不许只埋进日志。
   * 只报成功数的话，"服务器有 8 个工具、界面说就绪 5 个" 看起来完全正常，
   * 而少掉的那 3 个要等模型说"没有这个工具"才会被发现。
   *
   * ⚠️ **2026-08-02（第 233 项）从 `string[]` 改成结构化**：
   * 启动时那句提示只要个数就够，但 `/mcp` 要**逐个工具**标出来
   *（它原来报的是"服务器声称有这些"，装失败的照样列在里面，像装上了一样）。
   * 拼好的句子拆不回去，所以在这里就分开存。
   */
  skipped: McpSkip[];
}

/** 一条没能注册上的工具。`server`／`tool` 为空表示那是三个辅助工具之一。 */
export interface McpSkip {
  server?: string;
  tool?: string;
  why: string;
}

/** 拼成给人看的一行（启动提示和 `/mcp` 共用，免得两处各写一遍）。 */
export function describeSkip(s: McpSkip): string {
  const who = s.server === undefined ? "MCP 辅助工具" : `${s.server} 的 ${s.tool}`;
  return `${who}：${s.why}`;
}

/**
 * 注册 MCP 带来的全部工具。返回注册进来几个、跳过了哪些。
 *
 * 一个都没连上时**什么都不注册**——包括那三个辅助工具（检索、列资源、读资源）。
 * 理由：没有 MCP 服务器的时候，工具清单里多三个永远返回"没有"的工具，
 * 是白占前缀字节（第 16 项）也是白给模型添乱。
 */
export function registerMcpTools(options: RegisterMcpOptions): McpRegisterResult {
  const { registry, manager, reveal, promptContext } = options;
  const deps = { manager, reveal };
  const ready = manager.readyTools();
  const skipped: McpSkip[] = [];
  if (ready.length === 0) return { added: 0, skipped };

  let added = 0;
  for (const { server, tool } of ready) {
    try {
      registry.register(makeMcpTool(server.config.name, tool, deps, server.config.alwaysLoad === true));
      added += 1;
    } catch (err) {
      // 撞名（比如服务器起了个和内置工具一样的名字）不该让别的工具也进不来。
      const why = err instanceof Error ? err.message : String(err);
      skipped.push({ server: server.config.name, tool: tool.name, why });
      log.warn("mcp.tool_register_failed", {
        server: server.config.name,
        tool: tool.name,
        error: why,
      });
    }
  }

  // 第 103 项那个检索工具 + 第 58 项资源那两个。
  for (const make of [makeMcpLookupTool, makeListResourcesTool, makeReadResourceTool]) {
    const helper = make(deps);
    /**
     * 🔴 **已经在册就跳过，且不计进 `skipped`。**
     *
     * 这三个是我们自己的、每次都一模一样的辅助工具。这个函数被调第二次时
     * （服务器晚连上、或第 104 项重启后补注册），它们必然全部撞名——
     * 那不是失败，是幂等。把它们记进跳过数的话，第二次调用会**凭空报三条假警报**，
     * 真正被跳掉的那个服务器工具就淹在噪音里了。报警器天天误报就等于没有报警器。
     */
    if (registry.has(helper.name)) continue;
    try {
      registry.register(helper);
    } catch (err) {
      // 辅助工具挂了比服务器工具挂了更要命：`mcp_lookup` 没进来，
      // 延迟加载的那批工具**模型永远取不回说明书**（第 103 项）。
      const why = err instanceof Error ? err.message : String(err);
      skipped.push({ why });
      log.warn("mcp.helper_register_failed", { error: why });
    }
  }

  // 🔴 第 51 项：注册完统一渲染一次。
  registry.renderDescriptions(promptContext);
  log.info("mcp.tools_registered", { added, skipped: skipped.length });
  return { added, skipped };
}

/**
 * `/mcp` —— 第 85 项清单里的那一条
 *
 * 看接了哪些 MCP 服务器、连上没有、有多少工具、配置有没有问题。
 *
 * 🔴 **连不上的必须显眼**。MCP 服务器连不上的表现是
 * "某个能力凭空消失且没有任何提示"（第 104 项原文的说法），
 * 而真正的原因（命令拼错、环境变量没取到、端口不通）躺在日志里没人看。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import { mcpToolName, type McpLoadProblem } from "./config.ts";
import { ServerState, type McpManager } from "./manager.ts";
import type { McpSkip } from "./register.ts";

export interface McpCommandDeps {
  manager: McpManager;
  problems: readonly McpLoadProblem[];
  /**
   * 🔴 **哪些工具没能注册进来**（第 233 项，2026-08-02 拍板）。
   *
   * 不接这根线的话，`/mcp` 报的是**服务器声称有哪些**——
   * 而名字过不了 `^[a-zA-Z0-9_-]{1,64}$` 的会静默失败（只有一句 `log.warn`），
   * 于是 `/mcp` 照样说「3 个工具：a、b、c」，模型却只调得到两个。
   * 现实触发不罕见：非 ASCII 工具名，或 `服务器名__工具名` 拼起来超 64 字符
   *（MCP 的工具名常常很长）。
   *
   * ⚠️ **惰性取**：`/mcp` 这条命令在装配点很早就注册了，
   * 而工具注册发生在 MCP 连上之后（晚得多）。装配时取一次的话永远是空的。
   */
  skipped: () => readonly McpSkip[];
}

const STATE_TEXT: Record<ServerState, string> = {
  idle: "没启动",
  connecting: "连接中",
  ready: "已连上",
  failed: "连不上",
};

export function makeMcpCommand(deps: McpCommandDeps): SlashCommand {
  return {
    name: "mcp",
    summary: "看接了哪些 MCP 服务器",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const servers = deps.manager.list();
      const lines: string[] = [];

      if (servers.length === 0) {
        lines.push(
          "一个 MCP 服务器都没接。",
          "",
          "配在这三个地方之一（后面的覆盖前面的，**同名整体替换不合并字段**）：",
          "  `<数据根>/mcp.json`        所有项目都用",
          "  `<仓库根>/.mcp.json`       这个项目（MCP 标准格式）",
          "  `<当前目录>/.mcp.json`     这个目录",
          "",
          "格式：",
          '  { "mcpServers": { "名字": { "command": "npx", "args": ["-y", "某个包"] } } }',
          "",
          "配置值里可以写 `${环境变量}` 和 `${环境变量:-默认值}`，密钥不用明文进仓库。",
        );
      } else {
        lines.push(`接了 ${servers.length} 个 MCP 服务器：`, "");
        for (const server of servers) {
          const c = server.config;
          const where = c.transport === "stdio" ? (c.command ?? "") : (c.url ?? "");
          const tags = [STATE_TEXT[server.state], c.transport, `${c.scope} 级`];
          if (c.alwaysLoad === true) tags.push("不延迟加载");
          if (c.disabled === true) tags.push("已停用");
          lines.push(`  ${c.name}  [${tags.join("｜")}]`);
          lines.push(`      ${where}`);
          if (server.state === ServerState.Ready) {
            /**
             * 🔴 **报"真装上了几个"，不报"服务器声称有几个"**（第 233 项）。
             * 装失败的单列一行，带上原因——用户看到 `/mcp` 说有这个工具、
             * 模型却说没有，那种排查要绕一大圈。
             */
            const failed = new Map(
              deps
                .skipped()
                .filter((s) => s.server === c.name && s.tool !== undefined)
                .map((s) => [s.tool as string, s.why]),
            );
            const ok = server.tools.filter((t) => !failed.has(t.name));
            lines.push(
              `      ${ok.length} 个工具可用：${
                ok.map((t) => mcpToolName(c.name, t.name)).join("、") || "（没有）"
              }`,
            );
            for (const [tool, why] of failed) {
              lines.push(`      ✗ ${mcpToolName(c.name, tool)} 没装上：${why}`);
            }
          }
          if (server.error !== undefined) {
            lines.push(`      ⚠️ ${server.error}`);
          }
          if (server.restarts > 0) {
            lines.push(`      （自动重启过 ${server.restarts} 次）`);
          }
        }
        lines.push(
          "",
          "MCP 工具默认**延迟加载**：开场只报名字，模型要用哪个会先用 `mcp_lookup` 取说明书，",
          "然后直接调工具本名。想让某个服务器的工具开场就带全说明书，配 `\"alwaysLoad\": true`。",
        );
      }

      if (deps.problems.length > 0) {
        lines.push("", `⚠️ 有 ${deps.problems.length} 处配置问题：`);
        for (const problem of deps.problems) {
          lines.push(`  ${problem.file}`, `      ${problem.message}`);
        }
      }

      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

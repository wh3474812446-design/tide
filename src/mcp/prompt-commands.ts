/**
 * MCP 提示词模板 → 斜杠命令 —— 第 58 项第三类能力
 *
 * 做法是：**`prompts/list` 每一项变成一条斜杠命令
 * `mcp__<server>__<prompt>`，调用即 `getPrompt` 取回内容**。
 *
 * 命令是**模板型**（第 158 项）：取回来的内容当一条用户消息发给模型。
 * 和技能那条路不同——技能是"让模型自己去调工具取正文"（第 107 项定的不透传），
 * 而提示词模板本来就是一段**要发给模型的话**，取回来直接发正是它的用途。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import { splitArgs } from "../commands/template.ts";
import type { McpManager } from "./manager.ts";

/** 命令名的拼法：`mcp__服务器__模板`。 */
export function mcpPromptCommandName(server: string, prompt: string): string {
  return `mcp__${server}__${prompt}`;
}

export function buildMcpPromptCommands(
  manager: McpManager,
  prompts: ReadonlyArray<{ server: string; name: string; description: string }>,
): SlashCommand[] {
  return prompts.map((prompt) => ({
    name: mcpPromptCommandName(prompt.server, prompt.name),
    summary:
      prompt.description.length > 60
        ? `${prompt.description.slice(0, 59)}…`
        : prompt.description || `${prompt.server} 的提示词模板`,
    kind: CommandKind.Template,
    async run(args): Promise<CommandOutcome> {
      // 参数按 `名字=值` 收——MCP 的 getPrompt 要的是命名参数。
      const named: Record<string, string> = {};
      for (const word of splitArgs(args)) {
        const eq = word.indexOf("=");
        if (eq > 0) named[word.slice(0, eq)] = word.slice(eq + 1);
      }
      try {
        const text = await manager.getPrompt(prompt.server, prompt.name, named);
        if (text.trim() === "") {
          return { kind: "error", text: `模板 ${prompt.name} 取回来是空的。` };
        }
        return { kind: "prompt", text };
      } catch (err) {
        // Fail loud：取不回来要说清楚是哪一步失败的，不是静默什么都不做。
        return {
          kind: "error",
          text: `取 ${prompt.server} 的模板 ${prompt.name} 失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  }));
}

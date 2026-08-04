/**
 * `/plugins` —— 第 88 项
 *
 * 看装了哪些插件、各自带了什么、有没有被信任闸挡住。
 *
 * 🔴 **被信任闸挡住的部分要标出来**。一个插件带了钩子却不响，
 * 用户第一反应是"插件坏了"，而真正的原因是这个目录没授信任。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import { pluginCodeAllowed, type Plugin } from "./plugins.ts";

export interface PluginsCommandDeps {
  plugins: readonly Plugin[];
  problems: readonly string[];
  workspaceTrusted: boolean;
}

export function makePluginsCommand(deps: PluginsCommandDeps): SlashCommand {
  return {
    name: "plugins",
    summary: "看装了哪些插件",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const lines: string[] = [];

      if (deps.plugins.length === 0) {
        lines.push(
          "一个插件都没装。",
          "",
          "插件就是一个文件夹，按约定放东西（**清单文件可选**）：",
          "  我的插件/",
          "    plugin.json          可选，写 name 和 description",
          "    skills/<名字>/SKILL.md",
          "    hooks/hooks.json",
          "    .mcp.json",
          "",
          "放这两个地方之一：",
          "  `<数据根>/plugins/`         你自己的，自动信任",
          "  `<工作区>/.tide/plugins/`   仓库带的，**要 /trust 才会加载里面会跑代码的部分**",
        );
      } else {
        lines.push(`装了 ${deps.plugins.length} 个插件：`, "");
        for (const plugin of deps.plugins) {
          const codeOk = pluginCodeAllowed(plugin, deps.workspaceTrusted);
          const has: string[] = [];
          if (plugin.skillsDir !== undefined) has.push("技能");
          if (plugin.hooksFile !== undefined) has.push(codeOk ? "钩子" : "钩子（被挡）");
          if (plugin.mcpFile !== undefined) has.push(codeOk ? "外部工具" : "外部工具（被挡）");

          lines.push(
            `  ${plugin.name}  [${plugin.scope === "user" ? "用户级" : "项目级"}｜${has.join("、")}]`,
          );
          if (plugin.description !== undefined) lines.push(`      ${plugin.description}`);
          lines.push(`      ${plugin.dir}`);
          if (!codeOk && (plugin.hooksFile !== undefined || plugin.mcpFile !== undefined)) {
            // 第 59 项 "enable ≠ trust"：技能照加载，会跑代码的没有。
            lines.push(
              `      ⚠️ 这是项目级插件，里面**会跑代码的部分没有加载**（技能不受影响）。敲 /trust 放开。`,
            );
          }
        }
      }

      if (deps.problems.length > 0) {
        lines.push("", `⚠️ 有 ${deps.problems.length} 处问题：`);
        for (const problem of deps.problems) lines.push(`  - ${problem}`);
      }

      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

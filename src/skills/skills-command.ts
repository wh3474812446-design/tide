/**
 * `/skills` —— 第 85 项清单里的那一条
 *
 * 看装了哪些技能、它们从哪儿来、有没有加载失败的。
 *
 * 🔴 **加载失败的必须列出来**。技能加载失败是最难自己发现的一类问题：
 * 用户以为装好了，敲下去说"没有这个技能"，而真正的原因（frontmatter 少了
 * `description`、字段名拼错）躺在启动日志里没人看。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import type { LoadProblem } from "./load.ts";
import type { SkillRegistry } from "./registry.ts";
import { qualifiedName } from "./types.ts";

export interface SkillsCommandDeps {
  registry: SkillRegistry;
  /**
   * 当前的加载问题。
   *
   * 🔴 **是个取值函数，不是一个数组**——第 56 项热加载之后会换一份新的
   * `LoadResult`，抓着旧数组的引用就会一直报**上一次**的问题：
   * 文件明明改好了，`/skills` 还在说它坏着。
   */
  problems: () => readonly LoadProblem[];
}

export function makeSkillsCommand(deps: SkillsCommandDeps): SlashCommand {
  return {
    name: "skills",
    summary: "看装了哪些技能",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const all = deps.registry.all();
      const ambiguous = deps.registry.ambiguousNames();
      const lines: string[] = [];

      if (all.length === 0) {
        lines.push(
          "一个技能都没装。",
          "",
          "技能就是一个文件夹加一份 `SKILL.md`，放在这两个地方之一：",
          "  `<数据根>/skills/<名字>/SKILL.md`      所有项目都能用",
          "  `<工作区>/.tide/skills/<名字>/SKILL.md`  只在这个项目用",
          "",
          "⚠️ Tide 只认自己这两个目录，**不读**别的工具的技能目录（第 76a 项的立场）。",
        );
      } else {
        lines.push(`装了 ${all.length} 个技能：`, "");
        for (const skill of all) {
          const bare = ambiguous.has(skill.name);
          const shown = bare ? qualifiedName(skill) : skill.name;
          const tags: string[] = [skill.scope === "user" ? "用户级" : "项目级"];
          if (!skill.userInvocable) tags.push("只能模型调");
          if (skill.disableModelInvocation) tags.push("只能你敲");
          if (skill.paths.length > 0) tags.push(`限定路径 ${skill.paths.join("、")}`);
          if (skill.unsupported.length > 0) tags.push(`⚠️ ${skill.unsupported.length} 个字段没生效`);
          lines.push(`  /${shown}  [${tags.join("｜")}]`);
          lines.push(`      ${skill.description}`);
          if (bare) {
            // 第 107 项：撞名时裸名主动失效，得说清楚为什么要写全。
            lines.push(`      ⚠️ 有重名，裸名 /${skill.name} 不生效，要写全上面这个`);
          }
          for (const item of skill.unsupported) {
            lines.push(`      ⚠️ ${item}`);
          }
        }
      }

      // 每次敲都重取，才拿得到热加载之后的那一份（第 56 项）。
      const problems = deps.problems();
      if (problems.length > 0) {
        lines.push("", `⚠️ 有 ${problems.length} 处加载问题：`);
        for (const problem of problems) {
          lines.push(`  ${problem.file}`, `      ${problem.message}`);
        }
      }

      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

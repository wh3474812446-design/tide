/**
 * 技能的斜杠命令入口 —— 第 107 项 + 第 158 项
 *
 * ## 用户敲 `/提交` 之后发生什么
 *
 * 第 107 项定死了：**不做透传**。也就是说，敲下去**不会**把 SKILL.md 的正文
 * 直接塞进用户消息，而是发一句"请用技能 X"给模型，**由模型自己去调技能工具**
 * 把正文取回来。
 *
 * 所以每个技能对应的斜杠命令是**模板型**（第 158 项）——展开成一条消息发给模型。
 *
 * 为什么绕这一圈：第 56 项的"正文按需加载"要成立，正文就不能在敲命令的那一刻
 * 被硬塞进上下文；而且模型自己调工具拿到的正文，在对话里是一条工具结果，
 * 压缩时可以按工具结果的规矩处理，比一条冒充用户说的话干净得多。
 *
 * ## 撞名（第 107 项）
 *
 * 裸名撞了就**主动失效**——命令直接返回错误并列出候选，不挑一个跑。
 * 所以这里给每个技能注册的是**限定名**（`user:提交`），
 * 裸名只在"独一份"的时候额外注册一条。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import { explainLookup, type SkillRegistry } from "./registry.ts";
import { qualifiedName, type SkillDefinition } from "./types.ts";

/** 发给模型的那句话。 */
export function skillInvocationPrompt(name: string, args: string): string {
  const tail = args.trim() === "" ? "" : `\n参数：${args.trim()}`;
  return [
    `请使用技能「${name}」。`,
    `先用技能工具把它的正文取回来，然后照着正文做。${tail}`,
  ].join("\n");
}

/**
 * 技能命令的组名（第 56 项热加载：整组摘掉重造）。
 * 写成常量而不是到处敲字面量——敲错一个字的后果是**旧命令摘不掉**，
 * 于是重造时撞名抛错，而那看起来完全不像"组名拼错了"。
 */
export const SKILL_COMMAND_GROUP = "skill";

function makeOne(registry: SkillRegistry, name: string, skill: SkillDefinition): SlashCommand {
  return {
    name,
    group: SKILL_COMMAND_GROUP,
    summary: skill.description.length > 60 ? `${skill.description.slice(0, 59)}…` : skill.description,
    // 第 158 项模板型：展开成一条消息发给模型。
    kind: CommandKind.Template,
    run(args): CommandOutcome {
      // 每次敲都重查一遍，不吃注册时的快照——热加载（第 56 项）之后
      // 这个名字可能已经撞名或者没了，那时候该报错而不是跑一个过期的定义。
      const found = registry.lookup(name);
      if (found.kind !== "found") {
        return { kind: "error", text: explainLookup(found) };
      }
      return { kind: "prompt", text: skillInvocationPrompt(name, args) };
    },
  };
}

/**
 * 为当前这批技能生成斜杠命令。
 *
 * 规则（第 107 项 + 第 32 项）：
 *   - **限定名永远注册**（`user:提交`）——它永不歧义
 *   - **裸名只在独一份、且不撞内置命令时注册**
 *
 * @param isReservedName 第 32 项：内置命令名是保留字，技能不许用裸名顶掉。
 */
export function buildSkillCommands(
  registry: SkillRegistry,
  isReservedName: (name: string) => boolean,
): SlashCommand[] {
  const out: SlashCommand[] = [];
  const ambiguous = registry.ambiguousNames();

  for (const skill of registry.userInvocable()) {
    out.push(makeOne(registry, qualifiedName(skill), skill));
    if (!ambiguous.has(skill.name) && !isReservedName(skill.name)) {
      out.push(makeOne(registry, skill.name, skill));
    }
  }
  return out;
}

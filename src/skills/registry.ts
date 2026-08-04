/**
 * 技能注册表：撞名与查找 —— 第 107 项
 *
 * ## 🔴 撞名走「前缀限定」，裸名**主动失效**
 *
 * 两个作用域里都有 `提交` 这个技能时，敲 `/提交` **不是**从中挑一个跑，
 * 而是**直接失败并告诉你有哪几个**，必须写全 `/user:提交` 或 `/repo:提交`。
 *
 * 另一条路是"静默按装配顺序选一个"——
 * 静默选择意味着**你永远不知道执行的是哪一个**。与第 32 项
 * 「内置名是保留字、要可预测」同一取向，所以这里选了主动失效。
 *
 * ## 内置命令名是保留字（第 32 项）
 *
 * 技能撞上内置命令名（`/clear`、`/help`…）时，**裸名归内置命令**，
 * 技能只能用限定名。装个技能不该把 `/rewind` 不声不响换掉。
 */

import { log } from "../log/logger.ts";
import { pathsMatch } from "../rules/discover.ts";
import { qualifiedName, type SkillDefinition, type SkillScope } from "./types.ts";

/** 查一个名字的结果。 */
export type SkillLookup =
  | { kind: "found"; skill: SkillDefinition }
  /** 🔴 撞名了：裸名失效，把候选列出来让人选一个写全。 */
  | { kind: "ambiguous"; name: string; candidates: SkillDefinition[] }
  /** 这个名字被内置命令占了（第 32 项保留字）。 */
  | { kind: "reserved"; name: string; candidates: SkillDefinition[] }
  | { kind: "missing"; name: string };

export interface SkillRegistryOptions {
  /** 第 32 项：这个名字是不是内置命令的保留字。 */
  isReservedName?(name: string): boolean;
  /** 当前工作目录，`paths` 条件生效判断要用。 */
  workspaceRoot: string;
  currentDir: string;
}

export class SkillRegistry {
  private skills: SkillDefinition[] = [];
  private readonly options: SkillRegistryOptions;
  /** 裸名 → 同名的技能们。长度 > 1 就是撞名。 */
  private byName = new Map<string, SkillDefinition[]>();

  constructor(options: SkillRegistryOptions) {
    this.options = options;
  }

  /**
   * 换一批技能进来。热加载（第 56 项）就是重新调它。
   *
   * `paths` 条件不满足的在这里就被滤掉——和第 76b 项规则文件那套同一个判据函数，
   * 不另写一份 glob 匹配。
   */
  replaceAll(skills: readonly SkillDefinition[]): void {
    this.skills = skills.filter((skill) =>
      pathsMatch(skill.paths, this.options.workspaceRoot, this.options.currentDir),
    );
    this.byName = new Map();
    for (const skill of this.skills) {
      const list = this.byName.get(skill.name) ?? [];
      list.push(skill);
      this.byName.set(skill.name, list);
    }
    const ambiguous = [...this.byName.entries()].filter(([, v]) => v.length > 1);
    if (ambiguous.length > 0) {
      log.info("skills.ambiguous", { names: ambiguous.map(([k]) => k) });
    }
  }

  all(): readonly SkillDefinition[] {
    return this.skills;
  }

  /** 撞名的那些裸名。清单渲染要用（撞名的得显示限定名）。 */
  ambiguousNames(): Set<string> {
    const out = new Set<string>();
    for (const [name, list] of this.byName) {
      if (list.length > 1) out.add(name);
    }
    return out;
  }

  /**
   * 查一个名字。裸名和限定名（`user:提交`）都认。
   *
   * @param forModel 模型调用时为 true——要额外过滤 `disable-model-invocation`。
   */
  lookup(raw: string, options: { forModel?: boolean } = {}): SkillLookup {
    const name = raw.trim();
    if (name === "") return { kind: "missing", name };

    const colon = name.indexOf(":");
    if (colon > 0) {
      const scope = name.slice(0, colon) as SkillScope;
      const bare = name.slice(colon + 1);
      const found = (this.byName.get(bare) ?? []).find((s) => s.scope === scope);
      if (found === undefined) return { kind: "missing", name };
      if (options.forModel === true && found.disableModelInvocation) {
        return { kind: "missing", name };
      }
      return { kind: "found", skill: found };
    }

    let candidates = this.byName.get(name) ?? [];
    if (options.forModel === true) {
      candidates = candidates.filter((s) => !s.disableModelInvocation);
    }
    if (candidates.length === 0) return { kind: "missing", name };

    // 第 32 项：内置命令名是保留字，裸名归内置，技能只能用限定名。
    if (this.options.isReservedName?.(name) === true) {
      return { kind: "reserved", name, candidates };
    }

    // 🔴 第 107 项：撞名时裸名**主动失效**，不挑一个跑。
    if (candidates.length > 1) return { kind: "ambiguous", name, candidates };

    return { kind: "found", skill: candidates[0] as SkillDefinition };
  }

  /** 用户能敲出来的技能（第 105 项 `user-invocable`，默认开）。 */
  userInvocable(): SkillDefinition[] {
    return this.skills.filter((s) => s.userInvocable);
  }
}

/** 把查找失败说成人话。歧义和保留字都要**列出候选**，否则用户不知道该写什么。 */
export function explainLookup(result: SkillLookup): string {
  switch (result.kind) {
    case "found":
      return "";
    case "ambiguous":
      return (
        `有 ${result.candidates.length} 个技能都叫「${result.name}」，裸名不生效了。\n` +
        `写全是哪一个：${result.candidates.map((s) => `/${qualifiedName(s)}`).join("、")}`
      );
    case "reserved":
      return (
        `「${result.name}」是内置命令的名字，技能不能用裸名顶掉它（不然装个技能就把内置命令换了）。\n` +
        `要用技能就写全：${result.candidates.map((s) => `/${qualifiedName(s)}`).join("、")}`
      );
    case "missing":
      return `没有叫「${result.name}」的技能。`;
  }
}

/**
 * 技能定义 —— 第 105 项（字段一次取全集）
 *
 * ## 技能是什么
 *
 * 一个文件夹 + 一份 `SKILL.md`（YAML frontmatter + markdown 正文）。
 * 一句话说清就是：**"把一段可复用的操作说明书打包成文件夹"，
 * agent 平时只记住每本说明书的标题和简介，干活时匹配上了才翻开正文**。
 *
 * ## 为什么字段要一次取全集
 *
 * 第 105 项：字段集一次定死。比最小集多出来的那四个
 * （命名参数、自带钩子、分叉执行、路径条件）每个都实用。
 *
 * ⚠️ **字段全部解析，但不是每个都已经生效**——有几个要等后面的阶段。
 * 没生效的必须**明确报出来**（`unsupported` 那个字段），
 * 绝不能默默忽略：用户在 SKILL.md 里写了 `context: fork` 却什么都没发生，
 * 是最难排查的一类失败。
 */

/** 技能从哪儿来的。决定撞名时的限定前缀（第 107 项）。 */
export const SkillScope = {
  /** 用户级：`<数据根>/skills/`，所有项目都能用。 */
  User: "user",
  /** 项目级：`<工作区>/.tide/skills/`。 */
  Repo: "repo",
} as const;
export type SkillScope = (typeof SkillScope)[keyof typeof SkillScope];

/** 第 105 项：命名参数。正文里用 `$参数名` 引用。 */
export interface SkillArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface SkillDefinition {
  // ── 已经生效的字段 ──────────────────────────────────────────────
  /** 缺省取目录名，规范化成小写连字符。 */
  name: string;
  /** 缺省取正文首段。启动时注入的就是它（第 108 项预算算的也是它）。 */
  description: string;
  /** 什么时候该用这个技能。和 description 一起参与匹配。 */
  whenToUse?: string;
  /** 用户能不能敲 `/名字` 触发。默认 true。 */
  userInvocable: boolean;
  /** 禁止模型自己触发（只留给用户敲）。 */
  disableModelInvocation: boolean;
  /** 这个技能允许用哪些工具。接权限层。 */
  allowedTools?: string[];
  /** 参数提示，补全菜单里显示。 */
  argumentHint?: string;
  /** 第 105 项：命名参数，正文用 `$foo` 引用。 */
  arguments: SkillArgument[];
  /** 按 glob 路径条件生效，和第 76b 项规则文件那套同构。 */
  paths: string[];
  version?: string;

  // ── 解析了但要等后面阶段才生效的字段 ────────────────────────────
  /** 指定用哪个模型跑（含 `inherit`）。 */
  model?: string;
  /** 推理档位。 */
  effort?: string;
  /** 技能自带钩子。**要等阶段 11 第④块。** */
  hooks?: unknown;
  /** 分叉上下文执行。**要等阶段 12 子助手。** */
  contextFork: boolean;
  /** 指定用哪个子助手跑。**要等阶段 12。** */
  agent?: string;
  /** 用哪个 shell 跑内嵌命令。 */
  shell?: string;

  // ── 加载出来的元信息 ────────────────────────────────────────────
  scope: SkillScope;
  /** 技能目录（`${TIDE_SKILL_DIR}` 就是它）。 */
  dir: string;
  /** `SKILL.md` 的路径。 */
  file: string;
  /** markdown 正文。**按需加载**——启动时不进上下文（第 56 项）。 */
  body: string;
  /**
   * 🔴 这份定义里出现了、但当前版本还没接的字段。
   * 必须让人看得见——写了不生效比写错更难排查。
   */
  unsupported: string[];
  /** 文件修改时间，热加载靠它判断变没变（第 56 项）。 */
  mtimeMs: number;
}

/**
 * 撞名时的限定名（第 107 项）：`user:提交`、`repo:提交`。
 * 裸名在撞名时**主动失效**，必须写全。
 */
export function qualifiedName(skill: Pick<SkillDefinition, "scope" | "name">): string {
  return `${skill.scope}:${skill.name}`;
}

/**
 * 名字规范化：小写 + 连字符（第 105 项：缺省取目录名时要这么处理）。
 *
 * 注意也用在**用户显式写了 name** 的情况上——否则 `name: My Skill` 会生成一个
 * 敲不出来的斜杠命令（`/My Skill` 里的空格会被当成参数分隔）。
 *
 * 🔴 保留的字符集（`\p{L}\p{N}:-`）**必须和 `commands.ts` 的 `COMMAND_NAME_SHAPE` 一致**。
 * 这里用 `\p{L}` 保中文、那边曾经写死 `A-Za-z`，结果一个 `.tide/skills/提交/`
 * 就让整个 Tide 起不来。改一处必须改另一处。
 */
export function normalizeSkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{N}:-]+/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

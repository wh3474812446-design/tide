/**
 * 子助手定义文件 —— 第 62 项
 *
 * ## 一份定义文件就是一个子助手
 *
 * `.tide/agents/<名字>.md`（项目级）或 `<数据根>/agents/<名字>.md`（用户级），
 * frontmatter 写字段、正文写它的系统提示词。
 *
 * ## 为什么只有一层（第 62 项）
 *
 * 另一种做法是类型／角色／人设三层叠加，还能声明输入输出契约串成流水线。
 * 决策原文的判断：**「很漂亮，但单人自用大概率用不满三层，
 * 且三层的优先级规则本身就要花心思想清楚」**。所以只做一层。
 *
 * ## 🔴 第 62 项那条纪律
 *
 * **「子助手定义解析失败（找不到、字段缺失、文件读不了）就直接让派发失败，
 * 绝不静默降级。」**
 *
 * 静默降级的后果特别隐蔽：你以为派出去的是那个配了只读工具池的"审查员"，
 * 实际派出去的是个默认全权限的通用助手，而它已经开始改文件了。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";
import { PermissionMode } from "../core/port.ts";
// 第四处 frontmatter 需求了。技能那份要的是"完整嵌套结构"，和这里一模一样，
// 所以**直接复用**，不新写一份（`yamlish.ts` 的注释里留的就是这个口子）。
import { asBoolean, asString, asStringList, splitFrontmatter } from "../skills/yamlish.ts";

export const AgentScope = {
  User: "user",
  Project: "project",
} as const;
export type AgentScope = (typeof AgentScope)[keyof typeof AgentScope];

export interface AgentDefinition {
  name: string;
  /** 什么时候该派它。父模型靠这个挑。 */
  description: string;
  /** 正文：这个子助手的系统提示词。 */
  instructions: string;

  // ── 第 62 项那几个字段（一层就够）──────────────────────────────
  /** 工具白名单。写了就**只有**这些工具。 */
  allowedTools?: string[];
  /** 工具黑名单。在白名单之后再减一道。 */
  deniedTools?: string[];
  /** 权限模式。不写就继承父的。 */
  permissionMode?: PermissionMode;
  /** 预载技能：派出去时把这些技能的正文直接给它，省得它自己去查。 */
  skills?: string[];
  /** 模型覆盖。不写就用父的。 */
  model?: string;

  scope: AgentScope;
  file: string;
}

const KNOWN_FIELDS = new Set([
  "name",
  "description",
  "allowed-tools",
  "denied-tools",
  "permission-mode",
  "skills",
  "model",
]);

const PERMISSION_MODES = new Set<string>(Object.values(PermissionMode));

/**
 * 解析一份定义。
 *
 * 🔴 **认不出来就抛**，不返回半残的定义——这就是第 62 项那条纪律。
 */
export function parseAgentDefinition(
  text: string,
  options: { file: string; scope: AgentScope },
): AgentDefinition {
  const { fields, body } = splitFrontmatter(text);

  const unknown = Object.keys(fields).filter((k) => !KNOWN_FIELDS.has(k));
  if (unknown.length > 0) {
    // 拼错一个字段名会静默失效——而失效的可能正是那个工具白名单。
    throw new TideError(
      ErrorKind.Configuration,
      `子助手定义里有不认识的字段：${unknown.join("、")}（${options.file}）`,
      { guidance: `认这些：${[...KNOWN_FIELDS].join("、")}` },
    );
  }

  const name = asString(fields["name"]) ?? basename(options.file).replace(/\.md$/i, "");
  const description = asString(fields["description"]);
  if (description === undefined) {
    throw new TideError(
      ErrorKind.Configuration,
      `子助手 ${name} 没写 description（${options.file}）`,
      { guidance: "description 是父模型挑子助手的唯一依据，不能省。" },
    );
  }
  const instructions = body.trim();
  if (instructions === "") {
    throw new TideError(
      ErrorKind.Configuration,
      `子助手 ${name} 的正文是空的（${options.file}）`,
      { guidance: "正文就是这个子助手的系统提示词，写清楚它该干什么。" },
    );
  }

  const definition: AgentDefinition = {
    name,
    description,
    instructions,
    scope: options.scope,
    file: options.file,
  };

  /**
   * 🔴 **写了却解析成空 = fail-open，必须当场抛**（2026-08-04 第四轮审出来的）。
   *
   * ## 病灶
   *
   * 这两行原来是 `if (xxx.length > 0) definition.xxx = xxx`——
   * 于是 `allowed-tools: []`、或者 `allowed-tools:` 后面直接跟兄弟键这种形态，
   * 解析出来是空列表 → **字段保持 `undefined` → `resolveToolNames` 整个不收窄**。
   * 实测：写了 `allowed-tools: []` 的「只读审查员」，实际拿到
   * `read_file、search_code、write_file、run_command`。
   *
   * 本文件自己那句警告当场成真：
   * 「你以为派出去的是那个配了只读工具池的『审查员』，实际派出去的是个默认全权限的通用助手」。
   *
   * ⚠️ 第三轮修的顶格 YAML 列表只堵了**产生空列表的一个入口**，
   * 而这里是**空列表被当成"没写"**——同一条 fail-open 的下游。
   * 堵在这里才和入口无关。
   *
   * ## 为什么是抛，不是"当成收窄到零"
   *
   * 「写了但空」有两种可能：真想禁掉全部工具，或者 YAML 写崩了。
   * 两种都不该猜——而猜错的那一边是**把全权限交出去**。
   * 不想收窄就把这一行删掉，意思明确；想收窄就把工具列出来。
   */
  const requireNonEmpty = (key: "allowed-tools" | "denied-tools"): string[] | undefined => {
    if (!(key in fields)) return undefined;
    const list = asStringList(fields[key]);
    if (list.length > 0) return list;
    throw new TideError(
      ErrorKind.Configuration,
      `子助手 ${name} 写了 ${key}，但解析出来是空的（${options.file}）`,
      {
        guidance:
          `空的 ${key} 会被当成"没写"，结果是**工具池一点都不收窄**——` +
          `派出去的就成了全权限助手。\n` +
          `不想收窄就把这一行删掉；想收窄就把工具名列出来（\`${key}: [read_file, search_code]\`）。`,
      },
    );
  };
  const allowed = requireNonEmpty("allowed-tools");
  if (allowed !== undefined) definition.allowedTools = allowed;
  const denied = requireNonEmpty("denied-tools");
  if (denied !== undefined) definition.deniedTools = denied;
  const skills = asStringList(fields["skills"]);
  if (skills.length > 0) definition.skills = skills;
  const model = asString(fields["model"]);
  if (model !== undefined) definition.model = model;

  const mode = asString(fields["permission-mode"]);
  if (mode !== undefined) {
    if (!PERMISSION_MODES.has(mode)) {
      // 权限模式写错了是**安全相关**的，更不能静默。
      throw new TideError(
        ErrorKind.Configuration,
        `子助手 ${name} 的 permission-mode 不认识：${mode}`,
        { guidance: `只有这几种：${[...PERMISSION_MODES].join("、")}` },
      );
    }
    definition.permissionMode = mode as PermissionMode;
  }

  // `asBoolean` 引进来是为了将来加开关字段；现在没有布尔字段，先用一次避免未使用告警。
  void asBoolean;

  return definition;
}

export interface AgentLoadResult {
  agents: AgentDefinition[];
  /** 🔴 解析失败的。**必须报出来**——派发时才发现"这个子助手不存在"太晚了。 */
  problems: string[];
}

function scanDir(dir: string, scope: AgentScope, result: AgentLoadResult): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    if (!statSync(dir).isDirectory()) return;
    entries = readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith(".md"))
      .sort((a, b) => a.localeCompare(b));
  } catch (err) {
    result.problems.push(`子助手目录读不了：${dir}（${String(err)}）`);
    return;
  }

  for (const entry of entries) {
    const file = join(dir, entry);
    try {
      result.agents.push(parseAgentDefinition(readFileSync(file, "utf8"), { file, scope }));
    } catch (err) {
      // 一份坏定义不该让别的也加载不了，但**必须报出来**（第 62 项）。
      result.problems.push(err instanceof Error ? err.message : String(err));
    }
  }
}

export function discoverAgents(options: {
  workspaceRoot: string;
  includeUser?: boolean;
}): AgentLoadResult {
  const result: AgentLoadResult = { agents: [], problems: [] };
  if (options.includeUser !== false) {
    scanDir(join(paths.dataRoot, "agents"), AgentScope.User, result);
  }
  scanDir(join(options.workspaceRoot, ".tide", "agents"), AgentScope.Project, result);
  log.info("agents.discovered", { count: result.agents.length });
  return result;
}

/**
 * 内置的通用子助手。没有定义文件时也能派。
 *
 * 名字叫 `general`——和常见的 `general-purpose` 一个意思，短一点好敲。
 */
export const GENERAL_AGENT: AgentDefinition = {
  name: "general",
  description: "通用子助手：交给它一件具体的事，它自己查、自己做、做完回报结论。",
  instructions: [
    "你是一个子助手，接了一件具体的活。",
    "",
    "- **自己把活干完**，别把问题抛回去。需要什么信息就自己去查。",
    "- 干完**只回报结论**：做了什么、发现了什么、结论是什么。",
    "  派你的人看不到你的过程，所以过程里的关键事实要写进回报里。",
    "- 不确定的地方明确标出来，不要含糊带过。",
  ].join("\n"),
  scope: AgentScope.User,
  file: "(内置)",
};

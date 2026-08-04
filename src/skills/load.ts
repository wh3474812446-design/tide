/**
 * 技能的发现与加载 —— 第 56 项 + 第 105 项
 *
 * ## 🔴 只扫我们自己的目录（第 56 项，维持第 76a 项的独立性立场）
 *
 *   用户级  `<数据根>/skills/<技能名>/SKILL.md`
 *   项目级  `<工作区>/.tide/skills/<技能名>/SKILL.md`
 *
 * **只认上面这两处，不扫别的工具的技能目录。** 这是拍板定下的立场，
 * 已知代价（别处已有的技能一个都读不到、要重新搬一份过来）也是认了的。
 * "读文件后顺路检查附近有没有新技能"那种运行时动态发现也一并不做。
 *
 * ## 正文按需加载
 *
 * 启动只把**名字 + 简介**注入上下文（预算见 `budget.ts`），
 * 正文躺在 `SkillDefinition.body` 里等着——只有模型调"技能"工具时才发给它（第 107 项）。
 * 这里一次把正文读进内存是有意的：技能文件都很小，为它再跑一趟磁盘不值当。
 *
 * ## 热加载（第 56 项）
 *
 * 靠比对 `SKILL.md` 的修改时间。`reload()` 重扫一遍，变了才重解析。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { log } from "../log/logger.ts";
import { paths, workspaceLayout } from "../paths.ts";
import { SkillScope, normalizeSkillName, type SkillArgument, type SkillDefinition } from "./types.ts";
import { asBoolean, asString, asStringList, splitFrontmatter, type YamlValue } from "./yamlish.ts";

/** 技能定义文件的固定名字。 */
const SKILL_FILE = "SKILL.md";

/**
 * 🔴 第 105 项要求解析的**全部字段**。
 *
 * 这张表还有第二个用途：**认出用户写了但我们不认识的字段**。
 * 拼错一个字段名（`when-to-use` 写成 `whentouse`）本来会静默失效，
 * 有了这张表就能当场说"这个字段我不认识"。
 */
const KNOWN_FIELDS = new Set([
  "name",
  "description",
  "when_to_use",
  "when-to-use",
  "user-invocable",
  "disable-model-invocation",
  "allowed-tools",
  "argument-hint",
  "arguments",
  "paths",
  "version",
  "model",
  "effort",
  "hooks",
  "context",
  "agent",
  "shell",
  // 别家有、我们不用但也不该报错的字段——写了就写了，不影响。
  "license",
  "compatibility",
  "metadata",
]);

/**
 * 🔴 解析了但**当前版本还没接**的字段。写了不生效，必须让人看得见。
 *
 * 键是字段名，值是"要等什么"。等对应的块做完，就把它从这里删掉。
 */
const NOT_YET_EFFECTIVE: Record<string, string> = {
  // `hooks` 已于阶段 11 第④块接上（仅用户级技能，见第 59 项信任双门）。
  // `context: fork` 和 `agent` 已于阶段 12 接上。
  model: "技能指定模型要等模型层支持按调用切换",
  effort: "推理档位要等模型层支持",
  shell: "指定 shell 要等钩子块一起做",
  /**
   * 🔴 P1-r：**技能的 `allowed-tools` 现在不强制**，只往正文拼一句话让模型自觉。
   *
   * 而**同名字段在子助手那边是真过滤的**（`subagent/runner.ts` 的 `resolveToolNames`）——
   * 同一个字段名在两处一个真管一个不管，用户凭什么知道？
   * 之前它不在这张表里，`/skills` 也就不标"没生效"，等于**默认让人以为它是一道闸**。
   *
   * 在真接上之前，先把话说清楚。
   */
  "allowed-tools":
    "技能的工具名单目前**不强制**，只是写进正文提示模型（子助手那边的同名字段是真过滤的，别混淆）",
};

export interface LoadProblem {
  /** 出问题的文件。 */
  file: string;
  message: string;
}

export interface LoadResult {
  skills: SkillDefinition[];
  /** 🔴 加载过程中的问题。**必须被报出来**，不许只埋进日志。 */
  problems: LoadProblem[];
  /**
   * 第 56 项热加载：这一趟**扫到的每个 `SKILL.md`** 和它的修改时间。
   *
   * 🔴 记的是"扫到的文件"，不是"解析成功的技能"——差别在这儿：
   * 一个一直解析失败的文件（比如 frontmatter 写坏了）在 `skills` 里从头到尾不出现，
   * 只看 `skills` 的话，**用户把它改好之前的每一次编辑都检测不到变化**。
   * 而"改好了没有"恰恰是这时候最该被发现的事。
   */
  stamps: FileStamp[];
}

/** 一个 `SKILL.md` 的身份：路径 + 修改时间。热加载靠比对它。 */
export interface FileStamp {
  file: string;
  mtimeMs: number;
}

/** 正文首段——`description` 缺省时取它（第 105 项）。 */
function firstParagraph(body: string): string {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block
      .trim()
      // 去掉 markdown 标题标记，`# 提交助手` 该取"提交助手"。
      .replace(/^#{1,6}\s*/, "")
      .trim();
    if (text !== "") return text.replace(/\s+/g, " ");
  }
  return "";
}

function parseArguments(value: YamlValue | undefined, problems: string[]): SkillArgument[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push("`arguments` 要写成列表");
    return [];
  }
  const out: SkillArgument[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      out.push({ name: item });
      continue;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, YamlValue>;
    const name = asString(record["name"]);
    if (name === undefined) {
      problems.push("`arguments` 里有一项没写 name");
      continue;
    }
    const description = asString(record["description"]);
    const arg: SkillArgument = { name };
    if (description !== undefined) arg.description = description;
    if (record["required"] !== undefined) arg.required = asBoolean(record["required"], false);
    out.push(arg);
  }
  return out;
}

/**
 * 解析一份 `SKILL.md`。
 *
 * 🔴 **认不出来就返回 undefined 并把原因写进 problems**，不返回一个半残的定义。
 * 第 62 项在子助手上定的是"定义解析失败直接让派发失败，绝不静默降级"——
 * 技能同理：一个 name 都没有的技能留在注册表里，只会在用户敲它的时候以更怪的方式失败。
 */
export function parseSkill(
  text: string,
  options: { file: string; dir: string; scope: SkillScope; mtimeMs: number },
): { skill?: SkillDefinition; problems: string[] } {
  const problems: string[] = [];
  const { fields, body } = splitFrontmatter(text);

  for (const key of Object.keys(fields)) {
    if (!KNOWN_FIELDS.has(key)) {
      problems.push(`不认识的字段 \`${key}\`（拼错了？写错的字段会静默失效，所以这里报出来）`);
    }
  }

  const rawName = asString(fields["name"]) ?? basename(options.dir);
  const name = normalizeSkillName(rawName);
  if (name === "") {
    problems.push("算不出技能名字：`name` 是空的，目录名也规范化不出东西");
    return { problems };
  }

  const description = asString(fields["description"]) ?? firstParagraph(body);
  if (description === "") {
    // 简介是启动时唯一进上下文的东西（第 108 项），没有它模型根本不知道这技能干嘛的。
    problems.push("没有 `description`，正文里也取不到首段——模型不会知道这个技能是干什么的");
    return { problems };
  }

  const unsupported: string[] = [];
  for (const [field, why] of Object.entries(NOT_YET_EFFECTIVE)) {
    if (fields[field] !== undefined) unsupported.push(`${field}：${why}`);
  }

  const whenToUse = asString(fields["when_to_use"]) ?? asString(fields["when-to-use"]);
  const argumentHint = asString(fields["argument-hint"]);
  const version = asString(fields["version"]);
  const model = asString(fields["model"]);
  const effort = asString(fields["effort"]);
  const agent = asString(fields["agent"]);
  const shell = asString(fields["shell"]);
  const allowedTools = asStringList(fields["allowed-tools"]);

  const skill: SkillDefinition = {
    name,
    description,
    userInvocable: asBoolean(fields["user-invocable"], true),
    disableModelInvocation: asBoolean(fields["disable-model-invocation"], false),
    arguments: parseArguments(fields["arguments"], problems),
    paths: asStringList(fields["paths"]),
    contextFork: asString(fields["context"]) === "fork",
    scope: options.scope,
    dir: options.dir,
    file: options.file,
    body: body.trim(),
    unsupported,
    mtimeMs: options.mtimeMs,
  };
  if (whenToUse !== undefined) skill.whenToUse = whenToUse;
  if (allowedTools.length > 0) skill.allowedTools = allowedTools;
  if (argumentHint !== undefined) skill.argumentHint = argumentHint;
  if (version !== undefined) skill.version = version;
  if (model !== undefined) skill.model = model;
  if (effort !== undefined) skill.effort = effort;
  if (agent !== undefined) skill.agent = agent;
  if (shell !== undefined) skill.shell = shell;
  if (fields["hooks"] !== undefined) skill.hooks = fields["hooks"];

  return { skill, problems };
}

/** 扫一个 `skills/` 目录：每个子目录里找 `SKILL.md`。 */
/**
 * 上一趟的解析结果，按文件索引。第 56 项「变了才重解析」靠它。
 *
 * 连 `problems` 一起缓存：只缓存技能的话，一个**一直坏着**的技能文件
 * 会在第二次扫描后**把它的报错弄丢**——`/skills` 上那条问题凭空消失，
 * 而文件其实还坏着。
 */
interface ParsedCacheEntry {
  mtimeMs: number;
  skill?: SkillDefinition;
  problems: string[];
}

function scanDir(
  root: string,
  scope: SkillScope,
  result: LoadResult,
  reuse?: ReadonlyMap<string, ParsedCacheEntry>,
): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    if (!statSync(root).isDirectory()) return;
    entries = readdirSync(root).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    result.problems.push({
      file: root,
      message: `技能目录读不了：${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  for (const entry of entries) {
    const dir = join(root, entry);
    const file = join(dir, SKILL_FILE);
    if (!existsSync(file)) continue;

    let mtimeMs: number;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      mtimeMs = stat.mtimeMs;
    } catch (err) {
      result.problems.push({
        file,
        message: `读不了：${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    // 🔴 盖章要在**复用之前**——复用那条路也得留下印记，否则第二趟的
    // 印记表里少了这些文件，下一次比对就会误判成"技能被删了"。
    result.stamps.push({ file, mtimeMs });

    // 第 56 项：修改时间没动就直接用上一趟的结果，不重读也不重解析。
    const cached = reuse?.get(file);
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      for (const message of cached.problems) result.problems.push({ file, message });
      if (cached.skill !== undefined) result.skills.push(cached.skill);
      continue;
    }

    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      result.problems.push({
        file,
        message: `读不了：${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const parsed = parseSkill(text, { file, dir, scope, mtimeMs });
    for (const message of parsed.problems) result.problems.push({ file, message });
    if (parsed.skill !== undefined) result.skills.push(parsed.skill);
  }
}

export interface DiscoverSkillsOptions {
  workspaceRoot: string;
  /** 用户级那一档要不要扫。测试里关掉，免得读到真实机器上的技能。 */
  includeUser?: boolean;
  /**
   * 第 88 项：插件带来的技能目录。
   *
   * 技能是**纯文本**，所以插件里的技能**不受信任闸管**（第 59 项 "enable ≠ trust"
   * 的分界就在这儿）——会跑代码的是钩子和 MCP，那两样才要过门。
   */
  extraDirs?: ReadonlyArray<{ dir: string; scope: SkillScope }>;
}

/**
 * 扫出所有技能。
 *
 * 顺序：用户级在前、项目级在后。撞名的处理在 `registry.ts`（第 107 项：裸名失效）——
 * 这里**不做去重**，两个同名技能都要留着，注册表才有东西可以报歧义。
 */
export function discoverSkills(options: DiscoverSkillsOptions): LoadResult {
  return scanAll(options);
}

/** 三档目录扫一遍。`reuse` 是热加载传进来的上一趟结果。 */
function scanAll(
  options: DiscoverSkillsOptions,
  reuse?: ReadonlyMap<string, ParsedCacheEntry>,
): LoadResult {
  const result: LoadResult = { skills: [], problems: [], stamps: [] };
  if (options.includeUser !== false) {
    scanDir(paths.userSkillsDir, SkillScope.User, result, reuse);
  }
  scanDir(join(options.workspaceRoot, workspaceLayout.skillsDir), SkillScope.Repo, result, reuse);
  // 第 88 项：插件带来的技能。放最后——同名时插件的排在后面，
  // 撞名会走第 107 项那套（裸名失效、要写限定名），不会静默顶掉本地的。
  for (const extra of options.extraDirs ?? []) {
    scanDir(extra.dir, extra.scope, result, reuse);
  }

  if (result.problems.length > 0) {
    log.warn("skills.load_problems", { count: result.problems.length });
  }
  log.info("skills.loaded", { count: result.skills.length });
  return result;
}

/** 把印记表压成一个可比的字符串。顺序是扫描顺序，稳定。 */
function stampSignature(stamps: readonly FileStamp[]): string {
  return stamps.map((s) => `${s.file}@${s.mtimeMs}`).join("\n");
}

export interface SkillReload {
  /** 有没有变。**没变就别动注册表**——见下面为什么这件事重要。 */
  changed: boolean;
  result: LoadResult;
}

/**
 * 第 56 项：热加载。重扫一遍，**变了才重解析**。
 *
 * 判据是每个 `SKILL.md` 的「路径 + 修改时间」（`stamps`）：
 * 新增、删除、改内容都会让印记表变，改文件名等价于一删一增。
 *
 * 🔴 **`changed` 这个返回值不是优化，是正确性**：调用方拿它决定要不要
 * 重建斜杠命令。每次输入都无条件重建的话，`CommandRegistry.register`
 * 会在**同一个名字**上撞车（它对重复注册是抛错的），而且撞名判断
 * （第 32 项保留字、第 107 项裸名失效）也会跟着抖。
 *
 * ⚠️ **这里只管"技能定义"这一层。** 三件事有意不跟着热加载，理由都在
 * `app/start.ts` 那个 `refreshSkills` 上写着：系统提示词里的技能清单、
 * 技能自带的钩子、已经发给模型的正文。
 */
export function reloadSkills(options: DiscoverSkillsOptions, previous: LoadResult): SkillReload {
  const cache = new Map<string, ParsedCacheEntry>();
  for (const stamp of previous.stamps) {
    cache.set(stamp.file, { mtimeMs: stamp.mtimeMs, problems: [] });
  }
  for (const skill of previous.skills) {
    const entry = cache.get(skill.file);
    if (entry !== undefined) entry.skill = skill;
  }
  for (const problem of previous.problems) {
    cache.get(problem.file)?.problems.push(problem.message);
  }

  const result = scanAll(options, cache);
  const changed = stampSignature(result.stamps) !== stampSignature(previous.stamps);
  if (changed) {
    log.info("skills.reloaded", { count: result.skills.length });
  }
  return { changed, result };
}

/**
 * 记忆的存储与形状 —— 第 66 项 + 第 140 项 + 第 137 项
 *
 * ## 形状：目录页 + 独立卡片（第 66 项）
 *
 * 这一套是日常使用中**已经在用、并且已经记满过**的那套，
 * 所以是"已验证真的有用"，不是纸面上更漂亮的设计。
 *
 *   `MEMORY.md`  ——  **目录页，不是记忆本体**。每条一行
 *                    `- [标题](文件.md) — 一句话钩子`，**禁止把正文写进去**。
 *   `<名字>.md`  ——  每条记忆一张独立卡片，带三个字段的 frontmatter。
 *
 * 目录页只放钩子的道理：它整份进系统提示（第 65 项），正文写进去就等于
 * 每回合都把全部记忆重发一遍——那是按记忆条数线性增长的固定开销。
 *
 * ## 三档作用域
 *
 *   全局    `<数据目录>/memory/`               跨项目都成立的东西
 *   项目    `<数据目录>/memory/<项目>/`         只跟这个项目有关的
 *   会话    `<数据目录>/memory/<项目>/sessions/` 会话日志，是**整理的原料**不是成品
 *
 * 三档分法：Global／Workspace／Sessions，卡片形状一次定死。
 * 第 142 项那个面板要按这三档分组显示。
 *
 * ## 🔴 四类型是**闭集**
 *
 * 不许扩展。类型是给"该记什么"划边界用的，一旦可以随便加类型，
 * 负面清单就形同虚设——什么都能塞进一个新类型里。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileIdentityKey, paths, projectSlug } from "../paths.ts";
import { splitFrontmatterText } from "../skills/yamlish.ts";

/** 第 66 项：四类型闭集。 */
export const MemoryType = {
  /** 用户画像：角色、目标、知识水平。🔴 明令避免负面评判。 */
  User: "user",
  /** 工作方式反馈。🔴 **成功和失败都要记**——只记纠正会让模型越来越怂。 */
  Feedback: "feedback",
  /** 项目动态：谁在做什么、为什么。🔴 相对日期必须转成绝对日期再存。 */
  Project: "project",
  /** 外部资源指针：面板、工单、文档在哪。 */
  Reference: "reference",
} as const;
export type MemoryType = (typeof MemoryType)[keyof typeof MemoryType];

const ALL_TYPES: readonly string[] = Object.values(MemoryType);

export const MemoryScope = {
  Global: "global",
  Project: "project",
  Session: "session",
} as const;
export type MemoryScope = (typeof MemoryScope)[keyof typeof MemoryScope];

/** 目录页的文件名。 */
export const INDEX_FILE = "MEMORY.md";

/**
 * 第 140 项：扫目录页时**每个文件只读前 30 行**拿 frontmatter。
 * 记忆卡片可能很长，为了做一份清单去整份读盘是纯浪费。
 */
export const SCAN_HEAD_LINES = 30;

/** 第 140 项：目录最多扫这么多个文件。 */
export const SCAN_FILE_LIMIT = 200;

export interface MemoryPaths {
  globalDir: string;
  projectDir: string;
  sessionsDir: string;
}

export function memoryPaths(workspaceRoot: string): MemoryPaths {
  const globalDir = paths.memoryDir;
  const projectDir = join(globalDir, projectSlug(workspaceRoot));
  return { globalDir, projectDir, sessionsDir: join(projectDir, "sessions") };
}

/**
 * 一条记忆卡片。
 *
 * 三个字段（第 66 项）：
 *   name        文件名同源的短标识
 *   description **一行**描述。🔴 它的用途是"以后的对话靠它判断这条相不相关"，
 *               所以必须具体——写"关于配置的事"等于没写。
 *   type        四类型闭集之一
 */
export interface MemoryCard {
  name: string;
  description: string;
  type: MemoryType;
  /** frontmatter 之后的正文。 */
  body: string;
}

export interface MemoryCardFile extends MemoryCard {
  path: string;
  scope: MemoryScope;
  /** 文件修改时间，召回时按新→旧排序用（第 140 项）。 */
  mtimeMs: number;
}

// ── 解析与渲染 ──────────────────────────────────────────────────────


/**
 * 解析一张卡片。**认不出来的返回 undefined**，由调用方计数并报出来
 * （Fail loud：跳过的数量要出现在输出里，不许埋进日志）。
 */
export function parseCard(text: string): MemoryCard | undefined {
  // 🔴 边界走公共那一份（`skills/yamlish.ts`）——这条正则原来在三个文件里各写一遍。
  const split = splitFrontmatterText(text);
  if (split === undefined) return undefined;

  const fields = parseFrontmatter(split.front);
  const name = fields["name"];
  const description = fields["description"];
  const type = fields["type"];
  if (name === undefined || description === undefined) return undefined;
  if (type === undefined || !ALL_TYPES.includes(type)) return undefined;

  return { name, description, type: type as MemoryType, body: split.body.trim() };
}

/**
 * 极简 frontmatter 解析：只认 `键: 值` 和一层缩进的嵌套。
 *
 * 不引 YAML 库的理由和别处一样——我们只写、也只读自己这一种形状，
 * 引一个通用解析器换来的是它的全部边角行为，而不是更强的保证。
 * `metadata.type` 这种嵌套一层的写法会被拍平成 `type`，够用。
 */
function parseFrontmatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const value = (match[2] ?? "").trim();
    if (value === "") continue; // `metadata:` 这种只起头的行，跳过取它下面的子项
    out[match[1] as string] = stripQuotes(value);
  }
  return out;
}

function stripQuotes(value: string): string {
  const first = value[0];
  return (first === '"' || first === "'") && value.endsWith(first) && value.length > 1
    ? value.slice(1, -1)
    : value;
}

export function renderCard(card: MemoryCard): string {
  return [
    "---",
    `name: ${card.name}`,
    `description: ${card.description}`,
    "metadata:",
    `  type: ${card.type}`,
    "---",
    "",
    card.body.trim(),
    "",
  ].join("\n");
}

// ── 扫描 ────────────────────────────────────────────────────────────

export interface ScanResult {
  cards: MemoryCardFile[];
  /** 🔴 认不出来的卡片数。必须报给用户，不许静默跳过。 */
  unreadable: number;
  /** 因为超过 200 个上限被丢掉的数量（第 140 项）。同样必须报。 */
  truncated: number;
}

/**
 * 扫一个作用域下的卡片，**只读每个文件的前 30 行**（第 140 项）。
 *
 * 排序按修改时间新→旧：新写的记忆更可能相关，上限截断时先保住它们。
 */
export function scanCards(dir: string, scope: MemoryScope, limit = SCAN_FILE_LIMIT): ScanResult {
  if (!existsSync(dir)) return { cards: [], unreadable: 0, truncated: 0 };

  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".md") && n !== INDEX_FILE);
  } catch {
    return { cards: [], unreadable: 0, truncated: 0 };
  }

  const found: MemoryCardFile[] = [];
  let unreadable = 0;

  for (const name of names) {
    const path = join(dir, name);
    let head: string;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
      head = readHead(path, SCAN_HEAD_LINES);
    } catch {
      unreadable += 1;
      continue;
    }
    const card = parseCard(head);
    if (card === undefined) {
      unreadable += 1;
      continue;
    }
    found.push({ ...card, path, scope, mtimeMs });
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const truncated = Math.max(0, found.length - limit);
  return { cards: found.slice(0, limit), unreadable, truncated };
}

/** 只读前 n 行。整份读进来再切等于没省（记忆卡片可能很长）。 */
function readHead(path: string, n: number): string {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  if (lines.length <= n) return text;
  // 前 30 行里 frontmatter 一定读全了；正文截断不影响 parseCard。
  return `${lines.slice(0, n).join("\n")}\n---\n`;
}

// ── 第 137 项：写入防重的相似度比对 ─────────────────────────────────

/**
 * 两段文字有多像，0–1。
 *
 * 🔴 **故意用词面重合度而不是向量余弦**。算嵌入余弦（常见阈值 0.92）更准，
 * 但那要养一条嵌入调用链；而这件事的判据本来就粗——
 * "模型是不是把刚写过的东西又写了一遍"，词面重合已经足够判。
 * 而且这是第 50 项说的那类"每次答案都一样"的决策，**必须是确定性代码**，
 * 不该再花一次模型调用。
 */
export function similarity(a: string, b: string): number {
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared += 1;
  // Jaccard：交集 / 并集。
  return shared / (setA.size + setB.size - shared);
}

/** 中文按字切、西文按词切——中文没有空格，按空格切等于整句一个 token。 */
function tokenize(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/\s+/g, " ");
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9_]+|[一-鿿]/g)) {
    tokens.add(match[0]);
  }
  return tokens;
}

/** 第 137 项那道阈值。比常见的 0.92 松一点——词面重合天然比向量余弦低。 */
export const SIMILAR_ENOUGH = 0.75;

/**
 * 新卡片是不是和已有的某张太像。返回那张已有的，没有就 undefined。
 *
 * 比的是**描述 + 正文**：只比描述会漏掉"换个说法描述同一件事"，
 * 只比正文会漏掉"正文写法不同但讲的是同一条规则"。
 */
export function findSimilarCard(
  existing: readonly MemoryCardFile[],
  candidate: MemoryCard,
  threshold = SIMILAR_ENOUGH,
): MemoryCardFile | undefined {
  const text = `${candidate.description}\n${candidate.body}`;
  let best: MemoryCardFile | undefined;
  let bestScore = threshold;
  for (const card of existing) {
    const score = similarity(text, `${card.description}\n${card.body}`);
    if (score >= bestScore) {
      best = card;
      bestScore = score;
    }
  }
  return best;
}

// ── 目录页 ──────────────────────────────────────────────────────────

/**
 * 第 65 项：目录页整份进系统提示，所以要有硬顶。
 * 数值沿用成熟实现：注入时截断 200 行 / 25KB 并附警告。
 */
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25_000;

export interface IndexPage {
  text: string;
  /** 🔴 被截断了就要在注入的内容里明说，不许悄悄截。 */
  truncated: boolean;
}

export function readIndexPage(dir: string): IndexPage | undefined {
  const file = join(dir, INDEX_FILE);
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (text.trim() === "") return undefined;

  let truncated = false;
  const lines = text.split("\n");
  if (lines.length > INDEX_MAX_LINES) {
    text = lines.slice(0, INDEX_MAX_LINES).join("\n");
    truncated = true;
  }
  if (Buffer.byteLength(text, "utf8") > INDEX_MAX_BYTES) {
    text = Buffer.from(text, "utf8").subarray(0, INDEX_MAX_BYTES).toString("utf8");
    truncated = true;
  }
  return { text: text.trimEnd(), truncated };
}

/** 这个路径在不在记忆目录里——第 178 项的工具沙箱和第 137 项的防重钩子都要问。 */
export function isInsideMemoryDir(path: string): boolean {
  const normalized = fileIdentityKey(path);
  return normalized.startsWith(fileIdentityKey(paths.memoryDir));
}

// 🔴 第 250 项：文件身份的判据走 `paths.ts` 的 `fileIdentityKey`，这里不再自己写一份。
// 沙箱边界和「读过文件账本」「检查点」必须用同一个键，否则同一个文件在三处算三个身份。

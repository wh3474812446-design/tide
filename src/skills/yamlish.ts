/**
 * 够用的 YAML 子集解析 —— 给技能的 frontmatter 用（第 105 项）
 *
 * ## 为什么又写一个
 *
 * 项目里已经有两处 frontmatter 解析，但**要的东西不一样**，不是重复实现：
 *
 *   `memory/store.ts`   把嵌套**拍平成单值**（记忆卡片的 `metadata.type` 就该那样）
 *   `rules/discover.ts` 只取一个 `paths` 列表
 *   这里              要**完整的嵌套结构**——`arguments` 是对象列表、`hooks` 是任意结构
 *
 * 强行统一会做出一个三家都不完全满足的东西。主提示词里那条"三行相似的代码
 * 好过一个过早的抽象"在这里正好适用。**如果出现第四处，再考虑提取。**
 *
 * ## 为什么不引 YAML 库
 *
 * 和项目里别处一样的理由：我们只写、也只读自己这一种形状，
 * 引一个通用解析器换来的是它的**全部边角行为**（锚点、多文档、各种标量类型），
 * 而不是更强的保证。零依赖也是第 121 项打包方式的前提。
 *
 * ## 支持什么
 *
 *   键: 值                  字符串／布尔／数字
 *   键: [a, b]              内联列表
 *   键:                     缩进块（列表或映射）
 *     - a
 *     - 键: 值
 *   键:                     🔴 **顶格块序列**（和键同缩进）——标准 YAML 最常见的写法，
 *   - a                        2026-08-04 之前整段被静默丢掉，见 `childIndent`
 *   # 注释                  整行注释
 *   "带引号的值"            单双引号都认
 *
 * **不支持**：多行标量（`|`／`>`）、锚点引用、多文档。碰到了当普通字符串处理。
 */

export type YamlValue = string | boolean | number | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
}

/** 拆出有效行（去空行和整行注释），记住每行缩进。 */
function scan(source: string): Line[] {
  const out: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    // 整行注释才算注释。值里面的 `#` 保留——`description: 用 #标签 归类` 是合法的。
    const withoutComment = /^\s*#/.test(raw) ? "" : raw;
    if (withoutComment.trim() === "") continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    out.push({ indent, text: withoutComment.trim() });
  }
  return out;
}

function stripQuotes(value: string): string {
  const first = value[0];
  if ((first === '"' || first === "'") && value.length > 1 && value.endsWith(first)) {
    return value.slice(1, -1);
  }
  return value;
}

/** 把一个标量文本转成合适的类型。 */
function toScalar(raw: string): YamlValue {
  const value = raw.trim();
  if (value === "") return "";
  // 带引号的一律当字符串——`version: "1.0"` 不该变成数字 1。
  const first = value[0];
  if (first === '"' || first === "'") return stripQuotes(value);

  if (value === "true" || value === "yes") return true;
  if (value === "false" || value === "no") return false;
  if (value === "null" || value === "~") return "";
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);

  // 内联列表 `[a, b]`
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (inner === "") return [];
    return inner.split(",").map((p) => toScalar(p.trim()));
  }
  return value;
}

/**
 * 🔴 **一个键底下的块序列，允许和这个键同缩进**（2026-08-04 第三轮审出来的）。
 *
 * ## 病灶
 *
 * 原来一律要求子块缩进**严格大于**父键，于是标准 YAML 里最常见的顶格写法：
 *
 * ```yaml
 * allowed-tools:
 * - read_file
 * - search_code
 * ```
 *
 * 整段被丢掉，**而且不报任何 problem**。两处后果都是 fail-open：
 *
 *   · **子助手**：`allowedTools` 成 `undefined` → 工具池不收窄 →
 *     `definition.ts` 自己写的那句话当场成真——
 *     「你以为派出去的是那个配了只读工具池的『审查员』，
 *     实际派出去的是个默认全权限的通用助手」；
 *   · **技能**：`paths` 成 `[]` → `discover.ts` 里 `patterns.length === 0` 判"不限定" →
 *     本来只在某个目录生效的技能**在所有目录无条件生效**。
 *
 * 更难查的是**同一份 YAML 在两处行为不一致**：`rules/discover.ts` 自己那套解析
 * **认**顶格列表，只有走 yamlish 的技能／子助手不认。
 *
 * ## 判据
 *
 * 只有「下一行正好是同缩进的 `- ` 列表项」才放宽。别的一律照旧要求更深缩进——
 * 放宽成"同缩进就算子块"会把后面的兄弟键也吞进来。
 * 列表循环本身会在遇到非 `- ` 行时停下，所以兄弟键照常收得回来。
 */
function childIndent(lines: Line[], next: number, parentIndent: number): number {
  const line = lines[next];
  if (line === undefined) return parentIndent + 1;
  const isListItem = line.text.startsWith("- ") || line.text === "-";
  return isListItem && line.indent === parentIndent ? parentIndent : parentIndent + 1;
}

/**
 * 解析从 `start` 开始、缩进不小于 `indent` 的一个块。
 * 返回解析结果和下一个没消费的行号。
 */
function parseBlock(lines: Line[], start: number, indent: number): [YamlValue, number] {
  if (start >= lines.length) return ["", start];
  const first = lines[start] as Line;

  // ── 列表 ──
  if (first.text.startsWith("- ") || first.text === "-") {
    const items: YamlValue[] = [];
    let i = start;
    while (i < lines.length) {
      const line = lines[i] as Line;
      if (line.indent < indent || !(line.text.startsWith("- ") || line.text === "-")) break;
      const rest = line.text === "-" ? "" : line.text.slice(2).trim();

      // `- 键: 值` —— 这一项是个对象，它后面缩进更深的行也属于它。
      const kv = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(rest);
      if (kv !== null) {
        const obj: Record<string, YamlValue> = {};
        const key = kv[1] as string;
        const inline = (kv[2] ?? "").trim();
        let next = i + 1;
        if (inline === "") {
          const [value, consumed] = parseBlock(lines, next, childIndent(lines, next, line.indent));
          obj[key] = value;
          next = consumed;
        } else {
          obj[key] = toScalar(inline);
        }
        // 同一项里后续的兄弟键（缩进比 `-` 深）。
        while (next < lines.length) {
          const sibling = lines[next] as Line;
          if (sibling.indent <= line.indent) break;
          const skv = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(sibling.text);
          if (skv === null) break;
          const sKey = skv[1] as string;
          const sInline = (skv[2] ?? "").trim();
          if (sInline === "") {
            const [value, consumed] = parseBlock(
              lines,
              next + 1,
              childIndent(lines, next + 1, sibling.indent),
            );
            obj[sKey] = value;
            next = consumed;
          } else {
            obj[sKey] = toScalar(sInline);
            next += 1;
          }
        }
        items.push(obj);
        i = next;
        continue;
      }

      if (rest === "") {
        // `-` 独占一行，值在下面缩进块里。
        const [value, consumed] = parseBlock(lines, i + 1, line.indent + 1);
        items.push(value);
        i = consumed;
        continue;
      }
      items.push(toScalar(rest));
      i += 1;
    }
    return [items, i];
  }

  // ── 映射 ──
  const map: Record<string, YamlValue> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i] as Line;
    if (line.indent < indent) break;
    const kv = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(line.text);
    if (kv === null) {
      // 认不出的行跳过。不抛——一份技能里写错一行不该让整个技能加载失败，
      // 缺了哪个字段自然会在校验那一步被点出来。
      i += 1;
      continue;
    }
    const key = kv[1] as string;
    const inline = (kv[2] ?? "").trim();
    if (inline !== "") {
      map[key] = toScalar(inline);
      i += 1;
      continue;
    }
    // 同缩进的块序列也算这个键的值（见 `childIndent` 上方注释）。
    const [value, consumed] = parseBlock(lines, i + 1, childIndent(lines, i + 1, line.indent));
    map[key] = value;
    i = consumed;
  }
  return [map, i];
}

/** 解析一段 frontmatter 文本。 */
export function parseYamlish(source: string): Record<string, YamlValue> {
  const lines = scan(source);
  if (lines.length === 0) return {};
  const [value] = parseBlock(lines, 0, 0);
  return typeof value === "object" && !Array.isArray(value) ? value : {};
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * 🔴 **「frontmatter 到哪儿结束」的判据，只此一份**（2026-08-04 第四轮收的）。
 *
 * 这条正则原来**逐字相同地存在三份**：这里、`rules/discover.ts:57`、
 * `memory/store.ts:107`。只改一处的后果是 fail-open，而且方向最坏——
 * 比如哪天给这里补上 BOM 容忍（`﻿---`），规则那一侧照旧抠不出 frontmatter
 * → `paths` 成空 → `pathsMatch([])` 返回 true →
 * **一份只该在某个子树里生效的规则，在所有目录里无条件生效，且一句话都不说**。
 *
 * ⚠️ **只收边界这一层，取值解析没合并**：三边要的东西根本不同
 * （记忆卡片要把嵌套拍平成单值、规则要的恰恰是一个列表），
 * `rules/discover.ts` 那段注释把"为什么不能共用取值解析"写清楚了。
 *
 * @returns 没有 frontmatter 时返回 `undefined`——那是"这份文件没写"，不是"写错了"。
 */
export function splitFrontmatterText(text: string): { front: string; body: string } | undefined {
  const match = FRONTMATTER.exec(text);
  if (match === null) return undefined;
  return { front: match[1] ?? "", body: match[2] ?? "" };
}

/** 切开 frontmatter 和正文。没有 frontmatter 时字段为空、正文是全文。 */
export function splitFrontmatter(text: string): {
  fields: Record<string, YamlValue>;
  body: string;
} {
  const split = splitFrontmatterText(text);
  if (split === undefined) return { fields: {}, body: text };
  return { fields: parseYamlish(split.front), body: split.body };
}

// ── 取值的小工具（把 YamlValue 收成想要的类型）──────────────────────

export function asString(value: YamlValue | undefined): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? undefined : value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

export function asBoolean(value: YamlValue | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "yes") return true;
    if (v === "false" || v === "no") return false;
  }
  return fallback;
}

/** 列表字段：既认 YAML 列表，也认逗号分隔的一行（写法宽松点，少一类挫败）。 */
export function asStringList(value: YamlValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => asString(v)).filter((v): v is string => v !== undefined);
  }
  const single = asString(value);
  if (single === undefined) return [];
  return single
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

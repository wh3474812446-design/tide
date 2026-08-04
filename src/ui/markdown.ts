/**
 * markdown 解析 —— 第 149 项
 *
 * ## 「单一事实来源」是这一项的要害
 *
 * 这一层是个极简的 headless 解析核心：解析配置的**单一事实来源**，
 * 保证分析与渲染 1:1。
 *
 * 防的是这样一类 bug：**用来"分析"的解析和用来"渲染"的解析不是同一份**。
 * 比如高亮模块自己数了一遍代码围栏、渲染器又数了一遍，两边规则差一点，
 * 结果就是"看见的和检测到的对不上"——这类 bug 极难查，因为两边单独看都没错。
 * 所以这个文件是**唯一**允许解析 markdown 的地方，
 * 以后的高亮、表格布局、链接提取（第 154 项）全部消费这里吐出来的块。
 *
 * ## 🔴 单个波浪线不算删除线
 *
 * 第 149 项点名的实测坑：模型很爱写 `~**10%**` 这种，
 * 按标准 markdown `~…~` 是删除线，会把后面一整段吃掉。
 * 这里**只认 `~~双波浪线~~`**，单个波浪线一律当普通字符。
 *
 * ## 不引第三方库
 *
 * 和 `src/prompt/engine.ts` 那个模板引擎同一个理由：需要的子集很小、
 * 规则要自己说了算（上面那条波浪线规则就是标准 markdown 没有的），
 * 引一个通用库反而要绕过它的默认行为。
 *
 * ⚠️ 语法高亮、表格用 Ink 布局组件排版、横向溢出滚动**不在这里**——
 * 那是第 154 项，仍在阶段 6 的待补清单上。本文件只负责把结构解析出来。
 */

// ── 行内 ────────────────────────────────────────────────────────────

export const SpanKind = {
  Text: "text",
  Bold: "bold",
  Italic: "italic",
  Code: "code",
  Strike: "strike",
} as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

export interface Span {
  kind: SpanKind;
  text: string;
}

/**
 * 行内标记。顺序即优先级，**代码排第一**——
 * 反引号里的东西是字面量，里面的 `**` 不该被当成加粗。
 *
 * 🔴 删除线那条写成 `~~…~~`（两个波浪线），单个的匹配不上——这就是第 149 项那条规则。
 */
const INLINE_PATTERN = new RegExp(
  [
    "(`+)([\\s\\S]*?)\\1", // 1,2: 行内代码
    "\\*\\*([\\s\\S]+?)\\*\\*", // 3: 加粗
    "~~([\\s\\S]+?)~~", // 4: 删除线（必须两个波浪线）
    "(?<![*\\w])\\*([^*\\n]+?)\\*(?!\\*)", // 5: 斜体（星号）
    "(?<![_\\w])_([^_\\n]+?)_(?![_\\w])", // 6: 斜体（下划线）
  ].join("|"),
  "g",
);

export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  let cursor = 0;

  INLINE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > cursor) {
      spans.push({ kind: SpanKind.Text, text: text.slice(cursor, match.index) });
    }
    if (match[2] !== undefined) spans.push({ kind: SpanKind.Code, text: match[2] });
    else if (match[3] !== undefined) spans.push({ kind: SpanKind.Bold, text: match[3] });
    else if (match[4] !== undefined) spans.push({ kind: SpanKind.Strike, text: match[4] });
    else if (match[5] !== undefined) spans.push({ kind: SpanKind.Italic, text: match[5] });
    else if (match[6] !== undefined) spans.push({ kind: SpanKind.Italic, text: match[6] });
    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) spans.push({ kind: SpanKind.Text, text: text.slice(cursor) });
  return spans.length > 0 ? spans : [{ kind: SpanKind.Text, text }];
}

// ── 块 ──────────────────────────────────────────────────────────────

export const BlockKind = {
  Paragraph: "paragraph",
  Heading: "heading",
  List: "list",
  Code: "code",
  Quote: "quote",
  Rule: "rule",
  Table: "table",
} as const;
export type BlockKind = (typeof BlockKind)[keyof typeof BlockKind];

export type Block =
  | { kind: typeof BlockKind.Paragraph; spans: Span[] }
  | { kind: typeof BlockKind.Heading; level: number; spans: Span[] }
  | { kind: typeof BlockKind.List; ordered: boolean; items: Span[][] }
  /** 代码块原样保留，**不解析行内**——里面的星号是代码不是加粗。 */
  | { kind: typeof BlockKind.Code; lang: string; lines: string[] }
  | { kind: typeof BlockKind.Quote; spans: Span[] }
  | { kind: typeof BlockKind.Rule }
  | { kind: typeof BlockKind.Table; header: string[]; rows: string[][] };

const FENCE = /^\s*(`{3,}|~{3,})\s*(\S*)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const RULE = /^\s*([-*_])\s*(\1\s*){2,}$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const TABLE_SEP = /^\s*\|[\s:|-]+\|\s*$/;

/**
 * 把一段文字解析成块。**整个程序里只有这一个 markdown 解析入口。**
 */
export function parseMarkdown(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    blocks.push({ kind: BlockKind.Paragraph, spans: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // ── 代码围栏 ──
    const fence = FENCE.exec(line);
    if (fence) {
      flushParagraph();
      const marker = fence[1] as string;
      const body: string[] = [];
      i += 1;
      // 没有收尾围栏就一直吃到结尾——流式输出里半截代码块很常见，
      // 当成"还没写完的代码块"渲染，比把剩下的全当正文好。
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith(marker[0]!.repeat(3))) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      blocks.push({ kind: BlockKind.Code, lang: fence[2] ?? "", lines: body });
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }

    if (RULE.test(line)) {
      flushParagraph();
      blocks.push({ kind: BlockKind.Rule });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      blocks.push({
        kind: BlockKind.Heading,
        level: (heading[1] ?? "#").length,
        spans: parseInline(heading[2] ?? ""),
      });
      continue;
    }

    const quote = QUOTE.exec(line);
    if (quote) {
      flushParagraph();
      const body = [quote[1] ?? ""];
      while (i + 1 < lines.length) {
        const next = QUOTE.exec(lines[i + 1] ?? "");
        if (!next) break;
        body.push(next[1] ?? "");
        i += 1;
      }
      blocks.push({ kind: BlockKind.Quote, spans: parseInline(body.join("\n")) });
      continue;
    }

    // ── 表格 ──
    // 判据是"这一行和下一行都像表格"，避免把正文里一句带竖线的话当成表格。
    if (TABLE_ROW.test(line) && TABLE_SEP.test(lines[i + 1] ?? "")) {
      flushParagraph();
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i] ?? "")) {
        rows.push(splitRow(lines[i] ?? ""));
        i += 1;
      }
      i -= 1;
      blocks.push({ kind: BlockKind.Table, header, rows });
      continue;
    }

    // ── 列表 ──
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      flushParagraph();
      const isOrdered = ordered !== null;
      const items: Span[][] = [parseInline((bullet?.[1] ?? ordered?.[1]) ?? "")];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1] ?? "";
        const nextItem = isOrdered ? ORDERED.exec(nextLine) : BULLET.exec(nextLine);
        if (!nextItem) break;
        items.push(parseInline(nextItem[1] ?? ""));
        i += 1;
      }
      blocks.push({ kind: BlockKind.List, ordered: isOrdered, items });
      continue;
    }

    paragraph.push(line);
  }

  flushParagraph();
  return blocks;
}

function splitRow(line: string): string[] {
  const inner = TABLE_ROW.exec(line)?.[1] ?? "";
  return inner.split("|").map((cell) => cell.trim());
}

/**
 * 快速探测：这段文字里到底有没有 markdown 标记。
 *
 * fast path：无 markdown 语法的纯文本跳过完整 lexer，只采样前 500 字符探测。
 * 模型的回复里有大量纯文字段落，对它们跑完整解析纯属浪费。
 */
export function hasMarkdown(text: string): boolean {
  const sample = text.length > 500 ? text.slice(0, 500) : text;
  return /[*_`~#>|]|^\s*[-+]\s|\d+[.)]\s/m.test(sample);
}

/**
 * markdown 渲染 —— 第 149 项的"渲染层"
 *
 * 和 `markdown.ts` 分开是有意的分层：
 * 一个 headless 的解析核心 + 一个渲染器。**渲染器不许自己解析**，
 * 它只消费 `parseMarkdown` 吐出来的块——这就是第 149 项"单一事实来源"的落地方式。
 *
 * ## 第 154 项的进度（2026-07-28）
 *
 * ✅ **表格用 Ink 布局组件排版**（见下面 `BlockKind.Table` 那一段）。
 *
 * ✅ **代码高亮懒加载**（第 190 项定了用 highlight.js；第 192 项定了直连它、映射自己写）。
 *    实现在 `highlight.ts`，那里写清了为什么必须**同步**加载。
 *
 * 🔴 **横向溢出「更多 →」+ 左右键横向滚动：第 191 项定了不做。**
 *    原因是它和第 31 项撞：markdown 只在**已冻结的滚动区**里渲染
 *    （`ui/app.ts` 的 `<Static>`），那些行已经交给终端、我们再也重绘不了，
 *    左右键滚不动。只画一个按了没反应的「更多 →」比不画更糟。
 *    表格超宽就让终端自己换行。**想加之前先看第 191 项。**
 */

import React from "react";
import { Box, Text } from "ink";
import { BlockKind, SpanKind, parseMarkdown, hasMarkdown, type Block, type Span } from "./markdown.ts";
import { highlightCode } from "./highlight.ts";
import type { Theme } from "./theme.ts";

const h = React.createElement;

/**
 * 判断一行有没有被上过色。
 * 写成具名常量而不是把裸 ESC 埋进源码——裸控制字符在编辑器里看不见，
 * 一次误编辑就会静默失效（和 `ui/app.ts` 里那两个 BEL/ESC 同一个理由）。
 */
const ESC = String.fromCharCode(27);

function renderSpans(spans: readonly Span[], theme: Theme): React.ReactNode[] {
  return spans.map((span, i) => {
    switch (span.kind) {
      case SpanKind.Bold:
        return h(Text, { key: i, bold: true }, span.text);
      case SpanKind.Italic:
        return h(Text, { key: i, italic: true }, span.text);
      case SpanKind.Strike:
        return h(Text, { key: i, strikethrough: true }, span.text);
      case SpanKind.Code:
        return h(Text, { key: i, color: theme.accent }, span.text);
      default:
        return h(Text, { key: i }, span.text);
    }
  });
}

function renderBlock(block: Block, key: number, theme: Theme): React.ReactNode {
  switch (block.kind) {
    case BlockKind.Heading:
      return h(
        Text,
        { key, bold: true, color: theme.accent },
        `${"#".repeat(block.level)} `,
        ...renderSpans(block.spans, theme),
      );

    case BlockKind.List:
      return h(
        Box,
        { key, flexDirection: "column" },
        ...block.items.map((item, i) =>
          h(Text, { key: i }, `  ${block.ordered ? `${i + 1}.` : "•"} `, ...renderSpans(item, theme)),
        ),
      );

    case BlockKind.Code: {
      /**
       * 第 154 项 + 第 190 项：代码高亮，**懒加载**（细节见 `highlight.ts`）。
       *
       * ⚠️ 整块一起高亮、再按行切开，**不是逐行分别高亮**。
       * 逐行的话，跨行的字符串、注释、模板串会被切断——
       * 高亮器看到的是一行孤立的文本，判不出它其实还在一个字符串里。
       *
       * 上不了色就原样返回（`highlightCode` 自己兜住了），所以这里不用判。
       */
      const highlighted = highlightCode(block.lines.join("\n"), block.lang).split("\n");
      return h(
        Box,
        { key, flexDirection: "column", marginY: 1, paddingLeft: 2 },
        ...highlighted.map((line, i) =>
          // 高亮过的行本身带 ANSI，不能再套 `color`——那会把里面的颜色覆盖掉。
          // 没高亮成的（原样返回）才走 muted，保持原来那个观感。
          line.includes(ESC) ? h(Text, { key: i }, line || " ") : h(Text, { key: i, color: theme.muted }, line || " "),
        ),
      );
    }

    case BlockKind.Quote:
      return h(
        Text,
        { key, color: theme.muted },
        "│ ",
        ...renderSpans(block.spans, theme),
      );

    case BlockKind.Rule:
      return h(Text, { key, color: theme.muted }, "─".repeat(40));

    case BlockKind.Table: {
      /**
       * 第 154 项：**表格用布局组件排版，不画字符画。**
       *
       * 决策的理由原文：「第 98 项已定用 Ink，它本来就有布局能力，
       * 字符画表格遇到中文宽度会错位」。
       *
       * 🔴 落法是**列优先**：一列一个 `Box`（纵向装它的表头和所有单元格），
       * 外层横向把这些列排开。这样每一列的宽度由 Yoga 按"这一列最宽的格子"
       * 自动算出来——**我们一个字符宽度都不用自己数**。
       *
       * 为什么这一点是要害：自己数宽度就得自己判断"这个字占几列"，
       * 而中日韩字符、emoji、组合字符各有各的规矩，自己那份判断迟早和终端不一致，
       * 表现就是表格错位。Ink 内部用的是 `string-width`／`widest-line`
       * （见它的 package.json），和它渲染时用的是同一套度量——
       * 把宽度计算交给它，就不存在"两份规则对不上"这回事了。
       */
      const columnCount = Math.max(
        block.header.length,
        ...block.rows.map((row) => row.length),
      );
      /**
       * 🔴 **每一格都必须正好占一行**（`wrap="truncate"`）。
       *
       * 列优先布局有个要命的前提：**每一列的行数必须相等**，
       * 不然第 2 列的第 3 格会和第 1 列的第 4 格并排——从那一行往下整表错位。
       *
       * 而默认的换行会打破这个前提：终端一窄、某个中文单元格换成两行，
       * 那一列就比别的列高一行。终端窄 + 中文单元格恰恰是这个项目的常态。
       *
       * 截断而不是换行，是因为「每格一行」能让"列高相等"这件事
       * **结构上成立**，不用靠任何宽度计算去维持——而第 154 项的要害
       * 正是"我们一个字符宽度都不自己数"（上面那段注释）。
       * 溢出不做横向滚动是第 191 项已经拍过的，截断和它是一路的。
       */
      const cell = (text: string, opts: { bold?: boolean; key?: number } = {}) =>
        h(
          Text,
          {
            ...(opts.key === undefined ? {} : { key: opts.key }),
            ...(opts.bold === true ? { bold: true } : {}),
            wrap: "truncate" as const,
          },
          text,
        );
      return h(
        Box,
        { key, flexDirection: "row", columnGap: 2 },
        ...Array.from({ length: columnCount }, (_, col) =>
          h(
            Box,
            { key: col, flexDirection: "column", flexShrink: 1 },
            cell(block.header[col] ?? "", { bold: true }),
            ...block.rows.map((row, i) => cell(row[col] ?? "", { key: i })),
          ),
        ),
      );
    }

    default:
      return h(Text, { key }, ...renderSpans(block.spans, theme));
  }
}

export interface MarkdownProps {
  text: string;
  theme: Theme;
}

export function Markdown(props: MarkdownProps): React.ReactElement {
  const { text, theme } = props;
  // fast path：没有任何标记就别跑解析。
  if (!hasMarkdown(text)) return h(Text, null, text);
  const blocks = parseMarkdown(text);
  return h(Box, { flexDirection: "column" }, ...blocks.map((b, i) => renderBlock(b, i, theme)));
}

// ⚠️ 这里原先有一对 displayWidth / pad，是画字符画表格时自己数字符宽度用的。
// 第 154 项把表格换成 Ink 布局组件之后它们就没有调用方了——一并删掉，不留着"以后也许用得上"。
// 留着的下场是下次有人量宽度时顺手捡起它，于是项目里又多了一份和 Ink 内部不一致的宽度规则。

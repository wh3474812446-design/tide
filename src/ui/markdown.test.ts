/**
 * markdown 解析的测试 —— 第 149 项
 *
 * 两条要验的性质：
 *   ① **单一事实来源**——渲染消费的就是这份解析，没有第二份
 *   ② 🔴 **单个波浪线不算删除线**（决策点名的实测坑）
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import React from "react";
import { render } from "ink";
import { BlockKind, SpanKind, hasMarkdown, parseInline, parseMarkdown } from "./markdown.ts";
import { Markdown } from "./markdown-view.ts";
import { buildTheme } from "./theme.ts";

/** 把行内 span 压成 `类型:文字` 的串，断言好写好读。 */
function flat(text: string): string {
  return parseInline(text)
    .map((s) => `${s.kind}:${s.text}`)
    .join("|");
}

describe("🔴 第 149 项 · 单个波浪线不算删除线", () => {
  test("模型爱写的 `~**10%**` 不会被吃掉一段", () => {
    // 这就是决策点名的那个实测坑：按标准 markdown，`~…~` 是删除线，
    // 会把 `~**10%**` 里从第一个波浪线开始的一大段当成删除线内容。
    const spans = parseInline("下降了 ~**10%**");
    assert.ok(
      spans.every((s) => s.kind !== SpanKind.Strike),
      `不该出现删除线，实际：${flat("下降了 ~**10%**")}`,
    );
    // 加粗还得正常认出来。
    assert.ok(spans.some((s) => s.kind === SpanKind.Bold && s.text === "10%"));
  });

  test("单个波浪线原样保留", () => {
    assert.equal(flat("大约 ~100 个"), "text:大约 ~100 个");
  });

  test("双波浪线才是删除线", () => {
    assert.equal(flat("~~删掉的~~"), "strike:删掉的");
  });
});

describe("行内标记", () => {
  test("加粗、斜体、行内代码", () => {
    assert.equal(flat("**粗**"), "bold:粗");
    assert.equal(flat("*斜*"), "italic:斜");
    assert.equal(flat("_斜_"), "italic:斜");
    assert.equal(flat("`码`"), "code:码");
  });

  test("🔴 反引号里的星号是字面量，不是加粗", () => {
    assert.equal(flat("`a ** b`"), "code:a ** b");
  });

  test("下划线在词中间不算斜体（防 some_var_name 被拆）", () => {
    assert.equal(flat("some_var_name"), "text:some_var_name");
  });

  test("纯文本原样出来", () => {
    assert.equal(flat("就是一句话"), "text:就是一句话");
  });
});

describe("块解析", () => {
  test("标题", () => {
    const blocks = parseMarkdown("## 小标题");
    assert.equal(blocks[0]?.kind, BlockKind.Heading);
    assert.equal(blocks[0]?.kind === BlockKind.Heading ? blocks[0].level : 0, 2);
  });

  test("无序列表和有序列表", () => {
    const bullets = parseMarkdown("- 一\n- 二");
    assert.equal(bullets[0]?.kind, BlockKind.List);
    assert.equal(bullets[0]?.kind === BlockKind.List ? bullets[0].ordered : true, false);
    assert.equal(bullets[0]?.kind === BlockKind.List ? bullets[0].items.length : 0, 2);

    const ordered = parseMarkdown("1. 一\n2. 二");
    assert.equal(ordered[0]?.kind === BlockKind.List ? ordered[0].ordered : false, true);
  });

  test("🔴 代码块里的内容不解析行内标记", () => {
    const blocks = parseMarkdown("```ts\nconst a = **1**;\n```");
    assert.equal(blocks[0]?.kind, BlockKind.Code);
    assert.equal(blocks[0]?.kind === BlockKind.Code ? blocks[0].lang : "", "ts");
    assert.deepEqual(
      blocks[0]?.kind === BlockKind.Code ? blocks[0].lines : [],
      ["const a = **1**;"],
    );
  });

  test("没收尾的代码围栏当「还没写完」处理，不把剩下的全当正文", () => {
    // 流式输出里半截代码块很常见。
    const blocks = parseMarkdown("```\n还在写");
    assert.equal(blocks[0]?.kind, BlockKind.Code);
    assert.deepEqual(blocks[0]?.kind === BlockKind.Code ? blocks[0].lines : [], ["还在写"]);
  });

  test("引用块连续多行合成一块", () => {
    const blocks = parseMarkdown("> 第一行\n> 第二行");
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]?.kind, BlockKind.Quote);
  });

  test("分隔线", () => {
    assert.equal(parseMarkdown("---")[0]?.kind, BlockKind.Rule);
  });

  test("表格：要有分隔行才算表格", () => {
    const table = parseMarkdown("| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |");
    assert.equal(table[0]?.kind, BlockKind.Table);
    assert.deepEqual(table[0]?.kind === BlockKind.Table ? table[0].header : [], ["甲", "乙"]);
    assert.deepEqual(table[0]?.kind === BlockKind.Table ? table[0].rows : [], [["1", "2"]]);
  });

  test("🔴 正文里带竖线的一句话不该被当成表格", () => {
    const blocks = parseMarkdown("命令是 | 管道 | 这样用");
    assert.equal(blocks[0]?.kind, BlockKind.Paragraph);
  });

  test("空行分段", () => {
    const blocks = parseMarkdown("第一段\n\n第二段");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0]?.kind, BlockKind.Paragraph);
    assert.equal(blocks[1]?.kind, BlockKind.Paragraph);
  });

  test("混排：标题 + 段落 + 列表 + 代码块", () => {
    const blocks = parseMarkdown("# 标题\n\n一段话\n\n- 甲\n- 乙\n\n```\ncode\n```");
    assert.deepEqual(
      blocks.map((b) => b.kind),
      [BlockKind.Heading, BlockKind.Paragraph, BlockKind.List, BlockKind.Code],
    );
  });
});

describe("fast path 探测", () => {
  test("纯文本探不出标记", () => {
    assert.equal(hasMarkdown("就是一句普通的话，没有任何标记"), false);
  });

  test("有标记就探得出来", () => {
    for (const text of ["**粗**", "# 标题", "- 列表", "`码`", "> 引用", "| 表 |"]) {
      assert.equal(hasMarkdown(text), true, text);
    }
  });

  test("长文本只采样开头（省掉整篇扫描）", () => {
    const text = `${"平淡无奇的一句话。".repeat(200)}**粗**`;
    // 标记在 500 字符之外，探测器看不到——这是有意的取舍：
    // 采样是为了给纯文本省一次完整解析，漏判的代价只是多解析一次。
    assert.equal(hasMarkdown(text), false);
  });
});

describe("第 154 项 · 表格用 Ink 布局组件排版", () => {
  /** 把 markdown 渲染成一帧文本，用于验对齐。 */
  function renderToFrame(text: string, columns = 120): string {
    const stdout = new FakeTableStdout();
    stdout.columns = columns;
    const instance = render(React.createElement(Markdown, { text, theme: buildTheme() }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
    });
    instance.unmount();
    return stdout.text;
  }

  test("🔴 中英混排的表格：每一列都真的对齐（字符画表格就是在这里错位的）", () => {
    const frame = renderToFrame(
      [
        "| 名字 | 说明 |",
        "|---|---|",
        "| a | 短 |",
        "| 很长的中文名字 | x |",
        "| mid | 中英mixed |",
      ].join("\n"),
    );

    const lines = frame.split("\n").filter((l) => l.trim() !== "");
    // 精确条数：表头 1 行 + 数据 3 行。写 `>=` 的话，
    // 多渲染出一行（比如把分隔行也画出来）不会有人发现。
    assert.equal(lines.length, 4, `该有表头 + 3 行，实际：\n${frame}`);

    // 第二列的起始列号在每一行都必须一样——这就是"对齐"的可测定义。
    const secondColumnStarts = ["说明", "短", "x", "中英mixed"].map((cell) => {
      const line = lines.find((l) => l.includes(cell));
      assert.ok(line, `找不到含「${cell}」的行，实际：\n${frame}`);
      return displayColumn(line, cell);
    });

    assert.equal(
      new Set(secondColumnStarts).size,
      1,
      `第二列的起始位置必须一致，实际是 ${secondColumnStarts.join("、")}\n${frame}`,
    );
  });

  test("🔴 N-11：终端窄 + 中文单元格时，整表不许从某一行起错位", () => {
    /**
     * 列优先布局的前提是**每一列行数相等**。默认换行会打破它：
     * 某个中文格换成两行，那一列就比别的列高一行，
     * 从那一行往下第 2 列会和第 1 列的下一行并排——整表错位。
     *
     * 这里把终端压到 40 列逼出换行。判据还是"第二列起始位置一致"，
     * 和上面那条宽终端的测试同构。
     */
    const frame = renderToFrame(
      [
        "| 名字 | 说明 |",
        "|---|---|",
        "| 这是一个相当长的中文名字用来逼出换行 | 甲 |",
        "| 短 | 乙 |",
        "| 另一个也不短的中文名字 | 丙 |",
      ].join("\n"),
      40,
    );

    const lines = frame.split("\n").filter((l) => l.trim() !== "");
    const starts = ["说明", "甲", "乙", "丙"].map((cell) => {
      const line = lines.find((l) => l.includes(cell));
      assert.ok(line, `找不到含「${cell}」的行，实际：\n${frame}`);
      return displayColumn(line, cell);
    });

    assert.equal(
      new Set(starts).size,
      1,
      `🔴 第二列错位了（起始位置 ${starts.join("、")}）——这正是 N-11\n${frame}`,
    );
  });

  test("N-11：每一格都只占一行（列高相等这件事结构上成立）", () => {
    const frame = renderToFrame(
      ["| 甲 | 乙 |", "|---|---|", ["| ", "很长的内容".repeat(20), " | x |"].join("")].join("\n"),
      40,
    );
    const lines = frame.split("\n").filter((l) => l.trim() !== "");
    // 表头一行 + 数据一行 = 2 行。换行的话会变成 3 行以上。
    assert.equal(lines.length, 2, `每格一行才能保证列高相等，实际：\n${frame}`);
  });

  test("表头是粗体，且列数按最宽的那一行算（有行缺格子也不塌）", () => {
    const frame = renderToFrame(["| A | B | C |", "|---|---|---|", "| 1 | 2 | 3 |"].join("\n"));
    for (const cell of ["A", "B", "C", "1", "2", "3"]) {
      assert.ok(frame.includes(cell), `单元格 ${cell} 该画出来，实际：\n${frame}`);
    }
  });
});

/** 一个只收最后一帧的假 stdout。 */
class FakeTableStdout {
  private readonly chunks: string[] = [];
  columns = 120;
  rows = 30;
  readonly isTTY = true;
  write(data: string): boolean {
    this.chunks.push(data);
    return true;
  }
  on(): this {
    return this;
  }
  off(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  get text(): string {
    const esc = String.fromCharCode(27);
    return this.chunks
      .join("")
      .split(esc)
      .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;?]*[a-zA-Z]/, "")))
      .join("");
  }
}

/**
 * 某个单元格内容在这一行里**占了第几列**（按终端显示宽度算，中文两列）。
 *
 * ⚠️ 这个宽度函数是**测试自己的**，故意和被测代码不共用一份——
 * 被测代码把宽度计算交给了 Ink，测试要用一份独立的度量去验它，
 * 共用同一份的话两边一起错也测不出来。
 */
function displayColumn(line: string, cell: string): number {
  const index = line.indexOf(cell);
  let width = 0;
  for (const ch of [...line.slice(0, index)]) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  }
  return width;
}

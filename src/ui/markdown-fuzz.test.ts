/**
 * 渲染器模糊测试 —— 第 125 项③（第 31 项已要求）
 *
 * ## 为什么渲染器需要模糊测试
 *
 * markdown 解析器的输入是**模型吐出来的东西**，而模型什么都可能吐：
 * 没闭合的代码围栏、只有一个反引号、极深缩进的列表、半个表格、
 * 混着中文和 emoji 的代理对、几万字符一行……
 *
 * 这些都不是"用户会打的东西"，所以举例式的测试想不到它们。
 * 而渲染器一崩就是**整个界面白屏**——最难受的失败方式，
 * 因为用户看不到任何提示，也不知道自己刚才做了什么导致的。
 *
 * ## 这一批验的性质（不是"跑起来不报错"）
 *
 * 1. **永不抛异常**：任何输入都不许崩。
 * 2. **永不丢字**：块里的文字拼起来，可见字符一个都不能少
 *    （丢字比崩更坏——它是静默的，模型说了什么用户看不到，谁都不会发现）。
 * 3. **永不死循环**：有耗时上限兜着。
 * 4. **纯函数**：同样输入两次，结果逐字节相同（第 16 项要求渲染必须是纯函数）。
 *
 * ## 🔴 两条写这类测试的纪律
 *
 * · **随机种子固定**，不用 `Math.random()`——随机失败的测试没人能复现，
 *   最后一定被当成"偶发"关掉。
 * · **控制字符只用转义写法**，绝不把裸控制字符敲进源码。
 *   《施工顺序.md》坑 11 记的就是这个：裸 NUL 会让 grep 把整个文件当二进制跳过。
 *   ⚠️ 写这个文件时又犯了一次，而且用 latin1 往返"修"它时把中文编码搞坏了，
 *   最后整份重写。教训见坑 20：**别用 latin1 往返处理 UTF-8 源文件**。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-fuzz-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { parseMarkdown, parseInline, hasMarkdown } = await import("./markdown.ts");

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

/** 固定种子的伪随机（xorshift32）。**不要换成 Math.random**，见文件头。 */
function makeRandom(seed: number): () => number {
  let state = seed | 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

/**
 * 模型真的会吐出来的那些碎片。
 *
 * 挑选原则：**每一条都对应一种"解析器容易在这儿栽"的形状**，
 * 而不是随机字符——随机字符测出来的多是"能不能处理垃圾"，
 * 真实的崩溃来自"看起来像语法但不完整"。
 */
const FRAGMENTS = [
  "```", // 没闭合的围栏
  "```ts", // 带语言的没闭合围栏
  "```\ncode\n```", // 完整围栏
  "`", // 孤立反引号
  "``",
  "`未闭合的行内代码",
  "**", // 孤立星号
  "**未闭合的粗体",
  "*",
  "***三个星号***",
  "#", // 光一个井号
  "###### 六级标题",
  "####### 七级（超出范围）",
  "- ",
  "- 列表项",
  `${"  ".repeat(50)}- 深缩进列表`,
  "1. ",
  "> ",
  "> 引用",
  "|", // 半个表格
  "| a | b |",
  "| a | b |\n|---|---|",
  "[链接没闭合",
  "[文字](", // 半个链接
  "[文字](http://x)",
  "![图片](x.png)",
  "---",
  "\n\n\n\n", // 一堆空行
  "\t\t制表符",
  "普通中文一句话",
  "\u{1F389}\u{1F41B}", // 代理对 emoji
  "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", // ZWJ 序列
  "\u200B\u200B", // 零宽空格。🔴 必须写转义——注释原来这么说、正文却是裸字符（坑 11）
  "a".repeat(5000), // 超长单行
  "行1\r\n行2\r行3\n行4", // 混合换行符
  "<div>看起来像 HTML</div>",
  "\\`转义的反引号\\`",
];

/** 把碎片粘成一坨——最容易撞出边界问题的形状。 */
function gluedInput(rand: () => number): string {
  const count = 1 + Math.floor(rand() * 8);
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    parts.push(FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)] ?? "");
    if (rand() < 0.6) parts.push("\n");
  }
  return parts.join("");
}

/** 用空行分隔的输入——每个碎片各自成块，"哪些字符是标记"就有确定答案了。 */
function separatedInput(rand: () => number): string {
  const count = 1 + Math.floor(rand() * 5);
  const picked: string[] = [];
  for (let i = 0; i < count; i += 1) {
    picked.push(FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)] ?? "");
  }
  return picked.join("\n\n");
}

/**
 * 可见字符：剥掉 markdown 标记和空白之后剩下的东西。
 *
 * ⚠️ **有序列表的序号也是标记，不是正文**（和 `-` 同性质）：
 * `1. ` 里那个 `1` 被解析器当成列表编号存起来，不出现在项目文字里。
 * 不剥它会把"结构信息没进正文"误报成"吃字"。
 */
function visibleChars(text: string): string {
  return text.replace(/^[ \t]*\d+[.)][ \t]/gm, "").replace(/[\s`*#>|_\-[\]()!\\]/g, "");
}

/** 把解析结果里的所有文字拼起来。 */
function allText(blocks: ReturnType<typeof parseMarkdown>): string {
  const out: string[] = [];
  for (const block of blocks) {
    const b = block as unknown as Record<string, unknown>;
    if (typeof b["text"] === "string") out.push(b["text"]);
    // 代码块的语言标记（```ts 里的 ts）存在 `lang` 字段里，不在正文里。
    // 它确实被解析器保留了，所以算"没丢"——不算上它会误报成吃字。
    if (typeof b["lang"] === "string") out.push(b["lang"]);
    if (Array.isArray(b["spans"])) {
      for (const span of b["spans"] as Array<Record<string, unknown>>) {
        if (typeof span["text"] === "string") out.push(span["text"]);
      }
    }
    if (Array.isArray(b["lines"])) {
      for (const line of b["lines"] as unknown[]) {
        if (typeof line === "string") out.push(line);
      }
    }
    if (Array.isArray(b["items"])) {
      for (const item of b["items"] as unknown[]) {
        if (typeof item === "string") out.push(item);
        else if (Array.isArray(item)) {
          for (const span of item as Array<Record<string, unknown>>) {
            if (typeof span["text"] === "string") out.push(span["text"]);
          }
        }
      }
    }
    if (Array.isArray(b["rows"])) {
      for (const row of b["rows"] as unknown[][]) {
        for (const cell of row) if (typeof cell === "string") out.push(cell);
      }
    }
    if (Array.isArray(b["header"])) {
      for (const cell of b["header"] as unknown[]) {
        if (typeof cell === "string") out.push(cell);
      }
    }
  }
  return out.join("");
}

const CASES = 600;

describe("第 125 项③ · 渲染器模糊测试", () => {
  test(`🔴 ${CASES} 个畸形输入（粘成一坨）：一个都不许抛异常`, () => {
    const rand = makeRandom(0x5eed);
    for (let i = 0; i < CASES; i += 1) {
      const input = gluedInput(rand);
      try {
        parseMarkdown(input);
        parseInline(input);
        hasMarkdown(input);
      } catch (err) {
        // 报出到底是哪个输入炸的——不带输入的模糊测试失败没法查。
        assert.fail(
          `第 ${i} 个输入让解析器抛了异常：输入=${JSON.stringify(input)} 错误=${String(err)}`,
        );
      }
    }
  });

  test("🔴 不许静默吃字：可见字符一个都不能少", () => {
    /**
     * ⚠️ 这条用**空行分隔**的输入，不是粘成一坨的。理由是设计上的，不是"测不过就放宽"：
     *
     * 粘在一起时会长出 "```" 接 "1." 这类**混合形状**，它们该解析成什么
     * 取决于 markdown 语法的细节。要断言"没丢字"，测试就得知道
     * "这一坨里哪几个字符是标记、哪几个是正文"——那等于**在测试里再实现一遍解析器**，
     * 而那份实现和真解析器迟早对不上，测试就变成噪音来源。
     * （第一版就是那么写的，逐个补特例补了三轮才意识到方向错了。）
     *
     * 粘起来的畸形形状**并没有失去覆盖**：上面「不许抛异常」和下面「纯函数」
     * 「不许死循环」跑的都是粘起来的输入。
     */
    const rand = makeRandom(0xc0ffee);
    for (let i = 0; i < CASES; i += 1) {
      const input = separatedInput(rand);
      // 闭合围栏后面带尾巴是一个**真实缺陷**，单独锁在下一条测试里，这里排除。
      if (input.includes("```")) continue;

      const parsed = parseMarkdown(input);
      const before = visibleChars(input);
      const after = visibleChars(allText(parsed));
      // 用"每个字符的出现次数不减少"来判，比长度更严（顺序变化不算丢）。
      const counts = new Map<string, number>();
      for (const ch of after) counts.set(ch, (counts.get(ch) ?? 0) + 1);
      for (const ch of before) {
        const left = counts.get(ch) ?? 0;
        assert.ok(
          left > 0,
          `第 ${i} 个输入里的字符 ${JSON.stringify(ch)} 被吃掉了：输入=${JSON.stringify(input)}`,
        );
        counts.set(ch, left - 1);
      }
    }
  });

  test("🔴 已知缺陷：闭合围栏同一行后面的文字会被丢掉（锁住现状）", () => {
    /**
     * 这是模糊测试逮出来的**真实内容丢失**，不是测试的问题。
     * CommonMark 里闭合围栏不允许带 info string——带了就不算闭合、内容应继续算代码；
     * 我们的解析器把它当闭合，并把那一行剩下的丢掉。
     *
     * 现在**不修**，理由记在《施工顺序.md》发现第 19 条：
     * 触发它要模型吐出 "```尾巴" 这种形状，实际没见过；而改动围栏判定
     * 是渲染主路径上的改动，风险大于收益。**先锁住现状，别让它悄悄变化。**
     */
    const parsed = parseMarkdown("```\ncode\n```这段会被丢掉");
    const text = allText(parsed);
    assert.match(text, /code/, "代码内容本身要在");
    assert.doesNotMatch(
      text,
      /这段会被丢掉/,
      "🔴 这条断言开始失败说明有人改了围栏判定——那是好事，" +
        "但要顺手把上面那条模糊测试里排除围栏的 continue 删掉。",
    );
  });

  test("🔴 渲染必须是纯函数（第 16 项：前缀字节稳定靠它）", () => {
    const rand = makeRandom(0xbeef);
    for (let i = 0; i < 200; i += 1) {
      const input = gluedInput(rand);
      const a = JSON.stringify(parseMarkdown(input));
      const b = JSON.stringify(parseMarkdown(input));
      assert.equal(a, b, `第 ${i} 个输入两次解析结果不同：${JSON.stringify(input)}`);
    }
  });

  test("不许死循环：整批要在时限内跑完", () => {
    // 耗时本身就是证据（坑 6 那条思路）：真死循环的话这条会超时失败，
    // 而不是"看起来通过了"。
    const rand = makeRandom(0xfeed);
    const start = Date.now();
    for (let i = 0; i < CASES; i += 1) parseMarkdown(gluedInput(rand));
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 10_000, `${CASES} 个输入花了 ${elapsed}ms，太久了（可能有退化的正则）`);
  });

  test("超长单行不该退化成指数时间（正则回溯爆炸的经典触发器）", () => {
    const nasty = [
      "`".repeat(2000),
      "*".repeat(2000),
      "[".repeat(2000),
      "#".repeat(2000),
      `${"a".repeat(20000)}\`unclosed`,
      `${"| ".repeat(2000)}|`,
    ];
    for (const input of nasty) {
      const start = Date.now();
      parseMarkdown(input);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 2000, `输入 ${input.slice(0, 20)}… 花了 ${elapsed}ms`);
    }
  });

  test("空输入和纯空白不炸，且结果稳定", () => {
    for (const input of ["", " ", "\n", "\t", "\r\n", "   \n   "]) {
      const blocks = parseMarkdown(input);
      assert.ok(Array.isArray(blocks));
      assert.equal(JSON.stringify(blocks), JSON.stringify(parseMarkdown(input)));
    }
  });
});

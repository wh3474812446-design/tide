/**
 * 代码高亮的测试 —— 第 154 项 + 第 190 项
 *
 * 🔴 三条最要紧的：
 *   ① **懒加载**——不碰代码块就不该把那个几百毫秒的库拉进来
 *   ② **拿不准就原样返回**——认不出语言、库挂了、终端色深不够，一律不许抛
 *   ③ **半截代码块不许炸**——流式输出里代码写到一半是常态
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { execFileSync } from "node:child_process";

import {
  ansiFromHljsHtml,
  highlightCode,
  highlightFailure,
  resetHighlighterForTest,
} from "./highlight.ts";

const ESC = String.fromCharCode(27);

/**
 * 在一个干净子进程里跑一段代码，**强制开真彩色**。
 *
 * 🔴 为什么"真的上色了没有"必须去子进程验：
 * 我们自己拼 ANSI，而是否上色取决于 `detectColorDepth()`，它会判「stdout 是不是 TTY」——
 * `npm test` 把输出接到管道上时它**一律不上色**。
 * 在本进程里断言"输出带 ANSI"，等于在赌测试是怎么被跑起来的：
 * 直接跑就过、`npm test` 就挂。第一版就是这么挂的。
 * 起一个显式开色的子进程，结论就和跑法无关了。
 *
 * 🔴 `FORCE_COLOR` 用 `"3"`（真彩色）而不是 `"1"`：
 * 按业界惯例 `1` 是 **16 色**，而 16 色档下 `highlightCode` 是**故意不高亮**的
 * （第 150 项：低色终端不上色）。写 `1` 的话这里要验的"真上了色"永远验不到。
 *
 * ⚠️ 这个函数原来传的就是 `"1"`，而当时 `detectColorDepth` **根本不认 FORCE_COLOR 的开档**，
 * 子进程没有 TTY → 拿到的是 `None`；`highlightCode` 又漏判了 `None`，于是照样上了色。
 * **两个 bug 互相抵消，测试一直绿着。** 两个都修好之后，这里必须说真话。
 *
 * 🔴 **必须把继承来的 `NO_COLOR` 中和掉**（2026-08-03 踩的，方法论⑪的新形状）：
 * `NO_COLOR` 在 `detectColorDepth` 里**优先级高于 `FORCE_COLOR`**（第 220 项锁着这条），
 * 所以父进程的 shell 里只要有 `NO_COLOR=1`（不少 CLI 工具会给子进程设），
 * 这里设的 `FORCE_COLOR=3` 就被压掉 → 掉进 `None` 档 → 本组两条测试当场变红，
 * 而**代码一个字都没错**。那正是这个函数的注释里说的"结论与跑法无关"被打脸：
 * 它当时只做到了"和有没有 TTY 无关"，没做到"和调用方的环境无关"。
 *
 * 写 `""` 而不是 `undefined`：坑 21——`{...process.env, X: undefined}` **删不掉**
 * 继承来的环境变量。`detectColorDepth` 判的是"存在且非空"，空串等于没设。
 * 下面第 220 项那组的 `withEnv` 一开始就是这么写的，**这里跟它对齐**。
 */
function inColorSubprocess(body: string): string {
  return execFileSync(process.execPath, ["--input-type=module", "-e", body], {
    encoding: "utf8",
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "3" },
  });
}

// ── 第 192 项：hljs 的 HTML → ANSI，这一层是我们自己写的 ──────────────
//
// 换掉 `cli-highlight` 之后，"把高亮结果变成终端颜色"这件事归我们自己管。
// 它最要命的性质是**保真**：剥掉颜色必须一字不差地还原原文——
// 代码块渲染完了模型还要照着改文件，多一个字少一个字都会让精确匹配失效。

describe("🔴 第 192 项 · class → ANSI 的映射", () => {
  const stripAnsi = (s: string): string => s.split(ESC).join("").replace(/\[[0-9;]*m/g, "");

  test("🔴 剥掉颜色必须逐字还原——实体要解回来，一个都不许多不许少", () => {
    // hljs 会把 `<`、`&`、`"` 转义。不解回来的话，渲染出的代码和源文件对不上。
    const html =
      '<span class="hljs-keyword">if</span> (a &lt; b &amp;&amp; c &gt; d) ' +
      '<span class="hljs-string">&quot;x&quot;</span>';
    assert.equal(stripAnsi(ansiFromHljsHtml(html)), 'if (a < b && c > d) "x"');
  });

  test("认得的 scope 上色，不认得的不上色（不瞎猜）", () => {
    const known = ansiFromHljsHtml('<span class="hljs-keyword">const</span>');
    assert.ok(known.includes(ESC), "keyword 该上色");

    const unknown = ansiFromHljsHtml('<span class="hljs-没这个东西">x</span>');
    assert.equal(unknown, "x", "认不出的 scope 不该上色，也不该丢内容");
  });

  test("分层 scope 和多类名都要认（hljs 会吐 `hljs-title function_`）", () => {
    const layered = ansiFromHljsHtml('<span class="hljs-title function_">f</span>');
    assert.ok(layered.includes(ESC), "🔴 `title.function` 要退回 `title` 上色，不能漏掉");
    assert.equal(stripAnsi(layered), "f");
  });

  test("🔴 嵌套 span：内层没 scope 时要沿用外层的颜色，不能变回默认色", () => {
    const nested = ansiFromHljsHtml(
      '<span class="hljs-string">"a<span class="hljs-subst">b</span>c"</span>',
    );
    assert.equal(stripAnsi(nested), '"abc"');
    // 三段文字都得带颜色，不能中间那段裸奔。
    assert.equal(nested.split(ESC).length - 1, 6, "三段各一个开一个关");
  });

  test("没有任何标签的纯文本原样返回", () => {
    assert.equal(ansiFromHljsHtml("就是一段普通文字"), "就是一段普通文字");
  });
});

describe("🔴 第 154 项 · 懒加载", () => {
  test("只 import 高亮模块、不调它：那个几百毫秒的库不该被拉进来", () => {
    // 必须去干净的子进程验——本进程里别的测试早把它拉进来了。
    const out = inColorSubprocess(
      [
        "import { createRequire } from 'node:module';",
        "const require = createRequire(process.cwd() + '/x.js');",
        "await import('./src/ui/highlight.ts');",
        "const loaded = Object.keys(require.cache).some(k => k.includes('highlight.js'));",
        "console.log(loaded ? 'LOADED' : 'NOT_LOADED');",
      ].join("\n"),
    );
    assert.match(out, /NOT_LOADED/, "🔴 只 import 高亮模块不该把几百毫秒的库拉进来");
  });

  test("调了 highlightCode 之后才加载", () => {
    const out = inColorSubprocess(
      [
        "import { createRequire } from 'node:module';",
        "const require = createRequire(process.cwd() + '/x.js');",
        "const m = await import('./src/ui/highlight.ts');",
        "m.highlightCode('const x = 1;', 'typescript');",
        "const loaded = Object.keys(require.cache).some(k => k.includes('highlight.js'));",
        "console.log(loaded ? 'LOADED' : 'NOT_LOADED');",
      ].join("\n"),
    );
    assert.match(out, /(?<!NOT_)LOADED/, "第一次真渲染时该把它加载上");
  });
});

describe("第 154 项 · 真高亮（子进程强制开色，结论与跑法无关）", () => {
  test("🔴 认得出的语言真上了色，且剥掉颜色后原文一个字不少", () => {
    const out = inColorSubprocess(
      [
        "const m = await import('./src/ui/highlight.ts');",
        "const code = 'const x: number = 1;';",
        "const got = m.highlightCode(code, 'typescript');",
        "const esc = String.fromCharCode(27);",
        "const bare = got.split(esc).map((p,i)=> i===0?p:p.replace(/^\\[[0-9;]*m/,'')).join('');",
        "console.log(JSON.stringify({ colored: got.includes(esc), same: bare === code, lines: got.split('\\n').length }));",
      ].join("\n"),
    );
    const result = JSON.parse(out.trim()) as { colored: boolean; same: boolean; lines: number };
    assert.equal(result.colored, true, "该上色了");
    assert.equal(result.same, true, "🔴 高亮只该加颜色，不该动一个字符");
  });

  test("多行代码整块高亮后行数不变（行数变了按行渲染就错位）", () => {
    const out = inColorSubprocess(
      [
        "const m = await import('./src/ui/highlight.ts');",
        "const code = 'function f() {\\n  return 1;\\n}';",
        "const got = m.highlightCode(code, 'typescript');",
        "console.log(JSON.stringify({ lines: got.split('\\n').length }));",
      ].join("\n"),
    );
    assert.equal((JSON.parse(out.trim()) as { lines: number }).lines, 3);
  });
});

describe("🔴 第 154 项 · 拿不准就原样返回，永远不抛", () => {
  test("围栏上没写语言：不抛，内容不变", () => {
    const code = "随便一段没标语言的东西";
    assert.equal(stripAnsi(highlightCode(code, "")), code);
  });

  test("认不出的语言名：不抛，内容不变", () => {
    const code = "some code";
    assert.equal(stripAnsi(highlightCode(code, "这不是一门语言")), code);
  });

  test("🔴 半截代码块不许炸——流式输出里这是常态", () => {
    // 缺右括号、字符串没闭合：模型正写到一半的样子。
    const half = 'function f(a, b {\n  const s = "还没写完';
    const out = highlightCode(half, "typescript");
    assert.equal(stripAnsi(out), half, "半截代码也得原样保住，不许丢字符");
  });

  test("空字符串不抛", () => {
    assert.equal(stripAnsi(highlightCode("", "typescript")), "");
  });

  test("中文注释不被弄坏", () => {
    const code = "// 这是一句中文注释\nconst 变量 = 1;";
    assert.equal(stripAnsi(highlightCode(code, "typescript")), code, "中文一个字都不能少");
  });
});

describe("第 190 项 · 加载失败要留下原因，不静默", () => {
  test("正常加载时没有失败原因", () => {
    resetHighlighterForTest();
    highlightCode("const x = 1;", "typescript");
    // 加载成功的话 failure 该是 undefined；真失败了这条会把原因打出来帮排查。
    assert.equal(highlightFailure(), undefined, `加载失败了：${highlightFailure()}`);
  });
});

function stripAnsi(text: string): string {
  return text
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
    .join("");
}

/**
 * 🔴 第 220 项 · `NO_COLOR` 要真的关掉高亮
 *
 * 文件头写着「`NO_COLOR` 也走这条——`detectColorDepth` 已经认它了」，
 * 而 `highlightCode` 里那道判断**只挡了 `Ansi16`，漏了 `None`**——
 * 设了 `NO_COLOR=1` 照样往终端喷 `ESC[34m`。**代码宣称了一个它不具备的性质。**
 *
 * 顺带锁住 `FORCE_COLOR` 的开档：它当时只认 `"0"`（关）不认开，
 * 于是子进程测试拿到的是 `None`——和上面那个漏判**恰好互相抵消**，
 * 两个 bug 一起把测试染成绿的。
 */
describe("🔴 第 220 项 · 颜色开关要言行一致", () => {
  /** 在干净子进程里按给定环境跑，返回 stdout。 */
  function withEnv(env: Record<string, string>, body: string): string {
    return execFileSync(process.execPath, ["--input-type=module", "-e", body], {
      encoding: "utf8",
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "", ...env },
    });
  }

  const probe = [
    "const m = await import('./src/ui/highlight.ts');",
    "const esc = String.fromCharCode(27);",
    "const got = m.highlightCode('const x = 1;', 'typescript');",
    "console.log(got.includes(esc) ? 'COLORED' : 'PLAIN');",
  ].join("\n");

  test("🔴 `NO_COLOR=1` → 一个颜色码都不许有", () => {
    assert.match(
      withEnv({ NO_COLOR: "1" }, probe),
      /PLAIN/,
      "🔴 设了 NO_COLOR 还上色＝文件头那句话是假的",
    );
  });

  test("🔴 `NO_COLOR=1` 压过 `FORCE_COLOR=3`（NO_COLOR 优先级最高）", () => {
    assert.match(withEnv({ NO_COLOR: "1", FORCE_COLOR: "3" }, probe), /PLAIN/);
  });

  test("`FORCE_COLOR=0` → 不上色", () => {
    assert.match(withEnv({ FORCE_COLOR: "0" }, probe), /PLAIN/);
  });

  test("🔴 `FORCE_COLOR=1` 是 16 色档 → 按第 150 项不上色", () => {
    assert.match(withEnv({ FORCE_COLOR: "1" }, probe), /PLAIN/);
  });

  test("`FORCE_COLOR=2`（256 色）→ 上色", () => {
    assert.match(withEnv({ FORCE_COLOR: "2" }, probe), /COLORED/);
  });

  test("`FORCE_COLOR=3`（真彩色）→ 上色", () => {
    assert.match(withEnv({ FORCE_COLOR: "3" }, probe), /COLORED/);
  });

  test("🔴 没有 TTY 且什么都没设 → 不上色（管道里不该有颜色码）", () => {
    assert.match(withEnv({}, probe), /PLAIN/);
  });
});

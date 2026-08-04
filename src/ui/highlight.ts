/**
 * 代码高亮 —— 第 154 项（用哪个库见第 190 项，怎么上色见第 192 项）
 *
 * ## 决策是「懒加载」，理由是启动别卡
 *
 * 第 154 项原文：**「代码高亮懒加载（推迟到第一次真要渲染时才加载）」**。
 * 理由：highlight.js 那 190+ 种语法**约 50MB、加载 100-200 毫秒**，
 * 启动就加载会让每次唤出都卡一下。
 *
 * 本机实测（坑 9：引一个大依赖前先量它的 import 耗时）：
 *   首次加载 **约 274–314 毫秒**，之后走模块缓存 **0 毫秒**；highlight.js 11.11.1，192 种语言。
 *
 * ## 第 192 项：直连 highlight.js，不经 `cli-highlight`
 *
 * 原来引的是 `cli-highlight`——它拖进 33 个包（含整套 HTML 解析器 parse5）、
 * 锁死 highlight.js 10.x，和本项目"不引 DOM 实现"的立场冲突（坑 9）。
 * 现在直接调 highlight.js，`class → ANSI` 的映射自己写（见下面那张表）。
 * 换库前后加载耗时同一量级（旧值 230–330 毫秒），没有退化。
 *
 * ## 🔴 为什么是**同步** require，不是 `await import()`
 *
 * 常见的做法是"懒加载共享单例 promise"（异步），前提是界面能重绘——
 * 加载完了重渲一次就补上高亮了。**我们不能**：
 * 第 31 项定了「写进终端滚动区即冻结」，markdown 是在 `<Static>` 里渲染的，
 * **画完那一帧就永远不会再重绘**。异步加载完成时早就没有第二次机会了，
 * 结果会是"第一个代码块永远没有高亮"，而且没有任何报错。
 *
 * 所以这里用 `createRequire` **同步加载**。代价是第一次真渲染代码块时
 * 卡一下 300 毫秒左右——发生在回合收尾、一个会话最多一次，可以接受；
 * 而且它**完全符合决策原文**："推迟到第一次真要渲染时才加载"。
 *
 * ## 低色终端不高亮
 *
 * 第 150 项把终端颜色能力量化成三档。16 色档下高亮没有意义
 * （highlight.js 的配色靠的是多色区分），**直接返回原文**，
 * 靠第 154 项另一半（代码块本身的缩进和边框）维持可读性。
 * `NO_COLOR` 也走这条——`detectColorDepth` 已经认它了。
 */

import { createRequire } from "node:module";
import { decodeEntities } from "../tools/html-to-markdown.ts";
import { ColorDepth, detectColorDepth } from "./theme.ts";

/**
 * highlight.js 里我们只用这三个，全是公开 API。
 *
 * 🔴 **不读它的私有 token 树**（`_emitter.rootNode`）。走那条路还得为
 * 10.x/11.x 字段名从 `kind` 变成 `scope` 写兼容分支——那是押在内部结构上。
 * 我们改读它的 HTML 输出：那是**公开且极窄的固定子集**，只有
 * `<span class="hljs-X">`、`</span>` 和转义文本三样，几十行就吃得下，
 * 也就不必像 `cli-highlight` 那样为此拖进一整套 HTML 解析器（parse5）。
 */
interface HljsResult {
  value: string;
}
interface Hljs {
  highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): HljsResult;
  highlightAuto(code: string): HljsResult;
  getLanguage(name: string): unknown;
}

/**
 * 加载状态。三态是有意的：
 *   `undefined` 还没试过 · `null` 试过但失败了（别再试） · 函数 加载好了
 *
 * 🔴 失败要记住（`null`），不能每次渲染都重试一遍——
 * 一个坏掉的依赖会让每个代码块都卡 300 毫秒去重新尝试。
 */
let cached: Hljs | null | undefined;

/** 加载失败的原因。`/doctor` 之类想说清楚"为什么没有高亮"时拿它。 */
let failure: string | undefined;

/**
 * 第 154 项：**第一次真要渲染代码块时**才加载。
 *
 * 加载失败不抛——高亮是锦上添花，它挂了不该让整个回复渲染不出来。
 * 但失败原因留着（`highlightFailure()`），不是静默吞掉。
 */
function loadHighlighter(): Hljs | null {
  if (cached !== undefined) return cached;
  try {
    const require = createRequire(import.meta.url);
    /**
     * 加全量（192 种语言）。本机实测热加载 274–314 毫秒。
     *
     * ℹ️ 只加核心再按需注册语言快得多（核心 10 毫秒 + 每种语言约 4 毫秒），
     * **但代码围栏没写语言时要靠自动识别，那需要所有语言都在场**。
     * 想换成按需注册，得先决定"没写语言就不高亮"——那是产品取向，没拍过板。
     */
    const mod = require("highlight.js") as Partial<Hljs> & { default?: Partial<Hljs> };
    // 有的打包形态把真身放在 `default` 上，两种都认。
    const hljs = (typeof mod.highlight === "function" ? mod : mod.default) as Hljs | undefined;
    if (hljs === undefined || typeof hljs.highlight !== "function") {
      failure = "highlight.js 没有导出 highlight 函数（版本对不上？）";
      cached = null;
      return cached;
    }
    cached = hljs;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    cached = null;
  }
  return cached;
}

// ── class → ANSI（第 192 项：这张表自己写）──────────────────────────

/**
 * hljs 的 scope 名 → ANSI 前景色码。
 *
 * 🔴 **这张表是自主定的实现细节**（第 192 项只定了"映射自己写"）。
 * 取的是 16 色具名色号：任何支持颜色的终端都认，且和之前 `cli-highlight`
 * 底下那套 chalk 具名色是同一个色域——换库不该顺带换配色。
 *
 * ⚠️ hljs 的 scope 是**分层**的（`title.function`、`title.class`）。
 * 查表时先按全名找，找不到再退到第一段。认不出的 scope**不上色**，
 * 不瞎猜——这一条和本文件"拿不准就原样返回"的口径一致。
 */
const SCOPE_ANSI: Record<string, string> = {
  keyword: "34", // 蓝
  built_in: "36", // 青
  type: "36",
  class: "36",
  literal: "34",
  number: "32", // 绿
  string: "31", // 红
  regexp: "31",
  symbol: "31",
  subst: "31",
  comment: "90", // 灰
  quote: "90",
  meta: "90",
  doctag: "90",
  title: "33", // 黄
  name: "33",
  section: "33",
  attr: "36",
  attribute: "36",
  property: "36",
  variable: "35", // 品红
  "selector-tag": "34",
  "selector-id": "33",
  "selector-class": "36",
  params: "35",
  deletion: "31",
  addition: "32",
  emphasis: "3", // 斜体
  strong: "1", // 粗体
  bullet: "33",
  link: "36",
  tag: "34",
};

/** `hljs-title function_` 这种多类名 + 分层名，取第一个查得到的。 */
function scopeToAnsi(classAttr: string): string {
  for (const raw of classAttr.split(/\s+/)) {
    if (!raw.startsWith("hljs-")) continue;
    // 尾部下划线是 hljs 自己的标记（`function_`），不属于名字。
    const scope = raw.slice(5).replace(/_+$/, "");
    const exact = SCOPE_ANSI[scope];
    if (exact !== undefined) return exact;
    const head = scope.split(".")[0] ?? "";
    const fallback = SCOPE_ANSI[head];
    if (fallback !== undefined) return fallback;
  }
  return "";
}

const RESET = "\u001b[0m";

/**
 * 把 hljs 的 HTML 输出翻成带 ANSI 的纯文本。
 *
 * 它的输出只有三样东西：开标签、闭标签、转义过的正文。
 * 正文里的 `<` 一定是 `&lt;`，所以"遇到 `<` 就是标签"这个假设成立。
 * 实体解码复用 `html-to-markdown.ts` 那一份，不写第二套。
 */
export function ansiFromHljsHtml(html: string): string {
  let out = "";
  /** 当前嵌套层的颜色码，空串表示这一层没颜色。 */
  const stack: string[] = [];
  const token = /<span class="([^"]*)">|<\/span>|([^<]+)/g;

  let m: RegExpExecArray | null;
  while ((m = token.exec(html)) !== null) {
    const open = m[1];
    const text = m[2];
    if (open !== undefined) {
      stack.push(scopeToAnsi(open));
      continue;
    }
    if (text !== undefined) {
      const decoded = decodeEntities(text);
      // 内层没颜色时沿用外层的——嵌套 span 里只有最内的那个带 scope 是常态。
      let color = "";
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        const c = stack[i] as string;
        if (c !== "") {
          color = c;
          break;
        }
      }
      out += color === "" ? decoded : `\u001b[${color}m${decoded}${RESET}`;
      continue;
    }
    stack.pop();
  }
  return out;
}

/** 加载失败的原因；没失败就是 undefined。 */
export function highlightFailure(): string | undefined {
  return failure;
}

/**
 * 给一段代码上色，返回带 ANSI 的字符串。
 *
 * **拿不准就原样返回**——认不出语言、库没加载上、终端色深不够，
 * 一律返回原文。高亮这件事永远不该是"要么好看要么报错"。
 *
 * @param lang 代码围栏上写的语言名。空字符串表示没写。
 */
export function highlightCode(code: string, lang: string): string {
  /**
   * 低色终端和 `NO_COLOR`：不高亮（见文件头）。
   *
   * 🔴 **`ColorDepth.None` 曾经漏在这道判断外面**（2026-07-31 审出来的）——
   * 只挡了 `Ansi16`，而 `NO_COLOR=1` 走的是 `None` 那一档。
   * 于是文件头那句「`NO_COLOR` 也走这条」是假的：设了它照样往终端喷 `ESC[34m`。
   * ⚠️ 不能写成 `!== TrueColor`——那会把 `Ansi256` 也一起关掉，
   * 而 256 色终端是**能**高亮的（`ansiFor` 对它有专门的降级色表）。
   * 挡的是"色不够"和"用户明说不要色"这两档，不是"不是最好的那档"。
   */
  const depth = detectColorDepth();
  if (depth === ColorDepth.Ansi16 || depth === ColorDepth.None) return code;

  const hljs = loadHighlighter();
  if (hljs === null) return code;

  try {
    let result: HljsResult;
    if (lang === "") {
      // 围栏没写语言：让它自己认。
      result = hljs.highlightAuto(code);
    } else if (hljs.getLanguage(lang) === undefined) {
      // 🔴 写了个它不认识的语言名：原样返回，不擅自改用自动识别。
      // 猜错语言产出的是**误导性**的着色（把字符串标成关键字之类），
      // 比不上色更糟。这和本文件"拿不准就原样返回"是同一条口径。
      return code;
    } else {
      result = hljs.highlight(code, {
        language: lang,
        // 🔴 必须开：代码块常常是**半截**的（流式输出里模型还没写完），
        // 不开的话 highlight.js 遇到语法不合法会抛，一个写到一半的代码块
        // 就能让整条回复渲染不出来。
        ignoreIllegals: true,
      });
    }
    return ansiFromHljsHtml(result.value);
  } catch (err) {
    // 记下来但不影响渲染。
    failure = err instanceof Error ? err.message : String(err);
    return code;
  }
}

/**
 * 只给测试用：把加载状态清空，好验"失败之后不重试"这类行为。
 * 🔴 生产代码**不要**调它——重置之后下一次渲染又要卡 300 毫秒。
 */
export function resetHighlighterForTest(): void {
  cached = undefined;
  failure = undefined;
}

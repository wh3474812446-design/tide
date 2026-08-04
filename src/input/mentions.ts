/**
 * @ 引用展开成附件 —— 第 36 项（参数见第 161 项、摆放顺序见第 160 项）
 *
 * 第 36 项定行为主干，**第 161 项补参数并砍掉一种形态**，实现要以第 161 项为准：
 *
 * | 第 161 项定的 | 落在哪 |
 * |---|---|
 * | 行号语法 `路径:起-止` | `LINE_RANGE` |
 * | 在**客户端**展开 | 本文件（不是 shell 端） |
 * | 注入时**包在带来源标签的块里** | `InjectionSource.AtMention`（在 `agent-loop.ts` 里记） |
 * | 超 5000 token 不注入、改成指路 | `guardSize` |
 * | 支持 `@子助手名` | `resolveOne` 里那一段 |
 * | 🔴 **不支持 `@外部资源`** | 见下 |
 *
 * 🔴 **不支持 `@外部资源`（MCP 资源），这是第 161 项明确砍掉的。**
 * 理由原文：「它对应的是 MCP 资源，**第 101 项已经能让模型自己去读，
 * 不必再开一个入口**」。所以这里没有、也不该有 MCP 那条分支——
 * 想加之前先回去看第 161 项。
 *
 * ⚠️ 第 36 项原文里写的是"四种形态（行号、目录、指定子助手、外部资源）"，
 * 那是**第 161 项之前**的口径。两处对不上时以第 161 项为准（它是后定的、且明确在补第 36 项）。
 *
 * ## 三条硬约束
 *
 * ① **受权限拒绝规则过滤**
 *    🔴 这是安全条款，不是体验优化。不过滤的话，`@.env` 就成了**绕过读文件禁令的旁路**——
 *    你明明配了「拒绝读 .env」，模型只要在回话里诱导用户敲一个 @ 就拿到了。
 *    决策记录里点名了这一条："否则 @ 成了绕过读文件禁令的旁路"。
 *
 * ② **整条装配线共享 1 秒超时预算**：几十路附件采集共享一个 1000ms 的
 *    abort 定时器，任何一路卡死都不拖累提交。
 *    落地就是下面那一个 `AbortSignal.timeout()`——**一个信号所有人共用**，
 *    不是每个附件各给 1 秒。@ 到一个网络盘上的文件时，它保证你的话照样发得出去。
 *
 * ③ **大文件护栏：估算超 5000 token 就不注入**
 *    换成一句"文件太大，请用读文件工具读具体段落"。防的是随手 @ 一个大文件
 *    就吃掉半个上下文窗口。
 *
 * ## 🔴 跳过了什么必须说出来
 *
 * 上面三条每一条都会**悄悄少给模型一些东西**。Fail loud 在这里的落法：
 * 跳过的条目和原因**原样出现在给模型的正文里**，模型看得见"这里本来该有个文件、
 * 因为什么没给成"。埋进日志等于没有——模型不读日志。
 *
 * ## 展开时机：在粘贴展开**之前**
 *
 * 🔴 扫 @ 用的是**展开前**的文本（大段粘贴还是占位符）。
 * 顺序反了的话，粘贴内容里的 `@某个文件` 就会被当成真的 @ 引用去读盘——
 * 那和第 35 项要挡的「粘贴内容伪装成用户指令」是同一类漏洞。
 * 落地顺序写在 `app/start.ts` 的 `onInput` 里。
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { estimateTokens } from "../model/tokens.ts";

/** 第 36 项：整条装配线**共用**这一个预算，不是每条 @ 各给一份。 */
export const MENTION_BUDGET_MS = 1000;

/** 大文件护栏：估算超过这么多 token 就不注入，改成指路。 */
export const MENTION_TOKEN_LIMIT = 5000;

/** 目录列条目的上限。 */
export const DIRECTORY_ENTRY_LIMIT = 1000;

export interface MentionDeps {
  workspaceRoot: string;
  /**
   * 🔴 第 36 项那道权限闸：这条路径**能不能读**。
   *
   * 只按**拒绝**规则判——
   * 不弹窗、不问"要不要允许"。理由：@ 是用户**自己手打**的，
   * 为他自己敲的东西弹窗纯属打扰；而 deny 是他自己设的红线，那条必须守。
   */
  canRead(absolutePath: string): boolean;
  /** 第 60 项的子助手定义，供第 161 项那条 `@子助手名` 用。 */
  agents(): readonly { name: string; description: string }[];
}

export interface MentionResult {
  /** 拼好的附件正文。一条 @ 都没有时是 `undefined`。 */
  text: string | undefined;
  /** 🔴 跳过的条目。调用方要把它显示给用户看——模型那边已经写进正文了。 */
  skipped: Array<{ mention: string; reason: string }>;
}

/**
 * 一条 @ 引用解析出来的样子。
 *
 * 判种类走**确定性代码**（第 5 条编码规则：这类"每次答案都一样"的判断不交给模型）：
 *   带 `://`      → MCP 资源
 *   `agent-` 开头且真有这么个子助手 → 子助手
 *   其余          → 路径（是目录还是文件，读盘时才知道）
 */
interface ParsedMention {
  /** 原样的 `@…` 文本，报错和提示里指回去用。 */
  raw: string;
  target: string;
  /** `@path:10` / `@path:10-20` 里的行号范围。1 起，闭区间。 */
  range?: { start: number; end: number };
}

/**
 * 中文的**句读标点**。这些永远是句子的一部分，不可能出现在路径里。
 *
 * ⚠️ 成对的括号（`（）【】「」`）**不在这里**——它们能出现在真实路径里，
 * 本项目自己的工作区就叫 `项目（1）`。它们的处理见下面 `balanceBrackets`。
 */
export const CJK_SENTENCE_PUNCTUATION = "，。；：、！？…";

/**
 * `@` 前面允许是什么。
 *
 * 行首、空白，**或者一个中文句读标点**。
 *
 * 🔴 最后那一档是 N-2 的修复：`@a.ts、@b.ts` 里第二个 `@` 前面是 `、`，
 * 既不是行首也不是空白，于是**第二条引用整个消失**——连 `skipped` 都进不了，
 * Fail loud 那一整套完全没被触发。
 * 既然 `、` 可以**结束**一条引用，它当然也该能**开始**下一条。
 */
const MENTION_PREFIX = `(?:^|\\s|[${CJK_SENTENCE_PUNCTUATION}])`;

/**
 * 认出一条 @ 引用。两种形态：
 *
 *   `@"C:/Program Files/a.ts"`  带引号——**里面什么字符都行**
 *   `@a.ts`                     裸写——切到空白或中文句读为止
 *
 * 🔴 引号那一档是 N-3 的修复。路径里有**空格**时（`C:/Program Files/…`），
 * 任何字符集启发式都救不了——空格既是路径的一部分又是句子的分隔符，
 * 没有第二个信号能区分。给一个显式的界定符是唯一干净的办法，
 * shell 里也是这么解决同一个问题的。
 */
const MENTION_PATTERN = new RegExp(
  `${MENTION_PREFIX}@(?:"([^"\\n]+)"|'([^'\\n]+)'|([^\\s${CJK_SENTENCE_PUNCTUATION}]+))`,
  "g",
);

/**
 * 裸写形态里的成对括号：**配平的留着，落单的剥掉**。
 *
 * 🔴 这是 N-3 的另一半。`（）` 曾经被整个排除在路径字符集之外，于是
 * `@C:/…/项目（1）/tide` 被截成 `…/项目`——**而那正是本项目自己的工作区路径**。
 *
 * 但也不能无条件收进来：`看看 @a.ts（很重要）` 里那对括号是句子的。
 * 判据用配平：路径里的括号成对出现（`项目（1）`），句子里的那对**在 @ 之外闭合**，
 * 所以从尾巴往回剥掉落单的闭括号就对了。
 */
const BRACKET_PAIRS: ReadonlyArray<[string, string]> = [
  ["（", "）"],
  ["【", "】"],
  ["「", "」"],
  ["《", "》"],
];

function balanceBrackets(body: string): string {
  let out = body;
  for (;;) {
    const last = out.at(-1);
    if (last === undefined) return out;
    const pair = BRACKET_PAIRS.find(([, close]) => close === last);
    if (pair === undefined) return out;
    // 结尾是个闭括号：数一数它有没有对应的开括号。有就留着，没有就剥掉。
    const opens = out.split(pair[0]).length - 1;
    const closes = out.split(pair[1]).length - 1;
    if (opens >= closes) return out;
    out = out.slice(0, -1);
  }
}

/**
 * 半角结尾标点不算路径的一部分：`看看 @a.ts, then…` 里那个逗号是句子的。
 *
 * ⚠️ 半角的**不能**像全角那样直接排掉——`.` 是路径里最常见的字符（`a.ts`），
 * `:` 还要留给行号范围。所以只剥**结尾**那几个。
 */
const TRAILING_PUNCTUATION = /[,.;:!?)\]}]+$/;

/** `:10` 或 `:10-20`。⚠️ 要在剥掉结尾标点**之后**再匹配。 */
const LINE_RANGE = /^(.*?):(\d+)(?:-(\d+))?$/;

export function parseMentions(text: string): ParsedMention[] {
  MENTION_PATTERN.lastIndex = 0;
  const found: ParsedMention[] = [];
  const seen = new Set<string>();

  let match: RegExpExecArray | null;
  while ((match = MENTION_PATTERN.exec(text)) !== null) {
    // 带引号的两档（`"…"` / `'…'`）内容原样收，一个字符都不剥——
    // 用户显式界定了边界，再去猜就是帮倒忙。裸写那一档才走剥标点 + 括号配平。
    const quoted = match[1] ?? match[2];
    const bare = match[3];
    const body =
      quoted !== undefined
        ? quoted
        : balanceBrackets((bare ?? "").replace(TRAILING_PUNCTUATION, ""));
    if (body === "") continue;
    // 同一条 @ 写两遍只读一次——读两遍纯属浪费预算和窗口。
    if (seen.has(body)) continue;
    seen.add(body);

    // 带 `://` 的一律不解析行号：`http://host:8080` 里那个 8080 是端口不是行号。
    // （@外部资源本身第 161 项已经砍了，这条留着纯粹是防误判。）
    const range = body.includes("://") ? null : LINE_RANGE.exec(body);
    if (range) {
      const start = Number(range[2]);
      const end = range[3] === undefined ? start : Number(range[3]);
      found.push({
        raw: `@${body}`,
        target: range[1] ?? "",
        range: { start, end: Math.max(start, end) },
      });
      continue;
    }
    found.push({ raw: `@${body}`, target: body });
  }
  return found;
}

/**
 * 把一段文本里的 @ 引用全部展开成附件正文。
 *
 * 🔴 传进来的 `text` 必须是**展开前**的形态（见文件头注释）。
 */
export async function expandMentions(text: string, deps: MentionDeps): Promise<MentionResult> {
  const mentions = parseMentions(text);
  if (mentions.length === 0) return { text: undefined, skipped: [] };

  // 第 36 项那个共享预算：**一个信号，所有人共用**。
  const signal = AbortSignal.timeout(MENTION_BUDGET_MS);

  const blocks: string[] = [];
  const skipped: MentionResult["skipped"] = [];

  // 顺序处理而不是并发：条目通常个位数，而顺序处理能让"预算用完了"
  // 这件事表现得干脆——后面的直接标超时，不会出现半截读到一半的状态。
  for (const mention of mentions) {
    /**
     * 🔴 N-4：**每一轮开头都自己看一眼预算。**
     *
     * `signal` 只有 `readFile` 接得住——`stat` 和 `readdir` 在 Node 里
     * 压根不收 `AbortSignal`。于是 `@\\deadserver\share\x.txt` 这种
     * 指向挂掉的网络盘的路径，会卡在 `stat` 上几十秒，预算形同虚设。
     *
     * 单条卡死这里救不了（那要 Node 支持才行），但**一条卡完不该继续卡下一条**：
     * 预算一到就把剩下的全部标成超时，用户至少能在一个可预期的时间里拿到回话。
     */
    if (signal.aborted) {
      skipped.push({
        mention: mention.raw,
        reason: `整条装配线的 ${MENTION_BUDGET_MS} 毫秒预算用完了（前面的条目占满了）`,
      });
      continue;
    }
    try {
      const block = await resolveOne(mention, deps, signal);
      if (typeof block === "string") blocks.push(block);
      else skipped.push({ mention: mention.raw, reason: block.reason });
    } catch (err) {
      const reason =
        signal.aborted
          ? `整条装配线的 ${MENTION_BUDGET_MS} 毫秒预算用完了`
          : err instanceof Error
            ? err.message
            : String(err);
      skipped.push({ mention: mention.raw, reason });
    }
  }

  if (blocks.length === 0 && skipped.length === 0) return { text: undefined, skipped: [] };

  const parts = [...blocks];
  // 🔴 跳过的条目**写进给模型的正文**，不是只记日志。
  if (skipped.length > 0) {
    parts.push(
      [
        `［下面 ${skipped.length} 条 @ 引用没有展开，内容你没拿到：］`,
        ...skipped.map((s) => `  · ${s.mention} —— ${s.reason}`),
      ].join("\n"),
    );
  }
  return { text: parts.join("\n\n"), skipped };
}

/** 解析一条。返回字符串 = 附件正文；返回 `{reason}` = 跳过。 */
async function resolveOne(
  mention: ParsedMention,
  deps: MentionDeps,
  signal: AbortSignal,
): Promise<string | { reason: string }> {
  // ── 🔴 外部资源（MCP）这一形态**第 161 项砍掉了**，见文件头。
  //    模型要读 MCP 资源走第 101 项那条路，不在 @ 这里开第二个入口。

  // ── 形态三：`@子助手名`（第 161 项）──
  //
  // 判据是**名字对得上现有的子助手**，不是靠 `agent-` 这类前缀——
  // 第 161 项写的就是 `@子助手名`。撞名时子助手优先，
  // 想引用同名文件写 `@./名字` 即可（带路径分隔符就不会被当成子助手名）。
  if (!mention.target.includes("/") && !mention.target.includes("\\")) {
    const agent = deps.agents().find((a) => a.name === mention.target);
    if (agent !== undefined) {
      return [
        `［用户点名要子助手「${agent.name}」］`,
        `它的用途：${agent.description}`,
        "要用它就派子助手工具，别自己现写一套。",
      ].join("\n");
    }
  }

  // ── 形态一、二：路径 ──
  const abs = isAbsolute(mention.target)
    ? resolve(mention.target)
    : resolve(deps.workspaceRoot, mention.target);

  // 🔴 权限闸在读盘**之前**。放到读完再判等于文件已经读进内存了。
  if (!deps.canRead(abs)) {
    return {
      reason:
        "权限层没有放行这个路径（拒绝规则，或者它是 .env／.ssh 这类免疫路径）——" +
        "@ 不能当成绕过读文件禁令的旁路",
    };
  }

  let info;
  try {
    info = await stat(abs);
  } catch {
    // 拼 ENOENT 那串英文给模型看没意义，换成一句它能据此行动的话。
    return { reason: "没有这个文件或目录" };
  }

  // ── 形态二：目录 → 列条目 ──
  if (info.isDirectory()) {
    const entries = await readdir(abs, { withFileTypes: true });
    const shown = entries.slice(0, DIRECTORY_ENTRY_LIMIT);
    const omitted = entries.length - shown.length;
    const lines = shown.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    // 🔴 截掉的条目数要写出来，不许静默只列前 1000 条。
    const tail =
      omitted > 0
        ? `\n（还有 ${omitted} 个条目没列出来，上限是 ${DIRECTORY_ENTRY_LIMIT} 条——需要就用按名找文件工具）`
        : "";
    /**
     * 🔴 N-6：目录形态曾经**不过 5000 token 护栏**（文件形态过了）。
     *
     * 条目数上限（1000）管不住这件事：中文文件名一个字就好几 token，
     * 1000 条中文长文件名照样能吃掉半个窗口——而随手 `@node_modules` 就有这么多。
     * 两种形态走同一道护栏，别让"哪种形态"决定有没有保护。
     */
    return guardSize(
      `目录 ${mention.target} 的内容`,
      `${lines.join("\n")}${tail}`,
      "用按名找文件工具缩小范围",
    );
  }

  // ── 形态一：文件（可带行号范围）──
  const content = await readFile(abs, { encoding: "utf8", signal });
  const allLines = content.split("\n");

  const start = mention.range === undefined ? 1 : Math.max(1, mention.range.start);
  const end = mention.range === undefined ? allLines.length : Math.min(allLines.length, mention.range.end);
  if (start > allLines.length) {
    return { reason: `文件只有 ${allLines.length} 行，取不到第 ${start} 行` };
  }
  /**
   * 🔴 N-5：`@a.ts:0` 曾经产出一份**空附件**。
   *
   * `Math.max(1, 0)` 把 start 抬到 1，而 end 还是 0——切出来是空数组，
   * 于是给模型一个「文件 a.ts 第 1–0 行」的空块，**连 `skipped` 都不进**。
   * 行号从 1 起是这里的约定，0 就是写错了，如实说。
   */
  if (end < start) {
    return {
      reason: `行号范围不对（第 ${mention.range?.start ?? start}–${mention.range?.end ?? end} 行）——行号从 1 起`,
    };
  }

  // 行号格式**照抄读文件工具**（`tools/file-tools.ts` 的 `numbered`）——
  // 同一个文件从 @ 进来和从工具进来长得不一样，是最没必要的一种不一致。
  const numbered = allLines
    .slice(start - 1, end)
    .map((line, i) => `${String(start + i).padStart(6, " ")}\t${line}`)
    .join("\n");

  const label =
    mention.range === undefined
      ? `文件 ${mention.target}`
      : `文件 ${mention.target} 第 ${start}–${end} 行`;
  return guardSize(label, numbered, "用读文件工具读具体段落");
}

/**
 * 大文件护栏：估算超 5000 token 就**不注入内容**，换成一句指路。
 */
function guardSize(label: string, body: string, hint: string): string | { reason: string } {
  const tokens = estimateTokens(body);
  if (tokens > MENTION_TOKEN_LIMIT) {
    return {
      reason: `太大了（估算 ${tokens} token，上限 ${MENTION_TOKEN_LIMIT}）——${hint}`,
    };
  }
  return `［${label}］\n${body}`;
}

/**
 * 🔴 **`resolveMentionPath` 2026-08-04 第三轮删掉了**（生产 0、测试 0 引用）。
 *
 * 它的注释写着「给调用方判权限时用」——**没有调用方**。而真正在解析 @ 路径的
 * 是本文件 `resolveOne` 里那一行内联的 `resolve(root, target)`，
 * 两者**口径还不一样**（内联走 `resolve`，死函数走 `join(resolve(root), target)`）。
 * 一个没人用、又和活的那份不一致的第二口径，早晚被谁捡起来用一次。
 */

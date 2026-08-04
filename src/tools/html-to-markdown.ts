/**
 * HTML → markdown —— 第 187 项的一个实现细节
 *
 * ## 为什么不引 turndown
 *
 * 现成的方案是 `turndown`。我们仍然自己写一份最简的，
 * 理由是《施工顺序.md》坑 9 那条纪律：**引大依赖前先量 import 耗时**。
 * turndown 要拖进 `@mixmark-io/domino`（一整套 DOM 实现），光常驻堆就 ~1.4MB，
 * 大到只能靠懒加载压住。我们的冒烟测试有 3 秒时限，不值当。
 *
 * ## 保真度要求为什么可以低
 *
 * 第 187 项定了抓下来的正文**是喂给便宜小模型**按用户的提问去读的，不是直接进主模型。
 * 小模型只需要能读懂大意和链接，不需要像素级还原排版。
 * ——所以这里的目标是「可读」，不是「无损」。真碰到复杂页面读不出来，
 * 该做的是换 `agent-browser`（第 109.1 项那条路），不是把这个文件写成半个浏览器。
 */

/** 块级标签：前后各留一个空行，不然整页会挤成一行。 */
const BLOCK_TAGS =
  "address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul";

/** 整段丢掉的标签（连内容一起）：脚本、样式、内联图形这些对读正文没用。 */
const DROP_TAGS = "script|style|noscript|svg|canvas|iframe|template|head";

/**
 * 「没闭合就删到文末」这一招能用在哪些标签上。
 *
 * 🔴 **`head` 不在里面**——HTML5 允许省略 `</head>`，
 * 对它用"删到文末"会把整页正文删光。它由上面那条专门的规则处理。
 * 其余几个都是真出现在正文中间的容器，没闭合基本等于页面被截断了。
 */
const DROP_TAGS_UNCLOSED = "script|style|noscript|svg|canvas|iframe|template";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  times: "×",
  divide: "÷",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body.startsWith("#x") || body.startsWith("#X")
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      // 代理区和越界码点会让 fromCodePoint 抛异常，原样留着比炸掉好。
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * 把一段 HTML 转成大致等价的 markdown。
 *
 * 不是 HTML 解析器——是一串**有顺序的**替换。顺序本身是语义：
 * 先摘掉整段要丢的（否则脚本里的 `<` 会污染后面所有替换），
 * 再处理要保留结构的（代码块要在行内代码之前，否则 ``` 会被吃掉），
 * 最后才把剩下的标签一律删掉。
 */
export function htmlToMarkdown(html: string): string {
  let s = html;

  // 1. 注释和整段丢掉的标签。放最前面：它们内部的尖括号会干扰后面每一步。
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(new RegExp(`<(${DROP_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "gi"), "");
  /**
   * 没闭合的（页面被截断时很常见）也要摘，否则后面全被当正文。
   *
   * 🔴 **但 `head` 不能走这一条。** HTML5 允许省略 `</head>`——
   * `<head><title>x</title><body>正文…` 是完全合法的页面。
   * 把它交给"从这里删到文末"，**整页内容当场消失**，
   * 上层还会配一句编造的诊断「这一页大概是脚本渲染的」（`web-tools.ts:142`）——
   * 内容明明在，只是被我们自己删了。
   *
   * 对 `head` 单独处理：**删到 `<body>` 为止**，没有 `<body>` 才删到文末。
   */
  s = s.replace(/<head\b[^>]*>[\s\S]*?(?=<body\b)/gi, "");
  s = s.replace(new RegExp(`<(${DROP_TAGS_UNCLOSED})\\b[^>]*>[\\s\\S]*$`, "gi"), "");
  s = s.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  s = s.replace(/<\?[\s\S]*?\?>/g, "");
  s = s.replace(/<![^>]*>/g, ""); // <!DOCTYPE …>

  // 2. 代码块。🔴 必须在行内代码之前——否则 <pre> 里的内容会被逐段包上反引号。
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
    const code = inner.replace(/<\/?code\b[^>]*>/gi, "").replace(/<[^>]+>/g, "");
    return `\n\n\`\`\`\n${decodeEntities(code).replace(/^\n+|\n+$/g, "")}\n\`\`\`\n\n`;
  });

  // 3. 标题。转成 markdown 的 # 号，层级信息对小模型定位内容有用。
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = stripTags(inner);
    return text === "" ? "" : `\n\n${"#".repeat(Number(level))} ${text}\n\n`;
  });

  // 4. 链接。保留 href——用户常问的就是"这页上有哪些链接"。
  s = s.replace(
    /<a\b[^>]*?\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_m, _q, dq: string | undefined, sq: string | undefined, bare: string | undefined, inner: string) => {
      const href = (dq ?? sq ?? bare ?? "").trim();
      const text = stripTags(inner);
      if (text === "") return "";
      // 空 href、锚点、JS 伪协议：只留文字，链接本身没信息量。
      if (href === "" || href.startsWith("#") || /^javascript:/i.test(href)) return text;
      return `[${text}](${href})`;
    },
  );

  // 5. 图片：只留 alt 文字并标明是图。第 165 项那条纪律的同源要求——
  //    不能让模型以为自己"看到"了图片内容。
  s = s.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const alt = /\balt\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const text = decodeEntities((alt?.[2] ?? alt?.[3] ?? alt?.[4] ?? "").trim());
    return text === "" ? "" : `（图：${text}）`;
  });

  // 6. 行内强调与代码。
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _t, inner: string) => {
    const text = stripTags(inner);
    return text === "" ? "" : `**${text}**`;
  });
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _t, inner: string) => {
    const text = stripTags(inner);
    return text === "" ? "" : `*${text}*`;
  });
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
    const text = stripTags(inner);
    return text === "" ? "" : `\`${text}\``;
  });

  // 7. 列表项和换行。
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  // 表格：单元格之间用竖线隔开，行末换行。不画对齐线——小模型不需要，还费 token。
  s = s.replace(/<\/(td|th)\s*>/gi, " | ");
  s = s.replace(/<\/tr\s*>/gi, "\n");

  // 8. 其余块级标签的边界换成空行。
  s = s.replace(new RegExp(`</?(${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n\n");

  // 9. 剩下的标签一律删掉，然后解实体。
  //    🔴 解实体必须放在删标签之后：先解的话，正文里写的 `&lt;div&gt;`
  //    会变成真的 `<div>` 然后被当标签删掉，内容就丢了。
  s = s.replace(/<[^>]*>/g, "");
  s = decodeEntities(s);

  return tidy(s);
}

/** 取纯文字：内部用，处理行内元素里可能嵌着别的标签的情况。 */
function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/** 收拾空白：网页转出来会有大量空行和行尾空格，不收拾等于白烧 token。 */
function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

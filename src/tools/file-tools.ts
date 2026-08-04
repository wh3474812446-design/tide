/**
 * 文件工具组 —— 第 19 / 20 / 21 / 41 / 114 / 126 / 127 项
 *
 * 第 19 项：改文件**只做精确串替换**一种，把功夫花在容错上——单方案深打磨，不铺一堆改法。
 * 第 20 项：新建文件用**独立的写文件工具**，改文件的工具不负责创建——
 *          职责清晰，且「允许改文件」和「允许新建文件」能配成两条不同的权限规则。
 */

import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { FileStateTracker, hashContent } from "./file-state.ts";
import {
  MediaKind,
  PDF_MAX_PAGES_PER_READ,
  PDF_PAGES_REQUIRED_ABOVE,
  readImageRef,
  detectMediaKind,
  extractPdfText,
  renderNotebook,
} from "./file-media.ts";
import { optionalNumber, optionalString, requireString, type ToolDefinition } from "./define.ts";

/** 第 126 项：文件超这个大小**报错不截断**（A 类已定：读文件超限报错而非截断）。 */
export const MAX_FILE_BYTES = 256 * 1024;
/** 第 126 项：默认读 2000 行。 */
export const DEFAULT_READ_LINES = 2000;

function resolvePath(path: string, ctx: ToolContext): string {
  return isAbsolute(path) ? path : resolve(ctx.workspaceRoot, path);
}

// ── 🔴 第 126 项（甲类 bug）· 非文本文件必须当场拒绝 ──────────────────

/**
 * 🔴 **为什么这是数据安全问题，不是体验问题。**
 *
 * `readFile(path, "utf8")` 碰到非法字节会换成 U+FFFD，**这个损失不可逆**。
 * 乱码接着被 `tracker.record` 记下（连 `contentHash` 和 `content` 一起），
 * 于是第 41 项那道编辑前的新鲜度门也一并放行；
 * 而 `edit_file` 的写回是「读 utf8 → 串替换 → 写 utf8」，
 * 每个 U+FFFD 以 `EF BF BD` 三字节落盘——**原文件永久损坏**。
 *
 * 实测（2026-07-29）：21 字节的 PNG 走完这条路变成 39 字节，
 * 文件头 `89504E47` 变成 `EFBFBD504E47`。
 *
 * 🔴 **拦在读这一关就够**：`assertFresh` 对没读过的文件是硬拒的，
 * 读不进来 → 进不了 tracker → 编辑和整体覆盖两条写回路都走不通。
 */
export const NonTextKind = {
  /** 含 NUL 字节。git 判二进制用的就是这一条，误判率极低。 */
  Binary: "binary",
  /** 是文本但不是 UTF-8（GBK 之类）。**同样会乱码、同样会写坏**，所以同样拒。 */
  NotUtf8: "not-utf8",
} as const;
export type NonTextKind = (typeof NonTextKind)[keyof typeof NonTextKind];

/** 探测这段字节能不能当 UTF-8 文本读。返回 undefined 才是文本。 */
export function detectNonText(bytes: Buffer): NonTextKind | undefined {
  // ① NUL 字节：只扫开头 8KB 就够，二进制格式的魔数都在文件头。
  if (bytes.subarray(0, 8192).includes(0)) return NonTextKind.Binary;
  // ② 严格解一遍 UTF-8。**这条扫的是全文**，才是真正兜住"哪一个字节非法"的那道。
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return NonTextKind.NotUtf8;
  }
  return undefined;
}

/**
 * 已知媒体类型，**只用来把报错说具体**。
 * ⚠️ 判「是不是文本」绝不看扩展名——SVG、ipynb 都是文本，看扩展名会误伤。
 */
const MEDIA_HINTS: Array<[RegExp, string]> = [
  [/\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic)$/i, "图片"],
  [/\.pdf$/i, "PDF"],
  [/\.(docx?|xlsx?|pptx?)$/i, "Office 文档"],
  [/\.(zip|gz|tar|7z|rar|jar|whl)$/i, "压缩包"],
  [/\.(mp3|mp4|wav|mov|avi|mkv|flac|webm)$/i, "音视频"],
  [/\.(exe|dll|so|dylib|bin|wasm|class|pyc|node)$/i, "可执行文件"],
];

/**
 * 第 126 项：三种非纯文本形态各走各的渲染。
 * 🔴 **这里一律不碰 tracker**——理由见调用点那段注释。
 */
async function readMedia(
  kind: MediaKind,
  path: string,
  raw: string,
  args: Record<string, unknown>,
  deps: ReadFileToolDeps,
  ctx: ToolContext,
): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    throw new TideError(ErrorKind.ExecutionFailed, `读不了：${raw}`, { cause: err });
  }

  if (kind === MediaKind.Notebook) return renderNotebook(bytes.toString("utf8"), raw);
  if (kind === MediaKind.Pdf) return await extractPdfText(bytes, raw, optionalString(args, "pages"));

  /**
   * 🔴 **第 214 项：当前模型看不了图就当场说，别把图发出去。**
   *
   * 把 `image_url` 发给一个没有视觉的模型（比如 DeepSeek），服务端会直接拒掉
   * **整条请求**——表现是"读个图把这一轮搞挂了"，比读不了图糟得多。
   * 判据取自模型配置里的 `vision` 标记（首启向导会问，也可以手写 settings.json）。
   */
  if (deps.modelCanSeeImages?.() !== true) {
    throw new TideError(
      ErrorKind.InvalidArgument,
      `当前模型看不了图片，读不了：${raw}`,
      {
        guidance:
          "换一个有视觉能力的模型，或者在 settings.json 里把这个模型的 `vision` 标成 true。" +
          "图片内容也可以由用户直接讲给你听。",
      },
    );
  }
  const { text, image } = readImageRef(path, raw, bytes);
  // 🔴 图不走返回值，走上下文回调——见 `define.ts` 里 `attachImages` 的说明。
  ctx.attachImages?.([image]);
  return text;
}

/**
 * 🔴 第 126 项：**改／写之前拦住那三种**。
 *
 * 读它们拿到的是描述、抽出来的文字、渲染过的单元格——**都不是文件里的字节**。
 * 拿这些去做精确串替换，替换的是一段文件里根本不存在的文字；
 * 整体覆盖更糟：会把一个 PDF／PNG 直接写成一段文本。
 *
 * ⚠️ 拦在新鲜度门**之前**，报错才说得清。
 * 排在门后面的话，模型收到的是「还没读过这个文件」——
 * 它会去读，读完再来改，再被拒，**转不出去**。
 */
function assertEditableFile(raw: string, path: string, action: string): void {
  const media = detectMediaKind(path);
  if (media === undefined) return;
  const what = media === MediaKind.Notebook ? "笔记本" : media === MediaKind.Pdf ? "PDF" : "图片";
  throw new TideError(ErrorKind.InvalidArgument, `${what}不能用${action}：${raw}`, {
    guidance:
      `读${what}拿到的是渲染／描述之后的内容，**不是文件原文**，` +
      "拿它做替换或覆盖只会把文件写坏。要改它请用命令行工具走对应格式的办法。",
  });
}

function nonTextError(raw: string, path: string, kind: NonTextKind): TideError {
  if (kind === NonTextKind.NotUtf8) {
    return new TideError(
      ErrorKind.InvalidArgument,
      `这个文件不是 UTF-8 编码，当文本读出来是乱码：${raw}`,
      {
        guidance:
          "没给你乱码是有意的——乱码一旦被改写回去，原文就永久损坏了。" +
          "先在命令行里把它转成 UTF-8 再读，或者直接用命令行工具看内容。",
      },
    );
  }

  const media = MEDIA_HINTS.find(([pattern]) => pattern.test(path))?.[1];
  return new TideError(
    ErrorKind.InvalidArgument,
    // ⚠️ 别写成 `${media}文件`——「可执行文件」那档会拼成"可执行文件文件"。
    media !== undefined
      ? `这是${media}，不是文本，读不了：${raw}`
      : `这是二进制文件，不是文本，读不了：${raw}`,
    {
      guidance:
        // 🔴 不许编造诊断：读不了就说读不了，不要给一个听起来合理的假原因。
        media === "图片" || media === "PDF"
          ? `Tide 现在还不能把${media}的内容送进模型。要了解它请问用户，或者用命令行工具看它的元信息。`
          : "用命令行工具看它的类型和大小，别用读文件工具打开二进制内容。",
    },
  );
}

// ── 读文件（第 126 项）──────────────────────────────────────────────

export interface ReadFileToolDeps {
  /**
   * 🔴 **第 214 项：当前主模型能不能看图。**
   *
   * ~~原来这里是第 83 项那个「解说员位」（一个独立的有视觉的 provider）~~，
   * 2026-07-31 撤销——「能读图就能读，不能读算了」。
   * 现在图片直接递给主模型，所以这里只需要知道**它认不认图**：
   * 不认就当场报错，绝不把 `image_url` 发出去（会被服务端拒掉整条请求）。
   */
  /**
   * 🔴 第 230 项：**惰性取值，不是按值捕获**。
   * `/model` 能在会话中途换模型，而换过去的模型可能看不了图——
   * 装配时捕获一个布尔的话，换完之后这里还按老模型答，
   * 于是把 `image_url` 发给一个没有视觉的模型，**整条请求被服务端拒掉**。
   */
  modelCanSeeImages?: () => boolean;
}

export function makeReadFileTool(
  tracker: FileStateTracker,
  deps: ReadFileToolDeps = {},
): ToolDefinition {
  return {
    kind: ToolKind.Read,
    name: "read_file",
    displayName: "读文件",
    // 第 78a 项：读这类工具描述精瘦 4–8 行，不写成防坑清单。
    description: [
      "读一个文件的内容，返回带行号的文本。",
      `默认读前 ${DEFAULT_READ_LINES} 行；用 \${{ params.read.offset }}/\${{ params.read.limit }} 读指定范围。`,
      "offset 支持负数——从文件末尾往回数（看日志尾巴很好用）。",
      `文件超过 ${Math.round(MAX_FILE_BYTES / 1024)}KB 会报错而不是截断，那时候请指定范围来读。`,
      // 第 126 项：图片／PDF／笔记本也能读，但拿到的**不是文件原文**，所以不能拿去改。
      `也能读图片、PDF、笔记本：PDF 超过 ${PDF_PAGES_REQUIRED_ABOVE} 页要用 \${{ params.read.pages }} 指定页码范围（一次最多 ${PDF_MAX_PAGES_PER_READ} 页）。`,
      "⚠️ 要改一个文件之前，必须先用这个工具读过它。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径，相对路径按工作区根解析" },
        offset: {
          type: "number",
          description: "从第几行开始（1 起）。负数表示从末尾往回数，如 -50 就是最后 50 行",
        },
        limit: { type: "number", description: "读多少行" },
        pages: {
          type: "string",
          description: `只对 PDF 有用：读哪几页。单页写 5，范围写 3-8，一次最多 ${PDF_MAX_PAGES_PER_READ} 页`,
        },
      },
      required: ["path"],
    },
    // 读是只读的，可以并发。
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, ctx) {
      const raw = requireString(args, "path", "读文件");
      const path = resolvePath(raw, ctx);

      let info;
      try {
        info = await stat(path);
      } catch (err) {
        throw new TideError(ErrorKind.NotFound, `没有这个文件：${raw}`, {
          cause: err,
          guidance: "确认路径对不对，或者先用找文件工具搜一下。",
        });
      }
      if (info.isDirectory()) {
        throw new TideError(ErrorKind.InvalidArgument, `这是个目录不是文件：${raw}`, {
          guidance: "用找文件工具列目录内容。",
        });
      }

      /**
       * 🔴 第 126 项：图片／PDF／笔记本走各自的渲染，**不进下面那条文本路**。
       *
       * 三种拿到的都**不是文件原文**（描述、抽出来的文字、渲染过的单元格），
       * 所以这一支**一律不记 tracker**——记了就等于告诉改文件工具"你读过它了"，
       * 而它手里那份根本不是文件里的字节。
       */
      const media = detectMediaKind(path);
      if (media !== undefined) {
        return await readMedia(media, path, raw, args, deps, ctx);
      }

      const offset = optionalNumber(args, "offset");
      const limit = optionalNumber(args, "limit");
      const wantsRange = offset !== undefined || limit !== undefined;

      // 第 126 项 + A 类：超限**报错不截断**。
      // 2026-03 实测结论：截断能把错误率压下来，但花费会涨。
      if (info.size > MAX_FILE_BYTES && !wantsRange) {
        throw new TideError(
          ErrorKind.InvalidArgument,
          `文件太大（${Math.round(info.size / 1024)}KB，上限 ${Math.round(MAX_FILE_BYTES / 1024)}KB）：${raw}`,
          {
            guidance: "用 offset/limit 读你需要的那一段，或者用按内容搜工具定位。",
          },
        );
      }

      let bytes: Buffer;
      try {
        bytes = await readFile(path);
      } catch (err) {
        throw new TideError(ErrorKind.ExecutionFailed, `读不了：${raw}`, { cause: err });
      }

      // 🔴 第 126 项（甲类 bug）：非文本文件到此为止——**在 tracker.record 之前**。
      // 详见 detectNonText 上面那段注释：进了 tracker 就等于给写回开了门。
      const nonText = detectNonText(bytes);
      if (nonText !== undefined) throw nonTextError(raw, path, nonText);

      const content = bytes.toString("utf8");

      const lines = content.split("\n");
      // 第 126 项：**offset 支持负数从文件尾部数**（少见，但很实用）。
      let start: number;
      if (offset === undefined) start = 0;
      else if (offset < 0) start = Math.max(0, lines.length + offset);
      else start = Math.max(0, offset - 1);

      const count = limit ?? DEFAULT_READ_LINES;
      const slice = lines.slice(start, start + count);

      // 完整读过才记内容哈希——第 41 项那个 Windows 补丁要靠它兜底。
      const readWholeFile = start === 0 && slice.length === lines.length;
      tracker.record({
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        ...(readWholeFile ? { contentHash: hashContent(content), content } : {}),
      });

      const numbered = slice
        .map((line, i) => `${String(start + i + 1).padStart(6, " ")}\t${line}`)
        .join("\n");

      const omitted = lines.length - (start + slice.length);
      const tail =
        omitted > 0 ? `\n\n（后面还有 ${omitted} 行没读，需要就用 offset 继续）` : "";
      return `${numbered}${tail}`;
    },
  };
}

// ── 改文件（第 19 / 21 / 41 / 114 / 127 项）────────────────────────

/** 第 21 项：弯引号双向兼容表。用户写中文，弯引号和全角标点会频繁遭遇。 */
const QUOTE_VARIANTS: Array<[RegExp, string]> = [
  [/[‘’]/g, "'"],
  [/[“”]/g, '"'],
];

function normalizeQuotes(text: string): string {
  let out = text;
  for (const [pattern, replacement] of QUOTE_VARIANTS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * 第 127 项②：弯引号启发式**要能识别 `don't` 这类撇号连写**，
 * 别把撇号转成弯引号弄坏代码。
 *
 * 判据：撇号两侧都是字母 → 那是缩写不是引号。
 */
function hasApostropheInWord(text: string): boolean {
  return /[A-Za-z]['’][A-Za-z]/.test(text);
}

/** 把一段文本转成只匹配它自己的正则片段。CRLF 兼容那条路要用。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 第 127 项③：配置类文件改完要能读得出来，否则下次启动就起不来。 */
const CONFIG_VALIDATORS: Array<{ test: RegExp; name: string; validate: (t: string) => void }> = [
  {
    test: /\.json$/i,
    name: "JSON",
    validate: (t) => {
      JSON.parse(t);
    },
  },
];

function validateConfigContent(path: string, content: string): void {
  for (const v of CONFIG_VALIDATORS) {
    if (!v.test.test(path)) continue;
    try {
      v.validate(content);
    } catch (err) {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `改完之后这个 ${v.name} 文件就读不出来了，已经拦下没有写盘：${path}`,
        {
          cause: err,
          guidance: "检查一下你的替换是不是弄坏了语法（少了逗号、括号不配对之类）。",
        },
      );
    }
  }
}

/**
 * 找最近似的一段，用于第 21 项的「报错附最近似匹配」。
 * 🔴 第 114 项：**这份快照只在进程内存活，绝不写进对话、绝不发给模型**——
 * 这里只返回**片段**，不是整个文件——要防的是把「比模型读到的那一版更新的内容」泄漏出去。
 */
function nearestSnippet(haystack: string, needle: string): string | undefined {
  const firstLine = needle.split("\n")[0]?.trim();
  if (!firstLine || firstLine.length < 4) return undefined;
  const idx = haystack.indexOf(firstLine);
  if (idx < 0) return undefined;
  const start = Math.max(0, idx - 100);
  return haystack.slice(start, idx + needle.length + 100);
}

export function makeEditFileTool(tracker: FileStateTracker): ToolDefinition {
  return {
    kind: ToolKind.Edit,
    name: "edit_file",
    displayName: "改文件",
    // 第 78a 项那条「能做成工具行为的就别只写在描述里」：
    // "不先读就不许改"是 execute 里的硬门（第 41 项），这里只做预告。
    description: [
      "把文件里的一段文字**精确替换**成另一段。",
      "${{ params.edit.old_text }} 必须和文件里的内容一字不差（含缩进）；匹配不到会报错。",
      "${{ params.edit.old_text }} 在文件里必须唯一；出现多次时要么带上足够的上下文让它唯一，要么用 ${{ params.edit.replace_all }}。",
      "⚠️ 改之前必须先读过这个文件。新建文件请用 ${{ tools.by_kind.write }}。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string", description: "要被替换掉的原文，必须一字不差" },
        new_text: { type: "string", description: "替换成什么" },
        replace_all: { type: "boolean", description: "把所有出现处都替换掉" },
      },
      required: ["path", "old_text", "new_text"],
    },

    async execute(args, ctx) {
      const raw = requireString(args, "path", "改文件");
      const path = resolvePath(raw, ctx);
      const oldText = requireString(args, "old_text", "改文件");
      const newText = typeof args["new_text"] === "string" ? args["new_text"] : "";
      const replaceAll = args["replace_all"] === true;

      // 🔴 第 126 项：图片／PDF／笔记本不许走精确串替换。排在新鲜度门之前，见函数注释。
      assertEditableFile(raw, path, "精确串替换来改");

      // 🔴 第 41 项：编辑前的新鲜度硬门（含 Windows 的内容比对补丁）。
      await tracker.assertFresh(path);

      // 🔴 第 47 项：动它之前先备份旧内容，否则这次改动回滚不了。
      // 放在新鲜度门之后：门都没过的编辑根本不会发生，不用白备份一次。
      await ctx.checkpoints?.recordBeforeChange(path);

      const content = await readFile(path, "utf8");

      let target = oldText;
      let matchCount = countOccurrences(content, target);

      /**
       * ── 🔴 CRLF 兼容：Windows 上这条比弯引号常见得多 ──
       *
       * 读文件工具按 `\n` 切行显示，行尾那个 `\r` **在带行号的正文里是看不见的**。
       * 模型照着抄出来的 `old_text` 只有 `\n`，而文件里是 `\r\n`——
       * **一个 CRLF 文件的多行编辑必然失败**，而且模型完全看不出为什么：
       * 它抄的和它看到的一模一样。
       *
       * 第 21 项为弯引号做了双向兼容却没做换行符，而这个项目跑在 Windows 上。
       *
       * 办法和弯引号那条同构：拿一个「`\n` 前面允许有 `\r`」的模式去原文里找，
       * 找到的**原文片段**当真正的替换目标——文件原有的换行风格因此保住。
       */
      let crlfFallbackUsed = false;
      if (matchCount === 0 && oldText.includes("\n")) {
        // ⚠️ 这里替换的是**真实换行字符**，不是 `\n` 这个转义序列——
        // `escapeRegExp` 的产出里换行就是一个换行字节。替换成 `\r?` + 换行，
        // 正则里那个换行字符照样匹配换行。（这一处我第一版就写错过。）
        const flexible = new RegExp(escapeRegExp(oldText).replaceAll("\n", "\\r?\n"), "g");
        const hits = [...content.matchAll(flexible)];
        if (hits.length > 0 && hits[0] !== undefined) {
          target = hits[0][0];
          matchCount = countOccurrences(content, target);
          crlfFallbackUsed = true;
        }
      }

      // ── 第 21 项：弯引号双向兼容 ──
      let quoteFallbackUsed = false;
      if (matchCount === 0 && !hasApostropheInWord(oldText)) {
        const normalizedContent = normalizeQuotes(content);
        const normalizedNeedle = normalizeQuotes(oldText);
        const normalizedCount = countOccurrences(normalizedContent, normalizedNeedle);
        if (normalizedCount > 0) {
          // 在归一化后的文本上定位，然后取原文对应片段作为真正的替换目标，
          // 这样文件里原有的弯引号风格得以保留（第 21 项：反向转回原有风格）。
          const idx = normalizedContent.indexOf(normalizedNeedle);
          target = content.slice(idx, idx + oldText.length);
          matchCount = countOccurrences(content, target);
          quoteFallbackUsed = true;
        }
      }

      if (matchCount === 0) {
        // 第 21 项：报错附最近似匹配 + 「用户可能改过文件」提示，默认开着。
        const snippet = nearestSnippet(content, oldText);
        throw new TideError(ErrorKind.ExecutionFailed, `在 ${raw} 里找不到要替换的原文`, {
          guidance:
            (snippet
              ? `文件里最接近的一段是：\n---\n${snippet}\n---\n`
              : "") +
            "对照现在的文件内容重写 old_text；也有可能是用户刚改过这个文件，重新读一遍最稳。",
          // 🔴 第 114 项：完整文件内容**不进 context**，只有片段进 guidance。
          context: { path: raw, matchCount: 0 },
        });
      }
      if (matchCount > 1 && !replaceAll) {
        throw new TideError(
          ErrorKind.InvalidArgument,
          `在 ${raw} 里找到 ${matchCount} 处一样的内容，不知道该改哪一处`,
          { guidance: "把 old_text 写长一点带上独有的上下文，或者传 replace_all: true。" },
        );
      }

      /**
       * 🔴 替换串也要跟上文件的换行风格。
       *
       * 命中 CRLF 兼容那条路时，`new_text` 里是模型写的 `\n`。原样插进去
       * 会让这个文件从此**混合换行**——git 会把整段标成改动，diff 变得没法看。
       * 第 21 项对弯引号的立场就是"转回原有风格"，换行同理。
       */
      const effectiveNew =
        crlfFallbackUsed && newText.includes("\n")
          ? newText.replace(/\r?\n/g, "\r\n")
          : newText;

      // ── 第 127 项①：删整行时自动吞掉尾随换行（**逐处判断**）──
      const { updated, replaced } = replaceOccurrences(content, target, effectiveNew, replaceAll);

      // 🔴 Fail loud：真替换掉的处数和数出来的对不上，绝不能按"都替换了"回报。
      // 这道校验本身也是回归锚——它挂了说明 replaceOccurrences 又漏替换了。
      if (replaced !== matchCount && replaceAll) {
        throw new TideError(
          ErrorKind.Internal,
          `替换处数对不上：数出 ${matchCount} 处，实际只替换了 ${replaced} 处`,
          { guidance: "这是 Tide 自己的 bug，文件没有被写坏（还没写盘）。请报告这条信息。" },
        );
      }

      // ── 第 127 项③：配置类文件走格式校验，拦住会让配置读不出来的改动 ──
      validateConfigContent(path, updated);

      await writeFile(path, updated, "utf8");
      const info = await stat(path);
      tracker.record({
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashContent(updated),
        content: updated,
      });

      // 第 166 项③：批量替换时加一句「所有出现处已替换」。
      // ⚠️ 报的是**真替换掉的处数** `replaced`，不是数出来的 `matchCount`——
      // 曾经报的是后者，而实际替换少于它，模型据此以为改全了。
      const parts = [`已改：${raw}`];
      if (replaceAll && replaced > 1) parts.push(`所有 ${replaced} 处出现都替换了。`);
      if (quoteFallbackUsed) parts.push("（原文用的是弯引号，已按文件里原有的风格匹配。）");
      if (crlfFallbackUsed) {
        parts.push("（这个文件用的是 CRLF 换行，已按它原有的风格匹配和写回。）");
      }
      return parts.join("\n");
    },
  };
}

/**
 * 逐个出现处做替换，返回**真正替换掉的处数**。
 *
 * ## 为什么不能用 `split().join()` / `String.replace()`
 *
 * 第 127 项①要求"删整行时把尾随换行一起吞掉"。曾经的写法是：
 * 拿**首个出现**判断它是不是独占一行，是的话就把待替换串改成 `原文 + "\n"`，
 * 然后用这个改过的串去替换**全部**。后果：
 *
 *   - 第 2、3 处如果不是"整行"形态（后面不是换行），`target + "\n"` 根本匹配不上
 *     → **漏替换**，而回报用的是 `countOccurrences(target)` 数出来的处数
 *     → 「所有 3 处出现都替换了」，实际只换了 2 处。实测复现过。
 *
 * 所以整行判定必须**逐处做**：这一处独占一行就连换行一起吞，不是就只换文字本身。
 *
 * 顺带解决一个隐患：`String.prototype.replace(string, string)` 会把替换串里的
 * `$&`、`$1`、`$'` 当成特殊记号展开。这里改成直接拼接，替换串一律按字面量处理。
 */
function replaceOccurrences(
  content: string,
  target: string,
  newText: string,
  all: boolean,
): { updated: string; replaced: number } {
  // 删整行的资格：newText 为空、且 target 自己不以换行结尾。
  const mayEatNewline = newText === "" && !target.endsWith("\n");
  let out = "";
  let cursor = 0;
  let replaced = 0;

  let idx = content.indexOf(target);
  while (idx !== -1) {
    const end = idx + target.length;
    // 这一处是不是独占一行——**每一处单独判**。
    const eat =
      mayEatNewline && (idx === 0 || content[idx - 1] === "\n") && content[end] === "\n";

    out += content.slice(cursor, idx) + newText;
    cursor = eat ? end + 1 : end;
    replaced += 1;

    if (!all) break;
    idx = content.indexOf(target, cursor);
  }
  out += content.slice(cursor);
  return { updated: out, replaced };
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

// ── 写文件（第 20 项）──────────────────────────────────────────────

export function makeWriteFileTool(tracker: FileStateTracker): ToolDefinition {
  return {
    kind: ToolKind.Write,
    name: "write_file",
    displayName: "写文件",
    description: [
      "新建一个文件并写入内容；文件已存在时会整体覆盖。",
      "⚠️ 覆盖已有文件之前必须先读过它——不然会盖掉你没看见的内容。",
      "只是要改其中一段的话，用 ${{ tools.by_kind.edit }}，别用这个整体覆盖。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },

    async execute(args, ctx) {
      const raw = requireString(args, "path", "写文件");
      const path = resolvePath(raw, ctx);
      const content = optionalString(args, "content") ?? "";

      let exists = true;
      try {
        await stat(path);
      } catch {
        exists = false;
      }

      // 🔴 第 126 项：不许拿一段文本整体盖掉一个已有的图片／PDF／笔记本。
      // 新建不拦——路径后缀是 .pdf 但文件还不存在时，那就是模型自己起的名字，
      // 拦它反而是替用户做主。
      if (exists) assertEditableFile(raw, path, "整体覆盖");

      // 覆盖已有文件同样要过新鲜度门（第 41 项：FileWriteTool 同款）。
      // 🔴 而且要过**更严的那道**：整体覆盖必须**完整读过**（P1-x）。
      // 只 `assertFresh` 的话，读 1 行就能盖掉 5000 行——模型没见过的那些内容
      // 就这么消失了，而它自己以为只是"写了个文件"。
      if (exists) await tracker.assertFullyRead(path);

      // 🔴 第 47 项：新建也要记一笔——记下的是 null（"那时这个文件还不存在"），
      // 回滚时据此把这个新建的文件删掉。不记的话，新建的文件回滚不掉。
      await ctx.checkpoints?.recordBeforeChange(path);

      validateConfigContent(path, content);

      // 🔴 第 137 项：写记忆卡片之前查一次重。放在真正落盘之前，
      // 太像的直接拦下——记忆库里堆同义卡片，之后每次召回和整理都要为它们多花钱。
      const verdict = ctx.memory?.check(path, content, ctx.turn);
      if (verdict && !verdict.ok) {
        throw new TideError(ErrorKind.InvalidArgument, "这条记忆不用写", {
          guidance: verdict.reason ?? "和已有的记忆重复了。",
        });
      }

      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf8");
      const info = await stat(path);
      tracker.record({
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashContent(content),
        content,
      });

      return exists ? `已覆盖：${raw}` : `已新建：${raw}`;
    },
  };
}

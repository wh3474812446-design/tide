/**
 * 网页抓取的取页机制 —— 第 187 项
 *
 * 这个文件只管「把一个网址变成 markdown 正文」，不管权限、不管小模型加工——
 * 那两件事在 `web-tools.ts` 里。分开是照 `shell.ts` / `shell-tools.ts` 的既有惯例。
 *
 * ## 第 187 项逐条定下的取页规矩
 *
 * - http 自动升 https
 * - URL 上限 2000 字符、拒带账号密码、主机名必须含点
 * - 跨主机跳转**不自动跟随**，返回跳转信息让模型自己再抓
 * - 同主机（±`www.`）跳转才自动跟，上限 10 跳
 * - 正文 10MB 上限、抓取超时 60 秒
 * - markdown 超 100000 字符截断
 * - 15 分钟自清缓存、50MB 上限
 *
 * 🔴 **域名黑名单那一步没做**：那种做法要在抓取前去问一个服务端的域名信誉接口，
 * 而我们没有那样一个服务。这一层换成了 `web-ssrf.ts` 里的**本地** SSRF 防护。
 */

import { request as httpsRequest } from "node:https";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { htmlToMarkdown } from "./html-to-markdown.ts";
// 🔴 编码探测**只此一份**：`shell.ts` 早就为命令输出写过它（严格 UTF-8 试解、
// 失败按 GBK）。网页正文是同一个问题，复用它，不再写第二套。
import { decodeWithFallback } from "./shell.ts";
import { checkSsrf, pinnedLookup, type VerifiedAddress } from "./web-ssrf.ts";

/** 第 187 项：URL 太长可能是在往外带数据。 */
const MAX_URL_LENGTH = 2000;
/** 第 187 项：单页正文字节上限，防一个请求把内存吃光。 */
const MAX_HTTP_CONTENT_LENGTH = 10 * 1024 * 1024;
/** 第 187 项：抓一页最多等 60 秒。 */
const FETCH_TIMEOUT_MS = 60_000;
/**
 * 第 187 项：同主机跳转上限。
 * 不设的话，服务器返一个 `/a → /b → /a` 的环，每跳都重置超时，工具会一直挂着。
 */
const MAX_REDIRECTS = 10;
/** 第 187 项：转成的 markdown 超这个长度就截断（免得小模型那边提示太长）。 */
export const MAX_MARKDOWN_LENGTH = 100_000;
/** 第 187 项：15 分钟自清缓存。 */
const CACHE_TTL_MS = 15 * 60 * 1000;
/** 第 187 项：缓存总字节上限。 */
const MAX_CACHE_SIZE_BYTES = 50 * 1024 * 1024;

export interface FetchedPage {
  kind: "page";
  /** 已经转成 markdown 的正文。 */
  content: string;
  /** 原始响应字节数。 */
  bytes: number;
  status: number;
  statusText: string;
  contentType: string;
}

/**
 * 跨主机跳转。**不自动跟**——把情况告诉模型，让它自己决定要不要再抓一次。
 *
 * 理由：自动跟随会让攻击者利用可信域名上的开放跳转漏洞，
 * 把请求导到恶意域名上，而用户全程不知道。
 */
export interface RedirectNotice {
  kind: "redirect";
  originalUrl: string;
  redirectUrl: string;
  status: number;
}

export type FetchResult = FetchedPage | RedirectNotice;

interface CacheEntry {
  page: FetchedPage;
  expiresAt: number;
  size: number;
}

/**
 * URL → 正文。15 分钟过期。
 *
 * 用普通 Map 而不是引 LRU 库：条目数很小（一个会话抓不了几十个页面），
 * 到点清扫 + 超总量时按插入序淘汰就够，不值当为这个加依赖。
 */
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

/** 测试和 `/clear` 用。 */
export function clearWebFetchCache(): void {
  cache.clear();
  cacheBytes = 0;
}

function pruneCache(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(key);
      cacheBytes -= entry.size;
    }
  }
  // 还超总量就按插入序（Map 保证）淘汰最老的。
  for (const [key, entry] of cache) {
    if (cacheBytes <= MAX_CACHE_SIZE_BYTES) break;
    cache.delete(key);
    cacheBytes -= entry.size;
  }
}

/**
 * 第 187 项定的入口校验。返回校验后的 URL 对象（已把 http 升成 https）。
 */
export function normalizeUrl(raw: string): URL {
  if (raw.length > MAX_URL_LENGTH) {
    throw new TideError(
      ErrorKind.InvalidArgument,
      `网址太长（${raw.length} 字符，上限 ${MAX_URL_LENGTH}）`,
      { guidance: "换一个短的网址；这么长的通常是把数据编进了地址里。" },
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TideError(ErrorKind.InvalidArgument, `这不是一个合法网址：${raw}`, {
      guidance: "要带上协议，比如 https://example.com/page。",
    });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TideError(ErrorKind.InvalidArgument, `不支持 ${url.protocol} 这种协议`, {
      guidance: "只能抓 http 和 https。读本地文件请用「读文件」。",
    });
  }

  // 带账号密码的网址一律拒（免得把凭证往外发）。
  if (url.username !== "" || url.password !== "") {
    throw new TideError(ErrorKind.InvalidArgument, "网址里不能带账号密码", {
      guidance: "把 user:pass@ 那一段去掉。",
    });
  }

  // 主机名至少要有一个点。挡住 `http://intranet/` 这种单标签内网名。
  // （IPv6 字面量带方括号，不适用这条；它由 SSRF 那道闸管。）
  const isBracketed = url.hostname.startsWith("[");
  if (!isBracketed && !url.hostname.includes(".")) {
    throw new TideError(
      ErrorKind.InvalidArgument,
      `主机名 ${url.hostname} 不像公网域名（没有点）`,
      { guidance: "网页抓取只抓公网地址。要读本机服务请用「跑命令」调 curl。" },
    );
  }

  // http 自动升 https。
  if (url.protocol === "http:") url.protocol = "https:";

  return url;
}

/**
 * 这个跳转能不能自动跟。
 *
 * 只允许：加上或去掉 `www.`、或者同源换路径／查询串。
 * 协议、端口变了不跟；跳转目标带账号密码不跟。
 */
export function isPermittedRedirect(originalUrl: string, redirectUrl: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(originalUrl);
    b = new URL(redirectUrl);
  } catch {
    return false;
  }
  if (a.protocol !== b.protocol) return false;
  if (a.port !== b.port) return false;
  if (b.username !== "" || b.password !== "") return false;
  const strip = (h: string) => h.replace(/^www\./, "");
  return strip(a.hostname) === strip(b.hostname);
}

/** 把 markdown 截到上限以内。超了要**明说截断了**，不许静默截。 */
export function capMarkdown(text: string): string {
  if (text.length <= MAX_MARKDOWN_LENGTH) return text;
  return `${text.slice(0, MAX_MARKDOWN_LENGTH)}\n\n…（正文太长，这里只保留了前 ${MAX_MARKDOWN_LENGTH} 个字符）`;
}

export interface FetchPageOptions {
  /**
   * 第 187 项：允许抓本机地址。**默认关**，且开了也只对显式 localhost 生效
   * （见 `web-ssrf.ts` 那道双闸）。
   */
  allowLocal?: boolean;
  signal: AbortSignal;
  /**
   * 🔴 **发一次 GET 的那一步，只给测试替换。** 生产路径永远走 `httpsGetPinned`。
   *
   * ## 为什么要开这个口子（方法论 ⑭：测不到就把它抽出来）
   *
   * 在这之前，`fetchPage` 之上的**整个装配层零覆盖**——跳转跟不跟、跳几次封顶、
   * 缓存和 SSRF 谁在前、状态码怎么翻译，一条都没验过。原因很实在：
   * `httpsGetPinned` 走 `node:https`，要测就得起一个**带证书的本地 HTTPS 服务器**
   * （`normalizeUrl` 会把 http 升成 https，绕不开 TLS），而那要么把私钥塞进仓库、
   * 要么关掉全局 TLS 校验——**为了测一段跳转逻辑，代价太大且会挂在环境上**。
   *
   * 换掉这一层之后，测得到的是**我们自己写的那部分**（跳转／缓存／限额／错误翻译），
   * 剩下的 socket 与 TLS 是 Node 的责任。
   *
   * ⚠️ **它替换不掉的东西，别以为替换掉了**：`checkSsrf` 和 `pinnedLookup`
   * 都在这个口子**外面**，每一跳照跑不误——所以拿它绕不过 SSRF 闸，
   * 测试里也正是这么验的（见 `web.test.ts`「装配层」那一组）。
   */
  transport?: (
    url: string,
    verified: readonly VerifiedAddress[],
    signal: AbortSignal,
  ) => Promise<RawHttpResponse>;
}

/**
 * 抓一个网址，返回 markdown 正文或一条跳转提示。
 *
 * 每一跳都重新过 SSRF 闸——只查第一跳等于没查，服务器可以先答一个
 * 同主机跳转、再把请求导到内网地址上。
 */
/**
 * 按响应声明的编码把字节解成文本。
 *
 * 顺序：
 *   ① HTTP 头 `Content-Type: …; charset=xxx`
 *   ② HTML 里的 `<meta charset=xxx>` / `<meta http-equiv=Content-Type …>`
 *      （只在头里没说时才看——头的优先级更高，这是 HTTP 规范定的）
 *   ③ 都没说 → 交给 `decodeWithFallback`（严格 UTF-8 试解，失败按 GBK）
 *
 * ⚠️ 认不出来的编码名**不静默当 UTF-8**，走 ③ 那条探测——
 * 猜错的表现是满屏错字，而错字不会报错。
 */
export function decodeHttpBody(buffer: Buffer, contentType: string): string {
  const declared = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType)?.[1];
  const fromMeta =
    declared === undefined
      ? // 先用 latin1 粗解前 2KB 找 meta——charset 声明按规范必须在前 1024 字节里，
        // 而 ASCII 范围内 latin1 和任何常见编码都一致，够用来读出这一个标签。
        /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(buffer.subarray(0, 2048).toString("latin1"))?.[1]
      : undefined;

  const name = (declared ?? fromMeta ?? "").toLowerCase().trim();
  if (name !== "" && name !== "utf-8" && name !== "utf8") {
    try {
      return new TextDecoder(name, { fatal: false }).decode(buffer);
    } catch {
      // 认不出的编码名：不当 UTF-8，往下走探测。
      log.warn("web.unknown_charset", { charset: name });
    }
  }
  return decodeWithFallback(buffer);
}

export async function fetchPage(rawUrl: string, options: FetchPageOptions): Promise<FetchResult> {
  const now = Date.now();
  pruneCache(now);

  const start = normalizeUrl(rawUrl);

  /**
   * 🔴 **SSRF 检查必须排在查缓存之前。**
   *
   * 曾经是先查缓存、命中就直接返回——于是这条闸有两个洞：
   *
   *   ① 缓存是**进程级全局、跨会话**的。前一个会话（或前一个权限模式下）
   *      抓过的内容，后面**完全不过 SSRF 检查**就能拿到。
   *   ② 一个域名先解析到公网、被缓存下来，之后再解析到内网——
   *      命中缓存这条路上没有任何一处会发现这件事。
   *
   * 检查放前面的代价只是一次 DNS 解析（系统自己有缓存），换的是
   * 「**任何一次 `web_fetch` 都过闸**」这个能说清楚的性质。
   */
  await checkSsrf(start, options.allowLocal === true);

  // 缓存按**用户给的原始网址**存，不按升级后或跳转后的地址存。
  const cached = cache.get(rawUrl);
  if (cached !== undefined && cached.expiresAt > now) return cached.page;

  const page = await fetchFollowing(start.toString(), options, 0);

  if (page.kind === "page") {
    const size = Math.max(1, Buffer.byteLength(page.content, "utf8"));
    cache.set(rawUrl, { page, expiresAt: Date.now() + CACHE_TTL_MS, size });
    cacheBytes += size;
  }
  return page;
}

/** 一次 GET 的结果。只留下游真正用得上的几样。 */
export interface RawHttpResponse {
  status: number;
  statusText: string;
  contentType: string;
  location: string | undefined;
  body: Buffer;
}

function tooBig(bytes: number): TideError {
  return new TideError(
    ErrorKind.ExecutionFailed,
    `这一页有 ${Math.round(bytes / 1024 / 1024)}MB，超过 ${MAX_HTTP_CONTENT_LENGTH / 1024 / 1024}MB 上限`,
    { guidance: "换个小一点的页面，或者用「跑命令」调 curl 自己处理。" },
  );
}

/**
 * 发一次 GET，**把已校验的 IP 钉给这一次连接**（第 194 项）。
 *
 * ## 为什么不用内置的 `fetch`
 *
 * 内置 `fetch` 没有"这次请求连哪个 IP"这个口子，于是校验和建连之间永远留着
 * 一个 DNS 可以变脸的窗口（DNS 重绑定）。`node:https` 允许调用方自己提供
 * 域名解析函数，我们把刚校验过的地址直接返回，**根本不查第二次**。
 * 换过来是零新依赖：`lookup` 是 `node:https` 原生就支持的。
 *
 * 顺带说清两件本来就成立的事：
 * - **跳转不自动跟**：`node:https` 默认就不跟，比原先要显式写 `redirect: "manual"` 更省心。
 * - **跳转不读正文**：省流量，也省得为一个用不上的正文去跑大小检查。
 */
function httpsGetPinned(
  url: string,
  verified: readonly VerifiedAddress[],
  signal: AbortSignal,
): Promise<RawHttpResponse> {
  return new Promise<RawHttpResponse>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        lookup: pinnedLookup(verified),
        signal,
        headers: {
          Accept: "text/markdown, text/html, text/plain, */*",
          "User-Agent": "Tide/2.0 (+terminal coding agent)",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? "";
        const contentType = res.headers["content-type"] ?? "";
        const location = res.headers["location"];

        if (status >= 300 && status < 400) {
          res.resume(); // 排空，别把连接吊着
          resolve({ status, statusText, contentType, location, body: Buffer.alloc(0) });
          return;
        }

        // 先看声明的长度，能提前挡住超大响应就不用真读完。
        const declared = Number(res.headers["content-length"] ?? "");
        if (Number.isFinite(declared) && declared > MAX_HTTP_CONTENT_LENGTH) {
          res.destroy();
          reject(tooBig(declared));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          // 没给 content-length 的（分块传输）在这里兜住。
          if (total > MAX_HTTP_CONTENT_LENGTH) {
            res.destroy();
            reject(tooBig(total));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status, statusText, contentType, location, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function fetchFollowing(
  url: string,
  options: FetchPageOptions,
  depth: number,
): Promise<FetchResult> {
  if (depth > MAX_REDIRECTS) {
    throw new TideError(ErrorKind.ExecutionFailed, `跳转次数超过 ${MAX_REDIRECTS} 次，不再跟了`, {
      guidance: "这个网址大概在跳转环里。换个直接的地址。",
    });
  }

  // 🔴 每一跳都查，**并把这一跳校验过的地址钉给它自己的连接**（第 194 项）。
  // 每跳各钉各的：跳转目标是另一个主机名，不能拿上一跳的地址去连。
  const verified = await checkSsrf(new URL(url), options.allowLocal === true);

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = AbortSignal.any([options.signal, timeout]);

  let response: RawHttpResponse;
  try {
    // 🔴 注入口在 SSRF 闸**之后**：上面那行 `checkSsrf` 无论如何都跑过了。
    response = await (options.transport ?? httpsGetPinned)(url, verified, signal);
  } catch (err) {
    // 我们自己抛的（超大小限）已经带着说明，原样往上，别被下面裹成"抓不下来"。
    if (err instanceof TideError) throw err;
    if (timeout.aborted) {
      throw new TideError(ErrorKind.Timeout, `抓 ${url} 超过 ${FETCH_TIMEOUT_MS / 1000} 秒还没回`, {
        cause: err,
      });
    }
    // 用户按了取消：如实往上抛，不当成网络错误。
    if (options.signal.aborted) throw err;
    throw new TideError(ErrorKind.Upstream, `抓不下来 ${url}`, {
      cause: err,
      guidance: "确认网址能打开、本机能上网。",
    });
  }

  // ── 跳转 ──
  if (response.status >= 300 && response.status < 400) {
    const location = response.location;
    if (location === undefined) {
      throw new TideError(ErrorKind.Upstream, `${url} 回了个跳转但没给 Location 头`);
    }
    const target = new URL(location, url).toString();
    if (isPermittedRedirect(url, target)) {
      return fetchFollowing(target, options, depth + 1);
    }
    // 跨主机：交给模型定夺。
    return {
      kind: "redirect",
      originalUrl: url,
      redirectUrl: target,
      status: response.status,
    };
  }

  if (response.status < 200 || response.status >= 300) {
    throw new TideError(
      ErrorKind.Upstream,
      `${url} 返回 ${response.status} ${response.statusText}`,
      {
        guidance:
          response.status === 401 || response.status === 403
            ? "这页要登录才能看。网页抓取过不了登录墙——换 agent-browser（走「跑命令」）那条路。"
            : "确认网址没写错。",
        context: { status: response.status },
      },
    );
  }

  // ── 正文 ──
  // 大小的两道闸（声明的 content-length、分块传输时的实际累计）都在
  // `httpsGetPinned` 里边收边判，超了当场断流，不会先整个读进内存再说。
  const contentType = response.contentType;
  const buffer = response.body;

  /**
   * 🔴 **按声明的编码解，不要一律当 UTF-8。**
   *
   * 曾经是 `buffer.toString("utf8")`：一个 GBK 网页（中文互联网上大量存在）
   * 会被**静默解成一串错字**——GBK 字节在宽松 UTF-8 解码下不产生替换符，
   * 所以连"这里有问题"都看不出来，模型拿着乱码当正文推理。
   *
   * `shell.ts` 早就为同一件事写了 `decodeWithFallback`（严格 UTF-8 试解、
   * 失败再按 GBK）。这里复用它，不再写第二套——审查点名的"同一件事两种写法并存"。
   * 在它之前先认 HTTP 头和 `<meta charset>` 里声明的编码，声明得准就不用猜。
   */
  const raw = decodeHttpBody(buffer, contentType);
  const content = /\btext\/html\b|\bapplication\/xhtml\+xml\b/i.test(contentType)
    ? htmlToMarkdown(raw)
    : raw;

  return {
    kind: "page",
    content,
    bytes: buffer.byteLength,
    status: response.status,
    statusText: response.statusText,
    contentType,
  };
}

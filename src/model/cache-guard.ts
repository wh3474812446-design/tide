/**
 * 缓存破坏归因检测 —— 第 116 项
 *
 * ## 为什么这条在我们身上格外要紧
 *
 * 第 16 项定死了：**我们只能靠隐式前缀缓存省钱**（没有显式缓存管理可兜底）。
 * 前缀被谁改坏了，不查就永远不知道——**只会看到账单莫名变贵**，
 * 而且是慢性的、没有任何报错的。
 *
 * ## 做法
 *
 * **每请求哈希系统提示、工具说明书、消息头部**，
 * 缓存读取率骤降时 **diff 出"是谁改了前缀"**——细到"哪个工具的 description 变了"，
 * 并**落盘一份 diff 文件**。
 *
 * 这条设计的依据是一个统计数字：**77% 的破坏来自工具描述变化**。
 * 所以工具说明书是**逐个工具分开哈希**的，而不是整体一个哈希——
 * 整体哈希只能告诉你"变了"，分开哈希才能告诉你"是哪个工具变了"。
 *
 * ## 与第 78c 项是同一个问题的两端
 *
 * 第 78c 项（会变的清单一律走注入通道、不进系统提示词）是**预防**；
 * 这一条是**检测**。预防漏了的，这里能抓到并指名道姓。
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";
import { MessageKind, type Message } from "../core/message.ts";
import type { ToolSchema } from "./provider.ts";

/**
 * 缓存读取率**骤降**的判据。
 *
 * 我自主定的（现成依据只说"骤降"，没给具体数）：上一次命中率 ≥ 50%、这一次 ≤ 10%，
 * 且这一次的输入不算太小。取这三条的理由：
 *   · 只看"下降"会被正常波动刷屏（对话刚开头本来就没缓存可命中）；
 *   · 只看绝对值会漏掉"从 90% 掉到 40%"这种真实破坏，所以用**前后对比**；
 *   · 输入太小时（几百 token）缓存本来就不生效，报了是噪音。
 */
export const CACHE_HIT_HIGH = 0.5;
export const CACHE_HIT_LOW = 0.1;
export const CACHE_MIN_INPUT_TOKENS = 2000;

/** 一次请求的前缀指纹。 */
export interface PrefixFingerprint {
  /** 系统提示词整体。 */
  system: string;
  /** 🔴 **逐个工具**分开哈希——整体哈希说不出是哪个工具变的（77% 的破坏在这儿）。 */
  tools: ReadonlyMap<string, string>;
  /** 工具在清单里的顺序。顺序一变前缀字节就变，哈希一样也没用。 */
  toolOrder: readonly string[];
  /** 消息头部（系统消息之后的前几条）。 */
  messageHead: string;
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * 一条消息里**真正会发给模型的那部分**，序列化成稳定字符串。
 *
 * 🔴 **必须剔掉 `id` 和 `ts`。** 每条消息建出来时都带一个唯一 id 和时间戳，
 * 它们**不发给模型**、对前缀缓存毫无影响。拿整条 `JSON.stringify` 去哈希的话，
 * 同一段对话每次算出来的指纹都不同——结果是**每次请求都误报「对话头部变了」**，
 * 这个功能就成了一个天天喊狼来了的哨兵，比没有还糟。
 *
 * （这条是测试逼出来的：两个内容完全相同的请求，指纹却对不上。）
 */
function stableDigest(message: Message): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (key === "id" || key === "ts") continue;
    rest[key] = value;
  }
  // 键排序：`JSON.stringify` 按插入顺序输出，同样内容不同构造顺序会算出不同哈希。
  return JSON.stringify(rest, Object.keys(rest).sort());
}

/** 取一次请求的前缀指纹。 */
export function fingerprint(request: {
  messages: readonly Message[];
  tools: readonly ToolSchema[];
}): PrefixFingerprint {
  const system = request.messages
    .filter((m) => m.kind === MessageKind.System)
    .map((m) => (m as { text: string }).text)
    .join("\n");

  const tools = new Map<string, string>();
  for (const tool of request.tools) {
    // 描述和参数说明都算进去——参数的 description 也在前缀里。
    tools.set(tool.name, sha(`${tool.description}\n${JSON.stringify(tool.parameters)}`));
  }

  /**
   * 消息头部取系统消息之后的前 3 条。
   *
   * 为什么只取头部：缓存是**前缀**缓存，尾部变化不影响命中。
   * 头部变了才是真问题（比如往对话开头补插了一条注入）。
   */
  const head = request.messages
    .filter((m) => m.kind !== MessageKind.System)
    .slice(0, 3)
    .map((m) => `${m.kind}:${sha(stableDigest(m))}`)
    .join("|");

  return {
    system: sha(system),
    tools,
    toolOrder: request.tools.map((t) => t.name),
    messageHead: head,
  };
}

/** 归因结果：这次前缀到底哪儿变了。 */
export interface Attribution {
  /** 一句话结论，给人看。 */
  summary: string;
  /** 逐条明细。 */
  details: string[];
}

/**
 * 比两次指纹，说清变了什么。
 *
 * 🔴 **一条都对不上时也要如实说**（"前缀没变，缓存却掉了"）——
 * 那说明问题在服务端或者别处，把它说成"某个工具变了"是编造。
 */
export function attribute(prev: PrefixFingerprint, next: PrefixFingerprint): Attribution {
  const details: string[] = [];

  if (prev.system !== next.system) {
    details.push(
      "**系统提示词变了**。第 16 项定的是整个会话搭一次不再变——" +
        "查一下是不是日期／模型名／记忆目录页被重算了。",
    );
  }

  // 顺序变化单独报：哈希都一样但顺序不同，前缀字节照样全变。
  if (prev.toolOrder.join(",") !== next.toolOrder.join(",")) {
    const added = next.toolOrder.filter((n) => !prev.toolOrder.includes(n));
    const removed = prev.toolOrder.filter((n) => !next.toolOrder.includes(n));
    if (added.length > 0) details.push(`**工具清单多了**：${added.join("、")}（MCP 连上了？）`);
    if (removed.length > 0) details.push(`**工具清单少了**：${removed.join("、")}`);
    if (added.length === 0 && removed.length === 0) {
      details.push("**工具顺序变了**（清单没变）。顺序一变前缀字节就全变，等于整份缓存作废。");
    }
  }

  // 🔴 逐个工具比描述——前面说的那 77% 破坏就是这一类。
  const changed: string[] = [];
  for (const [name, hash] of next.tools) {
    const before = prev.tools.get(name);
    if (before !== undefined && before !== hash) changed.push(name);
  }
  if (changed.length > 0) {
    details.push(
      `**这些工具的说明书变了**：${changed.join("、")}。` +
        `（实测数据里 77% 的缓存破坏是这一类——查一下描述里是不是拼进了会变的东西，` +
        `比如技能清单、MCP 工具名、当前时间。第 78c 项定的是这类动态内容走注入通道。）`,
    );
  }

  if (prev.messageHead !== next.messageHead) {
    details.push(
      "**对话头部变了**。检查是不是往开头插了东西，或者压缩重写了前面的消息——" +
        "第 14 项定的压缩请求形状必须与主对话前缀一致。",
    );
  }

  if (details.length === 0) {
    // 如实说不知道，不编一个原因。
    return {
      summary: "缓存命中率骤降，但**前缀指纹一个字节都没变**——原因不在我们这边（可能是服务端）。",
      details: [],
    };
  }

  return { summary: `缓存命中率骤降，查到 ${details.length} 处前缀变化`, details };
}

export interface CacheObservation {
  /** 未命中缓存的输入 token。 */
  inputTokens: number;
  /** 缓存读取的 token。 */
  cacheReadTokens: number;
}

/**
 * 缓存破坏的哨兵。一个会话一个实例。
 *
 * 用法：每次请求前 `record(request)`，拿到用量后 `observe(usage)`。
 * 检测到破坏时返回一段说明（调用方负责给用户看），同时落盘一份明细。
 */
export class CacheGuard {
  private prev: PrefixFingerprint | undefined;
  private pending: PrefixFingerprint | undefined;
  private lastHitRate: number | undefined;
  private readonly reportFile: string;

  constructor(sessionId: string) {
    // 落盘位置跟日志同一个根（第 119 项：日志都在用户数据目录下）。
    this.reportFile = join(dirname(paths.unifiedLogFile), `cache-break-${sessionId}.log`);
  }

  /** 请求发出前记下指纹。 */
  record(request: { messages: readonly Message[]; tools: readonly ToolSchema[] }): void {
    this.pending = fingerprint(request);
  }

  /**
   * 拿到用量之后判一次。
   *
   * @returns 检测到破坏时给一段人能看的说明；正常时 undefined。
   */
  observe(usage: CacheObservation): string | undefined {
    const current = this.pending;
    this.pending = undefined;
    if (current === undefined) return undefined;

    const total = usage.inputTokens + usage.cacheReadTokens;
    const hitRate = total > 0 ? usage.cacheReadTokens / total : 0;
    const previousRate = this.lastHitRate;
    const previousPrint = this.prev;

    // 记下这一次，供下一次比较。
    this.lastHitRate = hitRate;
    this.prev = current;

    if (previousPrint === undefined || previousRate === undefined) return undefined;
    // 输入太小时缓存本来就不生效，报了是噪音。
    if (total < CACHE_MIN_INPUT_TOKENS) return undefined;
    if (!(previousRate >= CACHE_HIT_HIGH && hitRate <= CACHE_HIT_LOW)) return undefined;

    const result = attribute(previousPrint, current);
    const percent = (n: number) => `${Math.round(n * 100)}%`;

    const report = [
      `缓存命中率从 ${percent(previousRate)} 掉到 ${percent(hitRate)}。`,
      result.summary,
      ...result.details.map((d) => `  · ${d}`),
    ].join("\n");

    log.warn("cache.break_detected", {
      previousRate,
      hitRate,
      detailCount: result.details.length,
    });

    // 第 116 项：落盘一份明细，事后能翻。
    try {
      mkdirSync(dirname(this.reportFile), { recursive: true });
      appendFileSync(
        this.reportFile,
        // 时间戳由调用方无关的系统时间给——这份文件是给人事后看的，不进对话。
        `${new Date().toISOString()}\n${report}\n\n`,
        "utf8",
      );
    } catch (err) {
      // 落盘失败不该影响主流程，但要留痕（不然"报告去哪了"没人查得到）。
      log.warn("cache.report_write_failed", {
        file: this.reportFile,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return report;
  }

  /** 测试用：把报告文件路径露出来。 */
  get reportPath(): string {
    return this.reportFile;
  }

  /** 测试用：清空报告文件。 */
  resetReport(): void {
    try {
      mkdirSync(dirname(this.reportFile), { recursive: true });
      writeFileSync(this.reportFile, "", "utf8");
    } catch {
      /* 测试辅助，失败不影响结论 */
    }
  }
}

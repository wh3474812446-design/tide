/**
 * 输入历史 —— 第 153 项
 *
 * 决策原文：**「输入历史按项目存、上限 100 条；大段粘贴内容按哈希外置存储，
 * 历史文件里只留引用」**——大段粘贴按 hash 存进外部的 paste store，
 * 防历史文件膨胀。
 *
 * ## 「只留引用」防的是什么
 *
 * 决策记录写得很直白：**防历史文件被几次大粘贴撑到几十兆**。
 * 一条 10000 字符的粘贴进历史，存 100 条就是 1MB——而输入历史是每次唤出 Tide
 * 都要读一遍的东西。所以历史文件里只留一个哈希，内容另存成小文件。
 *
 * 顺带买到一个好处：同一段内容粘贴十次，磁盘上只有一份（哈希相同）。
 *
 * ## 存的是**展开前**的文本
 *
 * 🔴 这一条和第 35 项是一套的。历史里存的是你当时**在输入框里看到的样子**
 * （大段粘贴还是 `[粘贴内容 #1 ＋900 行]`），不是展开后的全文。
 * 按上箭头召回时你看到的也就该是原来那个样子——存展开后的全文，
 * 一按上箭头输入框里就糊上几千行，那不叫历史。
 *
 * ## 编号要重新登记
 *
 * 芯片编号 `#1` 是**会话内**的。历史是跨会话的，所以召回时要拿哈希把内容读回来、
 * 在当前会话的 store 里重新登记、再把文本里的旧编号改写成新编号
 * （见 `remapPlaceholderIds`）。捞不回来的明说"丢了"，不装作没事。
 *
 * ## 自主定的实现细节
 *
 * - 文件格式用 **JSON 数组**不是追加写的 JSONL。追加写胜在写得快，
 *   但上限只有 100 条，整份重写的成本可以忽略，而数组能让"砍到 100 条"这件事
 *   变成一行 `slice`，不用另做压缩轮转。
 * - 一个项目一个文件，文件名用 `projectSlug()`（和第 133 项「一直允许」同一套）。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { log } from "../log/logger.ts";
import { paths, projectSlug } from "../paths.ts";
import { remapPlaceholderIds, type PasteEntry, type PasteStore } from "./paste.ts";

/** 第 153 项：上限 100 条。⚠️ 改它要同时改单测。 */
export const HISTORY_LIMIT = 100;

/** 历史文件里对一段外置粘贴内容的**引用**。这就是「只留引用」的那个引用。 */
interface PasteRef {
  /** 内容的 sha256，也是磁盘上那个文件的名字。 */
  hash: string;
  /**
   * 原文有多少字符。
   * 🔴 必须存：内容超 10000 被截断过的话，少了这个数，
   * 展开时那句「后面 N 字符没有发给你」就算不出来，Fail loud 就断在这儿了。
   */
  originalLength: number;
}

/** 历史文件里的一条。 */
export interface HistoryEntry {
  /** 展开前的文本（大段粘贴还是占位符）。 */
  text: string;
  /** 占位符编号 → 外置内容的引用。没有粘贴时是空对象。 */
  pastes: Record<string, PasteRef>;
}

export class InputHistory {
  private readonly file: string;
  private readonly blobDir: string;
  private entries: HistoryEntry[] | undefined;
  /**
   * 🔴 N-8：**这一个会话里已经召回过的内容**，按内容哈希记。
   *
   * 没有它的时候，`recall()` 每次都 `store.adopt()` 一次：
   * 按 5 次 ↑ 就在 store 里塞 5 份**一模一样的内容**，编号一路涨到 `#5`——
   * 用户看着同一段粘贴每翻一次就换个号，而内存里真的存了 5 份。
   * 顺带还每次同步读一次盘（`readBlob`），翻历史因此会卡顿。
   */
  private readonly recalled = new Map<string, PasteEntry>();
  /**
   * 🔴 N-9：存盘失败要**说给用户听**，不是只记日志。
   *
   * 历史写不进去的表现是"按 ↑ 找不到刚才那句话"。用户不会去翻日志，
   * 他只会觉得这个功能时灵时不灵。
   */
  private readonly onProblem: (text: string) => void;

  /**
   * @param workspaceRoot 按项目隔离的依据（第 153 项「按项目存」）。
   * @param onProblem 出问题时报给用户的通道。不传就只记日志（测试用）。
   */
  constructor(
    workspaceRoot: string,
    historyDir: string = paths.historyDir,
    onProblem: (text: string) => void = () => undefined,
  ) {
    this.file = join(historyDir, `${projectSlug(workspaceRoot)}.json`);
    // 内容池是**所有项目共用**的：同一段内容在两个项目里粘过，没必要存两份。
    // 历史文件按项目分，内容池不分——这两件事的分法本来就不该一样。
    this.blobDir = join(historyDir, "pastes");
    this.onProblem = onProblem;
  }

  /**
   * 记一条。`text` 必须是**展开前**的形态。
   *
   * 存盘失败只记日志不抛：历史是锦上添花，它写不进去不该让用户
   * 刚敲的那句话发不出去。但**失败要留下痕迹**，不是静默吞掉。
   */
  add(text: string, store: PasteStore): void {
    const trimmed = text.trim();
    if (trimmed === "") return;

    try {
      const pastes: Record<string, PasteRef> = {};
      for (const id of store.referencedIds(trimmed)) {
        const entry = store.get(id);
        // 认不出的编号（用户手打的方括号）不该被当成粘贴——跳过就是了。
        if (entry === undefined) continue;
        pastes[String(id)] = {
          hash: this.writeBlob(entry.text),
          originalLength: entry.originalLength,
        };
      }

      const list = this.load();
      list.push({ text: trimmed, pastes });
      // 第 153 项：上限 100 条，砍老的留新的。
      this.entries = list.slice(-HISTORY_LIMIT);
      mkdirSync(join(this.file, ".."), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.entries), "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("history.write_failed", { file: this.file, error: message });
      // 🔴 N-9：不许只进日志。用户按 ↑ 找不到刚才那句话时，
      // 他需要知道是"存不进去"而不是"这个功能坏了"。
      this.onProblem(`⚠️ 输入历史存不进去（按 ↑ 翻不到刚才那句话）：${message}`);
    }
  }

  /** 全部历史，**老的在前**（按上箭头是从末尾往前走）。 */
  list(): readonly HistoryEntry[] {
    return this.load();
  }

  /**
   * 把一条历史还原成可以放进输入框的文本。
   *
   * 内容从磁盘读回来、在当前会话的 store 里重新登记、文本里的编号跟着改写。
   * 🔴 捞不回来的那条会变成一句明说"丢了"的占位符——见 `remapPlaceholderIds`。
   */
  recall(entry: HistoryEntry, store: PasteStore): string {
    const remap = new Map<number, PasteEntry>();
    for (const [idText, ref] of Object.entries(entry.pastes)) {
      /**
       * 🔴 N-8：**同一段内容在这个会话里只登记一次。**
       *
       * 按哈希查缓存。缓存命中就既不读盘也不 `adopt`——
       * 翻历史是个高频动作（上下箭头连按），每次都同步读盘 + 新建条目，
       * 结果是翻 5 次就有 5 份同样的内容、编号涨到 `#5`。
       */
      const cached = this.recalled.get(ref.hash);
      if (cached !== undefined) {
        remap.set(Number(idText), cached);
        continue;
      }
      const content = this.readBlob(ref.hash);
      if (content === undefined) continue;
      const adopted = store.adopt(content, ref.originalLength);
      this.recalled.set(ref.hash, adopted);
      remap.set(Number(idText), adopted);
    }
    return remapPlaceholderIds(entry.text, remap);
  }

  // ── 外置内容池 ────────────────────────────────────────────────────

  /** 写一段内容进池子，返回哈希。已经有了就不重复写。 */
  private writeBlob(text: string): string {
    const hash = createHash("sha256").update(text, "utf8").digest("hex");
    const file = join(this.blobDir, `${hash}.txt`);
    if (!existsSync(file)) {
      mkdirSync(this.blobDir, { recursive: true });
      writeFileSync(file, text, "utf8");
    }
    return hash;
  }

  /** 读回来。读不到返回 undefined——调用方要把它变成一句明说的提示。 */
  private readBlob(hash: string): string | undefined {
    const file = join(this.blobDir, `${hash}.txt`);
    try {
      return readFileSync(file, "utf8");
    } catch {
      log.warn("history.blob_missing", { hash });
      return undefined;
    }
  }

  // ── 读盘 ──────────────────────────────────────────────────────────

  /**
   * 读历史文件。读坏了当作"没有历史"，不抛。
   *
   * ⚠️ 这里是**故意**宽容的：历史文件损坏最多损失翻旧账的能力，
   * 而抛出去会让 Tide 起不来。但坏了要记日志，别静默。
   */
  private load(): HistoryEntry[] {
    if (this.entries !== undefined) return this.entries;
    if (!existsSync(this.file)) {
      this.entries = [];
      return this.entries;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      this.entries = Array.isArray(parsed)
        ? parsed.filter((e): e is HistoryEntry => typeof (e as HistoryEntry)?.text === "string")
            .map((e) => ({ text: e.text, pastes: e.pastes ?? {} }))
        : [];
    } catch (err) {
      log.warn("history.read_failed", {
        file: this.file,
        error: err instanceof Error ? err.message : String(err),
      });
      this.entries = [];
    }
    return this.entries;
  }
}

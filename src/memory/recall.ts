/**
 * 记忆召回 —— 第 65 项 + 第 140 项
 *
 * 第 65 项定的是「**让模型挑**」而不是建检索引擎。两条腿：
 *
 *   ① **目录页整份进系统提示**，模型看着钩子自己决定读哪张卡。
 *      （这一条在 `src/prompt/templates/memory.md` 里，不在本文件。）
 *   ② **异步预取选择器**：每个回合开始时另起一路，让一个便宜小模型
 *      从卡片清单里挑几张最相关的，读出来注入。
 *
 * 为什么不建检索引擎：完整的那一套（SQLite 全文 + 向量混合打分、时间衰减、频率加成）
 * 在记忆量大时确实更准，但要多养一个索引库和一条嵌入调用链。
 * 让模型挑不用维护任何索引，代价是每次挑要花一次小模型调用——
 * 所以第 140 项特意定死了**用配置里那个便宜小模型**，不许用主模型。
 * 挑卡片这件事每回合都可能发生，用主模型跑就是持续的隐形开销。
 *
 * ## 🔴 三条硬约束
 *
 * **绝不阻塞主模型**（第 65 项原文）。预取和主回合并行跑，挑完了就注入，
 * 没挑完主回合照常进行——记忆是锦上添花，不该让人多等一秒。
 *
 * **按 Esc 要连带取消**。用户中断回合时，这一路也得停，不然会在用户已经
 * 换话题之后凭空冒出一段上一轮的记忆。
 *
 * **三层预算硬顶**（第 65 项）。单文件 4KB、每回合 20KB、会话累计 60KB 之后
 * 彻底停止预取。最后那条的道理：约三次完整注入之后，
 * 最相关的记忆都已经在上下文里了，再注入就是纯浪费。
 */

import { readFileSync } from "node:fs";
import { log } from "../log/logger.ts";
import { callModelOnce } from "../model/call.ts";
import type { ModelProvider } from "../model/provider.ts";
import { MemoryScope, scanCards, type MemoryCardFile } from "./store.ts";

/** 第 65 项那三层预算。 */
export const RECALL_BUDGET = {
  /** 单张卡片最多读这么多字节，超了截断。 */
  perFileBytes: 4_000,
  /** 一个回合最多挑几张。 */
  perTurnCards: 5,
  /** 一个回合最多注入这么多字节（= 5 × 4KB）。 */
  perTurnBytes: 20_000,
  /** 🔴 会话累计到这个数就**彻底停止预取**。 */
  perSessionBytes: 60_000,
} as const;

export interface RecallDeps {
  /** 🔴 第 140 项：**必须是便宜小模型**，不许拿主模型来挑卡片。 */
  selector: ModelProvider;
  /** 项目记忆目录。 */
  projectDir: string;
  /** 全局记忆目录。 */
  globalDir: string;
  /** 第 172 项：会话内 `/memory off` 之后就不再召回（文件保留）。 */
  isEnabled?: () => boolean;
}

export interface RecallResult {
  /** 挑中并读出来的卡片正文，已按预算截断。空数组表示这轮不注入。 */
  cards: Array<{ path: string; name: string; text: string }>;
  /** 这轮花掉的字节数。 */
  bytes: number;
  /** 停止的原因，用于日志和排查。 */
  stopped?: "budget" | "empty" | "cancelled" | "failed";
}

/**
 * 挑卡片的提示词。
 *
 * 两条要害：
 *   - **"不确定就不挑，可以空手而归"** —— 宁可不注入，也不要塞一堆不相关的进去，
 *     那既花钱又把真正有用的挤远。
 *   - **正在用的工具，它的用法文档不用挑，但它的坑要挑** ——
 *     用法在对话里已经有活的例子了；而正在用的时候，恰恰是踩坑最要命的时候。
 */
const SELECTOR_PROMPT = [
  "下面是一份记忆卡片清单，每行一张卡：`- [类型] 文件名 (时间)：描述`。",
  "",
  "请根据用户这一轮说的话，挑出**确定有用**的卡片，最多 5 张。",
  "",
  "规则：",
  "- **不确定就不要挑。空手而归是完全可以接受的答案。**",
  "- 正在用的工具，它的用法文档不用挑（对话里已经有活的例子了）；",
  "  但它的**坑和警告要挑**——正在用的时候恰恰是踩坑最要命的时候。",
  "- 只输出文件名，一行一个，不要解释、不要编号、不要别的任何文字。",
  "- 一张都不该挑就输出一行 `无`。",
].join("\n");

export class MemoryRecall {
  private readonly deps: RecallDeps;
  /** 会话累计已注入字节（第 65 项第三层预算）。 */
  private sessionBytes = 0;
  /** 已经注入过的卡片路径——往轮注入过的不再重复注入。 */
  private readonly injected = new Set<string>();

  constructor(deps: RecallDeps) {
    this.deps = deps;
  }

  /** 会话累计预算用完了没有。用完之后连扫盘都不做了。 */
  get exhausted(): boolean {
    return this.sessionBytes >= RECALL_BUDGET.perSessionBytes;
  }

  /**
   * 为这一轮挑卡片。
   *
   * 🔴 **调用方必须把它当"可以失败、可以取消"的旁路**——
   * 任何一步出问题都返回空结果，绝不抛给主回合。
   */
  async prefetch(userText: string, signal: AbortSignal): Promise<RecallResult> {
    if (this.deps.isEnabled?.() === false) return { cards: [], bytes: 0, stopped: "empty" };
    if (this.exhausted) return { cards: [], bytes: 0, stopped: "budget" };

    const candidates = this.candidates();
    if (candidates.length === 0) return { cards: [], bytes: 0, stopped: "empty" };

    let picked: string[];
    try {
      picked = await this.pick(userText, candidates, signal);
    } catch (err) {
      if (signal.aborted) return { cards: [], bytes: 0, stopped: "cancelled" };
      // 挑卡片失败不该影响主回合，记一笔就算了。
      log.warn("memory.recall_failed", { error: err instanceof Error ? err.message : String(err) });
      return { cards: [], bytes: 0, stopped: "failed" };
    }
    if (signal.aborted) return { cards: [], bytes: 0, stopped: "cancelled" };

    const byName = new Map(candidates.map((c) => [c.name, c]));
    const cards: RecallResult["cards"] = [];
    let bytes = 0;

    for (const name of picked) {
      if (cards.length >= RECALL_BUDGET.perTurnCards) break;
      const card = byName.get(name);
      if (card === undefined) continue;
      if (this.injected.has(card.path)) continue; // 往轮注入过的不重复注入

      const text = this.readCapped(card.path);
      if (text === undefined) continue;
      const size = Buffer.byteLength(text, "utf8");
      if (bytes + size > RECALL_BUDGET.perTurnBytes) break;

      cards.push({ path: card.path, name: card.name, text });
      this.injected.add(card.path);
      bytes += size;
    }

    this.sessionBytes += bytes;
    log.info("memory.recalled", {
      candidates: candidates.length,
      picked: picked.length,
      injected: cards.length,
      bytes,
      sessionBytes: this.sessionBytes,
    });
    return { cards, bytes };
  }

  /** 挑中的卡片做成一段注入文本。 */
  static format(result: RecallResult): string | undefined {
    if (result.cards.length === 0) return undefined;
    const parts = ["下面是从永久记忆里挑出来、可能和这一轮有关的内容："];
    for (const card of result.cards) {
      parts.push(`\n【${card.name}】（${card.path}）\n${card.text}`);
    }
    // 🔴 第 66 项那条用法戒律，每次注入都要跟着——
    // 记忆写的是"当时"，不是"现在"。
    parts.push("\n（这些是过去写下的。里面提到的文件、函数、开关，用之前先确认现在还在。）");
    return parts.join("\n");
  }

  /** 项目 + 全局两档一起扫。第 140 项：每档上限 200 个文件、每个读前 30 行。 */
  private candidates(): MemoryCardFile[] {
    const project = scanCards(this.deps.projectDir, MemoryScope.Project);
    const global = scanCards(this.deps.globalDir, MemoryScope.Global);
    if (project.unreadable + global.unreadable > 0) {
      // Fail loud：认不出来的卡片数要留痕，不能悄悄少几张。
      log.warn("memory.unreadable_cards", {
        project: project.unreadable,
        global: global.unreadable,
      });
    }
    return [...project.cards, ...global.cards].filter((c) => !this.injected.has(c.path));
  }

  /** 第 140 项那份清单：`- [类型] 文件名 (时间)：描述`，一行一条。 */
  private async pick(
    userText: string,
    candidates: readonly MemoryCardFile[],
    signal: AbortSignal,
  ): Promise<string[]> {
    const listing = candidates
      .map((c) => `- [${c.type}] ${c.name} (${new Date(c.mtimeMs).toISOString().slice(0, 10)})：${c.description}`)
      .join("\n");

    const reply = await callModelOnce({
      provider: this.deps.selector,
      system: SELECTOR_PROMPT,
      user: `记忆卡片清单：\n${listing}\n\n用户这一轮说的话：\n${userText}`,
      signal,
    });

    return reply
      .split("\n")
      .map((line) => line.replace(/^[-*\d.)\s]+/, "").trim())
      .filter((line) => line !== "" && line !== "无");
  }

  /** 第 65 项第一层预算：单文件 4KB 截断。 */
  private readCapped(path: string): string | undefined {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= RECALL_BUDGET.perFileBytes) return text;
    return `${buf.subarray(0, RECALL_BUDGET.perFileBytes).toString("utf8")}\n…（这张卡片太长，只读了开头）`;
  }
}

/*
 * ⚠️ 这里原来有个 `requireSelectorModel`（没配小模型时抛错）。
 * 2026-08-01 全量 review 查实**生产零调用点、测试也零**，
 * 2026-08-02 拍板删掉。
 *
 * ⚠️ `tools/web-tools.ts` 的文件头曾引用它当"同样的口径"的例子，已一并改掉——
 * **注释指着一个不存在的符号，比没有注释更费人时间。**
 */

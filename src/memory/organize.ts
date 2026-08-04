/**
 * 记忆的整理与遗忘 —— 第 67 / 138 / 139 / 182 项
 *
 * 会话日志是**原料**不是成品。整理就是把攒下的日志读一遍，
 * 该合并的合并、该解的矛盾解掉，沉淀成记忆卡片，然后把已经消化掉的日志删了。
 *
 * ## 🔴 第 182 项：产物是卡片，不是"覆写 MEMORY.md"
 *
 * 第 67 项原文写的是「整体覆写 MEMORY.md + 删源文件」。
 * 但那个写法的前提是 `MEMORY.md` 本身就是记忆本体（一篇平文本），我们的是**目录页**（第 66 项：
 * 只放钩子、禁止写正文）——覆写它等于把目录页换成一段散文，形状当场破掉。
 * 2026-07-27 拍板：**产物是卡片 + 目录页那几行**，其余照第 67 项办。
 *
 * 相应地，第 138 项的质检三条改成一条更硬的：
 * **至少产出一张合法卡片，否则拒收、一个文件都不动。**
 * 质检存在的意义没变——整理是破坏性的（写卡片 + 删日志），
 * 没有质检就等于"模型抽风一次，一堆会话日志白白蒸发"。
 *
 * ## 三道门（第 67 项，从便宜到贵）
 *
 *   ① 距上次整理 ≥ 4 小时      —— 读一个文件就能判
 *   ② 其间累积 ≥ 3 个会话日志  —— 数一下目录
 *   ③ 拿到跨进程锁            —— 1 小时没进展就可以抢
 *
 * 门槛比常见的 24 小时 / 5 个会话低一倍，这是第 67 项明确选的：
 * 低门槛意味着记忆更新更勤，代价是整理跑得更频繁。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../log/logger.ts";
import { callModelOnce } from "../model/call.ts";
import type { ModelProvider } from "../model/provider.ts";
import {
  INDEX_FILE,
  MemoryScope,
  parseCard,
  renderCard,
  scanCards,
  type MemoryCard,
} from "./store.ts";

/** 第 67 项那三道门的数值。 */
export const ORGANIZE_GATES = {
  /** 距上次整理至少这么久。 */
  minIntervalMs: 4 * 60 * 60 * 1000,
  /** 其间至少攒够这么多个会话日志。 */
  minSessions: 3,
  /** 锁多久没进展就可以抢。 */
  lockStaleMs: 60 * 60 * 1000,
} as const;

/** 第 67 项那个输入配额。 */
export const ORGANIZE_BUDGET = {
  /** 总输入截断到这么多字符，截掉的留给下一次整理。 */
  totalChars: 32_000,
  /**
   * 🔴 **老记忆最多只能占一半。**
   * 第 67 项点名这是关键设计——不设这条，记忆越滚越大之后
   * 会把新知识挤出整理窗口，整理就变成了反复誊抄旧东西。
   */
  existingChars: 16_000,
} as const;

/** 第 139 项：改动时间在这个窗口内的会话日志跳过不删（可能有别的会话正在写）。 */
export const RECENT_WRITE_GUARD_MS = 5 * 60 * 1000;

/** 模型没东西可沉淀时回这个。 */
export const NOTHING_TO_DO = "无需整理";

const LOCK_FILE = ".organize.json";
const CARD_DELIMITER = /^===\s*卡片\s*[:：]\s*(.+?)\s*===$/gm;

interface LockState {
  /** 上一次**成功**整理的时间。门①判它。 */
  lastSuccessAt?: string;
  /** 有人正在整理。成功或失败都要清掉（第 139 项：失败要回滚锁）。 */
  startedAt?: string;
}

export interface OrganizeDeps {
  /** 项目记忆目录（卡片和目录页在这里）。 */
  projectDir: string;
  /** 会话日志目录。 */
  sessionsDir: string;
  /**
   * 用哪个模型整理。
   * 用主模型不用小模型：整理是**破坏性**的（写卡片 + 删日志），
   * 而且几小时才跑一次，不构成持续开销——这里省不出什么钱，却可能省出一堆烂卡片。
   */
  provider: ModelProvider;
}

export interface OrganizeResult {
  ran: boolean;
  /** 没跑的原因。 */
  skipped?: "interval" | "sessions" | "locked" | "rejected" | "failed";
  cardsWritten: number;
  logsDeleted: number;
  /** 🔴 因为"可能正在被写"而跳过没删的日志数（第 139 项）。必须报出来。 */
  logsSkipped: number;
  /**
   * 🔴 **没进这次整理输入的日志数**——被第 67 项那个字符预算截掉的，或者读不出来的。
   *
   * 它们**没有被消化**，所以一份都不能删，留到下一次整理。
   * 曾经这个数字不存在，因为代码把全量日志都删了——用户看不到"有 3 份没看就没了"。
   */
  logsNotDigested: number;
  detail?: string;
}

/** 把"没消化的份数"并进结果里。两个删日志的分支共用。 */
function withUnread(
  deleted: { logsDeleted: number; logsSkipped: number },
  unread: number,
): { logsDeleted: number; logsSkipped: number; logsNotDigested: number } {
  return { ...deleted, logsNotDigested: unread };
}

/** 第 67 项那五步整理动作，写死在提示里。 */
const ORGANIZE_PROMPT = [
  "你在整理一份跨会话的长期记忆。下面给你两样东西：现在已经记着的卡片，和最近几次会话的日志。",
  "",
  "请做这五件事：",
  "1. **合并同主题**——讲同一件事的，合成一张卡片。",
  "2. **解矛盾**：新的事实胜过旧的事实。旧的直接改掉，不要两条并列。",
  "3. **相对日期换成绝对日期**——「上周」「前几天」一律换算成具体日期。",
  "4. **丢掉临时信息**：寒暄、这一次任务的进度、统计数字、「当前状态／下一步」。",
  "5. **保留**：定下来的决策和它的理由、架构选择、用户的偏好、问题与解法的配对。",
  "",
  "输出格式：每张卡片一段，用下面这种形式，**不要输出任何别的文字**。",
  "",
  "=== 卡片: 文件名 ===",
  "---",
  "name: 短横线连接的短名字",
  "description: 一句话说清这条讲的是什么（以后靠它判断相不相关，要具体）",
  "metadata:",
  "  type: user | feedback | project | reference",
  "---",
  "",
  "正文。feedback 和 project 两类要写清「为什么」和「什么时候适用」。",
  "",
  "要更新一张已有的卡片，就用它原来的文件名，内容整张重写。",
  "",
  `实在没有任何值得沉淀的，就只输出一行 ${NOTHING_TO_DO}。`,
].join("\n");

export class MemoryOrganizer {
  private readonly deps: OrganizeDeps;

  constructor(deps: OrganizeDeps) {
    this.deps = deps;
  }

  /**
   * 查门 → 整理。**任何一步不满足就安静返回**，这是后台动作，不该打扰用户。
   *
   * 🔴 唯一的例外是"跑了但被拒收"——那说明模型产出有问题，值得留痕。
   */
  async run(now = Date.now()): Promise<OrganizeResult> {
    const empty = {
      ran: false,
      cardsWritten: 0,
      logsDeleted: 0,
      logsSkipped: 0,
      logsNotDigested: 0,
    } as const;

    // ── 门①：距上次整理 ≥ 4 小时 ──
    const lock = this.readLock();
    if (lock.lastSuccessAt !== undefined) {
      const elapsed = now - Date.parse(lock.lastSuccessAt);
      if (Number.isFinite(elapsed) && elapsed < ORGANIZE_GATES.minIntervalMs) {
        return { ...empty, skipped: "interval" };
      }
    }

    // ── 门②：累积 ≥ 3 个会话日志 ──
    const logs = this.sessionLogs();
    if (logs.length < ORGANIZE_GATES.minSessions) {
      return { ...empty, skipped: "sessions" };
    }

    // ── 门③：锁 ──
    if (lock.startedAt !== undefined) {
      const held = now - Date.parse(lock.startedAt);
      if (Number.isFinite(held) && held < ORGANIZE_GATES.lockStaleMs) {
        return { ...empty, skipped: "locked" };
      }
      log.info("memory.organize_lock_stolen", { heldMs: held });
    }
    this.writeLock({ ...lock, startedAt: new Date(now).toISOString() });

    try {
      const result = await this.organize(logs, now);
      if (result.ran) {
        this.writeLock({ lastSuccessAt: new Date(now).toISOString() });
      } else {
        // 🔴 第 139 项：失败要**回滚锁**——失败了还记时间戳，
        // 下次门①会以为刚整理过，于是再也不整理了。
        this.writeLock({ ...(lock.lastSuccessAt === undefined ? {} : { lastSuccessAt: lock.lastSuccessAt }) });
      }
      return result;
    } catch (err) {
      this.writeLock({ ...(lock.lastSuccessAt === undefined ? {} : { lastSuccessAt: lock.lastSuccessAt }) });
      log.error("memory.organize_failed", err);
      return { ...empty, skipped: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private async organize(logs: readonly string[], now: number): Promise<OrganizeResult> {
    const existing = this.existingCardsText();
    // 🔴 `consumed` 才是真进了模型输入的那几份。**删只能删它们。**
    const { text: logsText, consumed, unread } = this.logsText(logs, existing.length);

    const reply = await callModelOnce({
      provider: this.deps.provider,
      system: ORGANIZE_PROMPT,
      user: `## 现在记着的卡片\n\n${existing || "（还没有）"}\n\n## 最近的会话日志\n\n${logsText}`,
      signal: new AbortController().signal,
    });

    // ── 第 138 + 182 项的质检 ──
    if (reply.trim() === "" || reply.trim() === NOTHING_TO_DO) {
      log.info("memory.organize_nothing", { consumed: consumed.length, unread });
      // 没东西可沉淀是**正常结果**，不是失败：**看过的**日志照删（它们确实被看过了），
      // 锁也照记，不然每次都会重跑同一批日志。
      // ⚠️ 看过的 = consumed，不是 logs。曾经这里传全量：看了 2 份说无需整理、3 份全删。
      const deleted = this.deleteLogs(consumed, now);
      return { ran: true, cardsWritten: 0, ...withUnread(deleted, unread) };
    }

    const cards = parseOrganizedCards(reply);
    if (cards.length === 0) {
      // 🔴 拒收：**一个文件都不动**。整理是破坏性的，
      // 产出认不出来就当这次没发生，日志留着下次再试。
      log.warn("memory.organize_rejected", { replyHead: reply.slice(0, 200) });
      return {
        ran: false,
        skipped: "rejected",
        cardsWritten: 0,
        logsDeleted: 0,
        logsSkipped: 0,
        // 拒收时一份都没删，所以这一批全部还没被消化。
        logsNotDigested: logs.length,
        detail: "整理产出里没有一张合法卡片，这次不动任何文件。",
      };
    }

    mkdirSync(this.deps.projectDir, { recursive: true });
    for (const { fileName, card } of cards) {
      writeFileSync(join(this.deps.projectDir, fileName), renderCard(card), "utf8");
    }
    const dropped = this.rebuildIndex();

    // ⚠️ 同上：只删真被消化过的那几份。
    const deleted = this.deleteLogs(consumed, now);
    log.info("memory.organized", { cards: cards.length, ...deleted, unread, ...dropped });
    /**
     * 🔴 跳过的数量和原因**要出现在结果里**，不是只埋进日志——
     * 目录页少了几条，模型就再也想不起那几条记忆，而屏幕上什么都不会说。
     */
    const droppedNote = [
      dropped.unreadable > 0 ? `${dropped.unreadable} 张卡片解析不出来` : "",
      dropped.truncated > 0 ? `${dropped.truncated} 张卡片超了目录页上限被丢掉` : "",
    ].filter((t) => t !== "");
    return {
      ran: true,
      cardsWritten: cards.length,
      ...withUnread(deleted, unread),
      ...(droppedNote.length === 0
        ? {}
        : { detail: `⚠️ ${droppedNote.join("、")}——它们不在目录页里，模型看不见。` }),
    };
  }

  // ── 输入拼装 ──────────────────────────────────────────────────────

  /** 现有卡片。🔴 第 67 项：**最多只能占一半预算**。 */
  private existingCardsText(): string {
    const scan = scanCards(this.deps.projectDir, MemoryScope.Project);
    const parts: string[] = [];
    let used = 0;
    for (const card of scan.cards) {
      let text: string;
      try {
        text = readFileSync(card.path, "utf8");
      } catch {
        continue;
      }
      const block = `=== 卡片: ${card.name}.md ===\n${text}`;
      if (used + block.length > ORGANIZE_BUDGET.existingChars) break;
      parts.push(block);
      used += block.length;
    }
    return parts.join("\n\n");
  }

  /**
   * 会话日志，用总预算减掉老记忆占的那部分。
   *
   * 🔴 **必须把"真读进来的是哪几份"一并交出去。**
   *
   * 曾经这里只返回拼好的文本，调用方拿 `logs`（**全量**）去 `deleteLogs`——
   * 于是被预算截掉、模型压根没看过的日志**照删不误**，用户几小时的对话沉淀凭空消失，
   * 输出里一个字都没提。`NOTHING_TO_DO` 那条分支更狠：看了 2 份说"无需整理"，3 份全删。
   *
   * 现在：`consumed` 是真进了模型输入的，只有它们可以删；
   * 剩下的（预算截掉的、读不出来的）留到下一次整理，并且**数量要报出来**。
   */
  private logsText(
    logs: readonly string[],
    existingLength: number,
  ): { text: string; consumed: string[]; unread: number } {
    const room = Math.max(0, ORGANIZE_BUDGET.totalChars - existingLength);
    const parts: string[] = [];
    const consumed: string[] = [];
    let used = 0;
    for (const path of logs) {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        // 读不出来 = 没被消化，不许删。
        continue;
      }
      // 截掉的留给下一次整理——**它们没进模型，绝不能删**。
      if (used + text.length > room) break;
      parts.push(text);
      consumed.push(path);
      used += text.length;
    }
    // 没进模型输入的（预算截掉的 + 读不出来的）一律算没读过。
    return {
      text: parts.join("\n\n---\n\n"),
      consumed,
      unread: logs.length - consumed.length,
    };
  }

  // ── 目录页 ────────────────────────────────────────────────────────

  /**
   * 按目录里现有的卡片重建目录页（第 66 项：只放钩子，不放正文）。
   *
   * 重建而不是增量追加：整理会合并卡片、删掉旧卡片，
   * 增量维护迟早会留下指向已经不存在的文件的死链。
   */
  private rebuildIndex(): { unreadable: number; truncated: number } {
    const scan = scanCards(this.deps.projectDir, MemoryScope.Project);
    const lines = ["# 记忆目录", ""];
    for (const card of scan.cards) {
      const fileName = card.path.split(/[\\/]/).pop() ?? `${card.name}.md`;
      lines.push(`- [${card.name}](${fileName}) — ${oneLine(card.description)}`);
    }
    writeFileSync(join(this.deps.projectDir, INDEX_FILE), `${lines.join("\n")}\n`, "utf8");
    /**
     * 🔴 **扫出来的 `unreadable` / `truncated` 不许丢**（2026-08-04 第四轮）。
     *
     * `store.ts` 的 `ScanResult` 上白纸黑字写着「必须报给用户，不许静默跳过」，
     * 而这里原来是 `scanCards(...)` 拿了 `cards` 就走。后果很具体：
     * 卡片超过 200 张（`SCAN_FILE_LIMIT`）或者有一张解析不出来时，
     * 那些卡片会被**永久移出目录页**——而目录页是模型唯一看得见的指针，
     * 移出去就等于那条记忆再也不会被想起来，全程零提示。
     */
    return { unreadable: scan.unreadable, truncated: scan.truncated };
  }

  // ── 会话日志 ──────────────────────────────────────────────────────

  private sessionLogs(): string[] {
    if (!existsSync(this.deps.sessionsDir)) return [];
    try {
      return readdirSync(this.deps.sessionsDir)
        .filter((n) => n.endsWith(".md"))
        .map((n) => join(this.deps.sessionsDir, n))
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * 删掉已消化的日志。
   *
   * 🔴 第 139 项：**改动时间在 5 分钟内的跳过**——那多半是另一个会话正在写的文件，
   * 删掉它等于把别人正在记的东西抹了。跳过的数量必须报出来。
   */
  private deleteLogs(logs: readonly string[], now: number): { logsDeleted: number; logsSkipped: number } {
    let logsDeleted = 0;
    let logsSkipped = 0;
    for (const path of logs) {
      try {
        if (now - statSync(path).mtimeMs < RECENT_WRITE_GUARD_MS) {
          logsSkipped += 1;
          continue;
        }
        unlinkSync(path);
        logsDeleted += 1;
      } catch {
        logsSkipped += 1;
      }
    }
    return { logsDeleted, logsSkipped };
  }

  // ── 锁 ────────────────────────────────────────────────────────────

  private lockPath(): string {
    return join(this.deps.projectDir, LOCK_FILE);
  }

  private readLock(): LockState {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.lockPath(), "utf8"));
      return typeof parsed === "object" && parsed !== null ? (parsed as LockState) : {};
    } catch {
      return {};
    }
  }

  private writeLock(state: LockState): void {
    try {
      mkdirSync(this.deps.projectDir, { recursive: true });
      writeFileSync(this.lockPath(), JSON.stringify(state), "utf8");
    } catch (err) {
      // 锁写不进去只是会多整理几次，不丢数据；但要留痕。
      log.warn("memory.lock_write_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * 从模型的回复里解析出卡片。**认不出来的整段丢掉**——
 * 宁可这次少沉淀一张，也不要把一段散文当卡片写进记忆库。
 */
export function parseOrganizedCards(reply: string): Array<{ fileName: string; card: MemoryCard }> {
  const out: Array<{ fileName: string; card: MemoryCard }> = [];
  const matches = [...reply.matchAll(CARD_DELIMITER)];

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (match?.index === undefined) continue;
    const start = match.index + match[0].length;
    const next = matches[i + 1];
    const end = next?.index ?? reply.length;
    const body = reply.slice(start, end).trim();

    const card = parseCard(body);
    if (card === undefined) continue;

    let fileName = (match[1] ?? "").trim();
    if (!fileName.endsWith(".md")) fileName += ".md";
    // 防目录穿越：整理产物只许落在记忆目录里。
    fileName = fileName.replace(/[\\/]/g, "-").replace(/^\.+/, "");
    if (fileName === ".md" || fileName === "") continue;

    out.push({ fileName, card });
  }
  return out;
}

function oneLine(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= 150 ? single : `${single.slice(0, 149)}…`;
}

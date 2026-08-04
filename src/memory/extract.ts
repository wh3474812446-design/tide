/**
 * 后台抽取记忆 + 会话日志刷盘 —— 第 178 项 + 第 172 项
 *
 * ## 第 178 项：后台抽取是第 64 项的**兜底层**，不是替代
 *
 * 第 64 项已定"模型自己写记忆"。那为什么还要这一层？
 * 判断依据写在决策里：**同样走"模型自己写"这条路的成熟实现，
 * 在此之外仍然加了这层后台兜底并默认开启**——
 * 这本身就说明实践中模型一忙起来就是不写。
 *
 * 成本比直觉低：这是主对话的**分叉**（原对话 + 一条抽取指令），
 * 前缀和主对话逐字节一致，**共享服务端的前缀缓存**，不是重新问一遍完整对话。
 * 形状和第 14 项的压缩旁路调用是同一个（那条死规矩这里同样适用）。
 *
 * ### 三重节制（第 178 项原文，一条不减）
 *
 *   ① **主／后台互斥** —— 模型本回合自己写过记忆就跳过，游标推过这段，
 *      同一段对话绝不产两份记忆
 *   ② **每 N 个合格回合跑一次，N 默认 1** —— ⚠️ 留痕：AI 曾建议把 N 放宽到大于 1
 *      省调用，**项目主人拍板 N 保持 1**
 *   ③ **工具沙箱** —— 读类放行、命令只准只读、写文件只准写记忆目录内
 *
 * 🔴 **③ 在这里的落地方式和常见做法不同，说清楚**：
 * 常见做法的那个分叉是带工具的子 agent，所以需要一层沙箱去拦。
 * 我们的分叉**根本不给工具**——让它把卡片按固定格式吐出来，由我们这边写盘。
 * 结果是"只可能写进记忆目录"这条**由构造保证**，比沙箱更硬；
 * 代价是它不能临时去读文件核实，但抽记忆的原料本来就是对话本身，这条用不上。
 * 这是实现方式的选择，不是把③砍掉了。
 *
 * ## 第 172 项：`/flush` 把会话攒的东西刷成会话日志
 *
 * 会话日志是**整理的原料**（第 67 项）。三个触发时机：
 * 手动敲 `/flush`、压缩前自动来一次、会话闲置且对话有新增时兜底刷一次。
 *
 * 🔴 **压缩前自动刷那次很关键**：第 12 项定了压缩时逐字回填关键资产，
 * 但没落盘的部分会跟着丢——刷一次盘，等于给这段对话留个底。
 */

import { mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../log/logger.ts";
import { callModelOnce } from "../model/call.ts";
import type { ModelProvider } from "../model/provider.ts";
import { MessageKind, type Message } from "../core/message.ts";
import { parseOrganizedCards } from "./organize.ts";
import { MemoryScope, parseCard, renderCard, scanCards, similarity, SIMILAR_ENOUGH } from "./store.ts";

/** 第 178 项②：每 N 个合格回合跑一次。🔴 **N 默认 1**（拍板保持 1，不放宽）。 */
export const EXTRACT_EVERY_N_TURNS = 1;

/** 第 172 项：单次 flush 最多写这么多字符。 */
export const FLUSH_MAX_CHARS = 8_000;

/**
 * 第 172 项（经**第 205 项**修订）：压缩前刷盘的**下限闸**——
 * 用量还不到「压缩线 − 这个数」就跳过那次 flush。数值沿用成熟实现。
 *
 * 🔴 **它不是"提前触发器"。** 决策原文写的「距压缩线还剩 4000 就自动触发」是转述走样：
 * 核对过实际做法——判断该不该 flush 的那个调用点全都在压缩流程内部，
 * 也就是说 flush 只发生在压缩之前。这道闸真正的用处是——
 * **用户在对话很短时手动敲 `/compact`，跳过 flush，省一次 LLM 调用。**
 *
 * ⚠️ 这里原来写的理由是「再晚就来不及了，压缩一动手对话就变了」，**那句是错的**：
 * flush 跑在 `runFullCompaction()` 之前，那一刻对话完好无损，提前量买不到任何保真度。
 * 判据在 `core/agent-loop.ts` 的 `flushBeforeCompaction()` 里求值。
 */
export const FLUSH_BEFORE_COMPACT_TOKENS = 4_000;

/**
 * flush 的结果。
 *
 * 🔴 **`failed` 存在的理由（第 206 项）：把「真出事了」和「正常跳过」分开。**
 *
 * `flush` **不抛异常**——模型调不通也是 `return` 一个 reason 回来（见下面那个 catch）。
 * 于是"最常见的失败路径"在调用方眼里和"没必要刷"长得一模一样，
 * 而**这两件事该记的日志级别完全不同**：
 *   - `failed: true` —— 模型调用挂了／模型没吐东西：**这段对话的记忆是真丢了**，必须 `warn`；
 *   - 不带 `failed` —— 没有新内容可刷、和已有日志几乎一样：正常跳过，`info` 就够。
 *
 * 用一个显式字段而不是去匹配 `reason` 的文字：判据是**确定的**，
 * 不该交给"改一个字就失效"的字符串前缀去猜。
 */
export interface FlushResult {
  written: boolean;
  reason?: string;
  /** 真出事了（区别于"没必要刷"）。 */
  failed?: boolean;
}

const EXTRACT_PROMPT = [
  "回看上面这段对话，把**对以后的对话还有用**的东西抽成记忆卡片。",
  "",
  "只抽这四类：",
  "- user —— 用户是谁：角色、目标、技术水平、偏好（写事实，不写评判）",
  "- feedback —— 他对干活方式的反馈（做对了和做错了都要记）",
  "- project —— 项目上正在发生什么、为什么这么定（相对日期换成绝对日期）",
  "- reference —— 外部资源在哪",
  "",
  "**一律不抽**：代码结构、文件路径、git 历史、某个 bug 怎么修的、这一次任务的临时细节——",
  "这些都有更权威的来源，抽进记忆只会过期后误导。",
  "",
  "输出格式，**不要输出任何别的文字**：",
  "",
  "=== 卡片: 文件名 ===",
  "---",
  "name: 短横线连接的短名字",
  "description: 一句话说清这条讲的是什么",
  "metadata:",
  "  type: user | feedback | project | reference",
  "---",
  "",
  "正文",
  "",
  "这段对话里没有值得记的，就只输出一行 无。",
].join("\n");

const FLUSH_PROMPT = [
  "把上面这段对话浓缩成一份**给未来的自己看**的笔记。",
  "",
  "要写进去的：定下来的决策和理由、试过什么走不通、发现的坑、用户表达过的偏好。",
  "不要写：寒暄、逐条复述干了什么、代码本身。",
  "",
  "用 markdown 写，直接输出正文，不要标题以外的任何前言。",
].join("\n");

export interface ExtractDeps {
  /** 记忆卡片写哪。 */
  projectDir: string;
  /** 会话日志写哪。 */
  sessionsDir: string;
  /** 会话 id，做日志文件名用。 */
  sessionId: string;
  provider: ModelProvider;
  /** 第 172 项：会话内 `/memory off` 之后就不再抽取（文件保留）。 */
  isEnabled?: () => boolean;
}

export class MemoryExtractor {
  private readonly deps: ExtractDeps;
  /**
   * 第 178 项①的**游标**：已经处理到第几条消息了。
   * 它同时管两件事——不重复处理，以及"主模型自己写过就把游标推过去"。
   */
  private cursor = 0;
  /** 第 178 项②：从上次抽取起数了几个合格回合。 */
  private turnsSinceRun = 0;

  constructor(deps: ExtractDeps) {
    this.deps = deps;
  }

  /**
   * 一个完整问答回合结束时叫这个（模型给出不带工具调用的最终回复）。
   *
   * @param modelWroteMemory 第 178 项①：主模型本回合自己写过记忆没有。
   */
  async onTurnComplete(
    live: readonly Message[],
    modelWroteMemory: boolean,
    signal: AbortSignal,
  ): Promise<{ ran: boolean; cardsWritten: number; skipped?: string }> {
    if (this.deps.isEnabled?.() === false) {
      return { ran: false, cardsWritten: 0, skipped: "记忆这个会话里关着" };
    }

    /**
     * 🔴 **进门先快照。**
     *
     * 传进来的是 `conversation.all()`——**一个活数组**。下面有一次 `await`
     * （模型调用，好几秒），期间主循环会往里追加新消息。
     * 之前的代码在 await **之后**才读 `messages.length` 去推游标，
     * 于是把"抽取期间新来的那些消息"也一并算成已处理，**它们永远不会被抽取**。
     */
    const messages = [...live];

    /**
     * 🔴 **压缩会让游标失效，必须认出来。**
     *
     * `Conversation.replaceAll` 把几百条消息换成一条摘要，数组长度断崖式变短。
     * 而游标还停在旧的大数字上——`slice(cursor)` 从此**永远返回空数组**，
     * 于是第 178 项那套后台抽取**从第一次压缩起就彻底停摆，而且全程静默**。
     *
     * 判据：游标比现在的消息还多，只可能是对话被重写过。重置回 0 重新走一遍——
     * 重复的卡片有第 137 项那道查重闸挡着，而"再也不抽了"没有任何东西挡。
     */
    if (this.cursor > messages.length) {
      log.info("memory.extract_cursor_reset", { was: this.cursor, now: messages.length });
      this.cursor = 0;
    }

    // ── 节制①：主／后台互斥 ──
    // 主模型自己写过了，这段对话就算处理完了——**游标要推过去**，
    // 不然下次抽取还会把这段再抽一遍，产出重复卡片。
    if (modelWroteMemory) {
      this.cursor = messages.length;
      this.turnsSinceRun = 0;
      return { ran: false, cardsWritten: 0, skipped: "主模型本回合已经自己写过了" };
    }

    // ── 节制②：每 N 个合格回合一次 ──
    this.turnsSinceRun += 1;
    if (this.turnsSinceRun < EXTRACT_EVERY_N_TURNS) {
      return { ran: false, cardsWritten: 0, skipped: "还没攒够回合数" };
    }

    const increment = messages.slice(this.cursor);
    if (increment.length === 0) return { ran: false, cardsWritten: 0, skipped: "没有新内容" };

    let reply: string;
    try {
      reply = await callModelOnce({
        provider: this.deps.provider,
        system: EXTRACT_PROMPT,
        user: renderIncrement(increment),
        signal,
      });
    } catch (err) {
      // 后台抽取失败绝不该影响主回合，留个日志就算了。
      log.warn("memory.extract_failed", { error: err instanceof Error ? err.message : String(err) });
      return { ran: false, cardsWritten: 0, skipped: "抽取调用失败" };
    }

    this.cursor = messages.length;
    this.turnsSinceRun = 0;

    if (reply.trim() === "" || reply.trim() === "无") {
      return { ran: true, cardsWritten: 0 };
    }

    const written = this.writeCards(reply);
    log.info("memory.extracted", { cards: written, increment: increment.length });
    return { ran: true, cardsWritten: written };
  }

  /**
   * 写卡片。
   *
   * 🔴 **第 137 项的查重在这里同样生效**：后台抽的卡片一样要和已有的比一遍，
   * 太像的不写。不然主模型不写、后台每回合都写，几轮下来就是一堆同义卡片。
   */
  private writeCards(reply: string): number {
    const cards = parseOrganizedCards(reply);
    if (cards.length === 0) return 0;

    mkdirSync(this.deps.projectDir, { recursive: true });
    // 🔴 比的必须是**解析出来的正文**，不是整份文件。
    // 拿整份文件去比会把 frontmatter 的字段名也算进 token 集合，
    // 分母一大相似度就压不到阈值上，查重会静默失效（这条是测试抓出来的）。
    const existing = scanCards(this.deps.projectDir, MemoryScope.Project).cards.map((c) => {
      try {
        const full = parseCard(readFileSync(c.path, "utf8"));
        return full === undefined ? c : { ...c, body: full.body };
      } catch {
        return c;
      }
    });

    let written = 0;
    for (const { fileName, card } of cards) {
      const text = `${card.description}\n${card.body}`;
      const dup = existing.some((e) => similarity(text, `${e.description}\n${e.body}`) >= SIMILAR_ENOUGH);
      if (dup) {
        log.info("memory.extract_duplicate_skipped", { fileName });
        continue;
      }
      writeFileSync(join(this.deps.projectDir, fileName), renderCard(card), "utf8");
      written += 1;
    }
    return written;
  }

  /**
   * 第 172 项：把这段对话刷成一份会话日志。
   *
   * 会话日志是第 67 项整理的原料。**写入前查一次重**——
   * 反复 flush 会攒出一堆内容几乎一样的日志，整理时那就是白花的输入预算。
   */
  async flush(messages: readonly Message[], signal: AbortSignal): Promise<FlushResult> {
    /**
     * 🔴 **第 205 项：游标失效重置——和 `onTurnComplete` 里那道是同一个坑。**
     *
     * `flushBeforeCompaction` 跑在减压**之后**（`agent-loop.ts` 里 `replaceAll` 紧接着它），
     * 而招④会把一整个旧回合的 N 条消息折成 1 条投影、招②直接 filter 掉旧思维链——
     * **数组会变短**。游标还停在旧的大数字上，`slice(cursor)` 就返回空数组，
     * 于是"越是压力大到招④动手折叠的时候，越刷不出东西"，**而且一声不吭**。
     *
     * 隔壁 `onTurnComplete` 早就有这道守卫（同文件，注释写得很清楚），
     * 这里当初漏了。判据和修法逐字照抄它——重复的卡片有第 137 项那道查重闸挡着。
     */
    if (this.cursor > messages.length) {
      log.info("memory.flush_cursor_reset", { was: this.cursor, now: messages.length });
      this.cursor = 0;
    }

    const increment = messages.slice(this.cursor);
    if (increment.length === 0) return { written: false, reason: "没有新内容可刷" };

    let summary: string;
    try {
      summary = await callModelOnce({
        provider: this.deps.provider,
        system: FLUSH_PROMPT,
        user: renderIncrement(increment),
        signal,
      });
    } catch (err) {
      return {
        written: false,
        reason: `刷盘失败：${err instanceof Error ? err.message : String(err)}`,
        failed: true,
      };
    }

    if (summary.trim() === "") return { written: false, reason: "模型没产出内容", failed: true };
    const capped = summary.length > FLUSH_MAX_CHARS ? `${summary.slice(0, FLUSH_MAX_CHARS)}\n…（截断）` : summary;

    if (this.duplicateLog(capped)) {
      return { written: false, reason: "和已有的会话日志几乎一样，没重复写" };
    }

    mkdirSync(this.deps.sessionsDir, { recursive: true });
    const file = join(this.deps.sessionsDir, `${stamp()}-${this.deps.sessionId.slice(0, 8)}.md`);
    writeFileSync(file, capped, "utf8");
    this.cursor = messages.length;
    log.info("memory.flushed", { file, chars: capped.length });
    return { written: true };
  }

  private duplicateLog(text: string): boolean {
    try {
      for (const name of readdirSync(this.deps.sessionsDir)) {
        if (!name.endsWith(".md")) continue;
        const existing = readFileSync(join(this.deps.sessionsDir, name), "utf8");
        if (similarity(text, existing) >= SIMILAR_ENOUGH) return true;
      }
    } catch {
      // 目录还不存在就不算重复。
    }
    return false;
  }
}

/**
 * 把增量消息渲染成给模型看的文本。
 *
 * 只带用户说的话、模型说的话和工具做了什么的**摘要**——
 * 工具的完整输出（可能是几万行日志）对抽记忆没有价值，还会把窗口撑爆。
 */
function renderIncrement(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    switch (msg.kind) {
      case MessageKind.User:
        lines.push(`【用户】${msg.text}`);
        break;
      case MessageKind.Assistant:
        lines.push(`【助手】${msg.text}`);
        break;
      case MessageKind.ToolCall:
        lines.push(`【调用了工具】${msg.toolName}`);
        break;
      case MessageKind.Injection:
        lines.push(`【系统附上的上下文·${msg.source}】${head(msg.text, 300)}`);
        break;
      default:
        break;
    }
  }
  return lines.join("\n");
}

function head(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

/** 日志文件名的日期戳。 */
function stamp(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

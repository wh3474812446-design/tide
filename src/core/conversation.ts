/**
 * 对话容器 —— 第 10 项 + 第 1.3 项 + 第 2.3 项
 *
 * 第 10 项：对话数据损坏**散在异常路径上兜底**（四层保险），
 * 不走"写入口集中消毒"那条路。这是 项目主人 的选择，与第 7.1 项同一取向：
 * 偏好多层防御而非集中不变式。
 *
 * 🔴 **但这条选择带着一笔必须还的债**（决策记录 + 遗留标记表）：
 *    散着写就无法断言"写完之后数据一定干净"，
 *    **所以必须保证发请求前有一道最终校验兜底**，
 *    守住"发出去的对话永远是合法形状"这条底线。
 *    → 那道闸就是本文件的 `validateForRequest()`，它是第 10 项的对冲手段，不是可选项。
 *
 * 另加一道守卫：**回合正在跑时拒绝修复对话数据**，避免边跑边改。
 *
 * 第 1.3 项：会话恢复的权威源是**对话记录**，不是事件流。存什么恢复什么。
 */

import {
  MessageKind,
  createMessage,
  reviveMessage,
  type InjectionSource,
  type Message,
  type ToolCallMessage,
} from "./message.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";

/** 第 10 项四层保险里"空内容占位"用的文本。 */
const EMPTY_CONTENT_PLACEHOLDER = "(空)";

/** 第 10 项四层保险里"孤儿工具调用兜底合成"用的结果文本。 */
const ORPHAN_TOOL_RESULT_TEXT = "(这次工具调用没有结果——可能是回合被中断了)";

export interface RepairReport {
  /** 补了几条孤儿工具调用的结果。 */
  orphanToolCallsFilled: number;
  /** 补了几处空内容。 */
  emptyContentsFilled: number;
  /** 丢弃了几条彻底读不出来的记录。 */
  unreadableDropped: number;
}

export class Conversation {
  private messages: Message[] = [];
  private currentTurn = 0;
  /** 🔴 那道守卫：回合在跑时拒绝修复（避免边跑边改）。 */
  private turnRunning = false;

  static fromMessages(messages: Message[]): Conversation {
    const conv = new Conversation();
    conv.messages = [...messages];
    conv.syncTurnToLatest();
    return conv;
  }

  /**
   * 🔴 **恢复会话之后必须叫一次**：把回合号顶到现有消息里的最大值。
   *
   * `append()` **故意不动回合号**——它给主循环用，回合号由 `beginTurn()` 管。
   * 所以「先播种系统提示词、再把存档里的历史倒进来」这条路（`app/start.ts` 的恢复）
   * 结束时回合号还停在 0，**新回合会从 1 重新数**，和历史消息的回合号撞成一片。
   *
   * 后果全是静默错位，没有一处会报错：
   *   · 压缩丢最老回合时 `oldest` 算成 1 → **把用户刚发的那条一起删掉**
   *   · 「保护最近 N 回合」把十几个回合前的判成"最近"，折叠那一招永远动不了
   *   · `/rewind` 按回合号找，命中的是**第一个**同号回合，砍掉整段恢复的历史
   */
  syncTurnToLatest(): void {
    this.currentTurn = this.messages.reduce((max, m) => Math.max(max, m.turn), 0);
  }

  /**
   * 第 1.3 项：从存档恢复。权威源是对话记录本身。
   * 读不出来的单条**丢弃并计数**——Fail loud 要求跳过的数量出现在输出里，
   * 所以返回的 report 必须被调用方报给用户，不能只埋进日志。
   */
  static fromSerialized(raw: unknown[]): { conversation: Conversation; dropped: number } {
    const messages: Message[] = [];
    let dropped = 0;
    for (const item of raw) {
      const revived = reviveMessage(item);
      if (revived === undefined) {
        dropped += 1;
        continue;
      }
      messages.push(revived);
    }
    return { conversation: Conversation.fromMessages(messages), dropped };
  }

  get turn(): number {
    return this.currentTurn;
  }

  beginTurn(): number {
    this.currentTurn += 1;
    this.turnRunning = true;
    return this.currentTurn;
  }

  endTurn(): void {
    this.turnRunning = false;
  }

  isTurnRunning(): boolean {
    return this.turnRunning;
  }

  all(): readonly Message[] {
    return this.messages;
  }

  append(message: Message): void {
    this.messages.push(message);
  }

  /**
   * 第 2.2 项：造一条**带来源标签**的注入消息。
   *
   * 🔴 **只造，不塞。** 塞进对话是调用方的事（主循环走 `AgentLoop.inject`）。
   *
   * ## 为什么改成这样（2026-07-28 修的一个真 bug）
   *
   * 它原来叫 `inject()`，而且**自己 push 进 `messages`**。但主循环里的写法一直是
   * `this.record(this.conversation.inject(...))`，而 `record()` 又会 `append()` 一次——
   * **于是每一条运行时注入都进对话两遍、发给模型两遍**（插话、记忆召回、
   * 计划提醒、催办、钩子上下文、后台动静……基本全中）。
   *
   * 当时 913 个测试一条都没逮到，因为**没有任何测试在数注入的条数**，
   * 都是 `.find()` / `.some()` 取第一条——重复一份照样通过。
   *
   * 改名是有意的：叫 `inject` 就会让人以为"调了它就塞进去了"，
   * 那正是当初两句连用的由来。叫 `createInjection` 就不会有人这么想。
   */
  createInjection(source: InjectionSource, text: string): Message {
    return createMessage.injection(this.currentTurn, source, text);
  }

  /**
   * 第 2.3 项：回滚按**回合序号一刀截断**。
   * 保留 `turn <= upToTurn` 的消息，其余丢弃。简单可靠——
   * 另一条路是做父子链手术，能处理"回滚点跨过一次压缩"这种复杂形态，
   * 但实现复杂得多、出问题难查，自用场景不值。
   */
  truncateToTurn(upToTurn: number): number {
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => m.turn <= upToTurn);
    this.currentTurn = upToTurn;
    return before - this.messages.length;
  }

  /**
   * 第 10 项的四层保险（前三层在这里，第四层"撤回标记"在第 8 项的撤回路径上）。
   *
   * 🔴 回合正在跑时**拒绝修复**——边跑边改会造成更难查的问题。
   */
  repair(): RepairReport {
    if (this.turnRunning) {
      throw new TideError(ErrorKind.Internal, "回合正在跑，此时不许修复对话数据", {
        guidance: "等这一回合结束再修。",
      });
    }

    const report: RepairReport = {
      orphanToolCallsFilled: 0,
      emptyContentsFilled: 0,
      unreadableDropped: 0,
    };

    // 保险一：空内容占位。有的服务端会拒收空内容的消息。
    for (const msg of this.messages) {
      if (
        (msg.kind === MessageKind.Assistant ||
          msg.kind === MessageKind.User ||
          msg.kind === MessageKind.Injection ||
          msg.kind === MessageKind.ToolResult) &&
        msg.text.trim() === ""
      ) {
        msg.text = EMPTY_CONTENT_PLACEHOLDER;
        report.emptyContentsFilled += 1;
      }
    }

    // 保险二：孤儿工具调用兜底合成。
    // 有 ToolCall 没有配对的 ToolResult，服务端会直接报错拒收整个请求。
    const resultIds = new Set(
      this.messages.filter((m) => m.kind === MessageKind.ToolResult).map((m) => m.callId),
    );
    const orphans = this.messages.filter(
      (m): m is ToolCallMessage => m.kind === MessageKind.ToolCall && !resultIds.has(m.callId),
    );
    for (const orphan of orphans) {
      const synthesized = createMessage.toolResult(
        orphan.turn,
        orphan.callId,
        orphan.toolName,
        ORPHAN_TOOL_RESULT_TEXT,
        { isError: true },
      );
      // 插在这条调用后面，保持顺序合法。
      const idx = this.messages.indexOf(orphan);
      this.messages.splice(idx + 1, 0, synthesized);
      report.orphanToolCallsFilled += 1;
    }

    if (report.orphanToolCallsFilled > 0 || report.emptyContentsFilled > 0) {
      log.warn("conversation.repaired", { ...report });
    }
    return report;
  }

  /**
   * 🔴 **第 10 项遗留标记要还的债：发请求前的最终校验兜底。**
   *
   * 第 10 项选了"修复散在异常路径"，代价是无法断言"写完之后数据一定干净"。
   * 这道闸就是那个对冲——**发出去的对话永远是合法形状**。
   *
   * 它和 `repair()` 的分工：repair 尽力修；这里只**判定并拒发**。
   * 判定不通过就抛错，绝不"修一下再发"——那会把问题掩盖回异常路径里。
   *
   * @throws TideError 形状不合法时
   */
  validateForRequest(): void {
    const problems: string[] = [];

    const calls = new Map<string, ToolCallMessage>();
    const results = new Set<string>();
    for (const msg of this.messages) {
      if (msg.kind === MessageKind.ToolCall) {
        if (calls.has(msg.callId)) problems.push(`工具调用 ID 重复：${msg.callId}`);
        calls.set(msg.callId, msg);
      } else if (msg.kind === MessageKind.ToolResult) {
        if (results.has(msg.callId)) problems.push(`工具结果 ID 重复：${msg.callId}`);
        results.add(msg.callId);
      }
    }

    for (const [callId, call] of calls) {
      if (!results.has(callId)) {
        problems.push(`工具调用「${call.toolName}」(${callId}) 没有配对的结果`);
      }
    }
    for (const resultId of results) {
      if (!calls.has(resultId)) {
        problems.push(`工具结果 ${resultId} 没有对应的调用`);
      }
    }

    /**
     * 🔴 **只查配对不够，顺序也要查**（P1-b）。
     *
     * 线上格式（OpenAI 兼容）要求：带 `tool_calls` 的 assistant 消息之后
     * **必须紧跟**那几个 `tool` 角色的结果，中间不许插别的角色。
     * 插了就是 400，而错误信息通常语焉不详——正是这道闸该替我们说清楚的那类事。
     *
     * 曾经这里只数配对，于是"钩子把上下文注入到 ToolCall 和 ToolResult 中间"
     * 这种畸形**一路畅通到服务端**才炸。
     */
    let awaiting = 0; // 还欠几条工具结果
    for (const msg of this.messages) {
      if (msg.kind === MessageKind.ToolCall) {
        awaiting += 1;
        continue;
      }
      if (msg.kind === MessageKind.ToolResult) {
        if (awaiting > 0) awaiting -= 1;
        continue;
      }
      if (awaiting > 0) {
        problems.push(
          `工具调用和它的结果之间插了一条 ${msg.kind} 消息（${msg.id}）——` +
            `线上格式不允许，服务端会拒收整个请求`,
        );
        // 报一条就够了，接着往下扫只会刷屏。
        awaiting = 0;
      }
    }

    for (const msg of this.messages) {
      if (
        (msg.kind === MessageKind.Assistant ||
          msg.kind === MessageKind.User ||
          msg.kind === MessageKind.Injection ||
          msg.kind === MessageKind.ToolResult ||
          msg.kind === MessageKind.System) &&
        msg.text === ""
      ) {
        problems.push(`${msg.kind} 消息 ${msg.id} 的内容是空的`);
      }
      // 工具调用的参数必须是合法 JSON——拼坏了发出去会被服务端拒收，
      // 而且那个错误信息通常语焉不详，不如在这里说清楚。
      if (msg.kind === MessageKind.ToolCall) {
        try {
          JSON.parse(msg.argumentsJson);
        } catch {
          problems.push(`工具调用「${msg.toolName}」的参数不是合法 JSON`);
        }
      }
    }

    if (problems.length > 0) {
      throw new TideError(ErrorKind.Internal, `对话形状不合法，拒绝发出：${problems.join("；")}`, {
        context: { problems, messageCount: this.messages.length },
        guidance: "这是 Tide 自己的 bug，不是模型的问题。",
      });
    }
  }

  /**
   * 整体换掉消息数组。压缩（第 12/13/14 项）之后用。
   *
   * ⚠️ 这是个破坏性操作，只该由压缩路径调用。
   * 回合正在跑时**允许**调用——压缩本来就发生在回合中途（第 3.3 项的两次检查）；
   * 这与 `repair()` 那道"回合在跑时拒绝"的守卫不同，后者防的是并发修数据，
   * 而压缩是回合自己发起的、串行的。
   */
  replaceAll(messages: readonly Message[]): void {
    this.messages = [...messages];
  }

  /*
   * ⚠️ 这里原来有个 `serialize()`，注释挂着第 46 项。
   * 2026-08-01 查实**生产零调用点、测试也零**，2026-08-02 拍板删掉。
   * 存档实际走 `session-store.ts` 的逐条追加，从不整份序列化；
   * 而且它和 `all()` 返回的是同一个东西（Middle Man）。
   */
}

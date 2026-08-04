/**
 * 模型层的顶层调用 —— 把第 7.x / 8 / 9 / 115 项串起来
 *
 * 这是 agent 循环唯一该调的入口。它负责：
 *   - 第 8 项：吐了半截才失败 → **一律撤回**（发 Rollback 事件），整个请求重发
 *   - 第 9 项：可恢复的三类错**先暂扣**，流结束后按恢复梯队试，都不行才放出；
 *             **每恢复一次留一行痕迹**
 *   - 第 7.1 项：所有重试都走 `RetryBudget` 那道统一的硬预算
 *   - 第 7.2 项：连续过载就换备用模型，撤回半截重发
 *   - 第 7.3 项：服从服务端的重试指令；上下文超限绝不重试
 */

import { setTimeout as delay } from "node:timers/promises";
import { ErrorKind, TideError, toTideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { MessageKind, createMessage, type ImageRef, type Message } from "../core/message.ts";
import { TurnState, type UiPort } from "../core/port.ts";
import {
  FallbackTracker,
  RetryBudget,
  serverRetryHintSeconds,
  tryRecover,
  type RecoverableKind,
  type RecoveryLadder,
} from "./retry.ts";
import {
  StreamEventKind,
  type ModelProvider,
  type ModelRequest,
  type StreamEvent,
  type ToolSchema,
} from "./provider.ts";

/**
 * 第 8 项：撤回时要**剥掉思维链签名**。
 *
 * 理由（第 7.2 项点名的坑）：签名是模型产出时绑在那一段思维链上的，
 * 换了模型、或者请求重组之后它可能不再有效，原样带上去会被服务端拒收。
 *
 * ⚠️ 这与第 16 项铁律①（思维链原样存回原样传回）**不冲突**：
 * 铁律①管的是正常路径上的字节稳定；这里是**已经失败要重发**的异常路径，
 * 前缀反正已经断了，保签名没有意义、反而会让重发也失败。
 */
export function stripThinkingSignatures(messages: readonly Message[]): Message[] {
  return messages.map((msg) => {
    if (msg.kind !== MessageKind.Thinking || msg.signature === undefined) return msg;
    const { signature: _dropped, ...rest } = msg;
    return rest;
  });
}

/**
 * 第 9 项：留痕那行话给用户看，**别把内部代号糊到脸上**。
 * 项目主人 没有计算机基础，`prompt_too_long` 这种字符串等于没说。
 */
const RECOVERY_LABELS: Record<RecoverableKind, string> = {
  prompt_too_long: "上下文太长，压缩了一次再重发",
  media_too_large: "图片太大，去掉图片再重发",
  output_limit_reached: "输出超限，调整之后重发",
};

export interface CallModelOptions {
  provider: ModelProvider;
  /** 第 7.2 项：连续过载时换到它。没配就不换。 */
  fallbackProvider?: ModelProvider;
  request: ModelRequest;
  signal: AbortSignal;
  /** 🔴 第 7.1 项那道统一的硬预算。必须传，不许各处自己数。 */
  budget: RetryBudget;
  /**
   * 第 9 项的恢复梯队。动作由 agent 循环提供（压缩、驱图都要动对话）。
   *
   * 🔴 **`rebuildRequest` 和动作绑在同一个对象里，不许分开传。**
   *
   * 恢复动作改的是**对话**，而这里手里攥的是恢复之前建好的那一份 `request`。
   * 不重建的话，"恢复成功"之后重发的还是原样那份——
   * **恢复等于没发生，而界面上已经说了「自动恢复了一次」**，
   * 正是坑 20 那条「界面主动给假的肯定答复，比静默忽略更坏」。
   *
   * 写成一个对象是为了让这种错**在类型上就写不出来**。
   */
  recovery?: {
    actions: RecoveryLadder;
    rebuildRequest: () => ModelRequest;
  };
  ui: Pick<UiPort, "emit">;
  /**
   * 第 116 项：缓存破坏归因哨兵。不传就不检测。
   *
   * 放在这一层是因为**这里是唯一同时看得到"发出去的请求"和"回来的用量"的地方**——
   * 放上层拿不到最终真正发出的那份请求（重试、换备用模型、恢复梯队都会改它）。
   */
  cacheGuard?: CacheBreakDetector;
  /** 检测到缓存破坏时报出来。第 116 项要求写本地日志，这个口子额外让用户看见。 */
  onCacheBreak?: (report: string) => void;
}

/** 第 116 项那个哨兵要的两件事。只要这两个方法，不认整个类（好打桩）。 */
export interface CacheBreakDetector {
  record(request: { messages: readonly Message[]; tools: readonly ToolSchema[] }): void;
  observe(usage: { inputTokens: number; cacheReadTokens: number }): string | undefined;
}

/**
 * 调一次模型，流式产出事件。内部会重试、会撤回、会换备用模型。
 *
 * 调用方要处理的只有一件事：**收到 Rollback 就把本轮攒的内容全丢掉**。
 */
export async function* callModel(options: CallModelOptions): AsyncIterable<StreamEvent> {
  const { budget, signal, ui } = options;
  const fallbackTracker = new FallbackTracker();
  let provider = options.provider;
  let request = options.request;
  let attempt = 0;
  /** 这一轮有没有已经吐出去的内容——决定失败时要不要发 Rollback（第 8 项）。 */
  let emittedAnything = false;

  while (true) {
    if (signal.aborted) {
      throw new TideError(ErrorKind.ExecutionFailed, "已取消", { retryable: false });
    }

    emittedAnything = false;
    let failure: TideError | undefined;

    // 第 116 项：**发出去之前**记下这一份请求的前缀指纹。
    // 记的必须是"最终真正发出的那一份"——重试、换备用模型、恢复梯队都会改 request。
    options.cacheGuard?.record(request);

    try {
      for await (const event of provider.stream(request, signal)) {
        if (
          event.kind === StreamEventKind.TextDelta ||
          event.kind === StreamEventKind.ThinkingDelta ||
          event.kind === StreamEventKind.ToolCall
        ) {
          emittedAnything = true;
        }
        // 第 116 项：用量一回来就判一次缓存命中率。
        if (event.kind === StreamEventKind.Usage && options.cacheGuard !== undefined) {
          const report = options.cacheGuard.observe({
            inputTokens: event.usage.inputTokens,
            cacheReadTokens: event.usage.cacheReadTokens,
          });
          if (report !== undefined) options.onCacheBreak?.(report);
        }
        yield event;
      }
      // 跑完了。
      fallbackTracker.record(undefined);
      return;
    } catch (err) {
      failure = toTideError(err);
    }

    // 取消不是失败，别拿它去消耗重试预算。
    if (signal.aborted) {
      throw failure;
    }

    // 第 8 项：吐了半截才失败 → 一律撤回，界面也清掉。
    if (emittedAnything) {
      const reason = failure.message;
      ui.emit({ kind: "turn_state", state: TurnState.RolledBack, detail: reason });
      yield { kind: StreamEventKind.Rollback, reason };
      log.warn("model.rolled_back", { alias: provider.alias, reason });
      // 重发前剥签名（第 8 项 + 第 7.2 项那个坑）。
      request = { ...request, messages: stripThinkingSignatures(request.messages) };
    }

    // 第 9 项：可恢复的三类先暂扣，试着自己修。
    if (options.recovery) {
      const recovered = await tryRecover(failure, options.recovery.actions, (kind) => {
        // 🔴 第 9 项：每恢复一次都要在界面留一行痕迹，否则观感上等于被吞了。
        ui.emit({
          kind: "turn_state",
          state: TurnState.Retrying,
          detail: `自动恢复了一次：${RECOVERY_LABELS[kind]}`,
        });
      });
      if (recovered) {
        // 🔴 必须重建：恢复动作动的是对话，手里这份 request 还是恢复之前的快照。
        request = options.recovery.rebuildRequest();
        attempt = 0; // 恢复动作改变了请求内容，不该继续算作同一次调用的重试。
        continue;
      }
    }

    // 第 7.3 项：确定性错误绝不重试。
    if (!failure.retryable) {
      throw failure;
    }

    // 第 7.2 项：连续过载就换备用模型。
    if (fallbackTracker.record(failure) && options.fallbackProvider) {
      const from = provider.alias;
      provider = options.fallbackProvider;
      attempt = 0;
      ui.emit({
        kind: "turn_state",
        state: TurnState.Retrying,
        detail: `${from} 连续过载，换到备用模型 ${provider.alias}`,
      });
      log.warn("model.switched_to_fallback", { from, to: provider.alias });
      continue;
    }

    // 🔴 第 7.1 项那道统一的硬预算：要不到额度就停，把现状摆给用户。
    // 第 165 项②要靠这个判据：`Upstream` 且可重试 = 服务侧过载／限流。
    // （和 `retry.ts` 里 `FallbackTracker` 用的是同一个判据，保持一致。）
    const isOverload = failure.kind === ErrorKind.Upstream && failure.retryable;
    const verdict = budget.request(attempt, isOverload);
    if (!verdict.granted) {
      log.error("model.retry_budget_exhausted", failure, {
        scope: verdict.scope,
        used: budget.used,
      });
      /**
       * 🔴 **最后那次错误的原话必须写进 `message` 里**（2026-08-04 测试逮到的）。
       *
       * 原来只说「重试预算用尽，停下了：这次调用已经重试 3 次（上限 3）」，
       * 而**为什么在重试**一个字都没有——用户不知道是限流、是模型名写错、还是网断了，
       * 而这三件事的下一步完全不同。正是方法论⑩ 那句「**分类不能替代原因**」。
       *
       * ⚠️ 不能靠 `cause` 补：第 130 项定死了 **cause 链只进日志**，
       * 而 `context` 同样只进日志。**`message` 是唯一同时到得了人和模型眼前的那一层**，
       * 所以原话只能写在这儿。
       *
       * ⚠️ `guidance` 原来写的是「上一次的错误**见下面**」——**下面什么都没有**，
       * 那是一句假话（坑 20：界面主动给假的肯定答复）。原话进了 message 之后，
       * 这句也就没有必要了。
       */
      throw new TideError(
        ErrorKind.Upstream,
        `重试预算用尽，停下了：${verdict.reason}。最后一次的错误是：${failure.message}`,
        {
          cause: failure,
          retryable: false,
          guidance: "可以直接再发一次让它重来。",
          context: { originalMessage: failure.message, scope: verdict.scope },
        },
      );
    }

    attempt = verdict.attempt;
    const waitMs = budget.backoffMs(attempt, serverRetryHintSeconds(failure));
    ui.emit({
      kind: "turn_state",
      state: TurnState.Retrying,
      detail: `第 ${attempt} 次重试（等 ${Math.round(waitMs / 1000)} 秒）：${failure.message}`,
    });
    log.warn("model.retrying", {
      alias: provider.alias,
      attempt,
      waitMs,
      reason: failure.message,
    });
    /**
     * 🔴 **退避期间按 Esc 要报成"已取消"，不是"出错了"**（第 222 项）。
     *
     * `delay(..., { signal })` 在 signal 触发时抛的是 `AbortError`，
     * 而这一句在 `while(true)` 里**没有任何 try 包着**：它会一路冒到
     * `streamOnce` 的 `for await` 外面——而那里的 `if (signal.aborted)` 检查
     * 排在循环**之后**，永远走不到——最后落进 `runTurn` 的 catch，
     * 于是回合被记成 `Failed`，还多派一次 `StopFailure` 钩子。
     *
     * 用户明明是自己按的 Esc，界面却说"出错了"。翻译成 `callModel` 自己那句
     * 「已取消」（和 `:119` 开头那道检查同一个说法），两条路的说法就一致了。
     */
    try {
      await delay(waitMs, undefined, { signal });
    } catch (err) {
      if (signal.aborted) {
        throw new TideError(ErrorKind.ExecutionFailed, "已取消", { retryable: false });
      }
      throw err;
    }
  }
}

/**
 * 一次性问答：给一段系统提示和一句话，把模型吐的字收成一个字符串。
 *
 * 用在**旁路调用**上——记忆召回的选择器（第 140 项）、以后的钩子判卷之类。
 * 这些调用的共同点是：不进主循环、不给工具、不流式显示、失败了也不该影响主回合。
 *
 * 🔴 和 `callModel` 的区别不只是"包了一层"：这里**不接重试预算、不接界面**，
 * 因为旁路调用失败就该安静地放弃，而不是去挤主回合的重试额度。
 */
export async function callModelOnce(options: {
  provider: ModelProvider;
  system: string;
  user: string;
  signal: AbortSignal;
  /**
   * 第 83 项：给能看图的模型带上图片（解说员那条路）。
   * 图片在消息里只存路径，读盘发生在 provider 里（`openai-provider.ts` 那段）。
   */
  images?: ImageRef[];
  /**
   * 🔴 **多久还没说完就当它挂了**（毫秒）。不传 = 不设上限（旧行为）。
   *
   * 2026-08-04 第四轮审出来的：钩子那四类执行器里，command / http / agent
   * 三类都过 `resolveHookTimeoutMs`，**只有模型判卷这一类完全不接超时**——
   * 小模型挂住就等于这次工具调用无限期挂住，而钩子文件头声明的
   * 「超时 → 放行 + 进 problems」在那条路上**永远不会发生**。
   *
   * ⚠️ 这里**同时做两件事**：给下游发 abort（provider 守规矩就会自己停），
   * 外加一个 race 兜底（provider 不守规矩也不至于把调用方一起吊死）。
   * 只做前者的话，"超时"这个承诺就得指望每个 provider 都实现得对。
   */
  timeoutMs?: number;
}): Promise<string> {
  const messages = [
    createMessage.system(0, options.system),
    createMessage.user(0, options.user, options.images === undefined ? {} : { images: options.images }),
  ];

  const consume = async (signal: AbortSignal): Promise<string> => {
    let text = "";
    for await (const event of options.provider.stream({ messages, tools: [] }, signal)) {
      if (event.kind === StreamEventKind.TextDelta) text += event.text;
    }
    return text.trim();
  };

  if (options.timeoutMs === undefined) return await consume(options.signal);

  const timeoutMs = options.timeoutMs;
  const controller = new AbortController();
  const forward = (): void => controller.abort();
  if (options.signal.aborted) controller.abort();
  else options.signal.addEventListener("abort", forward, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      consume(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(
            new TideError(ErrorKind.Timeout, `模型 ${timeoutMs}ms 还没说完，当它挂了`, {
              retryable: false,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    // 超时那一档统一成 Timeout，调用方才分得清"挂了"和"报错了"。
    if (timedOut && !(err instanceof TideError && err.kind === ErrorKind.Timeout)) {
      throw new TideError(ErrorKind.Timeout, `模型 ${timeoutMs}ms 还没说完，当它挂了`, {
        cause: err,
        retryable: false,
      });
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal.removeEventListener("abort", forward);
  }
}

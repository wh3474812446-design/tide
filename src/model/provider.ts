/**
 * 模型接口的契约 —— 第 0.3 项 + 第 2.1 项 + 第 4 项
 *
 * 第 0.3 项：走 **OpenAI 兼容协议**，一套接口通吃多家（向导预置 DeepSeek，别家走「别的」自己填，第 213 项），
 * 换模型只改配置。
 *
 * 第 2.1 项：内部有自己一套消息格式，**发给模型前才转成线上格式**。
 * 这一层就是那道转换的边界——上面（agent 循环）只认内部消息，
 * 下面（provider 实现）负责翻译。
 *
 * 第 4 项：**等模型这一轮流结束，再批量执行工具**，不边流边跑。
 * 所以流里的 `tool_call` 事件是**攒完整了才吐**的，调用方拿到就是完整参数。
 */

import type { Message } from "../core/message.ts";
import type { UsageReport } from "../core/port.ts";
import type { ResolvedModel } from "../config/settings.ts";

/** 工具的说明书，转成线上格式时用。 */
export interface ToolSchema {
  /** 暴露给模型的名字（第 131 项：与内部标识符解耦）。 */
  name: string;
  description: string;
  /** JSON Schema。 */
  parameters: Record<string, unknown>;
}

export interface ModelRequest {
  /** 内部格式的消息。转换成线上格式是 provider 的事。 */
  messages: readonly Message[];
  tools: readonly ToolSchema[];
  /** 单次最大输出 token。 */
  maxOutputTokens?: number;
  temperature?: number;
  /**
   * 第 124 项：结构化输出——调用方给一份 JSON Schema，输出按它强制成型。
   * 只在程序化调用时用。
   */
  responseSchema?: Record<string, unknown>;
}

export const StreamEventKind = {
  TextDelta: "text_delta",
  ThinkingDelta: "thinking_delta",
  /** 第 4 项：攒完整了才吐，不是分片。 */
  ToolCall: "tool_call",
  Usage: "usage",
  /**
   * 第 8 项：这一轮吐到一半失败了，**已经吐出去的全部作废**。
   * 收到它的一方（agent 循环、界面）必须把本轮攒下的内容整个丢掉，
   * 后面会重发。
   */
  Rollback: "rollback",
  Done: "done",
} as const;

export type StreamEventKind = (typeof StreamEventKind)[keyof typeof StreamEventKind];

/** 服务端说这一轮为什么停了。 */
export const FinishReason = {
  Stop: "stop",
  ToolCalls: "tool_calls",
  /** 撞到输出上限——第 9 项的恢复梯队要认这个。 */
  Length: "length",
  ContentFilter: "content_filter",
  Unknown: "unknown",
} as const;

export type FinishReason = (typeof FinishReason)[keyof typeof FinishReason];

export type StreamEvent =
  | { kind: typeof StreamEventKind.TextDelta; text: string }
  | { kind: typeof StreamEventKind.ThinkingDelta; text: string; signature?: string }
  | {
      kind: typeof StreamEventKind.ToolCall;
      callId: string;
      toolName: string;
      argumentsJson: string;
    }
  | { kind: typeof StreamEventKind.Usage; usage: UsageReport }
  | { kind: typeof StreamEventKind.Rollback; reason: string }
  | { kind: typeof StreamEventKind.Done; finishReason: FinishReason };

export interface ModelProvider {
  /** 配置里的别名，用于记账（第 115 项：按模型分账）。 */
  readonly alias: string;
  /**
   * 🔴 第 229 项：这里拿到的是**解析之后**的形态（`ResolvedModel`），
   * `baseUrl` 一定有、`vision` 一定是布尔、还知道密钥归哪个账号。
   * 两种写法（走账号 / 老的扁平写法）在 `resolveModel` 里就收口了，
   * **provider 这一层不再需要判"有没有 provider 字段"**。
   */
  readonly config: ResolvedModel;
  /**
   * 发一次请求，流式返回。
   *
   * 🔴 实现方**不做重试**——重试策略在 `retry.ts` 里统一管（第 7.1 项那笔债）。
   * 这里只管把一次请求跑完或者抛出可分类的错误。
   */
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
}

/**
 * 网页端用的会话视图转换。
 *
 * 会话存档是 Tide 的权威源；浏览器只拿一份适合渲染的派生形态。
 * 这里不改存档、不造第二份状态，刷新页面仍然从同一个 JSONL 还原。
 */

import { MessageKind, type Message } from "../core/message.ts";
import type { SessionSummary } from "../core/session-store.ts";

export interface WebMessage {
  id: string;
  role: "user" | "assistant" | "thinking" | "tool";
  text?: string;
  ts?: string;
  turn?: number;
  /** role=tool 时：与 ToolCall / ToolResult 配对的 id。 */
  callId?: string;
  toolName?: string;
  /** role=tool 时：原始 JSON 参数串，前端只读解析。 */
  argumentsJson?: string;
  /** role=tool 时：工具结果的正文。没有这个字段表示还在运行（或回合被截断）。 */
  resultText?: string;
  isError?: boolean;
}

export interface WebSessionSummary extends SessionSummary {
  title: string;
  createdAt: string;
  messageCount: number;
}

function firstUserText(messages: readonly Message[]): string | undefined {
  for (const message of messages) {
    if (message.kind !== MessageKind.User) continue;
    const text = (message.rawText ?? message.text).replace(/\s+/g, " ").trim();
    if (text !== "") return text;
  }
  return undefined;
}

/**
 * 侧栏标题取第一条用户消息。截断按 Unicode 码点而不是 UTF-16 单元，
 * 中文和 emoji 都不会被劈成半个字符。
 */
export function sessionTitle(messages: readonly Message[], limit = 42): string {
  const text = firstUserText(messages);
  if (text === undefined) return "新对话";
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}…`;
}

/**
 * 把核心的消息（system / injection / tool call 等）压成网页聊天气泡需要的形状。
 *
 * - system 与 injection 是内部上下文，不丢进页面的对话列表。
 * - 工具的调用与结果按 callId 合并成一张工具卡片，保持它们在时间线上的位置。
 * - user 消息优先显示用户当时敲的 rawText（@ 引用和粘贴展开前的那一份）。
 */
export function toWebMessages(messages: readonly Message[]): WebMessage[] {
  const out: WebMessage[] = [];
  const toolAt = new Map<string, number>();
  for (const message of messages) {
    switch (message.kind) {
      case MessageKind.User:
        out.push({
          id: message.id,
          role: "user",
          text: message.rawText ?? message.text,
          ts: message.ts,
          turn: message.turn,
        });
        break;
      case MessageKind.Assistant:
        out.push({
          id: message.id,
          role: "assistant",
          text: message.text,
          ts: message.ts,
          turn: message.turn,
        });
        break;
      case MessageKind.Thinking:
        out.push({
          id: message.id,
          role: "thinking",
          text: message.text,
          ts: message.ts,
          turn: message.turn,
        });
        break;
      case MessageKind.ToolCall: {
        const index = out.length;
        out.push({
          id: message.id,
          role: "tool",
          callId: message.callId,
          toolName: message.toolName,
          argumentsJson: message.argumentsJson,
          ts: message.ts,
          turn: message.turn,
        });
        toolAt.set(message.callId, index);
        break;
      }
      case MessageKind.ToolResult: {
        const index = toolAt.get(message.callId);
        if (index !== undefined) {
          const target = out[index];
          if (target !== undefined) {
            target.resultText = message.text;
            target.isError = message.isError;
            if (target.toolName === undefined) target.toolName = message.toolName;
          }
        } else {
          // 结果比调用先出现的畸形存档：仍然展示，不把它静默吞掉。
          out.push({
            id: message.id,
            role: "tool",
            callId: message.callId,
            toolName: message.toolName,
            resultText: message.text,
            isError: message.isError,
            ts: message.ts,
            turn: message.turn,
          });
        }
        break;
      }
      case MessageKind.System:
      case MessageKind.Injection:
        break;
    }
  }
  return out;
}

export function summaryFromMessages(
  summary: SessionSummary,
  messages: readonly Message[],
  createdAt: string,
): WebSessionSummary {
  return {
    ...summary,
    title: sessionTitle(messages),
    createdAt,
    messageCount: messages.filter(
      (message) => message.kind === MessageKind.User || message.kind === MessageKind.Assistant,
    ).length,
  };
}

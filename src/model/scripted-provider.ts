/**
 * 脚本化 provider —— 第 125 项测试策略的基础设施
 *
 * 第 125 项定了「**录制真实模型交互做回放测试**」，走的是 VCR 思路。
 * 理由：**没有它，任何改动都得真花钱调一次模型才能验证**。
 *
 * 这个 provider 按预设脚本产出事件，不联网、不花钱。两个用途：
 *   1. 现在：给模型层、agent 循环写单测；
 *   2. 以后：把真实交互录成脚本回放——录制器在阶段 13 接，形状就是这里的 `Script`。
 */

import { TideError } from "../errors.ts";
import { reviveError, type SerializedError } from "./recording-provider.ts";
import type { ResolvedModel } from "../config/settings.ts";
import type { ModelProvider, ModelRequest, StreamEvent } from "./provider.ts";

/** 一次调用的脚本：要么吐出一串事件，要么抛一个错。 */
export type Script =
  | { events: StreamEvent[] }
  | { throwAfter: number; error: TideError | SerializedError; events?: StreamEvent[] };

export interface ScriptedProviderOptions {
  alias?: string;
  config?: Partial<ResolvedModel>;
  /** 按调用次序取用；用完之后重复最后一条。 */
  scripts: Script[];
}

/**
 * 🔴 测试里手搓 provider 时用这一份，**别各写各的**。
 *
 * `ResolvedModel`（第 229 项）比原来的 `ModelConfig` 多几个必填字段，
 * 每个测试自己拼一份的话，加字段时要改十几处、漏一处就编译不过——
 * 更糟的是有人为了省事把它拼成 `as never`，那就把类型闸整个绕过去了。
 */
export function testModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return { ...DEFAULT_CONFIG, ...overrides };
}

const DEFAULT_CONFIG: ResolvedModel = {
  alias: "scripted",
  model: "scripted",
  baseUrl: "http://scripted.invalid/v1",
  contextWindow: 128_000,
  vision: false,
  keyOwner: "scripted",
  raw: { model: "scripted", baseUrl: "http://scripted.invalid/v1", contextWindow: 128_000 },
};

export class ScriptedProvider implements ModelProvider {
  readonly alias: string;
  readonly config: ResolvedModel;
  private readonly scripts: Script[];
  /** 记录每次调用收到的请求，供断言用。 */
  readonly calls: ModelRequest[] = [];
  private callIndex = 0;

  constructor(options: ScriptedProviderOptions) {
    this.alias = options.alias ?? "scripted";
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    this.scripts = options.scripts;
  }

  get callCount(): number {
    return this.callIndex;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    this.calls.push(request);
    const script = this.scripts[Math.min(this.callIndex, this.scripts.length - 1)];
    this.callIndex += 1;
    if (!script) throw new Error("脚本用完了");

    if ("throwAfter" in script) {
      const events = script.events ?? [];
      for (let i = 0; i < script.throwAfter && i < events.length; i += 1) {
        if (signal.aborted) return;
        yield events[i]!;
      }
      /**
       * 🔴 从磁带读回来的错误是**普通对象**（JSON 不认识 Error）。
       * 直接 throw 它的话，`toTideError` 认不出来 → `"[object Object]"` +
       * `retryable: false`，录下来的 429 就回放成不可重试的 Internal，
       * 重试／退避／换备用模型一条都走不到——而那正是录错误路径的全部意义。
       */
      throw reviveError(script.error);
    }

    for (const event of script.events) {
      if (signal.aborted) return;
      yield event;
    }
  }
}

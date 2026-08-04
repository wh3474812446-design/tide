/**
 * 录制 provider —— 第 125 项②（录制真实模型交互做回放测试）
 *
 * ## 这一条为什么重要
 *
 * 第 125 项原文：**没有它，任何改动都得真花钱调一次模型才能验证。**
 * 走的是 VCR 思路——把真实交互录一次，之后无限次重放。
 *
 * ## 怎么用
 *
 * 1. 录：把真 provider 包一层，跑一次真实会话，事件流落成 JSON。
 *    ```
 *    TIDE_RECORD=<文件路径> tide     （装配点读这个环境变量决定要不要包）
 *    ```
 * 2. 放：测试里用 `loadCassette()` 读回来喂给 `ScriptedProvider`。
 *
 * 录出来的形状**就是 `ScriptedProvider` 认的 `Script[]`**——两边共用一个格式，
 * 不做转换层。转换层是这类基础设施最容易腐烂的地方（录的和放的慢慢对不上）。
 *
 * ## 🔴 录的时候要脱敏
 *
 * 真实交互里带着用户的代码、文件路径、可能还有密钥片段。
 * 磁带是要进 git 的（不然回放测试在别人机器上跑不起来），所以**录之前必须过一遍脱敏**。
 * 这里只做最基本的一层：把常见的密钥形状替换掉。
 * ⚠️ **它不是完备的**——把磁带提交进仓库之前请自己看一眼。这句话也印在磁带头部。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ErrorKind, TideError, toTideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import type { ResolvedModel } from "../config/settings.ts";
import type { ModelProvider, ModelRequest, StreamEvent } from "./provider.ts";
import type { Script } from "./scripted-provider.ts";

/** 磁带文件的形状。带一个版本号——格式变了要能认出旧磁带。 */
/**
 * 磁带里那条错误的落盘形状。
 *
 * 🔴 **不能直接把 `Error` 交给 `JSON.stringify`**（2026-07-31 审出来的）。
 *
 * `message` 和 `stack` 在 `Error` 上是**不可枚举**的，`JSON.stringify` 一个
 * `TideError` 出来只剩 `{"name":"TideError","kind":"upstream","retryable":true}`——
 * 话没了。回放时 `throw` 的是这么个普通对象，`toTideError` 既不认 `TideError`
 * 也不认 `Error`，于是归成 `new TideError(Internal, String(err))`＝
 * **`"[object Object]"`，而且 `retryable: false`**。
 *
 * 后果正好打在这个功能的立身之本上：录下来的 429 回放成**不可重试的 Internal**，
 * 于是重试、退避、换备用模型**一条都走不到**——
 * 而文件头写着「错误路径才是最值得回放的：撤回、重试、换备用模型这些逻辑
 * 只有在出错时才走到」。录了个寂寞。
 */
export interface SerializedError {
  message: string;
  kind: ErrorKind;
  retryable: boolean;
  guidance?: string;
}

/**
 * 把抛出物压成能过 JSON 的形状。先归一成 `TideError`，字段就齐了。
 *
 * 🔴 **`message` 和 `guidance` 必须过脱敏。**
 *
 * 这个洞是**修复本身开出来的**（2026-07-31 牵连复查揪出的）：
 * 修之前 `JSON.stringify(err)` 把 message 整个丢了（`Error` 上它不可枚举），
 * 所以密钥根本没机会落盘；修完 message 真的写进磁带了，脱敏就必须跟上。
 *
 * 而错误的 message 恰恰是**最可能带敏感内容**的地方：
 * `classifyHttpError` 会把服务端原话拼进去（`服务端出错（HTTP 500）：${said}`），
 * 服务端原话里可能回显请求内容。磁带是要进 git 的。
 *
 * ⚠️ 和事件流走同一个 `scrub`——两套脱敏迟早会有一套忘了更新。
 */
export function serializeError(err: unknown): SerializedError {
  const e = toTideError(err);
  return {
    message: scrub(e.message),
    kind: e.kind,
    retryable: e.retryable,
    ...(e.guidance === undefined ? {} : { guidance: scrub(e.guidance) }),
  };
}

/**
 * 回放时把它变回真的 `TideError`。
 *
 * 🔴 `retryable` 必须原样带回来——**它就是重试逻辑的开关**，
 * 丢了它整条错误路径的回放就是假的。
 */
export function reviveError(raw: SerializedError | TideError): TideError {
  if (raw instanceof TideError) return raw;
  return new TideError(raw.kind, raw.message, {
    retryable: raw.retryable,
    ...(raw.guidance === undefined ? {} : { guidance: raw.guidance }),
  });
}

export interface Cassette {
  version: 1;
  /** 录的时候用的是哪个模型。回放时对不上要能看出来。 */
  model: string;
  /** 一句给人看的说明，印在文件里。 */
  note: string;
  scripts: Script[];
}

/**
 * 备用模型那一侧录到哪盘 —— 第 252 项。
 *
 * ## 为什么是「另一盘」而不是「同一盘里加个 model 标记」
 *
 * **回放侧早就这么定了**：`TIDE_REPLAY_FALLBACK` 让备用模型走自己那盘，
 * 理由写在 `start.ts` 上——**一盘磁带 = 一个 provider 收到的那串流**。
 * 而 `Script` 是按调用次序发牌的，两个 provider 的流交织进一盘，
 * 「第 3 条该谁收」就变成了要靠 model 字段去猜的事。
 *
 * 录制侧照同一个形状补齐，两侧对称；这不是新开一种格式，
 * 是把**已经拍过的那一半**补完。
 *
 * ## 🔴 为什么没给环境变量也要自动派生一个
 *
 * 录制侧原来**完全不包备用模型**（裸 `buildProvider`），所以一旦录制途中
 * 触发换备用模型，那一侧的交互**静默丢掉**——磁带看起来录完了，
 * 其实缺了最值得回放的那一段。
 *
 * 「没给就不录」会把这个静默丢失原样保留下来，所以默认**自动派生**：
 * 录了就一定录全。派生出来的路径会印在开场提示里（不许静默多写一个文件）。
 */
export function fallbackCassettePath(mainCassette: string): string {
  return `${mainCassette.replace(/\.json$/i, "")}.fallback.json`;
}

/**
 * 最基本的脱敏。**不完备**，只挡住最常见的形状。
 *
 * 故意不写得很聪明：脱敏这件事一旦看起来很全，人就不再自己检查了，
 * 而漏掉的那一个恰好是最贵的。所以宁可简单 + 一句显眼的警告。
 */
export function scrub(text: string): string {
  return (
    text
      // `sk-...`、`ghp_...` 这类前缀式密钥。
      .replace(/\b(sk|pk|ghp|gho|ghs|github_pat|xai|hf)[-_][A-Za-z0-9_-]{16,}/g, "«已脱敏:密钥»")
      // Bearer 头。
      .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer «已脱敏»")
      // 看起来像 JWT 的三段式。
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "«已脱敏:JWT»")
  );
}

function scrubEvent(event: StreamEvent): StreamEvent {
  // 只有带文本的那几种需要处理。用 JSON 往返而不是逐字段判：
  // 事件种类以后会加，逐字段判会漏掉新加的那个。
  const json = JSON.stringify(event);
  return JSON.parse(scrub(json)) as StreamEvent;
}

/**
 * 把一个真 provider 包成"边跑边录"。
 *
 * 🔴 **透传要一字不改**：录制器绝不能改动发出去的请求或吐回来的事件，
 * 否则录的是"被录制器影响过的行为"，回放出来的东西验不了真实逻辑。
 */
export class RecordingProvider implements ModelProvider {
  private inner: ModelProvider;
  private readonly file: string;
  private readonly scripts: Script[] = [];

  constructor(inner: ModelProvider, file: string) {
    this.inner = inner;
    this.file = file;
  }

  /**
   * 🔴 **换模型时换掉里面那个，绝不要新造一个录制器。**
   *
   * `flush()` 是 `writeFileSync` **整份覆盖**，写的是这个实例内存里那份 `scripts`。
   * 新造一个的话它从**空列表**开始，第一次落盘就把之前录的**整盘磁带覆盖掉**——
   * 比"换完模型不录了"更坏，是把已经花钱录到的东西删了。
   *
   * 2026-08-01 全量 review 查出 `/model` 之后**静默停录**（装配点给
   * `applyModelSwitch` 的 `buildProvider` 造的是裸 provider，没过录制这一层）。
   * 修法选"换里面"而不是"外面重包"，理由就是上面那条：一个会话一盘磁带，
   * 中途换模型也接着录同一盘。
   *
   * ⚠️ **代价如实记**：磁带头只有**一个** `model` 字段（`flush()` 每次整份覆盖，
   * 写的是当时 `inner.config.model`），而 `Script` 上**没有**逐条的 model。
   * 所以中途换过模型的磁带，整盘会被标成**最后那个**模型，回放时分不出哪几条是前一个模型答的。
   *（这句原来写的是"每条脚本自带 model 字段，回放时分得清"——**查无此字段**，2026-08-02 自审揪出。）
   */
  swapInner(next: ModelProvider): void {
    this.inner = next;
  }

  get alias(): string {
    return this.inner.alias;
  }

  get config(): ResolvedModel {
    return this.inner.config;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    const events: StreamEvent[] = [];
    try {
      for await (const event of this.inner.stream(request, signal)) {
        events.push(scrubEvent(event));
        yield event; // 🔴 原样透传，录的那份是副本
      }
      this.scripts.push({ events });
    } catch (err) {
      /**
       * 出错的那一次也要录——**错误路径才是最值得回放的**：
       * 撤回、重试、换备用模型这些逻辑只有在出错时才走到，
       * 而真花钱去复现一个 429 是最难的。
       */
      this.scripts.push({
        throwAfter: events.length,
        error: serializeError(err),
        events,
      });
      this.flush();
      throw err;
    }
    this.flush();
  }

  /** 每次调用后就落盘。中途崩了也不丢已经录到的部分。 */
  private flush(): void {
    const cassette: Cassette = {
      version: 1,
      model: this.inner.config.model,
      note:
        "这是一份录制的模型交互磁带（第 125 项②）。" +
        "⚠️ 脱敏只做了最基本一层，**提交进 git 之前请自己看一眼有没有敏感内容**。",
      scripts: this.scripts,
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(cassette, null, 2), "utf8");
    } catch (err) {
      // 录制失败不该把正在跑的会话带走，但**必须报**——
      // 静默失败的表现是"跑完了发现磁带是空的"，那时候钱已经花了。
      log.warn("record.write_failed", {
        file: this.file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 录了几次调用。 */
  get recorded(): number {
    return this.scripts.length;
  }
}

/**
 * 读回一份磁带。
 *
 * 🔴 版本对不上要**明确报错**，不试着兼容——
 * 一份格式变了的磁带"勉强能读"的结果是回放出与录制时不同的行为，
 * 那比读不了糟糕得多（测试会通过，但验的不是那件事）。
 */
export function loadCassette(file: string): Cassette {
  const raw = readFileSync(file, "utf8");
  const parsed = JSON.parse(raw) as Partial<Cassette>;
  if (parsed.version !== 1) {
    throw new Error(
      `磁带 ${file} 的版本是 ${String(parsed.version)}，本程序只认版本 1。` +
        `重录一份，别改版本号硬读——那样回放出来的行为和录的时候不一样。`,
    );
  }
  if (!Array.isArray(parsed.scripts)) {
    throw new Error(`磁带 ${file} 里没有 scripts 数组`);
  }
  return parsed as Cassette;
}

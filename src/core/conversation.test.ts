/**
 * 消息模型与对话容器的测试
 * 覆盖：第 2.2 项（来源标签 + 版本兼容）、
 *       第 10 项（四层保险 + 发请求前最终校验）、第 2.3 项（按回合截断）
 *
 * 第 155 项那张优先级表已按第 203 项撤销，对应的 3 条测试一并删掉——
 * 它们只断言表内部自洽（1 < 15 之类），表没有任何消费方，**永远绿却证明不了任何行为**。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { ErrorKind, TideError } from "../errors.ts";
import { Conversation } from "./conversation.ts";
import {
  IMAGE_BEARING_KINDS,
  InjectionSource,
  MessageKind,
  createMessage,
  normalizeInjectionSource,
  reviveMessage,
} from "./message.ts";

describe("第 2.2 项 · 来源标签的版本兼容", () => {
  test("认得出的标签原样保留", () => {
    assert.equal(normalizeInjectionSource("todo_nudge"), InjectionSource.TodoNudge);
  });

  test("🔴 认不出的标签归 unknown，而不是抛错——旧存档必须还能打开", () => {
    assert.equal(normalizeInjectionSource("未来版本才有的标签"), InjectionSource.Unknown);
    assert.equal(normalizeInjectionSource(undefined), InjectionSource.Unknown);
    assert.equal(normalizeInjectionSource(42), InjectionSource.Unknown);
  });

  test("从存档读回带未知标签的注入消息：消息本身要留下，只是标签归 unknown", () => {
    const revived = reviveMessage({
      kind: MessageKind.Injection,
      id: "abc",
      ts: "2026-07-27T00:00:00.000Z",
      turn: 3,
      source: "某个还不存在的类型",
      text: "正文要保住",
    });

    assert.ok(revived, "消息不该被丢掉");
    assert.equal(revived.kind, MessageKind.Injection);
    assert.equal(revived.turn, 3);
    if (revived.kind === MessageKind.Injection) {
      assert.equal(revived.source, InjectionSource.Unknown);
      assert.equal(revived.text, "正文要保住");
    }
  });
});

describe("第 10 项 · 四层保险", () => {
  test("孤儿工具调用会被合成一条结果补上，且标成错误", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.toolCall(1, "call-1", "读文件", '{"path":"a.ts"}'));
    conv.endTurn();

    const report = conv.repair();

    assert.equal(report.orphanToolCallsFilled, 1);
    const results = conv.all().filter((m) => m.kind === MessageKind.ToolResult);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.kind === MessageKind.ToolResult && results[0].isError, true);
    // 合成的结果必须紧跟在调用后面，否则顺序不合法。
    const kinds = conv.all().map((m) => m.kind);
    assert.deepEqual(kinds, [MessageKind.ToolCall, MessageKind.ToolResult]);
  });

  test("空内容会被占位符填上", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.assistant(1, ""));
    conv.endTurn();

    const report = conv.repair();

    assert.equal(report.emptyContentsFilled, 1);
    const msg = conv.all()[0];
    /**
     * 🔴 断言**填进去的是什么**，不是"长度大于零"。
     *
     * 原来写的是 `msg && msg.kind === Assistant && msg.text.length > 0` 挤在一个
     * `assert.ok` 里：① 三个条件并成一条，挂了看不出是哪一个不成立；
     * ② 只验"非空"——填一个空格、填一句乱码都算过，而这段文字是**要发给模型**的。
     */
    assert.equal(msg?.kind, MessageKind.Assistant);
    // ⚠️ 这里**故意写字面量**而不是 import 那个常量：这段文字是要发给模型的，
    // 改了它就该有测试当场提醒。import 常量的话，改了测试还是绿的。
    assert.equal(msg?.text, "(空)", "占位符要用约定的那一个");
  });

  test("🔴 回合正在跑时拒绝修复（那道守卫：不许边跑边改）", () => {
    const conv = new Conversation();
    conv.beginTurn(); // 没有 endTurn，回合还在跑

    assert.throws(
      () => conv.repair(),
      (err: unknown) => err instanceof TideError && err.kind === ErrorKind.Internal,
    );
  });

  /**
   * 🔴 **这一条才是第 10 项真正要防的那件事**（2026-08-01 全量 review 补）。
   *
   * 上面三条测的都是 `repair()` **自己**对不对——而它们全绿的时候，
   * `repair()` 在生产里**一个调用点都没有**：第三层「恢复会话时配对修复」
   * 从来没运行过。这正是这个项目的头号形状：函数在、测试在、没人调。
   *
   * 场景是真的：进程在工具跑到一半时被杀（Ctrl+C 两下、断电、崩溃），
   * `ToolCall` 已经落盘、`ToolResult` 没有。下次 `--resume` 接上——
   *
   * ```
   * validateForRequest() 抛错  →  这一轮发不出去
   * 而它每次请求都要跑        →  会话直到 /clear 为止再也发不出请求
   * ```
   *
   * 所以判据不是"repair 报了几条"，而是**修完之后 `validateForRequest` 放行**。
   * 这两个函数的配合才是第 10 项那句「发出去的对话永远是合法形状」。
   */
  test("🔴 存档里留了半截回合：修完必须能发出请求（不是修完还卡着）", () => {
    // 照恢复路径来：从序列化的记录复原，中途被杀 → 只有 ToolCall 没有 ToolResult。
    const half = [
      createMessage.user(1, "帮我读一下 a.ts"),
      createMessage.assistant(1, "好，我读一下。"),
      createMessage.toolCall(1, "call-1", "读文件", '{"path":"a.ts"}'),
    ].map((m) => JSON.parse(JSON.stringify(m)) as unknown);

    const { conversation, dropped } = Conversation.fromSerialized(half);
    assert.equal(dropped, 0, "前提：这几条本身是认得出来的，坏的只是「不成对」");
    conversation.syncTurnToLatest();

    // 修之前：这个会话是发不出请求的——那就是「砖化」的确切含义。
    assert.throws(
      () => conversation.validateForRequest(),
      TideError,
      "前提：半截回合本来就该被最终校验拦下",
    );

    const report = conversation.repair();
    assert.equal(report.orphanToolCallsFilled, 1, "那条孤儿调用要被配上");

    // 🔴 真正的判据：修完之后**发得出去**。
    conversation.validateForRequest();
  });
});

describe("第 10 项遗留标记 · 发请求前的最终校验兜底", () => {
  test("形状合法时放行", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.user(1, "帮我读一下 a.ts"));
    conv.append(createMessage.toolCall(1, "call-1", "读文件", '{"path":"a.ts"}'));
    conv.append(createMessage.toolResult(1, "call-1", "读文件", "文件内容"));
    conv.endTurn();

    assert.doesNotThrow(() => conv.validateForRequest());
  });

  test("🔴 孤儿工具调用必须被拦下——绝不「修一下再发」，那会把问题掩盖回去", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.toolCall(1, "call-孤儿", "跑命令", "{}"));
    conv.endTurn();

    assert.throws(
      () => conv.validateForRequest(),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.equal(err.kind, ErrorKind.Internal);
        assert.match(err.message, /没有配对的结果/);
        return true;
      },
    );
  });

  test("工具结果没有对应的调用，同样拦下", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.toolResult(1, "无主结果", "读文件", "内容"));
    conv.endTurn();

    assert.throws(
      () => conv.validateForRequest(),
      (err: unknown) => err instanceof TideError && /没有对应的调用/.test(err.message),
    );
  });

  test("工具调用参数不是合法 JSON 时拦下（拼坏了发出去只会拿到语焉不详的服务端错误）", () => {
    const conv = new Conversation();
    conv.beginTurn();
    conv.append(createMessage.toolCall(1, "c1", "改文件", "{这不是JSON"));
    conv.append(createMessage.toolResult(1, "c1", "改文件", "ok"));
    conv.endTurn();

    assert.throws(
      () => conv.validateForRequest(),
      (err: unknown) => err instanceof TideError && /不是合法 JSON/.test(err.message),
    );
  });
});

describe("第 2.3 项 · 回滚按回合序号一刀截断", () => {
  test("截到第 2 回合，第 3 回合的消息全部消失", () => {
    const conv = new Conversation();
    for (let turn = 1; turn <= 3; turn += 1) {
      conv.beginTurn();
      conv.append(createMessage.user(turn, `第 ${turn} 轮`));
      conv.append(createMessage.assistant(turn, `回答 ${turn}`));
      conv.endTurn();
    }

    const removed = conv.truncateToTurn(2);

    assert.equal(removed, 2);
    assert.equal(conv.turn, 2);
    assert.equal(conv.all().length, 4);
    assert.ok(conv.all().every((m) => m.turn <= 2));
  });
});

describe("第 1.3 项 · 会话恢复的权威源是对话记录", () => {
  test("读不出来的记录被丢弃并计数——数量要能报给用户，不能只埋日志", () => {
    const { conversation, dropped } = Conversation.fromSerialized([
      { kind: MessageKind.User, id: "1", ts: "2026-07-27T00:00:00.000Z", turn: 1, text: "你好" },
      { 这条是垃圾: true },
      null,
    ]);

    assert.equal(dropped, 2);
    assert.equal(conversation.all().length, 1);
  });

  /**
   * 🔴 **各档必备的字段要真查一遍再强转**（2026-07-31 安全审出来的）。
   *
   * `reviveMessage` 原来只查 `kind`／`id`／`ts` 就 `as unknown as Message`——
   * 类型系统在那一行**完全被绕过**，而下游一律按"字段都在"写。
   * 少一个 `text` 的记录读得进来，然后在 `estimateTokens` 那儿抛 `TypeError`：
   * **报错点离病灶隔着十万八千里**，谁也想不到是存档里少了个字段。
   *
   * 丢弃是对的做法（第 10 项：数据修复散在异常路径上），而且 `dropped` 会被
   * 调用方报给用户——这正是 Fail loud 要的「跳过的数量出现在输出里」。
   */
  test("🔴 缺必备字段的记录要当场丢弃计数，不许放进去等着下游抛 TypeError", () => {
    const ok = (extra: Record<string, unknown>) => ({
      id: "x",
      ts: "2026-07-27T00:00:00.000Z",
      turn: 1,
      ...extra,
    });

    const { conversation, dropped } = Conversation.fromSerialized([
      ok({ kind: MessageKind.User, text: "好的" }), // ← 唯一一条完整的
      ok({ kind: MessageKind.User }), // text 没了
      ok({ kind: MessageKind.Assistant, text: 42 }), // text 不是字符串
      ok({ kind: MessageKind.Thinking }),
      ok({ kind: MessageKind.System }),
      ok({ kind: MessageKind.ToolCall, callId: "c1", toolName: "read_file" }), // 少 argumentsJson
      ok({ kind: MessageKind.ToolCall, toolName: "read_file", argumentsJson: "{}" }), // 少 callId
      ok({ kind: MessageKind.ToolResult, callId: "c1", toolName: "read_file" }), // 少 text
      ok({ kind: MessageKind.Injection, source: "todo_nudge" }), // 少 text
    ]);

    assert.equal(dropped, 8, "🔴 漏放一条进去，就是一个诊断不了的下游崩溃");
    assert.equal(conversation.all().length, 1);
    assert.equal(conversation.all()[0]?.kind, MessageKind.User);
  });

  test("字段齐全的各档照旧读得回来——收紧不许误伤正常存档", () => {
    const ok = (extra: Record<string, unknown>) => ({
      id: "x",
      ts: "2026-07-27T00:00:00.000Z",
      turn: 1,
      ...extra,
    });

    const { conversation, dropped } = Conversation.fromSerialized([
      ok({ kind: MessageKind.System, text: "你是 Tide。" }),
      ok({ kind: MessageKind.User, text: "帮我改一下" }),
      ok({ kind: MessageKind.Assistant, text: "好" }),
      ok({ kind: MessageKind.Thinking, text: "先看文件" }),
      ok({ kind: MessageKind.ToolCall, callId: "c1", toolName: "read_file", argumentsJson: "{}" }),
      ok({ kind: MessageKind.ToolResult, callId: "c1", toolName: "read_file", text: "内容" }),
      ok({ kind: MessageKind.Injection, source: "todo_nudge", text: "还有待办" }),
    ]);

    assert.equal(dropped, 0, "🔴 收紧过头会把正常存档丢掉，那比原来的 bug 更坏");
    assert.equal(conversation.all().length, 7);
  });
});

describe("🔴 第 2.2 项 · createInjection 只造不塞（2026-07-28 修的重复注入 bug）", () => {
  test("🔴 调了 createInjection 之后，对话里**没有**多出消息", () => {
    const conversation = new Conversation();
    const before = conversation.all().length;

    const msg = conversation.createInjection(InjectionSource.Interjection, "一句插话");

    assert.equal(msg.kind, MessageKind.Injection, "该造出一条注入消息");
    assert.equal(
      conversation.all().length,
      before,
      "🔴 它只该造、不该塞——塞是调用方的事。" +
        "当初就是因为它自己也塞了一次，配上 record() 又塞一次，每条注入都进对话两遍",
    );
  });

  test("造出来的消息带得上来源标签和当前回合号", () => {
    const conversation = new Conversation();
    conversation.beginTurn();
    const msg = conversation.createInjection(InjectionSource.MemoryRecall, "召回的内容");
    // 收窄一次才拿得到 `source`（Message 是联合类型，SystemMessage 上没这个字段）。
    assert.ok(msg.kind === MessageKind.Injection);
    assert.equal(msg.source, InjectionSource.MemoryRecall);
    assert.equal(msg.turn, conversation.turn);
  });

  test("append 之后才进对话，且只进一条", () => {
    const conversation = new Conversation();
    conversation.append(conversation.createInjection(InjectionSource.TodoNudge, "还有待办没勾"));
    const found = conversation.all().filter((m) => m.kind === MessageKind.Injection);
    assert.equal(found.length, 1);
  });
});

// ── P1-b：工具调用和结果之间插东西 = 线上形状非法 ────────────────────

describe("P1-b · validateForRequest 要查顺序，不只查配对", () => {
  test("🔴 ToolCall 和 ToolResult 之间插一条注入 → 必须拦下", () => {
    const conv = new Conversation();
    conv.append(createMessage.user(1, "干活"));
    conv.append(createMessage.toolCall(1, "c1", "read_file", "{}"));
    // 🔴 就是这一条：钩子把上下文注入到了这儿。
    conv.append(createMessage.injection(1, "hook_context", "钩子说了句话"));
    conv.append(createMessage.toolResult(1, "c1", "read_file", "读到了"));

    assert.throws(
      () => conv.validateForRequest(),
      (err: unknown) => {
        assert.ok(err instanceof TideError, `该抛 TideError，实际：${String(err)}`);
        assert.match(err.message, /之间插了/, "报错要说清是顺序问题，不是配对问题");
        return true;
      },
      "🔴 只查配对不查顺序——这类畸形会一路畅通到服务端才 400，这正是 P1-b",
    );
  });

  test("正常顺序放行（ToolCall 紧跟 ToolResult）", () => {
    const conv = new Conversation();
    conv.append(createMessage.user(1, "干活"));
    conv.append(createMessage.toolCall(1, "c1", "read_file", "{}"));
    conv.append(createMessage.toolResult(1, "c1", "read_file", "读到了"));
    conv.append(createMessage.assistant(1, "看完了"));
    assert.doesNotThrow(() => conv.validateForRequest());
  });

  test("一批多个工具调用：先全部 call 再全部 result 也合法", () => {
    const conv = new Conversation();
    conv.append(createMessage.user(1, "干活"));
    conv.append(createMessage.toolCall(1, "c1", "a", "{}"));
    conv.append(createMessage.toolCall(1, "c2", "b", "{}"));
    conv.append(createMessage.toolResult(1, "c1", "a", "甲"));
    conv.append(createMessage.toolResult(1, "c2", "b", "乙"));
    assert.doesNotThrow(() => conv.validateForRequest());
  });

  test("🔴 一批里插在中间同样要拦", () => {
    const conv = new Conversation();
    conv.append(createMessage.user(1, "干活"));
    conv.append(createMessage.toolCall(1, "c1", "a", "{}"));
    conv.append(createMessage.toolCall(1, "c2", "b", "{}"));
    conv.append(createMessage.toolResult(1, "c1", "a", "甲"));
    conv.append(createMessage.injection(1, "hook_context", "插进来了"));
    conv.append(createMessage.toolResult(1, "c2", "b", "乙"));
    assert.throws(() => conv.validateForRequest(), TideError);
  });

  test("注入排在工具轮次之后是合法的（第 3.1 项：注入放回合末尾）", () => {
    const conv = new Conversation();
    conv.append(createMessage.user(1, "干活"));
    conv.append(createMessage.toolCall(1, "c1", "a", "{}"));
    conv.append(createMessage.toolResult(1, "c1", "a", "甲"));
    conv.append(createMessage.injection(1, "hook_context", "回合末尾注入"));
    assert.doesNotThrow(() => conv.validateForRequest());
  });
});

/**
 * 🔴 「哪些消息档能带图」这份清单不许漏（2026-08-01）
 *
 * ## 来历
 *
 * `agent-loop.ts` 的 `onMediaTooLarge`（第 9 项恢复梯队里"图太大就驱逐图片"那一档）
 * 原来第一行写死 `msg.kind !== MessageKind.User`，而**第 214 项的图挂在
 * `ToolResultMessage.images` 上**（模型 `read_file` 读到一张 .png 就走这条）。
 * 于是图来自读文件时，**一张都驱逐不掉** → `dropped` 恒为 0 → 恒返回 false →
 * **恢复梯队对那条路等于没有**。
 *
 * ## 为什么用文本扫描
 *
 * "给某个消息档新加了 `images` 字段、却忘了加进 `IMAGE_BEARING_KINDS`"
 * 这件事**在类型上完全看不出来**——两边都编译得过，驱逐只是悄悄少覆盖一个档。
 * 只能扫源码。同 `start.test.ts` 那条「全项目只许有一处装配点」。
 */
describe("🔴 IMAGE_BEARING_KINDS 必须盖住所有带 images 的消息档", () => {
  const SOURCE = readFileSync(new URL("./message.ts", import.meta.url), "utf8");

  /** 从 `message.ts` 里扒出「声明了 images 字段」的那些接口，各自的 kind 是什么。 */
  function kindsDeclaringImages(): string[] {
    const out: string[] = [];
    // 接口块：从 `export interface XxxMessage extends MessageBase {` 到下一个空行前的 `}`
    for (const m of SOURCE.matchAll(/export interface (\w+Message) extends MessageBase \{([\s\S]*?)\n\}/g)) {
      const body = m[2] ?? "";
      if (!/^\s*images\?:/m.test(body)) continue;
      const kind = body.match(/kind:\s*typeof MessageKind\.(\w+)/)?.[1];
      assert.ok(kind, `${m[1]} 声明了 images 但没认出它的 kind——正则该更新了`);
      out.push(kind as string);
    }
    return out;
  }

  test("🔴 扫出来的每一个档都要在集合里", () => {
    const declared = kindsDeclaringImages();
    assert.ok(declared.length >= 2, `至少该扫到 User 和 ToolResult 两档，实际扫到 ${declared.length} 个`);

    for (const name of declared) {
      const kind = (MessageKind as Record<string, MessageKind>)[name];
      assert.ok(kind !== undefined, `MessageKind 上没有 ${name}`);
      assert.ok(
        IMAGE_BEARING_KINDS.has(kind),
        `🔴 ${name}Message 带 images 但不在 IMAGE_BEARING_KINDS 里 —— ` +
          `"图太大就驱逐"那一档会静默漏掉它，恢复梯队对它等于没有`,
      );
    }
  });

  test("集合里也不该有不带 images 的档（多收一个 = 判据在说谎）", () => {
    const declared = new Set(
      kindsDeclaringImages().map((n) => (MessageKind as Record<string, MessageKind>)[n]),
    );
    for (const kind of IMAGE_BEARING_KINDS) {
      assert.ok(declared.has(kind), `IMAGE_BEARING_KINDS 里的「${kind}」在 message.ts 上没有 images 字段`);
    }
  });
});

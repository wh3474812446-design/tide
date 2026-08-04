/**
 * `ActiveModel` 的测试 —— 第 230 项
 *
 * 🔴 **它是整个「进程内换模型」的支点，却一度零测试。**
 *
 * 它自己实现 `ModelProvider` 做透明代理，好处是 `AgentLoop`／`VerificationPipeline`
 * 一个签名都不用改；代价是**代理漏掉任何一个成员都不会有编译错误**——
 * 漏了 `config` 就表现为"换完模型压缩线还按老窗口算"，
 * 漏了 `stream` 更是直接把请求发给旧模型。两种都不报错，只是悄悄用错。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ActiveModel } from "./active-model.ts";
import { ScriptedProvider, testModel } from "./scripted-provider.ts";
import { FinishReason, StreamEventKind, type ModelProvider } from "./provider.ts";

function providerNamed(alias: string, model: string, contextWindow: number, vision = false) {
  return new ScriptedProvider({
    alias,
    config: testModel({ alias, model, contextWindow, vision }),
    scripts: [
      {
        events: [
          { kind: StreamEventKind.TextDelta, text: `我是 ${model}` },
          { kind: StreamEventKind.Done, finishReason: FinishReason.Stop },
        ],
      },
    ],
  });
}

async function firstText(p: ModelProvider): Promise<string> {
  let out = "";
  for await (const ev of p.stream(
    { messages: [], tools: [] } as never,
    new AbortController().signal,
  )) {
    if (ev.kind === StreamEventKind.TextDelta) out += ev.text;
  }
  return out;
}

describe("🔴 第 230 项 · ActiveModel 是「当前是哪个模型」的唯一一份状态", () => {
  test("换之前：三样都报初始那个", () => {
    const active = new ActiveModel(providerNamed("pro", "v4-pro", 1_000_000, true));
    assert.equal(active.alias, "pro");
    assert.equal(active.config.model, "v4-pro");
    assert.equal(active.config.contextWindow, 1_000_000);
    assert.equal(active.config.vision, true);
  });

  test("🔴 换之后：`config` 立刻是新的——漏了这一条，压缩线还按老窗口算", () => {
    const active = new ActiveModel(providerNamed("pro", "v4-pro", 1_000_000, true));
    active.switchTo(providerNamed("flash", "v4-flash", 128_000, false));

    assert.equal(active.alias, "flash", "🔴 别名不跟着换 = 用量按模型分账会记到错的那个头上");
    assert.equal(active.config.model, "v4-flash");
    assert.equal(
      active.config.contextWindow,
      128_000,
      "🔴 窗口不跟着换 = 压缩线按 1M 算而模型只有 128K，毫无预警撞穿",
    );
    assert.equal(active.config.vision, false, "🔴 视觉不跟着换 = 把图发给看不了图的模型，整条请求被拒");
  });

  test("🔴 换之后：请求真的发给新那个（代理漏了 `stream` 是最狠的一种）", async () => {
    const active = new ActiveModel(providerNamed("pro", "v4-pro", 1_000_000));
    assert.equal(await firstText(active), "我是 v4-pro");

    active.switchTo(providerNamed("flash", "v4-flash", 128_000));
    assert.equal(
      await firstText(active),
      "我是 v4-flash",
      "🔴 还发给旧模型 = 界面说换了、请求没换，最难查的一类",
    );
  });

  test("🔴 拿着同一个引用的人也要看到新的（这就是做成代理的全部理由）", () => {
    const active = new ActiveModel(providerNamed("pro", "v4-pro", 1_000_000));
    /**
     * 模拟 `AgentLoop`：它在装配时把 provider 存进自己的字段，
     * 之后**实时读** `this.provider.config.contextWindow`。
     * 代理成立的话，这个"早就存下来的引用"照样能看见换模型之后的值。
     */
    const heldLongAgo: ModelProvider = active;
    active.switchTo(providerNamed("flash", "v4-flash", 128_000));

    assert.equal(
      heldLongAgo.config.contextWindow,
      128_000,
      "🔴 看不到新值 = 得给每个持有者加一个 setProvider()，那正是这个类要避免的",
    );
  });

  /*
   * ⚠️ 这里原来有一条测 `get inner()` 的用例。那个 getter **全项目只有它在用**
   * （2026-08-01 全量 review 查出：JSDoc 写着"只给需要判断身份的地方用"，
   * 而没有那样一个地方），已删。
   *
   * 🔴 **删 getter 之后没有补一条新用例，这是有意的。**
   * 第一版补了一条「switchTo 之后转发的是新那个」——**而那和上面
   * 「换之后：`config` 立刻是新的」逐字重复**（那条还多测一个 `vision`）。
   * 自审当场指出这是净损失：换来一条零增量的测试，只是让数字好看。
   * 宁可少一条，也不要拿重复用例充数。
   */
});

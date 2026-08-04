/**
 * 压缩的测试 —— 第 12 / 13 / 14 项
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyLightweightRelief,
  assembleCompactedConversation,
  buildCompactionRequest,
  buildPostCompactionContext,
  collectKeyAssets,
  COMPACTION_PROMPT,
  isCacheCold,
  RELIEF_LIMITS,
} from "./compaction.ts";
import { InjectionSource, MessageKind, createMessage, type Message } from "./message.ts";

describe("第 13 项 · 四招轻量减压", () => {
  test("招①：超预算的工具结果换成占位符，且占位符里带编号可回读", () => {
    const huge = "x".repeat(RELIEF_LIMITS.toolResultBudgetChars + 1000);
    const messages = [
      createMessage.toolCall(1, "call-abc", "读文件", "{}"),
      createMessage.toolResult(1, "call-abc", "读文件", huge),
    ];

    const result = applyLightweightRelief(messages, { currentTurn: 10, nowMs: Date.now() });

    const tr = result.messages.find((m) => m.kind === MessageKind.ToolResult);
    assert.ok(tr && tr.kind === MessageKind.ToolResult);
    assert.ok(tr.text.length < huge.length, "应当被换成占位符");
    assert.match(tr.text, /call-abc/, "🔴 占位符必须带编号，否则模型没法回读全文");
    assert.ok(result.tokensFreed > 0, "释放的量要算出来");
  });

  test("🔴 最近 N 个回合的工具结果永不动——正在干的那件事的现场不能抽掉", () => {
    const huge = "x".repeat(RELIEF_LIMITS.toolResultBudgetChars + 1000);
    const messages = [createMessage.toolResult(10, "c", "读文件", huge)];

    // currentTurn=10，这条就是当前回合的，在保护范围内。
    const result = applyLightweightRelief(messages, { currentTurn: 10, nowMs: Date.now() });

    const tr = result.messages[0];
    assert.ok(tr && tr.kind === MessageKind.ToolResult);
    assert.equal(tr.text.length, huge.length, "当前回合的结果不该被动");
  });

  test("招②：剪掉旧思维链，释放量计入 tokensFreed（不计入的话全量压缩就看不见节省）", () => {
    const messages = [
      createMessage.thinking(1, "很长很长的旧思考".repeat(50)),
      createMessage.assistant(1, "回答"),
    ];

    const result = applyLightweightRelief(messages, { currentTurn: 10, nowMs: Date.now() });

    assert.equal(
      result.messages.filter((m) => m.kind === MessageKind.Thinking).length,
      0,
      "旧思维链应当被剪掉",
    );
    assert.ok(result.tokensFreed > 0, "🔴 释放的量必须计入，否则阈值判断看不见这次节省");
  });

  test("招③：距上次响应超时（缓存已冷）才就地清理，没超时不动", () => {
    const now = Date.now();
    const build = () => [createMessage.toolResult(1, "c1", "跑命令", "中等长度的输出内容")];

    const cold = applyLightweightRelief(build(), {
      currentTurn: 10,
      nowMs: now,
      lastResponseAtMs: now - RELIEF_LIMITS.cacheColdAfterMs - 1000,
    });
    const warm = applyLightweightRelief(build(), {
      currentTurn: 10,
      nowMs: now,
      lastResponseAtMs: now - 1000,
    });

    assert.ok(
      cold.actions.some((a) => a.includes("招③")),
      "缓存冷了该清理",
    );
    assert.ok(
      !warm.actions.some((a) => a.includes("招③")),
      "缓存还热着就别动——动了反而白白炸掉前缀",
    );
  });
});

describe("第 14 项 · 压缩请求的形状（那条死规矩）", () => {
  test("🔴 只在末尾追加一条指令，前面所有消息逐字不动——改了前缀，隐式缓存全丢", () => {
    const original = [
      createMessage.system(0, "系统提示词"),
      createMessage.user(1, "第一个问题"),
      createMessage.assistant(1, "第一个回答"),
    ];

    const request = buildCompactionRequest(original);

    assert.equal(request.length, original.length + 1, "只多一条");
    // 逐条比对：前缀必须是同一批对象、同样的内容。
    for (let i = 0; i < original.length; i += 1) {
      assert.deepEqual(request[i], original[i], `第 ${i} 条被改动了，缓存会全丢`);
    }
    const appended = request[request.length - 1];
    assert.ok(appended && appended.kind === MessageKind.User);
    assert.equal(appended.text, COMPACTION_PROMPT);
  });

  test("压缩提示词里前后夹击都有禁工具条款（实测能把误调率从 2.79% 压到 0.01%）", () => {
    const head = COMPACTION_PROMPT.slice(0, 200);
    const tail = COMPACTION_PROMPT.slice(-200);
    assert.match(head, /不许调用任何工具/);
    assert.match(tail, /不许调用任何工具/);
  });
});

describe("第 12 项 · 压缩时两边都要", () => {
  test("关键资产逐字回填，不经摘要模型", () => {
    const assets = collectKeyAssets([
      createMessage.user(1, "早先的问题"),
      createMessage.user(2, "最后一条真实提问"),
      createMessage.toolResult(2, "c", "跑命令", "当前回合的工具输出"),
    ]);

    assert.equal(assets.lastUserQuestion, "最后一条真实提问");
    assert.ok(assets.recentToolResults.some((t) => t.includes("当前回合的工具输出")));
  });

  test("🔴 第 203 项：用户中途插的话要逐字保住——它的 kind 是 Injection，只认 User 的循环看不见它", () => {
    const assets = collectKeyAssets([
      createMessage.user(1, "把登录改成邮箱验证码"),
      createMessage.injection(1, InjectionSource.Interjection, "等一下，别动 src/pay 目录！"),
      createMessage.assistant(2, "好的"),
      createMessage.user(3, "继续"),
    ]);

    assert.deepEqual(assets.interjections, ["等一下，别动 src/pay 目录！"]);
    const { verbatim } = buildPostCompactionContext(assets);
    assert.ok(
      verbatim.some((v) => v.includes("别动 src/pay 目录")),
      "插话是用户原话，丢了模型会拿旧前提接着干——必须逐字进回填块，不能只进摘要",
    );
  });

  test("🔴 插话保不保住跟它在第几回合无关——最旧那条也要在", () => {
    const assets = collectKeyAssets([
      createMessage.injection(1, InjectionSource.Interjection, "最旧的那句交代"),
      ...Array.from({ length: 20 }, (_, i) => createMessage.assistant(i + 2, `第 ${i} 条`)),
      createMessage.injection(22, InjectionSource.Interjection, "最新的那句交代"),
    ]);

    assert.deepEqual(
      assets.interjections,
      ["最旧的那句交代", "最新的那句交代"],
      "按时间顺序全留；判据是'是不是插话'这一条布尔，不是回合新旧、也不是优先级排名",
    );
  });

  test("可重取的注入不占逐字回填的空间（技能发现再召回一次就有了）", () => {
    const assets = collectKeyAssets([
      createMessage.injection(1, InjectionSource.SkillDiscovery, "发现了技能 foo"),
      createMessage.injection(1, InjectionSource.MemoryRecall, "记忆：偏好 A"),
      createMessage.injection(1, InjectionSource.Interjection, "只有这句该留"),
    ]);

    assert.deepEqual(assets.interjections, ["只有这句该留"]);
  });

  test("🔴 文件重读有硬预算——超了只留路径，并且要明说跳过了哪些", () => {
    const big = "y".repeat(RELIEF_LIMITS.fileRereadBudgetChars + 1);
    const { rereadFiles, skippedFiles } = buildPostCompactionContext({
      interjections: [],
      recentToolResults: [],
      recentFiles: [
        { path: "小文件.ts", content: "小内容" },
        { path: "大文件.ts", content: big },
      ],
    });

    assert.equal(rereadFiles.length, 1, "只有放得下的才重读");
    assert.deepEqual(skippedFiles, ["大文件.ts"]);
  });

  test("跳过的文件要出现在压缩产物正文里（Fail loud：不能只埋日志）", () => {
    const big = "y".repeat(RELIEF_LIMITS.fileRereadBudgetChars + 1);
    const compacted = assembleCompactedConversation(
      createMessage.system(0, "系统提示词"),
      "这是摘要",
      { interjections: [], recentToolResults: [], recentFiles: [{ path: "太大了.ts", content: big }] },
      5,
    );

    const notice = compacted.find((m) => m.kind === MessageKind.Injection);
    assert.ok(notice && notice.kind === MessageKind.Injection);
    assert.equal(notice.source, InjectionSource.CompactionNotice);
    assert.match(notice.text, /太大了\.ts/, "跳过的文件必须出现在正文里");
  });

  test("第 17 项：压缩后系统提示词原样保留，不换极简版", () => {
    const system = createMessage.system(0, "原本的系统提示词");
    const compacted = assembleCompactedConversation(system, "摘要", {
      interjections: [],
      recentToolResults: [],
      recentFiles: [],
    }, 3);

    assert.deepEqual(compacted[0], system);
  });
});

// ── 🔴 第 168 项：时间触发不等撞线；招④ 真的折叠 ────────────────────

describe("🔴 第 168 项 · 时间触发那招的判据只有一份", () => {
  test("从没响应过 → 不算冷（别把刚开的会话当成闲置）", () => {
    assert.equal(isCacheCold(undefined, Date.now()), false);
  });

  test("刚响应过 → 不冷；超过阈值 → 冷", () => {
    const now = Date.now();
    assert.equal(isCacheCold(now - 1000, now), false);
    assert.equal(isCacheCold(now - RELIEF_LIMITS.cacheColdAfterMs - 1, now), true);
  });
});

describe("🔴 第 13 项招④ · 旧回合折叠成投影", () => {
  /** 造 N 个旧回合，每个都有"助手说话 + 调工具 + 工具结果"。 */
  function history(turns: number, textLen = 400): Message[] {
    const out: Message[] = [];
    for (let t = 1; t <= turns; t += 1) {
      out.push(createMessage.user(t, `第 ${t} 回合的提问`));
      out.push(createMessage.assistant(t, `第 ${t} 回合的回答`.repeat(textLen / 10)));
      out.push(createMessage.toolCall(t, `c${t}`, "读文件", JSON.stringify({ path: `f${t}.ts` })));
      out.push(createMessage.toolResult(t, `c${t}`, "读文件", `第 ${t} 回合的工具结果`.repeat(20)));
    }
    return out;
  }

  test("🔴 不传「还差多少」就不折叠——折叠是最后一招，不许每次顺手啃历史", () => {
    const messages = history(8);
    const out = applyLightweightRelief(messages, { currentTurn: 20, nowMs: Date.now() });

    assert.ok(
      !out.actions.some((a) => a.includes("招④")),
      "🔴 没说还差多少就不该折叠",
    );
    assert.equal(
      out.messages.filter((m) => m.kind === MessageKind.Assistant).length,
      8,
      "助手说过的话一条都不该少",
    );
  });

  test("🔴 差多少折多少：只折到够为止，不是一次全折光", () => {
    const messages = history(8);
    const all = applyLightweightRelief(messages, {
      currentTurn: 20,
      nowMs: Date.now(),
      tokensStillNeeded: 100, // 很小的缺口
    });

    const folded = all.actions.find((a) => a.includes("招④")) ?? "";
    assert.match(folded, /招④折叠了 \d+ 个旧回合/);
    const count = Number(/折叠了 (\d+) 个/.exec(folded)?.[1] ?? "0");
    assert.ok(count >= 1, "缺口再小也得折一个");
    assert.ok(count < 8, `🔴 只差一点却折了 ${count} 个回合——留得下的细节被白扔了`);
  });

  test("🔴 折的是**整回合**，工具调用和结果必须成对进出", () => {
    const messages = history(6);
    const out = applyLightweightRelief(messages, {
      currentTurn: 20,
      nowMs: Date.now(),
      tokensStillNeeded: 1_000_000, // 要多少有多少 → 能折的都折
    });

    const calls = out.messages.filter((m) => m.kind === MessageKind.ToolCall);
    const results = out.messages.filter((m) => m.kind === MessageKind.ToolResult);
    assert.equal(
      calls.length,
      results.length,
      "🔴 留下一条没配对的工具结果 = 下次请求直接 400，而第 10 项那道闸看不出来",
    );
  });

  test("🔴 最近几个回合不许折——正在干的那件事的现场不能动", () => {
    const messages = history(10);
    const out = applyLightweightRelief(messages, {
      currentTurn: 10,
      nowMs: Date.now(),
      tokensStillNeeded: 1_000_000,
    });

    const survivingTurns = new Set(
      out.messages.filter((m) => m.kind === MessageKind.Assistant).map((m) => m.turn),
    );
    for (const t of [8, 9, 10]) {
      assert.ok(survivingTurns.has(t), `第 ${t} 回合在保护范围内，不该被折`);
    }
  });

  test("🔴 用户自己说的话不折——折掉它模型就不知道最初被要求做什么了", () => {
    const messages = history(8);
    const out = applyLightweightRelief(messages, {
      currentTurn: 20,
      nowMs: Date.now(),
      tokensStillNeeded: 1_000_000,
    });

    assert.equal(
      out.messages.filter((m) => m.kind === MessageKind.User).length,
      8,
      "🔴 用户的原话一条都不许折",
    );
  });

  test("折出来的投影要说清「折了什么」，不能让模型以为这回合本来就这么点内容", () => {
    const messages = history(6);
    const out = applyLightweightRelief(messages, {
      currentTurn: 20,
      nowMs: Date.now(),
      tokensStillNeeded: 1_000_000,
    });

    const projection = out.messages.find(
      (m) => m.kind === MessageKind.Injection && m.text.includes("已折叠"),
    );
    assert.ok(projection && "text" in projection);
    assert.match(projection.text, /用过：读文件/, "用过哪些工具要留着");
    assert.match(projection.text, /原文在会话存档里/, "🔴 要说清原文没丢，只是不进这次请求");
  });

  test("🔴 折叠省下的量要计入 tokensFreed，否则全量压缩看不见这份节省", () => {
    const messages = history(8);
    const out = applyLightweightRelief(messages, {
      currentTurn: 20,
      nowMs: Date.now(),
      tokensStillNeeded: 1_000_000,
    });
    assert.ok(out.tokensFreed > 0);
  });
});

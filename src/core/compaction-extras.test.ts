/**
 * 第 165 项③④ 的测试
 *
 * ③ 压缩请求自己都放不下时，按**轮次**截掉最老的一组重试
 * ④ `/compact` 支持带一句自定义指令
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-compact-x-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { buildCompactionRequest, dropOldestTurn, applyLightweightRelief, RELIEF_LIMITS } =
  await import("./compaction.ts");
const { createMessage, MessageKind } = await import("./message.ts");
const { makeCompactCommand } = await import("../commands/builtin.ts");

import type { Message } from "./message.ts";

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

/** 造一段有 n 个回合的对话，每回合一问一答一次工具调用。 */
function conversation(turns: number): Message[] {
  const out: Message[] = [createMessage.system(0, "你是 Tide")];
  for (let t = 1; t <= turns; t += 1) {
    out.push(createMessage.user(t, `第 ${t} 轮的问题`));
    out.push(createMessage.toolCall(t, `c${t}`, "read_file", "{}"));
    out.push(createMessage.toolResult(t, `c${t}`, "read_file", `第 ${t} 轮的结果`));
  }
  return out;
}

// ── 第 165 项③ ──────────────────────────────────────────────────────

describe("🔴 第 165 项③ · 按轮次截最老的", () => {
  test("丢掉最老那一整个回合，其余原样", () => {
    const before = conversation(3);
    const after = dropOldestTurn(before);
    assert.ok(after);
    assert.equal(after.droppedTurn, 1);
    // 第 1 轮那三条全没了。
    assert.equal(after.messages.filter((m) => m.turn === 1 && m.kind !== MessageKind.System).length, 0);
    assert.ok(after.messages.some((m) => m.turn === 2));
    assert.ok(after.messages.some((m) => m.turn === 3));
  });

  test("🔴 **按回合**丢，不按条——工具调用和结果必须成对活着或成对死掉", () => {
    // 按条截会截出"有调用没结果"的半个回合，第 10 项那道最终校验会当场拦下来。
    const after = dropOldestTurn(conversation(3));
    assert.ok(after);
    const calls = after.messages.filter((m) => m.kind === MessageKind.ToolCall).length;
    const results = after.messages.filter((m) => m.kind === MessageKind.ToolResult).length;
    assert.equal(calls, results, "调用和结果的条数必须相等");
  });

  test("🔴 系统消息永远留着（第 17 项：压缩后系统提示词原样）", () => {
    const after = dropOldestTurn(conversation(3));
    assert.ok(after);
    assert.equal(after.messages.filter((m) => m.kind === MessageKind.System).length, 1);
  });

  test("只剩一个回合时丢不动了，返回 undefined（不能丢到什么都不剩）", () => {
    assert.equal(dropOldestTurn(conversation(1)), undefined);
  });

  test("只有系统消息时也返回 undefined，不炸", () => {
    assert.equal(dropOldestTurn([createMessage.system(0, "你是 Tide")]), undefined);
  });

  test("连着丢：每次丢掉当时最老的那一轮", () => {
    let msgs: readonly Message[] = conversation(4);
    const dropped: number[] = [];
    for (;;) {
      const next = dropOldestTurn(msgs);
      if (next === undefined) break;
      dropped.push(next.droppedTurn);
      msgs = next.messages;
    }
    assert.deepEqual(dropped, [1, 2, 3], "丢到只剩最后一轮就停");
  });
});

// ── 第 165 项④ ──────────────────────────────────────────────────────

describe("第 165 项④ · /compact 带自定义指令", () => {
  test("不带指令时，压缩提示词和以前一模一样", () => {
    const a = buildCompactionRequest(conversation(1));
    const b = buildCompactionRequest(conversation(1), undefined);
    const c = buildCompactionRequest(conversation(1), "   ");
    const text = (m: Message[]) => (m[m.length - 1] as { text: string }).text;
    assert.equal(text(a), text(b));
    assert.equal(text(a), text(c), "空白指令等于没给");
  });

  test("🔴 带了指令是**加在九段之上**，不是替代", () => {
    const plain = buildCompactionRequest(conversation(1));
    const withInstruction = buildCompactionRequest(conversation(1), "重点保留那几个文件路径");
    const plainText = (plain[plain.length - 1] as { text: string }).text;
    const text = (withInstruction[withInstruction.length - 1] as { text: string }).text;

    assert.ok(text.includes(plainText), "🔴 原来那份九段结构必须一个字不少地还在里面");
    assert.match(text, /重点保留那几个文件路径/);
    assert.match(text, /不是替代/, "要明确告诉模型别拿这句顶掉九段");
  });

  test("🔴 第 14 项那条死规矩没被破：压缩请求 = 原对话 + 一条追加的消息", () => {
    const before = conversation(2);
    const request = buildCompactionRequest(before, "随便一句");
    assert.equal(request.length, before.length + 1, "只能多一条");
    // 前面每一条**逐条同一个对象**——前缀一个字节都不许动。
    for (let i = 0; i < before.length; i += 1) {
      assert.equal(request[i], before[i], `第 ${i} 条被换掉了，前缀缓存就废了`);
    }
  });

  test("命令层：`/compact 重点保留 X` 把指令透传下去", async () => {
    let got: string | undefined = "(没调用)";
    const cmd = makeCompactCommand({
      compact: async (instruction) => {
        got = instruction;
        return { ok: true, detail: "压完了" };
      },
    });
    const outcome = await cmd.run("重点保留那几个报错");
    assert.equal(got, "重点保留那几个报错");
    assert.equal(outcome.kind, "notice");
    // 回话里要复述一遍，让用户确认他那句话真被采纳了。
    assert.match((outcome as { text: string }).text, /重点保留那几个报错/);
  });

  test("命令层：不带参数时传 undefined（不是空串）", async () => {
    let got: string | undefined = "(没调用)";
    const cmd = makeCompactCommand({
      compact: async (instruction) => {
        got = instruction;
        return { ok: true, detail: "压完了" };
      },
    });
    await cmd.run("   ");
    assert.equal(got, undefined);
  });

  test("压缩失败时回话是 error，且不复述指令（别让人以为生效了）", async () => {
    const cmd = makeCompactCommand({
      compact: async () => ({ ok: false, detail: "正在干活呢" }),
    });
    const outcome = await cmd.run("重点保留 X");
    assert.equal(outcome.kind, "error");
    assert.doesNotMatch((outcome as { text: string }).text, /按你交代的重点/);
  });
});

/**
 * 🔴 第 222 项 · 缓存冷了的那一趟**只跑招③**
 *
 * 原来这条路跑的是全套四招。于是离开几分钟回来打个字——
 * **哪怕上下文才用了 5%**——所有超过 4000 字的工具结果和**全部旧思维链**就被清掉了。
 *
 * 招③自己的理由是「反正要全量重写前缀，那就趁机清掉」，
 * 而这条路上**并没有全量压缩**，那个前提根本不成立；
 * 招①②更是纯粹的损失：没有任何压力，却把上下文丢了。
 */
describe("🔴 第 222 项 · coldOnly 只跑招③", () => {
  const COLD_AGO = RELIEF_LIMITS.cacheColdAfterMs + 60_000;

  /** 造一段：一条超大工具结果 + 一条思维链，都在"旧回合"里。 */
  function history(): Message[] {
    const big = "x".repeat(RELIEF_LIMITS.toolResultBudgetChars + 500);
    return [
      createMessage.user(1, "第一句"),
      createMessage.thinking(1, "一段很长的思考".repeat(50)),
      createMessage.toolCall(1, "call-1", "read_file", "{}"),
      createMessage.toolResult(1, "call-1", "read_file", big),
      createMessage.user(9, "最近这句"),
    ];
  }

  test("🔴 coldOnly 时：思维链一条都不许剪", () => {
    const out = applyLightweightRelief(history(), {
      coldOnly: true,
      currentTurn: 9,
      lastResponseAtMs: 1_000_000,
      nowMs: 1_000_000 + COLD_AGO,
    });
    const thinking = out.messages.filter((m) => m.kind === MessageKind.Thinking);
    assert.equal(thinking.length, 1, "🔴 没有压力却把思维链剪了——剪掉就找不回来了");
    assert.ok(!out.actions.some((a) => a.includes("招②")), `不该跑招②：${out.actions.join("；")}`);
  });

  test("🔴 coldOnly 时：不跑招①（那是「太大了」才该做的事）", () => {
    const out = applyLightweightRelief(history(), {
      coldOnly: true,
      currentTurn: 9,
      lastResponseAtMs: 1_000_000,
      nowMs: 1_000_000 + COLD_AGO,
    });
    assert.ok(!out.actions.some((a) => a.includes("招①")), `不该跑招①：${out.actions.join("；")}`);
  });

  test("招③照跑——它确实随缓存失效一起「免费」", () => {
    const out = applyLightweightRelief(history(), {
      coldOnly: true,
      currentTurn: 9,
      lastResponseAtMs: 1_000_000,
      nowMs: 1_000_000 + COLD_AGO,
    });
    assert.ok(
      out.actions.some((a) => a.includes("招③")),
      `招③该跑：${out.actions.join("；")}`,
    );
  });

  test("🔴 真有压力时（非 coldOnly）四招照旧全跑——这道闸不许把功能关死", () => {
    const out = applyLightweightRelief(history(), {
      currentTurn: 9,
      lastResponseAtMs: 1_000_000,
      nowMs: 1_000_000 + COLD_AGO,
      tokensStillNeeded: 100_000,
    });
    assert.ok(out.actions.some((a) => a.includes("招①")), `招①该跑：${out.actions.join("；")}`);
    assert.ok(out.actions.some((a) => a.includes("招②")), `招②该跑：${out.actions.join("；")}`);
  });

  test("🔴 coldOnly 时招④不折——即使调用方传了很大的 tokensStillNeeded", () => {
    /**
     * ⚠️ **这条测试第一版是废的**：它不传 `tokensStillNeeded`，
     * 于是招④本来就被那个 0 挡着，**把 `coldOnly` 从代码里整个删掉它照样绿**。
     * 测试标题当时还自己承认了这点（"本来就靠 tokensStillNeeded=0 挡着"）——
     * 承认了却没改，等于给一个不存在的保证背书。
     *
     * 现在**显式传一个很大的缺口**：只有招④真的被 `coldOnly` 挡住才会绿。
     * 这也正是 `ReliefContext.coldOnly` 文档里承诺的「招①②④一律跳过」。
     */
    const out = applyLightweightRelief(history(), {
      coldOnly: true,
      currentTurn: 9,
      lastResponseAtMs: 1_000_000,
      nowMs: 1_000_000 + COLD_AGO,
      tokensStillNeeded: 1_000_000,
    });
    assert.ok(
      !out.actions.some((a) => a.includes("招④")),
      `🔴 coldOnly 说好只跑招③，招④却折了：${out.actions.join("；")}`,
    );
  });
});

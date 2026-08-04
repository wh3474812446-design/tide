/**
 * 第 201 项 · 整条消息的合计预算 —— **从真实入口打进去的端到端测试**
 *
 * 🔴 这个文件存在的理由，是交接文档第八节那个「头号形状」：
 * `spillBatchIfTooLarge` 函数早就写好了、单测也一直绿着（`tools/tools.test.ts`），
 * **但全项目零生产调用点**——那道闸从来没在真实路径上生效过。
 * 函数自己的单测对这种情况天然免疫（函数本身没错），
 * **只有从主循环真实入口打进去的测试才照得出来**。
 *
 * 判据是：三个各 2.5 万字符的并行工具结果（**每一个都没超单块 3 万的线**），
 * 加起来 7.5 万字符超了 6 万的合计预算 → 必须有块被落盘换成预览。
 *
 * ⚠️ 落盘要写磁盘，所以本文件必须**先重定向数据目录再 import**（走动态 import）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-batch-budget-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { AgentLoop } = await import("./agent-loop.ts");
const { Conversation } = await import("./conversation.ts");
const { MessageKind, createMessage } = await import("./message.ts");
const { TurnState } = await import("./port.ts");
const { CONSERVATIVE_CAPABILITIES } = await import("./tool-registry.ts");
const { ScriptedProvider } = await import("../model/scripted-provider.ts");
const { FinishReason, StreamEventKind } = await import("../model/provider.ts");
const {
  SPILL_TOTAL_CHARS,
  SPILL_SINGLE_CHARS,
  PREVIEW_CHARS,
  spillIfTooLarge,
  spillBatchIfTooLarge,
} = await import("../tools/output-spill.ts");

type ToolCallMessage = import("./message.ts").ToolCallMessage;
type ToolResultMessage = import("./message.ts").ToolResultMessage;
type ToolContext = import("./tool-registry.ts").ToolContext;
type UiPort = import("./port.ts").UiPort;
type StreamEvent = import("../model/provider.ts").StreamEvent;

after(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

/** 只够这个测试用的最小工具注册表：全部可并发，各自吐一段指定长度的正文。 */
class BulkToolRegistry {
  private readonly sizes: Record<string, number>;

  constructor(sizes: Record<string, number>) {
    this.sizes = sizes;
  }

  schemas(): [] {
    return [];
  }

  displayName(toolName: string): string {
    return toolName;
  }

  nameOfKind(): undefined {
    return undefined;
  }

  capabilities(): typeof CONSERVATIVE_CAPABILITIES {
    return { ...CONSERVATIVE_CAPABILITIES, concurrencySafe: true };
  }

  async execute(call: ToolCallMessage, ctx: ToolContext): Promise<ToolResultMessage> {
    const size = this.sizes[call.toolName] ?? 0;
    return createMessage.toolResult(ctx.turn, call.callId, call.toolName, "内".repeat(size));
  }
}

function makeUi(onIdle: () => void): UiPort {
  return {
    emit: (e) => {
      if (e.kind === "turn_state" && e.state === TurnState.Idle) onIdle();
    },
    requestPermission: async () => "allow_once",
  };
}

/**
 * 🔴 坑 6：这条路要跑工具、要写磁盘，**纯微任务等待是不够的**
 * （第一版只 `settle()` 一次，工具确实跑了，但断言时结果还没回填 → 三条全挂）。
 * 改成「等到回合真的收工，或者超时当场失败」——**耗时本身就是它真跑过的证据**。
 */
async function waitForIdle(isIdle: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!isIdle()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等不到回合收工，超时 ${timeoutMs}ms——主循环没跑完或者卡住了`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * 跑一轮：模型一次叫起 `tools` 里的所有工具，然后收工。
 *
 * 🔴 **整份对话也交出去**：第四轮那条 P0 要验的是「每个 ToolCall 都配得上一个
 * ToolResult」，光看结果列表验不了——孤儿 ToolCall 恰恰是"结果列表里少一条"。
 */
async function runBatch(
  sizes: Record<string, number>,
): Promise<{ results: ToolResultMessage[]; conversation: InstanceType<typeof Conversation> }> {
  const names = Object.keys(sizes);
  const conversation = new Conversation();

  const events: StreamEvent[] = names.map((name, i) => ({
    kind: StreamEventKind.ToolCall,
    callId: `c${i}`,
    toolName: name,
    argumentsJson: "{}",
  }));
  events.push({ kind: StreamEventKind.Done, finishReason: FinishReason.ToolCalls });

  const provider = new ScriptedProvider({
    scripts: [
      { events },
      { events: [{ kind: StreamEventKind.Done, finishReason: FinishReason.Stop }] },
    ],
  });

  let idle = false;
  const loop = new AgentLoop({
    conversation,
    provider,
    tools: new BulkToolRegistry(sizes) as never,
    ui: makeUi(() => {
      idle = true;
    }),
    workspaceRoot: "C:\\w",
  });

  loop.submitUserMessage("一次叫一批");
  await waitForIdle(() => idle);

  return {
    results: conversation
      .all()
      .filter((m): m is ToolResultMessage => m.kind === MessageKind.ToolResult),
    conversation,
  };
}

describe("🔴 第 201 项 · 整条消息的合计预算（第 24 项最后一根线 / 第 5 项欠的债）", () => {
  test("🔴 三块各自都合规、加起来超预算 → 必须有块被落盘，且总量压回预算内", async () => {
    const each = 25_000;
    const { results } = await runBatch({ 甲: each, 乙: each, 丙: each });

    // 先确认三条结果都真的在——否则下面的断言会在"什么都没跑"时变成永真式。
    assert.equal(results.length, 3, "三个工具的结果都该进对话");
    assert.ok(
      each < SPILL_SINGLE_CHARS,
      `样本必须每块都不超单块的线（${each} < ${SPILL_SINGLE_CHARS}），否则测的是单块那道闸`,
    );
    assert.ok(
      each * 3 > SPILL_TOTAL_CHARS,
      `样本合计必须超预算（${each * 3} > ${SPILL_TOTAL_CHARS}），否则这道闸根本不该触发`,
    );

    const spilled = results.filter((r) => r.spilloverPath !== undefined);
    assert.ok(spilled.length > 0, "🔴 合计超预算却一块都没落盘——那道闸没接上");
    assert.match(spilled[0]!.text, /全文已写到/, "落盘后正文应当换成带路径的预览");

    const total = results.reduce((sum, r) => sum + r.text.length, 0);
    assert.ok(
      total <= SPILL_TOTAL_CHARS,
      `落盘之后总量要回到预算内，实际 ${total} > ${SPILL_TOTAL_CHARS}`,
    );
  });

  test("没超预算的一批一个字都不许动", async () => {
    const { results } = await runBatch({ 甲: 1000, 乙: 1000 });

    assert.equal(results.length, 2);
    for (const r of results) {
      assert.equal(r.spilloverPath, undefined, "没超预算不该落盘");
      assert.equal(r.text.length, 1000, "正文不该被动过");
    }
  });

  /**
   * 🔴 2026-07-30 全审实测复现出来的洞（在**本轮自己写的代码**里）。
   *
   * `shell-tools` / `search-tools` 调完 `spillIfTooLarge` **只 return 了 `.text`、
   * 把 `spilledTo` 丢掉了**，消息上因此没有 `spilloverPath`——
   * 于是 `applyBatchBudget` 传下来的 `alreadySpilled` **在那条路上永远是 false**，
   * 守卫形同虚设。实测：30 条各 4 万字符的并行结果（各自单块落盘后剩 2131 字）
   * **30 条全被二次落盘**，产出一句荒唐的「输出太长（共 2131 字符）」，指针套两层。
   *
   * 修法**不依赖上游记得传字段**：落盘前先算「这一落砍不砍得掉一半」，砍不掉就不落。
   */
  test("🔴 已经是预览的块不许被再落一遍——判据是「砍不掉一半就不落」", async () => {
    const one = await spillIfTooLarge("t", "命令输出", "x".repeat(40_000));
    assert.ok(one.spilledTo, "样本前提：这一块必须真的被单块落盘了");
    assert.ok(
      one.text.length > PREVIEW_CHARS,
      `样本前提：预览必须比 PREVIEW_CHARS 长（实际 ${one.text.length}），否则老判据就拦住了、测了个寂寞`,
    );

    // 堆到超合计预算——注意 alreadySpilled **故意不传**，复现真实那条路。
    const n = Math.ceil(SPILL_TOTAL_CHARS / one.text.length) + 1;
    const items = Array.from({ length: n }, (_, i) => ({ label: `工具${i}`, text: one.text }));

    const out = await spillBatchIfTooLarge("t", items);
    const respilled = out.filter((o) => o.spilledTo !== undefined);
    assert.equal(
      respilled.length,
      0,
      `🔴 ${respilled.length}/${n} 条预览被二次落盘——白写文件、还让模型看到两层套娃的"全文已写到"`,
    );
    for (const o of out) assert.equal(o.text, one.text, "没被落盘的块正文不该被动");
  });

  test("🔴 单块自己就超单块线的，也要在合计里被算进去并落盘", async () => {
    // 一块 4 万（超单块 3 万）+ 一块 2.5 万 → 合计 6.5 万超预算。
    const { results } = await runBatch({ 大: 40_000, 中: 25_000 });

    assert.equal(results.length, 2);
    const total = results.reduce((sum, r) => sum + r.text.length, 0);
    assert.ok(
      total <= SPILL_TOTAL_CHARS,
      `落盘之后总量要回到预算内，实际 ${total} > ${SPILL_TOTAL_CHARS}`,
    );
    const big = results.find((r) => r.toolName === "大");
    assert.ok(big?.spilloverPath, "最大的那块应当先被落盘");
  });

  /**
   * 🔴 第四轮 P0 · **落盘失败不许把整批结果一起带走。**
   *
   * ## 病灶
   *
   * `applyBatchBudget` 在 `executeTools` 里排在**回填结果之前**（那是设计要求）。
   * 它一抛，`executeTools` 当场退出，对话里就只剩一串**没有 ToolResult 的 ToolCall**；
   * 而 `validateForRequest()` 查的正是这个配对，**此后这个会话一句话都发不出去，
   * 只能 /clear**。触发条件很朴素：一批合计超预算 + 数据目录写不了。
   *
   * ⚠️ 这条测试**必须验 `validateForRequest()`**：光数结果条数的话，
   * 哪天有人改成"抛错前补一条空结果"也能骗过去，而那样的会话照样发不出去。
   */
  test("🔴 spill 目录写不了时：结果照样回填、会话不许卡死", async () => {
    const spillRoot = join(dataRoot, "spill");
    // 用一个**文件**占住 spill 目录 → mkdir(recursive) 必然 ENOTDIR。
    rmSync(spillRoot, { recursive: true, force: true });
    writeFileSync(spillRoot, "我不是目录", "utf8");

    try {
      const each = 25_000;
      const { results, conversation } = await runBatch({ 甲: each, 乙: each, 丙: each });

      // ① 每个 ToolCall 都得配得上一个 ToolResult——这是会话活着的前提。
      const calls = conversation.all().filter((m) => m.kind === MessageKind.ToolCall);
      assert.equal(calls.length, 3, "样本前提：模型确实叫了三个工具");
      assert.equal(results.length, 3, "🔴 少一条结果 = 留下孤儿 ToolCall = 会话卡死");

      // ② 🔴 最硬的那条：拿生产的那道校验去问，会话到底还发不发得出去。
      assert.doesNotThrow(
        () => conversation.validateForRequest(),
        "🔴 落盘失败之后这个会话再也发不出请求了，只能 /clear",
      );

      // ③ 闸不许因此失效：正文得被截断压回预算内，而不是原样灌进上下文。
      const total = results.reduce((sum, r) => sum + r.text.length, 0);
      assert.ok(
        total <= SPILL_TOTAL_CHARS,
        `落不了盘也要截断压回预算内，实际 ${total} > ${SPILL_TOTAL_CHARS}`,
      );
      // ④ 而且要让模型知道发生了什么，否则它以为工具就返回这么点东西。
      assert.ok(
        results.some((r) => /没能写到盘上/.test(r.text)),
        "🔴 静默截断 = 模型拿着半截结果当全部",
      );
      assert.ok(
        results.every((r) => r.spilloverPath === undefined),
        "根本没落成盘，就不许声称有落盘路径",
      );
    } finally {
      rmSync(spillRoot, { force: true });
    }
  });
});

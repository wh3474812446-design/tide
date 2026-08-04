/**
 * 程序化调用的测试 —— 第 86 项 + 第 124 项
 *
 * 重点在**钱和退出码**这两件对脚本最要紧的事：
 *   - 成本不完整时所有成本字段**整块消失**（不是变成 0）——变成 0 会被下游当"没花钱"
 *   - 退出码要能区分"我按了 Ctrl+C"／"撞上限"／"它自己失败了"
 *   - `end` 恒为事件流的最后一个事件
 *
 * 驱动方式：`runHeadlessUi` 的 `submit` 回调里把事件喂进去，最后发一个 `Idle`
 * （那是 `drainQueue` 排空时发的信号，也是"全都跑完了"的唯一可靠标志）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-headless-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const {
  runHeadlessUi,
  parseOutputFormat,
  extractAndValidate,
  validateAgainstSchema,
  schemaInstruction,
  OutputFormat,
  ExitCode,
  StopReason,
  COST_TICKS_PER_YUAN,
} = await import("./headless.ts");
const { Registry } = await import("../tools/define.ts");
const { ToolKind } = await import("../core/tool-registry.ts");
const { TideError } = await import("../errors.ts");
const { buildAskUserPicker } = await import("../commands/ask-user-panel.ts");
const { buildApprovalPicker } = await import("../commands/plan-approval.ts");

import type { AskResult } from "../commands/ask-user-panel.ts";
import type { PlanApproval } from "../tools/plan-tools.ts";

import type { CoreEvent, UsageReport } from "../core/port.ts";
import type { HeadlessRequest } from "./headless.ts";

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

function usage(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    inputTokens: 100,
    cacheReadTokens: 900,
    outputTokens: 50,
    totalTokens: 1050,
    costCny: 0.0123,
    incomplete: false,
    modelAlias: "main",
    ...overrides,
  };
}

/** 跑一次 headless，`events` 是这一次要喂进去的事件（末尾自动补 Idle）。 */
async function run(
  request: Partial<HeadlessRequest>,
  events: CoreEvent[],
): Promise<{ stdout: string; stderr: string; exitCode: number; stopReason: string }> {
  let stdout = "";
  let stderr = "";
  const headless = runHeadlessUi({
    request: { prompt: "干点什么", format: OutputFormat.Plain, ...request },
    sessionId: "sess-测试",
    submit: () => {
      for (const event of events) headless.ui.emit(event);
      // `Idle` 是收工信号——不发它，waitUntilExit 会一直挂着。
      headless.ui.emit({ kind: "turn_state", state: "idle" });
    },
    cancel: () => {},
    stdout: (c) => {
      stdout += c;
    },
    stderr: (c) => {
      stderr += c;
    },
  });
  await headless.waitUntilExit();
  const result = headless.result();
  return { stdout, stderr, exitCode: result.exitCode, stopReason: result.stopReason };
}

const say = (text: string): CoreEvent => ({ kind: "assistant_delta", text });
const done = (): CoreEvent => ({ kind: "turn_state", state: "done" });

// ── 三种输出格式（第 86 项）──────────────────────────────────────────

describe("第 86 项 · 三种输出格式", () => {
  test("plain：stdout 只有正文", async () => {
    const r = await run({ format: OutputFormat.Plain }, [say("答案是 42"), done()]);
    assert.equal(r.stdout, "答案是 42\n");
    assert.equal(r.exitCode, ExitCode.Ok);
  });

  test("plain：不掺 JSON、不掺思考过程", async () => {
    const r = await run({ format: OutputFormat.Plain }, [
      { kind: "thinking_delta", text: "让我想想…" },
      say("结论"),
      done(),
    ]);
    assert.equal(r.stdout, "结论\n");
    assert.doesNotMatch(r.stdout, /让我想想/, "思考过程不该进 plain 输出");
  });

  test("json：带 text／stopReason／sessionId／usage", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      say("答案"),
      { kind: "usage", usage: usage() },
      done(),
    ]);
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal(parsed["text"], "答案");
    assert.equal(parsed["stopReason"], StopReason.Done);
    assert.equal(parsed["sessionId"], "sess-测试", "🔴 sessionId 必须给：脚本要靠它接着聊");
    assert.ok(parsed["usage"]);
  });

  test("🔴 streaming-json：`end` 恒为最后一个事件，且带 spend", async () => {
    const r = await run({ format: OutputFormat.StreamingJson }, [
      say("一"),
      say("二"),
      { kind: "usage", usage: usage() },
      done(),
    ]);
    const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.at(-1)?.["type"], "end", "end 必须是最后一个事件");
    assert.ok(lines.at(-1)?.["spend"], "end 要带 spend");
    // 前面是逐行文本事件。
    assert.deepEqual(
      lines.filter((l) => l["type"] === "text").map((l) => l["text"]),
      ["一", "二"],
    );
  });

  test("--output-format 只认那三个，别的当场报错", () => {
    assert.equal(parseOutputFormat(undefined), OutputFormat.Plain, "不给就是 plain");
    assert.equal(parseOutputFormat("json"), OutputFormat.Json);
    assert.throws(() => parseOutputFormat("yaml"), /只能是/);
  });
});

// ── 计费字段语义（第 86 项）──────────────────────────────────────────

describe("🔴 第 86 项 · 计费字段语义", () => {
  test("输入只算未命中缓存的，缓存读取单列，total 才是全量", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      { kind: "usage", usage: usage({ inputTokens: 100, cacheReadTokens: 900, totalTokens: 1050 }) },
      done(),
    ]);
    const u = (JSON.parse(r.stdout) as { usage: Record<string, number> }).usage;
    assert.equal(u["inputTokens"], 100, "只算未命中缓存的");
    assert.equal(u["cacheReadTokens"], 900, "缓存读取单列");
    assert.equal(u["totalTokens"], 1050, "total 是全量");
  });

  test("多次调用累加，modelCalls 数轮次", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      { kind: "usage", usage: usage({ inputTokens: 10, outputTokens: 1 }) },
      { kind: "usage", usage: usage({ inputTokens: 20, outputTokens: 2 }) },
      done(),
    ]);
    const u = (JSON.parse(r.stdout) as { usage: Record<string, number> }).usage;
    assert.equal(u["inputTokens"], 30);
    assert.equal(u["outputTokens"], 3);
    assert.equal(u["modelCalls"], 2);
  });

  test("🔴 有一次归不上账 → 所有成本字段**整块消失**，不是变成 0", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      { kind: "usage", usage: usage({ costCny: 0.01 }) },
      { kind: "usage", usage: usage({ costCny: undefined, incomplete: true }) },
      done(),
    ]);
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal("cost" in parsed, false, "成本字段必须整块不出现——出现成 0 会被当成没花钱");
    const u = parsed["usage"] as Record<string, unknown>;
    assert.equal(u["usageIsIncomplete"], true, "要显式标脏（第 115 项）");
    /**
     * 🔴 **标脏必须带原因**（2026-08-01 全量 review 查出）。
     *
     * `usage-ledger.ts` 那个字段的注释白纸黑字写着「要能说清楚"为什么这笔账不准"，
     * 不然用户只看到一个布尔值」，而 `add()` 里**最常见的那条路**
     * （某次调用报了不准 / 没回传费用）只置了布尔位、一个原因都没留。
     * 于是唯一的原因生产者是 `--best-of-n` / `--check` 那两句，
     * 走普通路径时输出里就是个光杆 `usageIsIncomplete: true`。
     *
     * 这条测试盯的是**原因真的到达输出**——不到达等于没写。
     */
    const reasons = u["usageIncompleteReasons"];
    assert.ok(Array.isArray(reasons) && reasons.length > 0, "🔴 只有布尔位、没有原因");
    assert.match(
      (reasons as string[]).join("｜"),
      /不完整|没有回传费用/u,
      "原因要说人话，能让人判断是等下次还是去配价格",
    );
    // token 数照给：那部分是准的，不该跟着成本一起消失。
    assert.equal(u["inputTokens"], 200);
  });

  test("全都归上账时成本字段在，且整数刻度与人看的那份一致", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      { kind: "usage", usage: usage({ costCny: 0.5 }) },
      { kind: "usage", usage: usage({ costCny: 0.25 }) },
      done(),
    ]);
    const parsed = JSON.parse(r.stdout) as { cost: { costTicks: number; costYuan: number } };
    assert.equal(parsed.cost.costTicks, 0.75 * COST_TICKS_PER_YUAN, "整数 tick 累加");
    assert.equal(parsed.cost.costYuan, 0.75);
    assert.equal(Number.isInteger(parsed.cost.costTicks), true, "tick 必须是整数");
  });

  test("🔴 整数刻度能挡住浮点累加误差", async () => {
    // 0.1 加十次，浮点直接加会得到 0.9999999999999999。
    const events: CoreEvent[] = [];
    for (let i = 0; i < 10; i += 1) events.push({ kind: "usage", usage: usage({ costCny: 0.1 }) });
    events.push(done());
    const r = await run({ format: OutputFormat.Json }, events);
    const parsed = JSON.parse(r.stdout) as { cost: { costTicks: number; costYuan: number } };
    assert.equal(parsed.cost.costTicks, COST_TICKS_PER_YUAN, "十个 0.1 元应该正好是 1 元的 tick 数");
    assert.equal(parsed.cost.costYuan, 1, "换算回来要正好是 1，不是 0.9999999999999999");
  });

  test("按模型分账（第 115 项）", async () => {
    const r = await run({ format: OutputFormat.Json }, [
      { kind: "usage", usage: usage({ modelAlias: "main" }) },
      { kind: "usage", usage: usage({ modelAlias: "small" }) },
      { kind: "usage", usage: usage({ modelAlias: "small" }) },
      done(),
    ]);
    const byModel = (JSON.parse(r.stdout) as { byModel: Record<string, { modelCalls: number }> })
      .byModel;
    assert.equal(byModel["main"]?.modelCalls, 1);
    assert.equal(byModel["small"]?.modelCalls, 2);
  });
});

// ── 退出码（第 86 项：区分被谁杀）─────────────────────────────────────

describe("🔴 第 86 项 · 退出码要区分收场方式", () => {
  test("正常收工 → 0", async () => {
    const r = await run({}, [say("好了"), done()]);
    assert.equal(r.exitCode, ExitCode.Ok);
  });

  test("撞回合上限 → 70，且 stderr 说清活儿可能没干完", async () => {
    const r = await run({}, [
      say("干了一半"),
      { kind: "turn_state", state: "hit_turn_limit", detail: "调了 40 次" },
    ]);
    assert.equal(r.exitCode, ExitCode.TurnLimit);
    assert.equal(r.stopReason, StopReason.TurnLimit);
    assert.match(r.stderr, /回合上限/);
    assert.match(r.stderr, /没干完/, "不能让脚本以为这是成功");
  });

  test("失败 → 1，原因进 stderr", async () => {
    const r = await run({}, [{ kind: "turn_state", state: "failed", detail: "模型接口 500" }]);
    assert.equal(r.exitCode, ExitCode.Failure);
    assert.match(r.stderr, /模型接口 500/);
  });

  test("被取消 → 130（SIGINT 的惯例值）", async () => {
    const r = await run({}, [{ kind: "turn_state", state: "cancelled" }]);
    assert.equal(r.exitCode, ExitCode.Interrupted);
  });

  test("🔴 第 8 项：吐了半截才失败要撤回——攒着的文字必须清掉", async () => {
    const r = await run({ format: OutputFormat.Plain }, [
      say("这半句是坏的"),
      { kind: "turn_state", state: "rolled_back" },
      say("这是重发之后的"),
      done(),
    ]);
    assert.equal(r.stdout, "这是重发之后的\n");
    assert.doesNotMatch(r.stdout, /这半句是坏的/, "撤回了就不该出现在输出里");
  });
});

// ── 没人值守时的那道闸 ───────────────────────────────────────────────

describe("🔴 第 86 项 · headless 里没有人", () => {
  test("要人确认的权限请求一律拒绝，且把这件事说出来", async () => {
    let stderr = "";
    const headless = runHeadlessUi({
      request: { prompt: "x", format: OutputFormat.Plain },
      sessionId: "s",
      submit: () => headless.ui.emit({ kind: "turn_state", state: "idle" }),
      cancel: () => {},
      stdout: () => {},
      stderr: (c) => {
        stderr += c;
      },
    });
    const decision = await headless.ui.requestPermission({
      toolName: "run_command",
      summary: "跑 rm -rf /",
      immune: false,
      forbidAlways: true,
      reason: "命中危险命令表",
    });
    assert.equal(decision, "deny", "🔴 没人的时候只能拒绝，绝不能因为没人在就放行");
    assert.match(stderr, /没人能确认/);
    assert.match(stderr, /--allow/, "要告诉用户正确的放行姿势是显式规则");
    await headless.waitUntilExit();
  });

  /**
   * 🔴 **不许让模型在无人看管时自批自己的计划。**
   *
   * ⚠️ 这条测试 2026-08-02 重写过。原来它调的是 `headless.ui.requestPlanApproval(...)`——
   * 而那个 port 方法**全项目零调用点**，两处实现都硬返回 reject
   *（已拍板清掉）。**测一个生产上没人走的方法，等于没测。**
   *
   * 现在打的是真实那条路：
   * `exit_plan_mode` → `deps.requestApproval` → `start.ts` 的 `openApprovalPanel`
   * → `running.openPicker(buildApprovalPicker(...))` → headless 的 `openPicker` 走 `onCancel`。
   *
   * 判据是**解析成 `dismissed`**——「关掉面板 ≠ 批准，也 ≠ 放弃」，什么都不改。
   * 只要不是 `approved`，模型就没能自批。
   */
  test("🔴 计划审批面板在程序化调用里不许解析成「批准」", async () => {
    const headless = runHeadlessUi({
      request: { prompt: "x", format: OutputFormat.Plain },
      sessionId: "s",
      submit: () => headless.ui.emit({ kind: "turn_state", state: "idle" }),
      cancel: () => {},
      stdout: () => {},
      stderr: () => {},
    });

    const answer = await new Promise<PlanApproval>((resolve) => {
      headless.openPicker(
        buildApprovalPicker({ text: "1. 干活" }, resolve),
      );
    });

    assert.notEqual(answer.kind, "approved", "🔴 无人看管时自批了自己的计划");
    assert.equal(answer.kind, "dismissed", "关掉面板既不是批准也不是放弃，什么都不改");
    await headless.waitUntilExit();
  });

  // ── P0-11：openPicker 曾经只写一句 stderr，从不 resolve ──────────

  test("🔴 P0-11：弹不出面板要走取消路径，不是永久挂死", async () => {
    let stderr = "";
    const headless = runHeadlessUi({
      request: { prompt: "x", format: OutputFormat.Plain },
      sessionId: "s",
      submit: () => headless.ui.emit({ kind: "turn_state", state: "idle" }),
      cancel: () => {},
      stdout: () => {},
      stderr: (c) => {
        stderr += c;
      },
    });

    // 造一次真实的「问用户」：模型调它 → 建面板 → 等一个只有回调才兑现的 Promise。
    // 曾经这里 `await` 永远不返回：`tide -p` 卡死，无人值守的 cron／CI 直接停住。
    const asked = new Promise<AskResult>((resolve) => {
      headless.openPicker(
        buildAskUserPicker(
          [
            {
              question: "用哪个库？",
              header: "选库",
              options: [
                { label: "甲库", description: "轻，但功能少" },
                { label: "乙库", description: "全，但重" },
              ],
            },
          ],
          resolve,
        ),
      );
    });

    // 🔴 判据是「它真的会返回」。挂死的话这里会超时——**等不到就是没修好**。
    const result = await Promise.race([
      asked,
      new Promise<"挂死了">((r) => setTimeout(() => r("挂死了"), 2000)),
    ]);

    assert.notEqual(result, "挂死了", "🔴 headless 里弹面板 = 永久挂起，这正是 P0-11");
    assert.equal(typeof result === "object" && result.cancelled, true, "按「用户没有回答」处理");
    assert.match(stderr, /没人能回答/, "这件事要说出来，不许静默");
    await headless.waitUntilExit();
  });
});

// ── 第 124 项：结构化输出 ────────────────────────────────────────────

describe("第 124 项 · 结构化输出", () => {
  const schema = {
    type: "object",
    required: ["名字", "数量"],
    properties: {
      名字: { type: "string" },
      数量: { type: "integer" },
    },
  };

  test("合规：输出被规范化成纯 JSON", async () => {
    const r = await run({ format: OutputFormat.Plain, outputSchema: schema }, [
      say('好的，结果是：\n```json\n{"名字": "甲", "数量": 3}\n```'),
      done(),
    ]);
    assert.equal(r.exitCode, ExitCode.Ok);
    // 寒暄和围栏都被剥掉了，只剩 JSON。
    assert.deepEqual(JSON.parse(r.stdout.trim()), { 名字: "甲", 数量: 3 });
  });

  test("🔴 缺必填字段 → 退出码 66，原因进 stderr", async () => {
    const r = await run({ format: OutputFormat.Plain, outputSchema: schema }, [
      say('{"名字": "甲"}'),
      done(),
    ]);
    assert.equal(r.exitCode, ExitCode.SchemaViolation);
    assert.equal(r.stopReason, StopReason.SchemaViolation);
    assert.match(r.stderr, /数量/, "要指出是哪个字段的问题");
  });

  test("类型不对 → 66", async () => {
    const r = await run({ format: OutputFormat.Plain, outputSchema: schema }, [
      say('{"名字": "甲", "数量": "三"}'),
      done(),
    ]);
    assert.equal(r.exitCode, ExitCode.SchemaViolation);
  });

  test("json 格式里把违规原因一并给出来", async () => {
    const r = await run({ format: OutputFormat.Json, outputSchema: schema }, [
      say("我不想输出 JSON"),
      done(),
    ]);
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal(parsed["stopReason"], StopReason.SchemaViolation);
    assert.ok(parsed["schemaProblem"], "要带上具体哪里不合");
  });

  test("抠 JSON：裸的、带围栏的、前后有寒暄的都能抠出来", () => {
    for (const raw of [
      '{"a":1}',
      '```json\n{"a":1}\n```',
      '```\n{"a":1}\n```',
      '好的：{"a":1} 就这样',
    ]) {
      const r = extractAndValidate(raw, { type: "object" });
      assert.equal(r.ok, true, `这个抠不出来：${raw}`);
    }
    assert.equal(extractAndValidate("压根没有 JSON", { type: "object" }).ok, false);
  });
});

describe("第 124 项 · 校验器", () => {
  test("基本类型", () => {
    assert.equal(validateAgainstSchema("x", { type: "string" }, "$"), undefined);
    assert.match(validateAgainstSchema(1, { type: "string" }, "$") ?? "", /要 string/);
    assert.equal(validateAgainstSchema(null, { type: "null" }, "$"), undefined);
    assert.equal(validateAgainstSchema([], { type: "array" }, "$"), undefined);
  });

  test("integer 和 number 分得开", () => {
    assert.equal(validateAgainstSchema(3, { type: "integer" }, "$"), undefined);
    assert.match(validateAgainstSchema(3.5, { type: "integer" }, "$") ?? "", /有小数/);
    assert.equal(validateAgainstSchema(3.5, { type: "number" }, "$"), undefined);
  });

  test("enum", () => {
    assert.equal(validateAgainstSchema("甲", { enum: ["甲", "乙"] }, "$"), undefined);
    assert.match(validateAgainstSchema("丙", { enum: ["甲", "乙"] }, "$") ?? "", /只能是/);
  });

  test("嵌套对象和数组，报错要带路径", () => {
    const s = {
      type: "object",
      properties: { 列表: { type: "array", items: { type: "object", required: ["id"] } } },
    };
    assert.equal(validateAgainstSchema({ 列表: [{ id: 1 }] }, s, "$"), undefined);
    const problem = validateAgainstSchema({ 列表: [{ id: 1 }, {}] }, s, "$");
    assert.match(problem ?? "", /\$\.列表\[1\]/, "要指出是第几个元素");
  });

  test("additionalProperties: false 时多余字段要报", () => {
    const s = { type: "object", properties: { a: { type: "number" } }, additionalProperties: false };
    assert.match(validateAgainstSchema({ a: 1, b: 2 }, s, "$") ?? "", /多了不该有的字段 b/);
  });

  test("🔴 碰到不支持的关键字要明说，不许默默当通过", () => {
    // 静默放过 = 调用方以为校验过了，其实那条约束从没生效。
    const problem = validateAgainstSchema({ a: 1 }, { type: "object", minProperties: 5 }, "$");
    assert.match(problem ?? "", /minProperties/);
    assert.match(problem ?? "", /不支持/);
  });

  test("给模型的结构说明里要说清「只输出 JSON」", () => {
    const text = schemaInstruction({ type: "object" });
    assert.match(text, /只输出那个 JSON/);
    assert.match(text, /不要加寒暄/);
  });
});

// ── 第 86 项：--best-of-n ────────────────────────────────────────────

describe("第 86 项 · --best-of-n", () => {
  test("候选数钳在 2–10", async () => {
    const { clampBestOfN } = await import("./headless.ts");
    assert.equal(clampBestOfN(1), 2, "小于 2 抬到 2");
    assert.equal(clampBestOfN(3), 3);
    assert.equal(clampBestOfN(99), 10, "大于 10 压到 10");
    assert.equal(clampBestOfN(3.7), 3, "小数截断");
  });

  test("🔴 指令里必须交代 isolation: worktree——不隔离就是互相覆盖", async () => {
    const { bestOfNInstruction } = await import("./headless.ts");
    const text = bestOfNInstruction(3);
    assert.match(text, /worktree/, "不说这条，几个候选会改同一批文件");
    assert.match(text, /互相覆盖/, "要说清为什么不能省");
    assert.match(text, /3 个候选/);
    assert.match(text, /同一轮里/, "要让它并行发，不然 N 倍时间");
  });

  test("评比标准和「先摆对照表」都写进提示词了", async () => {
    const { bestOfNInstruction } = await import("./headless.ts");
    const text = bestOfNInstruction(2);
    assert.match(text, /正确性/);
    assert.match(text, /代码质量/);
    assert.match(text, /安全性/);
    assert.match(text, /正确性优先/, "评比标准里明确要求正确性压过风格");
    assert.match(text, /超出任务范围的多余改动要算减分/);
    assert.match(text, /对照表/);
  });

  test("🔴 指令拼在提问**前面**，结构说明拼在**后面**", async () => {
    // 顺序即语义：best-of-n 讲"这一次怎么干"（先立规矩），
    // 结构说明讲"结果长什么样"（后提要求）。
    let submitted = "";
    const headless = runHeadlessUi({
      request: {
        prompt: "把登录页做出来",
        format: OutputFormat.Plain,
        bestOfN: 3,
        outputSchema: { type: "object" },
      },
      sessionId: "s",
      submit: (text) => {
        submitted = text;
        headless.ui.emit({ kind: "assistant_delta", text: '{"a":1}' });
        headless.ui.emit({ kind: "turn_state", state: "done" });
        headless.ui.emit({ kind: "turn_state", state: "idle" });
      },
      cancel: () => {},
      stdout: () => {},
      stderr: () => {},
    });
    await headless.waitUntilExit();

    const bonAt = submitted.indexOf("多路候选取最优");
    const taskAt = submitted.indexOf("把登录页做出来");
    const schemaAt = submitted.indexOf("输出格式（硬要求）");
    assert.ok(bonAt >= 0 && taskAt >= 0 && schemaAt >= 0, "三段都该在");
    assert.ok(bonAt < taskAt, "best-of-n 指令要在提问前面");
    assert.ok(taskAt < schemaAt, "结构说明要在提问后面");
  });
});

// ── 第 86 项：工具白／黑名单 ─────────────────────────────────────────

describe("🔴 第 86 项 · 工具白／黑名单", () => {
  function registryWith(): InstanceType<typeof Registry> {
    const registry = new Registry();
    for (const [kind, name] of [
      [ToolKind.Read, "read_file"],
      [ToolKind.Write, "write_file"],
      [ToolKind.Shell, "run_command"],
    ] as const) {
      registry.register({
        kind,
        name,
        displayName: name,
        description: "测试用",
        parameters: { type: "object", properties: {} },
        capabilities: { readOnly: true, concurrencySafe: true },
        execute: async () => "跑过了",
      });
    }
    return registry;
  }

  const ctx = {
    workspaceRoot: dataRoot,
    permissionMode: "default" as const,
    signal: new AbortController().signal,
    turn: 1,
  };

  const call = (toolName: string) => ({
    kind: "tool_call" as const,
    id: "m1",
    turn: 1,
    ts: "",
    callId: "c1",
    toolName,
    argumentsJson: "{}",
  });

  test("白名单：清单里只剩白名单里的", () => {
    const registry = registryWith();
    registry.setToolFilter({ allow: ["read_file"] });
    assert.deepEqual(
      registry.schemas("default").map((s) => s.name),
      ["read_file"],
    );
  });

  test("黑名单：剔掉指定的", () => {
    const registry = registryWith();
    registry.setToolFilter({ deny: ["write_file"] });
    assert.deepEqual(
      registry.schemas("default").map((s) => s.name).sort(),
      ["read_file", "run_command"],
    );
  });

  test("顺序即语义：先白名单收窄再黑名单剔除（与第 62 项一致）", () => {
    const registry = registryWith();
    registry.setToolFilter({ allow: ["read_file", "write_file"], deny: ["write_file"] });
    assert.deepEqual(
      registry.schemas("default").map((s) => s.name),
      ["read_file"],
    );
  });

  test("🔴 光从清单里摘掉不够——执行这一关也要拦住", async () => {
    // 模型可能从上下文里记住一个工具名然后照着调。只藏不拦等于名单没设。
    const registry = registryWith();
    registry.setToolFilter({ deny: ["write_file"] });
    await assert.rejects(
      () => registry.execute(call("write_file"), ctx),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, /名单/);
        return true;
      },
    );
    // 名单内的照常能跑。
    const ok = await registry.execute(call("read_file"), ctx);
    assert.match(ok.text, /跑过了/);
  });

  test("解除名单之后恢复原样", () => {
    const registry = registryWith();
    registry.setToolFilter({ allow: ["read_file"] });
    registry.setToolFilter(undefined);
    assert.equal(registry.schemas("default").length, 3);
  });
});

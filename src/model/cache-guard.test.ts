/**
 * 缓存破坏归因 + 睡眠兜底的测试 —— 第 116 项 + 第 176 项
 *
 * 第 116 项那条最要紧的性质是**指名道姓**：不能只说"缓存掉了"，
 * 要说出"是哪个工具的说明书变了"——笔记里那个 77% 就是这一类。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-cache-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const {
  CacheGuard,
  attribute,
  fingerprint,
  CACHE_MIN_INPUT_TOKENS,
} = await import("./cache-guard.ts");
const { checkGap, SLEEP_GAP_THRESHOLD_MS, CLOCK_DRIFT_TOLERANCE_MS } = await import(
  "../background/sleep-guard.ts"
);
const { createMessage } = await import("../core/message.ts");

import type { ToolSchema } from "./provider.ts";

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

function tool(name: string, description: string): ToolSchema {
  return { name, description, parameters: { type: "object", properties: {} } };
}

function request(options: { system?: string; tools?: ToolSchema[]; userText?: string } = {}) {
  return {
    messages: [
      createMessage.system(0, options.system ?? "你是 Tide"),
      createMessage.user(0, options.userText ?? "帮我改个文件"),
    ],
    tools: options.tools ?? [tool("read_file", "读文件"), tool("write_file", "写文件")],
  };
}

// ── 归因（第 116 项）────────────────────────────────────────────────

describe("第 116 项 · 前缀指纹", () => {
  test("同样的请求指纹一致（不然每次都误报）", () => {
    const a = fingerprint(request());
    const b = fingerprint(request());
    assert.equal(a.system, b.system);
    assert.equal(a.messageHead, b.messageHead);
    assert.deepEqual([...a.tools], [...b.tools]);
  });

  test("🔴 工具说明书是**逐个**哈希的——整体哈希说不出是哪个变了", () => {
    const a = fingerprint(request());
    const b = fingerprint(request({ tools: [tool("read_file", "读文件（改了描述）"), tool("write_file", "写文件")] }));
    assert.notEqual(a.tools.get("read_file"), b.tools.get("read_file"), "变了的那个要不一样");
    assert.equal(a.tools.get("write_file"), b.tools.get("write_file"), "没变的那个要一样");
  });
});

describe("第 116 项 · 归因说得出是谁改的", () => {
  test("🔴 指名道姓说出是哪个工具的说明书变了（77% 的破坏是这一类）", () => {
    const prev = fingerprint(request());
    const next = fingerprint(
      request({ tools: [tool("read_file", "读文件——今天是 2026-07-28"), tool("write_file", "写文件")] }),
    );
    const result = attribute(prev, next);
    const all = result.details.join("\n");
    assert.match(all, /read_file/, "必须点出名字");
    assert.doesNotMatch(all, /write_file 的说明书/, "没变的不该被冤枉");
    assert.match(all, /77%/, "要带上那条依据，帮人建立判断");
    assert.match(all, /第 78c 项/, "要指路到对应的预防规矩");
  });

  test("系统提示词变了要单独报，并指回第 16 项", () => {
    const prev = fingerprint(request({ system: "你是 Tide" }));
    const next = fingerprint(request({ system: "你是 Tide（今天 7 月 28 日）" }));
    const all = attribute(prev, next).details.join("\n");
    assert.match(all, /系统提示词变了/);
    assert.match(all, /第 16 项/);
  });

  test("工具清单多了／少了分别报，并猜到是 MCP", () => {
    const base = [tool("read_file", "读文件")];
    const more = attribute(
      fingerprint(request({ tools: base })),
      fingerprint(request({ tools: [...base, tool("mcp__x__y", "某个 MCP 工具")] })),
    );
    assert.match(more.details.join("\n"), /多了/);
    assert.match(more.details.join("\n"), /MCP/, "最常见的原因要提一句");

    const less = attribute(
      fingerprint(request({ tools: [...base, tool("extra", "多的")] })),
      fingerprint(request({ tools: base })),
    );
    assert.match(less.details.join("\n"), /少了/);
  });

  test("🔴 顺序变了也要报——哈希一样但前缀字节全变", () => {
    const a = [tool("a", "甲"), tool("b", "乙")];
    const b = [tool("b", "乙"), tool("a", "甲")];
    const result = attribute(fingerprint(request({ tools: a })), fingerprint(request({ tools: b })));
    assert.match(result.details.join("\n"), /顺序变了/);
  });

  test("对话头部变了要报，并指回第 14 项（压缩前缀一致）", () => {
    const prev = fingerprint(request({ userText: "第一句" }));
    const next = fingerprint(request({ userText: "换了一句" }));
    const all = attribute(prev, next).details.join("\n");
    assert.match(all, /对话头部变了/);
    assert.match(all, /第 14 项/);
  });

  test("🔴 前缀一个字节没变时**如实说不知道**，不编一个原因", () => {
    const same = fingerprint(request());
    const result = attribute(same, fingerprint(request()));
    assert.equal(result.details.length, 0);
    assert.match(result.summary, /一个字节都没变/);
    assert.match(result.summary, /不在我们这边/, "要说清方向，别让人白查");
  });
});

// ── 哨兵的触发条件 ──────────────────────────────────────────────────

describe("第 116 项 · 什么时候才报", () => {
  const HIGH = { inputTokens: 1000, cacheReadTokens: 9000 }; // 命中 90%
  const LOW = { inputTokens: 9500, cacheReadTokens: 500 }; // 命中 5%

  test("第一次调用不报（没有可比的上一次）", () => {
    const guard = new CacheGuard("t1");
    guard.record(request());
    assert.equal(guard.observe(HIGH), undefined);
  });

  test("🔴 命中率从高掉到低 → 报，并带上前后百分比", () => {
    const guard = new CacheGuard("t2");
    guard.record(request());
    guard.observe(HIGH);
    guard.record(request({ tools: [tool("read_file", "改了"), tool("write_file", "写文件")] }));
    const report = guard.observe(LOW);
    assert.ok(report, "该报");
    assert.match(report, /90%/);
    assert.match(report, /5%/);
    assert.match(report, /read_file/);
  });

  test("命中率一直高：不报", () => {
    const guard = new CacheGuard("t3");
    guard.record(request());
    guard.observe(HIGH);
    guard.record(request());
    assert.equal(guard.observe(HIGH), undefined);
  });

  test("命中率一直低（会话刚开头）：不报——那不叫骤降", () => {
    const guard = new CacheGuard("t4");
    guard.record(request());
    guard.observe(LOW);
    guard.record(request());
    assert.equal(guard.observe(LOW), undefined);
  });

  test("输入太小时不报（缓存本来就不生效，报了是噪音）", () => {
    const guard = new CacheGuard("t5");
    guard.record(request());
    guard.observe(HIGH);
    guard.record(request({ tools: [tool("read_file", "改了")] }));
    const tiny = { inputTokens: CACHE_MIN_INPUT_TOKENS - 100, cacheReadTokens: 0 };
    assert.equal(guard.observe(tiny), undefined);
  });

  test("🔴 报告要落盘（第 116 项：写本地日志，事后能翻）", () => {
    const guard = new CacheGuard("t6");
    guard.resetReport();
    guard.record(request());
    guard.observe(HIGH);
    guard.record(request({ tools: [tool("read_file", "改了描述"), tool("write_file", "写文件")] }));
    const report = guard.observe(LOW);
    assert.ok(report);
    const onDisk = readFileSync(guard.reportPath, "utf8");
    assert.match(onDisk, /read_file/, "落盘的内容要能指名道姓");
    assert.match(onDisk, /\d{4}-\d{2}-\d{2}T/, "要带时间戳，不然分不清哪次");
  });

  test("没 record 就 observe 不该炸（调用顺序错了也别崩）", () => {
    const guard = new CacheGuard("t7");
    assert.equal(guard.observe(HIGH), undefined);
  });
});

// ── 第 176 项：睡眠兜底 ─────────────────────────────────────────────

describe("第 176 项 · 睡眠零成本兜底", () => {
  test("正常的短任务：不报", () => {
    const started = { wall: 1_000_000, monotonic: 5_000 };
    const current = { wall: 1_000_000 + 30_000, monotonic: 5_000 + 30_000 };
    const v = checkGap(started, current, "构建");
    assert.equal(v.suspectedSleep, false);
    assert.equal(v.notice, undefined);
  });

  test("跑了很久但两个时钟同步前进（真的在跑）：不报", () => {
    const long = SLEEP_GAP_THRESHOLD_MS * 3;
    const started = { wall: 0, monotonic: 0 };
    const current = { wall: long, monotonic: long };
    assert.equal(checkGap(started, current, "长构建").suspectedSleep, false);
  });

  test("🔴 挂钟跑了很久、单调钟没跟上 → 标「可能已中断」", () => {
    const started = { wall: 0, monotonic: 0 };
    // 挂钟过了 30 分钟，程序只跑了 1 分钟。
    const current = { wall: 30 * 60_000, monotonic: 60_000 };
    const v = checkGap(started, current, "夜间构建");
    assert.equal(v.suspectedSleep, true);
    assert.match(v.notice ?? "", /可能已中断/);
    // 🔴 措辞不能是断定。
    assert.doesNotMatch(v.notice ?? "", /已经中断了|确实中断/);
    assert.match(v.notice ?? "", /夜间构建/, "要说清是哪个任务");
    assert.match(v.notice ?? "", /重跑一次/, "要给出下一步怎么办");
    assert.match(v.notice ?? "", /没有替你做任何撤销或重试/, "要说清 Tide 没自动处理");
  });

  test("时钟分歧没超容差：不报（正常漂移不该误报）", () => {
    const started = { wall: 0, monotonic: 0 };
    const current = {
      wall: SLEEP_GAP_THRESHOLD_MS * 2,
      monotonic: SLEEP_GAP_THRESHOLD_MS * 2 - (CLOCK_DRIFT_TOLERANCE_MS - 1000),
    };
    assert.equal(checkGap(started, current, "x").suspectedSleep, false);
  });

  test("时间倒流（改系统时钟）不该算出负数", () => {
    const v = checkGap({ wall: 1000, monotonic: 1000 }, { wall: 0, monotonic: 0 }, "x");
    assert.equal(v.elapsedMs, 0);
    assert.equal(v.driftMs, 0);
    assert.equal(v.suspectedSleep, false);
  });
});

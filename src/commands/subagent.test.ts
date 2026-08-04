/**
 * `/subagent` 的测试 —— 第 253 项
 *
 * 断言的是**值和行为**，不是"没抛异常"：
 * 读不出来的记录报没报数、结论截没截断且说没说清、捞回来的走的是 `insert` 还是 `prompt`。
 *
 * 🔴 这条命令最容易坏的地方**不是列表**，是**假的肯定答复**（坑 20）：
 * 存档里有记录但一条都认不出来时，说成「还没派过子助手」就是骗人。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { MAX_INSERT_CHARS, buildInsert, makeSubagentCommand, parseRecords } from "./subagent.ts";
import type { CommandOutcome } from "./commands.ts";

/** 一条形状完整的记录。 */
function rec(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: "探索",
    task: "查一下密钥是从哪读的",
    detail: "读的是 config/credentials.ts，走 0600 的文件。",
    ok: true,
    rounds: 3,
    finishedAt: "2026-08-04T10:23:00.000Z",
    toolsUsed: ["read_file", "run_command"],
    ...over,
  };
}

function cmd(records: readonly unknown[], sessionPath = "C:\\tmp\\s.jsonl") {
  return makeSubagentCommand({ records: () => records, sessionPath: () => sessionPath });
}

describe("第 253 项 · 认存档里的子助手记录", () => {
  test("形状完整的认得出来，字段原样带过来", () => {
    const { usable, unreadable } = parseRecords([rec()]);
    assert.equal(unreadable, 0);
    assert.equal(usable.length, 1);
    assert.equal(usable[0]?.agent, "探索");
    assert.equal(usable[0]?.rounds, 3);
    assert.deepEqual(usable[0]?.toolsUsed, ["read_file", "run_command"]);
  });

  test("🔴 缺 detail（结论本身）的记录算读不出来——捞回来也没东西可捞", () => {
    const { usable, unreadable } = parseRecords([rec({ detail: undefined })]);
    assert.equal(usable.length, 0);
    assert.equal(unreadable, 1, "🔴 得报数，不许静默丢");
  });

  test("🔴 缺 ok 时按**失败**算（把来历不明的记录说成成功更糟）", () => {
    const { usable } = parseRecords([rec({ ok: undefined })]);
    assert.equal(usable[0]?.ok, false);
  });

  test("🔴 垃圾条目逐条报数，不影响好的那些", () => {
    const { usable, unreadable } = parseRecords([rec(), null, "字符串", 42, rec({ agent: "" })]);
    assert.equal(usable.length, 1, "好的那条要留下");
    assert.equal(unreadable, 4, "🔴 四条坏的都要计数");
  });

  test("toolsUsed 里混进非字符串时只筛掉那几个，不整条作废", () => {
    const { usable } = parseRecords([rec({ toolsUsed: ["read_file", 7, null] })]);
    assert.deepEqual(usable[0]?.toolsUsed, ["read_file"]);
  });
});

describe("🔴 第 253 项 · 不许给假的肯定答复（坑 20）", () => {
  test("🔴 有记录但一条都读不出来 → 必须说「读不出来」，不是「还没派过」", () => {
    const out = cmd([null, "坏的", 3]).run("") as CommandOutcome;
    assert.equal(out.kind, "notice");
    const text = (out as { text: string }).text;
    assert.match(text, /3 条/, "🔴 得说清有几条");
    assert.match(text, /读不出来/);
    assert.ok(!/还没派过/.test(text), "🔴 这句话在这里是假的");
  });

  test("真的一条记录都没有 → 才说「还没派过」", () => {
    const out = cmd([]).run("") as CommandOutcome;
    assert.equal(out.kind, "notice");
    assert.match((out as { text: string }).text, /还没派过/);
  });

  test("🔴 读存档抛错 → 报错，不装作「没有子助手」", () => {
    const broken = makeSubagentCommand({
      records: () => {
        throw new Error("文件被删了");
      },
      sessionPath: () => "x",
    });
    const out = broken.run("") as CommandOutcome;
    assert.equal(out.kind, "error");
    assert.match((out as { text: string }).text, /文件被删了/, "得带上真实原因");
  });

  test("🔴 能列出来的同时，读不出来的那几条也要在副标题里说出来", () => {
    const out = cmd([rec(), null, null]).run("") as CommandOutcome;
    assert.equal(out.kind, "picker");
    const picker = (out as { picker: { subtitle: string; options: unknown[] } }).picker;
    assert.equal(picker.options.length, 1);
    assert.match(picker.subtitle, /2 条/, "🔴 静默少列 = 用户以为就这一个");
  });
});

describe("第 253 项 · 捞回来的形态", () => {
  test("🔴 走 insert（进输入框）而不是 prompt（当场发一轮）", () => {
    const out = cmd([rec()]).run("") as CommandOutcome;
    assert.equal(out.kind, "picker");
    const chosen = (
      out as { picker: { onChoose(v: string): CommandOutcome } }
    ).picker.onChoose("0");
    assert.equal(
      chosen.kind,
      "insert",
      "🔴 用 prompt 的话就替用户按了回车——花钱且不给反悔的机会",
    );
    assert.match((chosen as { text: string }).text, /读的是 config\/credentials\.ts/);
  });

  test("选中一个不存在的下标 → 报错，不返回空内容", () => {
    const out = cmd([rec()]).run("") as CommandOutcome;
    const chosen = (
      out as { picker: { onChoose(v: string): CommandOutcome } }
    ).picker.onChoose("99");
    assert.equal(chosen.kind, "error");
  });

  test("失败收场的子助手要在标题里标出来（别让人拿失败的结论当结论）", () => {
    const text = buildInsert(parseRecords([rec({ ok: false })]).usable[0]!, "s.jsonl");
    assert.match(text, /失败收场/);
  });

  test("成功的不加那句", () => {
    const text = buildInsert(parseRecords([rec()]).usable[0]!, "s.jsonl");
    assert.ok(!/失败收场/.test(text));
  });

  test("元信息带上任务、轮数、用过的工具", () => {
    const text = buildInsert(parseRecords([rec()]).usable[0]!, "s.jsonl");
    assert.match(text, /查一下密钥是从哪读的/);
    assert.match(text, /3 轮/);
    assert.match(text, /read_file/);
  });

  test("🔴 结论太长要截断，**并且说清截掉多少 + 完整的在哪**", () => {
    const long = "很长的结论。".repeat(2000);
    const text = buildInsert(
      parseRecords([rec({ detail: long })]).usable[0]!,
      "C:\\tmp\\sess.jsonl",
    );
    assert.ok(text.length < long.length, "得截断");
    assert.match(text, new RegExp(String(long.length)), "🔴 得说出原文有多少字");
    assert.match(text, new RegExp(String(MAX_INSERT_CHARS)), "得说出捞了多少");
    assert.match(text, /sess\.jsonl/, "🔴 得指出完整的那份在哪，否则截断就是净损失");
  });

  test("没超长时不该出现那句截断说明", () => {
    const text = buildInsert(parseRecords([rec()]).usable[0]!, "s.jsonl");
    assert.ok(!/只捞了前/.test(text));
  });
});

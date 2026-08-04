/**
 * 盯输出 / 定时任务 两个工具的行为测试 —— 第 87 项 + 第 129 项
 *
 * 🔴 **T-10：`background-tools.ts` 此前"加载了但行为零测试"**——被 import 过、被注册过，
 * 但**从来没有任何测试真的执行过它**。同一批里的 `search-tools.ts` 就是这么藏住一个死锁的。
 *
 * 这两个工具的共同要害是**分派**：`action` 一个字写错，走到哪条分支全看它。
 * 分派写歪了不会报错，只会让模型以为自己起了个 monitor、其实什么都没起。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { makeMonitorTool, makeScheduleTool } from "./background-tools.ts";
import { BackgroundTasks } from "./tasks.ts";
import { PermissionMode } from "../core/port.ts";
import type { ToolContext } from "../core/tool-registry.ts";

function ctx(): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    permissionMode: PermissionMode.Default,
    signal: new AbortController().signal,
    turn: 1,
  };
}

/** 起一套后台任务系统。通知丢进数组，不真往界面发。 */
function setup(): {
  monitor: ReturnType<typeof makeMonitorTool>;
  schedule: ReturnType<typeof makeScheduleTool>;
  tasks: BackgroundTasks;
} {
  /**
   * ⚠️ 字段名是 `onNotice` 不是 `notify`。
   * 第一版写错了名字、又用 `as never` 把类型错误盖住，结果是**测试结束之后**
   * 才在异步回调里炸 `TypeError: this.deps.onNotice is not a function`——
   * 教训：**造假依赖时别用 `as never` 绕过类型检查**，那正是它该拦住的错。
   */
  const tasks = new BackgroundTasks({ workspaceRoot: process.cwd(), onNotice: () => {} });
  return { monitor: makeMonitorTool(tasks), schedule: makeScheduleTool(tasks), tasks };
}

describe("🔴 T-10 · 盯输出（monitor）", () => {
  test("`list` 在什么都没盯的时候要明说，不能返回空字符串", async () => {
    // 空字符串会被模型当成"工具没说话"，它多半会再调一次或者瞎猜。
    const { monitor } = setup();
    const out = await monitor.execute({ action: "list" }, ctx());
    assert.match(out, /没有在盯/);
  });

  test("`start` 真的起得来，回话里带 id，并明确叫它别守着", async () => {
    const { monitor, tasks } = setup();
    const out = await monitor.execute(
      { action: "start", command: `${process.execPath} -e "console.log(1)"` },
      ctx(),
    );

    assert.match(out, /已经开始盯了/);
    assert.match(out, /id：/);
    assert.match(out, /别守着它/, "🔴 不说这句，模型会自己轮询等输出，把回合白白耗掉");
    assert.equal(tasks.listMonitors().length, 1, "🔴 回话说起来了，就必须真的起来了");

    for (const m of tasks.listMonitors()) tasks.stopMonitor(m.id);
  });

  test("起完之后 `list` 能看见它，带上命令和已吐行数", async () => {
    const { monitor, tasks } = setup();
    await monitor.execute(
      { action: "start", command: `${process.execPath} -e "console.log(1)"` },
      ctx(),
    );

    const out = await monitor.execute({ action: "list" }, ctx());
    assert.match(out, /已吐 \d+ 行/);
    assert.doesNotMatch(out, /没有在盯/);

    for (const m of tasks.listMonitors()) tasks.stopMonitor(m.id);
  });

  test("`stop` 停掉之后就不在表里了", async () => {
    const { monitor, tasks } = setup();
    await monitor.execute(
      { action: "start", command: `${process.execPath} -e "setTimeout(()=>{},5000)"` },
      ctx(),
    );
    const id = tasks.listMonitors()[0]?.id ?? "";

    const out = await monitor.execute({ action: "stop", id }, ctx());
    assert.match(out, /已停掉/);
    assert.equal(tasks.listMonitors().length, 0);
  });

  test("🔴 停一个不存在的 id 要如实说没有，不能装作停掉了", async () => {
    const { monitor } = setup();
    const out = await monitor.execute({ action: "stop", id: "根本没有这个" }, ctx());

    assert.match(out, /没有 根本没有这个/);
    assert.doesNotMatch(out, /已停掉/, "🔴 装作停掉了，模型就不会去查为什么还有输出进来");
  });

  test("🔴 `action` 写错要报错并列出合法值，不能静默什么都不做", async () => {
    const { monitor } = setup();
    await assert.rejects(
      () => monitor.execute({ action: "开始" }, ctx()),
      /start／stop／list/,
    );
  });

  test("`start` 不给命令、`stop` 不给 id 都要报错", async () => {
    const { monitor } = setup();
    await assert.rejects(() => monitor.execute({ action: "start" }, ctx()), /command|盯输出/);
    await assert.rejects(() => monitor.execute({ action: "stop" }, ctx()), /id|盯输出/);
  });

  test("会起子进程，所以能力位必须按最保守算（第 128 项）", () => {
    const { monitor } = setup();
    assert.deepEqual(monitor.capabilities, { readOnly: false, concurrencySafe: false });
  });
});

describe("🔴 T-10 · 定时任务（schedule_task）", () => {
  test("`list` 空的时候要明说", async () => {
    const { schedule } = setup();
    assert.match(await schedule.execute({ action: "list" }, ctx()), /没有定时任务/);
  });

  test("`create` 真的建得出来，回话说清多久一次、到点干什么", async () => {
    const { schedule, tasks } = setup();
    const out = await schedule.execute(
      { action: "create", prompt: "看看 CI 过了没", interval_seconds: 600 },
      ctx(),
    );

    assert.match(out, /定时任务建好了/);
    assert.match(out, /600 秒/);
    assert.match(out, /看看 CI 过了没/);
    assert.equal(tasks.listScheduled().length, 1, "🔴 说建好了就必须真的建好了");

    for (const t of tasks.listScheduled()) tasks.cancelSchedule(t.id);
  });

  test("`once` 要带进去，并在回话和列表里都标出来", async () => {
    const { schedule, tasks } = setup();
    await schedule.execute(
      { action: "create", prompt: "就查一次", interval_seconds: 600, once: true },
      ctx(),
    );

    assert.equal(tasks.listScheduled()[0]?.once, true);
    assert.match(await schedule.execute({ action: "list" }, ctx()), /只跑一次/);

    for (const t of tasks.listScheduled()) tasks.cancelSchedule(t.id);
  });

  test("🔴 `create` 不给 interval_seconds 要报错——没有间隔的定时任务没有意义", async () => {
    const { schedule } = setup();
    await assert.rejects(
      () => schedule.execute({ action: "create", prompt: "干点啥" }, ctx()),
      /interval_seconds/,
    );
  });

  test("`cancel` 撤掉之后列表里就没了；撤一个不存在的要如实说", async () => {
    const { schedule, tasks } = setup();
    await schedule.execute(
      { action: "create", prompt: "查 CI", interval_seconds: 600 },
      ctx(),
    );
    const id = tasks.listScheduled()[0]?.id ?? "";

    assert.match(await schedule.execute({ action: "cancel", id }, ctx()), /已撤掉/);
    assert.equal(tasks.listScheduled().length, 0);

    const missing = await schedule.execute({ action: "cancel", id: "不存在" }, ctx());
    assert.match(missing, /没有 不存在/);
    assert.doesNotMatch(missing, /已撤掉/);
  });

  test("🔴 `action` 写错要报错并列出合法值", async () => {
    const { schedule } = setup();
    await assert.rejects(
      () => schedule.execute({ action: "新建" }, ctx()),
      /create／cancel／list/,
    );
  });

  test("能力位按最保守算", () => {
    const { schedule } = setup();
    assert.deepEqual(schedule.capabilities, { readOnly: false, concurrencySafe: false });
  });
});

/**
 * 待办工具的行为测试 —— 第 82 项 + 第 148 项
 *
 * 🔴 **T-10：`todo-tools.ts` 此前"加载了但行为零测试"**——被 import 过、被注册过，
 * 但**从来没有任何测试真的执行过它**。`search-tools.ts` 就是这么藏住一个死锁 bug 的。
 *
 * 这个工具的要害是**整表替换**：模型每次交上来的是完整清单。
 * 解析写坏了不会报错，只会让界面上的待办和模型脑子里的对不上——
 * 而用户是靠那张表判断"它到底做到哪儿了"。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { makeTodoTool } from "./todo-tools.ts";
import { TodoStore } from "../todo/store.ts";
import { PermissionMode, TodoStatus } from "../core/port.ts";
import type { ToolContext } from "../core/tool-registry.ts";

function ctx(): ToolContext {
  return {
    workspaceRoot: "C:\\w",
    permissionMode: PermissionMode.Default,
    signal: new AbortController().signal,
    turn: 1,
  };
}

function setup(): { tool: ReturnType<typeof makeTodoTool>; store: TodoStore } {
  const store = new TodoStore();
  return { tool: makeTodoTool(store), store };
}

describe("🔴 T-10 · 待办工具真的跑一遍", () => {
  test("整表写进去，store 里能查到，界面也收到变化通知", async () => {
    const { tool, store } = setup();

    const out = await tool.execute(
      {
        todos: [
          { id: "1", title: "改登录", status: TodoStatus.Completed },
          { id: "2", title: "补测试", status: TodoStatus.InProgress, active_form: "正在补测试" },
        ],
      },
      ctx(),
    );

    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0]?.title, "改登录");
    assert.equal(store.list()[1]?.activeForm, "正在补测试", "active_form 要映射成 activeForm");
    assert.match(out, /2 条/);
    assert.match(out, /完成 1 条/);
  });

  test("🔴 是整表替换，不是追加——第二次写完第一次的就该没了", async () => {
    const { tool, store } = setup();

    await tool.execute({ todos: [{ id: "1", title: "旧的", status: TodoStatus.Pending }] }, ctx());
    await tool.execute({ todos: [{ id: "2", title: "新的", status: TodoStatus.Pending }] }, ctx());

    assert.equal(store.list().length, 1, "🔴 变成追加的话，清单会越滚越长、旧条目永远赖着不走");
    assert.equal(store.list()[0]?.title, "新的");
  });

  test("🔴 第 148 项：取消了必须把原因说出来给用户看", async () => {
    // 「挂着不吭声比直接说做不了糟糕得多」——原因不回显，用户就不知道它卡在哪。
    const { tool } = setup();

    const out = await tool.execute(
      {
        todos: [{ id: "1", title: "接支付", status: "cancelled", reason: "缺商户密钥" }],
      },
      ctx(),
    );

    assert.match(out, /取消 1 条/);
    assert.match(out, /接支付/);
    assert.match(out, /缺商户密钥/, "🔴 原因必须回显——这是用户唯一能知道它为什么停的地方");
  });

  test("🔴 取消却不写原因 → 抛错（第 148 项那道闸真的接上了）", async () => {
    const { tool } = setup();
    await assert.rejects(
      () => tool.execute({ todos: [{ id: "1", title: "接支付", status: "cancelled" }] }, ctx()),
      /原因|reason/,
    );
  });

  test("编号重复要拒——同一张表里两条 id 一样，界面就没法对上号", async () => {
    const { tool } = setup();
    await assert.rejects(
      () =>
        tool.execute(
          {
            todos: [
              { id: "1", title: "甲", status: TodoStatus.Pending },
              { id: "1", title: "乙", status: TodoStatus.Pending },
            ],
          },
          ctx(),
        ),
      /重复/,
    );
  });

  test("状态名不认识要拒，并列出合法值", async () => {
    const { tool } = setup();
    await assert.rejects(
      () => tool.execute({ todos: [{ id: "1", title: "甲", status: "差不多完了" }] }, ctx()),
      (err: unknown) => {
        assert.match(String(err), /不认识/);
        return true;
      },
    );
  });

  test("🔴 `todos` 不是数组要拒，不能当成空表悄悄清空", async () => {
    // 当成空表的话，模型一次参数写错就把用户看着的整张清单抹了。
    const { tool, store } = setup();
    await tool.execute({ todos: [{ id: "1", title: "保住我", status: TodoStatus.Pending }] }, ctx());

    await assert.rejects(() => tool.execute({ todos: "1. 改登录" }, ctx()), /数组/);
    assert.equal(store.list().length, 1, "🔴 拒掉之后原来的表必须原封不动");
  });

  test("空数组是合法的——那是「清空清单」的正当表达", async () => {
    const { tool, store } = setup();
    await tool.execute({ todos: [{ id: "1", title: "甲", status: TodoStatus.Pending }] }, ctx());

    const out = await tool.execute({ todos: [] }, ctx());
    assert.equal(store.list().length, 0);
    assert.match(out, /0 条/);
  });

  test("声明成只读可并发（待办只动内存和存档，不碰工作区文件）", () => {
    const { tool } = setup();
    assert.deepEqual(tool.capabilities, { readOnly: true, concurrencySafe: true });
  });
});

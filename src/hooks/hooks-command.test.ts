/**
 * `/hooks` 的测试 —— 第 85 项 + 第 54 项 + P1-q
 *
 * 🔴 **T-9：`hooks/hooks-command.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * 这个面板的价值全在"把坏消息说出来"。两条最要紧：
 *   ① **`async` 必须标「写了但没生效」**（P1-q）。它曾经标的是「后台跑」——
 *      那是**界面主动给了一个假的肯定答复**，用户会以为慢钩子不阻塞回合了。
 *      坑 20 原话：比静默忽略更坏，静默忽略至少不骗人。
 *   ② **挂在永远不会触发的事件上的钩子必须标出来**，否则用户一直等一个不来的回调。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { makeHooksCommand } from "./hooks-command.ts";
import { HookEvent } from "./events.ts";
import { CommandKind, type CommandOutcome } from "../commands/commands.ts";

function textOf(outcome: CommandOutcome): string {
  return "text" in outcome ? outcome.text : "";
}

/** 只造 `/hooks` 真正读到的那几个字段。 */
function hook(event: HookEvent, spec: Record<string, unknown>, source = "用户配置"): never {
  return { event, spec, source, matcher: {}, fired: false, name: "钩子" } as never;
}

function run(hooks: readonly unknown[], problems: readonly string[] = []): string {
  const cmd = makeHooksCommand({
    dispatcher: { list: () => hooks } as never,
    problems,
  });
  assert.equal(cmd.kind, CommandKind.Local);
  return textOf(cmd.run("") as CommandOutcome);
}

describe("一条钩子都没配的时候", () => {
  test("给出怎么配，而不是干巴巴一句「没有」", () => {
    const out = run([]);
    assert.match(out, /一条钩子都没配/);
    assert.match(out, /hooks/, "要给出配置写法");
  });

  test("🔴 第 59 项：要说明项目配置里的钩子不会被加载", () => {
    // 不说的话，用户在仓库里配了钩子、等它触发，等不到还查不出为什么。
    const out = run([]);
    assert.match(out, /项目配置里的钩子.*不会被加载|不会被加载/);
  });
});

describe("列出钩子", () => {
  test("条数、事件名、来源都要有", () => {
    const out = run([
      hook(HookEvent.PreToolUse, { type: "command", command: "npm run lint" }, "用户配置"),
    ]);

    assert.match(out, /配了 1 条钩子/);
    assert.match(out, /PreToolUse/);
    assert.match(out, /npm run lint/, "要看得见它到底跑什么");
    assert.match(out, /用户配置/, "要看得见它是哪来的");
  });

  test("`once` 和 `if` 这类修饰要标出来", () => {
    const out = run([
      hook(HookEvent.PreToolUse, {
        type: "command",
        command: "x",
        once: true,
        if: "write_file",
      }),
    ]);
    assert.match(out, /只跑一次/);
    assert.match(out, /if write_file/);
  });

  test("什么内容都没写的钩子要明说，不能显示成空白", () => {
    const out = run([hook(HookEvent.PreToolUse, { type: "command" })]);
    assert.match(out, /没写内容/);
  });
});

describe("🔴 P1-q · 不许给假的肯定答复", () => {
  test("`async` 要标成「写了但没生效，仍然同步跑」", () => {
    const out = run([hook(HookEvent.PreToolUse, { type: "command", command: "慢活", async: true })]);

    assert.match(out, /没生效/, "🔴 这个字段解析了但没接，必须说出来");
    assert.match(out, /仍然同步跑/, "🔴 要说清真实行为，不能只说「不支持」");
    assert.doesNotMatch(
      out,
      /\[后台跑\]|｜后台跑/,
      "🔴 曾经标的就是「后台跑」——那是假的肯定答复，比静默忽略更坏",
    );
  });

  test("没写 `async` 的钩子不该被扣上这顶帽子", () => {
    const out = run([hook(HookEvent.PreToolUse, { type: "command", command: "x" })]);
    assert.doesNotMatch(out, /没生效/);
  });
});

describe("🔴 第 54 项 · 挂在永远不会触发的事件上，必须当场说", () => {
  test("标出来，并说清为什么永远不触发", () => {
    // 不标的话，用户会一直等一个不会来的回调，而且完全无从查起。
    const out = run([hook(HookEvent.TeammateIdle, { type: "command", command: "x" })]);

    assert.match(out, /永远不会触发/);
    assert.match(out, /组队功能.*砍掉/, "要说清是为什么，不能只说「不触发」");
  });

  test("正常事件不该被误标", () => {
    const out = run([hook(HookEvent.PreToolUse, { type: "command", command: "x" })]);
    assert.doesNotMatch(out, /永远不会触发/);
  });
});

describe("🔴 加载时攒下的问题必须显示出来", () => {
  test("列出条数和每一条", () => {
    // 钩子配错的典型症状就是"安静地不触发"——问题不显示出来就等于没救。
    const out = run([], ["第 1 条：matcher 写错了", "第 2 条：命令是空的"]);

    assert.match(out, /有 2 处问题/);
    assert.match(out, /matcher 写错了/);
    assert.match(out, /命令是空的/);
  });

  test("没有问题时不该凭空冒出一个「⚠️ 有 0 处问题」", () => {
    const out = run([hook(HookEvent.PreToolUse, { type: "command", command: "x" })]);
    assert.doesNotMatch(out, /处问题/);
  });
});

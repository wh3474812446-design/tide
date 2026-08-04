/**
 * 外部改动提醒的测试 —— 第 174 项 + 第 132 项
 *
 * 🔴 **这个文件此前一条测试都没有**（2026-07-31 全量 review 查出来的）。
 * 全项目 grep `buildExternalChangeReminder`，只有它自己的定义和
 * `app/start.ts` 里那一处装配——**没有任何测试提过它**。
 *
 * 它是第 174 项「外部改动走拉模式」的注入点：每回合把读过的文件比一遍，
 * 变了就把那段 diff 塞给模型。这条断了的后果很具体——
 * **模型拿着过期的文件内容继续改**，而且是静默的：
 * `produce()` 里 catch 住异常只 `log.warn` 就 `return undefined`。
 *
 * 它的两个依赖（`detectExternalChanges` / `summarizeChange`）在 `tools.test.ts`
 * 有测，**但"提醒真的被挂上去了、挂的内容对不对"这一层从来没人验**。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildExternalChangeReminder } from "./reminders.ts";
import type { FileStateTracker } from "../tools/file-state.ts";
import type { ToolContext } from "../core/tool-registry.ts";
import type { ToolCallMessage, ToolResultMessage } from "../core/message.ts";
import { PermissionMode } from "../core/port.ts";

type Change = { path: string; oldContent: string | undefined; newContent: string };

/** 只实现提醒真正用到的那一个方法，别的不碰。 */
function fakeTracker(behavior: () => Promise<Change[]>): FileStateTracker {
  return { detectExternalChanges: behavior } as unknown as FileStateTracker;
}

const call = {} as ToolCallMessage;
const result = {} as ToolResultMessage;
const ctx: ToolContext = {
  workspaceRoot: "C:\\w",
  permissionMode: PermissionMode.Default,
  signal: new AbortController().signal,
  turn: 1,
};

describe("🔴 第 174 项 · 外部改动提醒", () => {
  test("提醒有名字——标签里要认得出是谁挂的（第 132 项）", () => {
    const reminder = buildExternalChangeReminder(fakeTracker(async () => []));
    assert.equal(reminder.name, "外部改动");
  });

  test("没有改动时不挂东西（返回 undefined，不是空串）", async () => {
    const reminder = buildExternalChangeReminder(fakeTracker(async () => []));
    assert.equal(await reminder.produce(call, result, ctx), undefined);
  });

  test("🔴 文件被外部改了 → 提醒里必须带上路径和变化内容", async () => {
    /**
     * 这一条是这个模块存在的全部理由：不挂的话，
     * 模型手里还是它上次读到的旧内容，接着往上改就是在改一个不存在的版本。
     */
    const reminder = buildExternalChangeReminder(
      fakeTracker(async () => [
        { path: "C:\\w\\a.ts", oldContent: "旧的一行\n", newContent: "新的一行\n" },
      ]),
    );

    const out = await reminder.produce(call, result, ctx);
    assert.ok(out !== undefined, "🔴 有改动却什么都不挂＝这条决策等于没做");
    assert.match(out, /a\.ts/, "要说清是哪个文件");
    assert.match(out, /新的一行/, "🔴 新内容得在里面，不然模型不知道变成什么样了");
  });

  test("🔴 只注入变化的那段，不是整个文件重发（第 174 项原文）", async () => {
    // 造一个很长的文件，只改中间一行。整发的话这段会长得离谱。
    const lines = Array.from({ length: 400 }, (_, i) => `第 ${i} 行`);
    const oldContent = `${lines.join("\n")}\n`;
    const changed = [...lines];
    changed[200] = "这一行被外面改了";
    const newContent = `${changed.join("\n")}\n`;

    const reminder = buildExternalChangeReminder(
      fakeTracker(async () => [{ path: "C:\\w\\大文件.ts", oldContent, newContent }]),
    );

    const out = await reminder.produce(call, result, ctx);
    assert.ok(out !== undefined);
    assert.match(out, /这一行被外面改了/, "改动那一行必须在");
    assert.ok(
      out.length < newContent.length,
      `🔴 整个文件重发了（提醒 ${out.length} 字 vs 文件 ${newContent.length} 字）——第 174 项要的是只发变化那段`,
    );
  });

  test("多个文件都变了 → 每个都要出现，不许只报第一个", async () => {
    const reminder = buildExternalChangeReminder(
      fakeTracker(async () => [
        { path: "C:\\w\\甲.ts", oldContent: "A", newContent: "AA" },
        { path: "C:\\w\\乙.ts", oldContent: "B", newContent: "BB" },
      ]),
    );

    const out = await reminder.produce(call, result, ctx);
    assert.ok(out !== undefined);
    assert.match(out, /甲\.ts/);
    assert.match(out, /乙\.ts/, "🔴 只报第一个＝第二个文件的改动被静默吞了");
  });

  test("探测本身出错时不许把整次工具调用带崩（吞掉是有意的）", async () => {
    /**
     * 这里的吞是**对的**：提醒挂不上去顶多少一条上下文，
     * 而让它把一次正常的工具结果带崩，代价完全不成比例。
     * 但它必须**只吞这一条**，不能连累别的——所以这里锁"不抛"。
     */
    const reminder = buildExternalChangeReminder(
      fakeTracker(async () => {
        throw new Error("磁盘读不了");
      }),
    );

    let out: string | undefined;
    await assert.doesNotReject(async () => {
      out = await reminder.produce(call, result, ctx);
    });
    assert.equal(out, undefined, "出错就当没有改动，不许挂半截内容上去");
  });
});

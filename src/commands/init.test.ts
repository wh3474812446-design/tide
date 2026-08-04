/**
 * `/init` 的测试 —— 第 85 项 + 第 158 项 + 第 76a 项
 *
 * 🔴 **T-9：`commands/init.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * 最要紧的一条：**目标文件已经存在时，交给子助手的任务里必须带上
 * 「先读它、不要整个覆盖」**。这句话要是丢了，`/init` 会悄无声息地
 * 把用户手写的 `TIDE.md` 冲掉——而规则文件正是"用户攒下来的东西"。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { makeInitCommand } from "./init.ts";
import { CommandKind, type CommandOutcome } from "./commands.ts";
import { workspaceLayout } from "../paths.ts";

/** `CommandOutcome` 是联合类型，只有部分变体带正文。 */
function textOf(outcome: CommandOutcome): string {
  return "text" in outcome ? outcome.text : "";
}

const dirs: string[] = [];
function workspace(withRules: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-init-"));
  dirs.push(dir);
  if (withRules) writeFileSync(join(dir, workspaceLayout.rules), "我手写的规则，别删。", "utf8");
  return dir;
}

after(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

/** 跑一次 `/init`，把交给子助手的任务原文也带回来。 */
async function run(
  withRules: boolean,
  spawn?: (task: string) => Promise<string>,
): Promise<{ outcome: Awaited<ReturnType<ReturnType<typeof makeInitCommand>["run"]>>; task: string }> {
  let seen = "";
  const cmd = makeInitCommand({
    workspaceRoot: workspace(withRules),
    spawn: async (task) => {
      seen = task;
      return spawn ? await spawn(task) : "我写好了，依据是 package.json。";
    },
  });
  const outcome = await cmd.run("");
  return { outcome, task: seen };
}

describe("第 158 项 · `/init` 是分叉型：甩给子助手跑，不占主对话上下文", () => {
  test("命令的形态就是 Fork", () => {
    const cmd = makeInitCommand({ workspaceRoot: workspace(false), spawn: async () => "" });
    assert.equal(cmd.kind, CommandKind.Fork, "🔴 形态改了就等于偏离第 158 项");
    assert.equal(cmd.name, "init");
  });
});

describe("🔴 已经有 TIDE.md 时，绝不能让子助手整个覆盖掉", () => {
  test("任务里必须明确要求「先读它、在原有内容上补充」", async () => {
    const { task } = await run(true);

    assert.match(task, /已经存在/, "要告诉子助手文件已经在了");
    assert.match(task, /先读它/, "🔴 不先读就写 = 覆盖");
    assert.match(task, /不要整个覆盖/, "🔴 这句话是用户手写内容的唯一护栏");
  });

  test("没有 TIDE.md 时不该说这些——那会让子助手去读一个不存在的文件", async () => {
    const { task } = await run(false);

    assert.doesNotMatch(task, /已经存在/);
    assert.doesNotMatch(task, /先读它/);
  });

  test("两种情况下，回话要说清是「生成」还是「更新」", async () => {
    const created = await run(false);
    const updated = await run(true);

    assert.equal(created.outcome.kind, "notice");
    assert.match(textOf(created.outcome), /生成了/);
    assert.equal(updated.outcome.kind, "notice");
    assert.match(textOf(updated.outcome), /更新了/);
  });
});

describe("交回来的东西", () => {
  test("子助手的回报要原样带给用户——不然用户不知道它写了什么", async () => {
    const { outcome } = await run(false, async () => "我读了 package.json，写了三条约定。");
    assert.match(textOf(outcome), /我读了 package\.json，写了三条约定。/);
  });

  test("🔴 第 16.1 项：必须提醒规则文件下次启动才生效", async () => {
    // 不提醒的话，用户会以为改完立刻生效，然后疑惑"为什么它不听我的"。
    const { outcome } = await run(false);
    assert.match(textOf(outcome), /下次启动才生效/);
  });

  test("🔴 子助手挂了要返回错误，不许把异常抛到界面上去", async () => {
    const { outcome } = await run(false, async () => {
      throw new Error("子助手连不上模型");
    });

    assert.equal(outcome.kind, "error");
    assert.match(textOf(outcome), /子助手连不上模型/, "要带上真实原因，不能只说「失败了」");
  });
});

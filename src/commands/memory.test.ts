/**
 * `/memory` 与 `/flush` 的测试 —— 第 142 项 + 第 172 项
 *
 * 🔴 **T-9：`commands/memory.ts` 此前零加载**——从没被任何测试 import 过。
 * 它是 T-9 那 11 个文件里最后一个。
 *
 * 两条要害：
 *   ① 🔴 **面板上只有会话日志能删**。手滑删掉攒了很久的记忆是**不可逆**的，
 *      所以全局／项目卡片这条路直接关掉了，只留命令行。
 *   ② 🔴 **删除必须二次确认**，且删不掉要说清楚，**不许假装删了**。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

import { makeMemoryCommand, makeFlushCommand } from "./memory.ts";
import type { CommandOutcome, PickerRequest } from "./commands.ts";

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

interface Harness {
  memory: ReturnType<typeof makeMemoryCommand>;
  flush: ReturnType<typeof makeFlushCommand>;
  dirs: { globalDir: string; projectDir: string; sessionsDir: string };
  enabled: boolean;
  flushResult: { written: boolean; reason?: string };
  sessionLog: string;
  card: string;
}

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "tide-memcmd-"));
  temps.push(root);

  const dirs = {
    globalDir: join(root, "g"),
    projectDir: join(root, "p"),
    sessionsDir: join(root, "p", "sessions"),
  };
  mkdirSync(dirs.globalDir, { recursive: true });
  mkdirSync(dirs.sessionsDir, { recursive: true });

  const card = join(dirs.globalDir, "口味.md");
  writeFileSync(
    card,
    "---\nname: 口味\ndescription: 他喜欢简体中文\nmetadata:\n  type: user\n---\n\n正文。\n",
    "utf8",
  );
  const sessionLog = join(dirs.sessionsDir, "2026-07-28.md");
  writeFileSync(sessionLog, "# 会话日志\n\n聊了点什么。\n", "utf8");

  const state = { enabled: true, flushResult: { written: true } as Harness["flushResult"] };
  const deps = {
    dirs: dirs as never,
    isEnabled: () => state.enabled,
    setEnabled: (on: boolean) => {
      state.enabled = on;
    },
    flush: async () => state.flushResult,
  };

  return {
    memory: makeMemoryCommand(deps),
    flush: makeFlushCommand(deps),
    dirs,
    sessionLog,
    card,
    get enabled() {
      return state.enabled;
    },
    set flushResult(v: Harness["flushResult"]) {
      state.flushResult = v;
    },
  } as never;
}

let h: Harness;
beforeEach(() => {
  h = harness();
});

function picker(outcome: CommandOutcome): PickerRequest {
  assert.equal(outcome.kind, "picker", `期望是选择器，实际是 ${outcome.kind}`);
  return (outcome as { picker: PickerRequest }).picker;
}

function textOf(outcome: CommandOutcome): string {
  return "text" in outcome ? outcome.text : "";
}

describe("第 172 项 · `/memory on|off` 是会话内临时开关", () => {
  test("关了要说清「文件都还在」——不然用户会以为记忆被删了", async () => {
    const out = await h.memory.run("off");
    assert.equal(h.enabled, false);
    assert.match(textOf(out), /文件都还在/);
  });

  test("再打开", async () => {
    await h.memory.run("off");
    await h.memory.run("on");
    assert.equal(h.enabled, true);
  });

  test("🔴 认不出的参数要报错，不能当成 `/memory` 照常打开面板", async () => {
    const out = await h.memory.run("clear");
    assert.equal(out.kind, "error", "🔴 `/memory clear` 被当成打开面板的话，用户会以为清库没生效");
    assert.match(textOf(out), /只认/);
  });
});

describe("第 142 项 · `/memory` 面板", () => {
  test("列出全局卡片和会话日志，条数对得上", async () => {
    const p = picker(await h.memory.run(""));

    assert.equal(p.options.length, 2, "一张全局卡片 + 一份会话日志");
    assert.match(p.subtitle ?? "", /只有会话日志能删/, "副标题就要把这条规矩说在前面");
  });

  test("预览是只读的，能看到卡片正文", async () => {
    const p = picker(await h.memory.run(""));
    const target = p.options.find((o) => o.label.includes("口味"));
    assert.ok(target, `没找到那张卡片，实际：${p.options.map((o) => o.label).join("、")}`);
    assert.match(p.preview?.(target.value) ?? "", /他喜欢简体中文|正文/);
  });
});

describe("🔴 第 142 项 · 只有会话日志能删（面板上删不了记忆卡片）", () => {
  test("🔴 选中记忆卡片时，动作里没有「删除」，只有一句解释为什么删不了", async () => {
    const top = picker(await h.memory.run(""));
    const cardOption = top.options.find((o) => o.label.includes("口味"));
    assert.ok(cardOption);

    const actions = picker(top.onChoose?.(cardOption.value) as CommandOutcome);
    const values = actions.options.map((o) => o.value);

    assert.ok(!values.includes("delete"), "🔴 记忆卡片绝不能在面板上提供删除——手滑是不可逆的");
    assert.ok(values.includes("why"), "要给出「为什么删不了」");

    const why = actions.onChoose?.("why") as CommandOutcome;
    assert.match(textOf(why), /不可逆/);
    assert.match(textOf(why), /tide memory clear/, "要指出真要清库该走哪条路");
  });

  test("选中会话日志时才有「删除」", async () => {
    const top = picker(await h.memory.run(""));
    const logOption = top.options.find((o) => o.label.includes("2026-07-28"));
    assert.ok(logOption, `没找到会话日志，实际：${top.options.map((o) => o.label).join("、")}`);

    const actions = picker(top.onChoose?.(logOption.value) as CommandOutcome);
    assert.ok(actions.options.some((o) => o.value === "delete"));
  });
});

describe("🔴 第 142 项 · 删除要二次确认，删不掉不许假装删了", () => {
  /** 一路点到确认面板。 */
  async function toConfirm(): Promise<PickerRequest> {
    const top = picker(await h.memory.run(""));
    const logOption = top.options.find((o) => o.label.includes("2026-07-28"));
    assert.ok(logOption);
    const actions = picker(top.onChoose?.(logOption.value) as CommandOutcome);
    return picker(actions.onChoose?.("delete") as CommandOutcome);
  }

  test("🔴 选「算了」文件必须还在", async () => {
    const confirm = await toConfirm();
    const out = confirm.onChoose?.("no") as CommandOutcome;

    assert.match(textOf(out), /没删/);
    assert.equal(existsSync(h.sessionLog), true, "🔴 选了「算了」还把文件删了，那是数据丢失");
  });

  test("确认之后文件真的没了，并回显删的是哪个路径", async () => {
    const confirm = await toConfirm();
    const out = confirm.onChoose?.("yes") as CommandOutcome;

    assert.equal(existsSync(h.sessionLog), false);
    assert.match(textOf(out), /删掉了/);
    assert.ok(textOf(out).includes(h.sessionLog), "要说清删的是哪个文件");
  });

  test("🔴 删不掉要如实报错，不许回一句「删掉了」", async () => {
    const confirm = await toConfirm();
    // 先把文件删掉，让真正的 unlink 失败。
    rmSync(h.sessionLog, { force: true });

    const out = confirm.onChoose?.("yes") as CommandOutcome;
    assert.equal(out.kind, "error", "🔴 假装删了是破坏性操作里最坏的收场");
    assert.match(textOf(out), /没能删掉/);
  });
});

describe("第 172 项 · `/flush`", () => {
  test("记忆关着时拒绝，并告诉他怎么打开", async () => {
    await h.memory.run("off");
    const out = await h.flush.run("");

    assert.equal(out.kind, "error");
    assert.match(textOf(out), /memory on/);
  });

  test("刷成功要说清", async () => {
    assert.match(textOf(await h.flush.run("")), /刷好了/);
  });

  test("🔴 没刷成要说明原因，不能只说「好了」", async () => {
    h.flushResult = { written: false, reason: "这段对话没有新内容" };
    const out = await h.flush.run("");

    assert.match(textOf(out), /没刷/);
    assert.match(textOf(out), /没有新内容/, "🔴 不给原因，用户不知道是没内容还是出错了");
  });
});

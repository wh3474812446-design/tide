/**
 * `/resume` 的测试 —— 第 85 项的命令 + 第 163 项的三个旗标
 *
 * 同 `session-store.test.ts`：`paths` 在模块加载时定死数据根，所以先设环境变量再动态 import。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-resume-cmd-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { makeResumeCommand } = await import("./resume.ts");
const { SessionStore } = await import("../core/session-store.ts");
const { createMessage } = await import("../core/message.ts");

const roots: string[] = [];
function work(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-resume-cmd-work-"));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of [dataRoot, ...roots]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

/** 固定"现在"，免得 ago() 的措辞随真实时间飘。 */
const NOW = 1_800_000_000_000;

describe("第 163 项 · /resume", () => {
  test("没有存档会话时明说，不假装列了个空表", async () => {
    const cmd = makeResumeCommand({ workspaceRoot: work(), currentId: "x", now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "notice");
    assert.match(out.text, /还没有存档会话/);
  });

  /**
   * 🔴 第 212 项（2026-08-01 拍板）：**接会话 = 收拾干净再把自己重新拉起来。**
   *
   * 这几条原来断言的是「列出来 + 告诉他敲什么命令」——那是"待拍板"期间的形态。
   * 现在 `/resume` 直接给选择器，选中就走 `{ kind: "resume" }` 那条路。
   */
  test("列出会话给你选，并标出你现在在哪个", async () => {
    const root = work();
    const a = SessionStore.create(root);
    a.appendMessage(createMessage.user(1, "喂"));
    const b = SessionStore.create(root);

    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: b.id, now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "picker", "🔴 还在打印一段文字 = 用户得自己复制 id，白做了");
    if (out.kind !== "picker") return;
    const values = out.picker.options.map((o) => o.value);
    assert.ok(values.includes(a.id), "别的会话要在选项里");
    const mine = out.picker.options.find((o) => o.value === b.id);
    assert.match(mine?.label ?? "", /你现在在这个/, "得标出来，不然会选到自己");
  });

  test("🔴 选中一个 → 走 resume 那条路（不是打印一句「你自己去敲」）", async () => {
    const root = work();
    const other = SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: "我在这儿", now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;

    const chosen = await out.picker.onChoose(other.id);
    assert.equal(chosen.kind, "resume", "🔴 选完什么都没发生 = 这条命令还是个摆设");
    if (chosen.kind !== "resume") return;
    assert.equal(chosen.sessionId, other.id);
  });

  test("🔴 选中自己不许重起——白折腾一趟，还可能丢掉没落盘的东西", async () => {
    const root = work();
    const mine = SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: mine.id, now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    const chosen = await out.picker.onChoose(mine.id);
    assert.equal(chosen.kind, "notice");
  });

  test("🔴 副标题要说清「会重新起一次」——不说的话用户不知道界面为什么闪一下", async () => {
    const root = work();
    SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: "x", now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    assert.match(out.picker.subtitle ?? "", /重新起一次/);
  });

  test("🔴 面板上写着 Esc 取消，那就真得能取消（第 220 项③那条教训）", async () => {
    const root = work();
    SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: "x", now: () => NOW });
    const out = await cmd.run("");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    assert.equal(typeof out.picker.onCancel, "function", "🔴 不接 onCancel = 按 Esc 永久挂死");
  });

  test("带 id 时直接接上那一条，不用再选一次", async () => {
    const root = work();
    const only = SessionStore.create(root);
    SessionStore.create(root);

    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: "x", now: () => NOW });
    const out = await cmd.run(only.id);
    assert.equal(out.kind, "resume");
    if (out.kind !== "resume") return;
    assert.equal(out.sessionId, only.id);
  });

  test("🔴 带的 id 就是当前会话 → 明说，不重起", async () => {
    const root = work();
    const mine = SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: mine.id, now: () => NOW });
    const out = await cmd.run(mine.id);
    assert.equal(out.kind, "notice");
    assert.match(out.text, /已经在会话/);
  });

  test("🔴 指名道姓找不到就报错，不许退回去列全部（那看着像找到了）", async () => {
    const root = work();
    SessionStore.create(root);
    const cmd = makeResumeCommand({ workspaceRoot: root, currentId: "x", now: () => NOW });
    const out = await cmd.run("根本没有这个");
    assert.equal(out.kind, "error");
    assert.match(out.text, /没有 id 以/);
  });

  test("🔴 这条命令不再是硬隐藏的桩（第 159 项门①：available 返回 false 就当它完全不存在）", () => {
    const cmd = makeResumeCommand({ workspaceRoot: work(), currentId: "x", now: () => NOW });
    // ⚠️ 不能写 `cmd.available?.() ?? true` ——那在**没有** available 时也返回 true，
    // 断言恒真、等于没测。要断言的是"这个字段压根不该存在"。
    assert.equal(
      cmd.available,
      undefined,
      "🔴 桩改真之后还留着 available，敲 /resume 会被当成未知命令",
    );
  });
});

/**
 * WebUi 是 UiPort → 浏览器事件的桥。权限队列是安全边界：
 * 多条权限请求不能互相覆盖（否则前一条永远等不到答案），
 * forbidAlways 即使绕过前端按钮也必须被后端拒绝。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunUiOptions } from "../ui/run.ts";
import type { PermissionRequest } from "../core/port.ts";
import { WebUi, type WebUiEvent } from "./ui.ts";

function makeUi(overrides: { onInput?: RunUiOptions["onInput"]; onCancel?: () => void } = {}) {
  const events: WebUiEvent[] = [];
  const ui = new WebUi(
    {
      model: "测试模型",
      contextWindow: 128_000,
      permissionMode: "每次确认",
      onInput: overrides.onInput ?? (() => ({ kind: "sent" })),
      onCancel: overrides.onCancel ?? (() => {}),
      onExit: () => {},
      project: "测试项目",
    } as unknown as RunUiOptions,
    (event) => events.push(event),
  );
  return { ui, events };
}

function permission(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    toolName: "write_file",
    summary: "写入文件：a.txt",
    reason: "写到工作区外面",
    immune: false,
    forbidAlways: false,
    ...overrides,
  };
}

test("多条权限请求排队，不会互相覆盖；forbidAlways 的 allow_always 在后端被拒", async () => {
  const { ui, events } = makeUi();
  const first = ui.ui.requestPermission(permission({ forbidAlways: true }));
  const second = ui.ui.requestPermission(permission({ summary: "第二个" }));

  const requests = () => events.filter((event) => event.type === "permission_request");
  assert.equal(requests().length, 1, "同时只能弹一个，第二条排着");
  const firstRequest = requests()[0];
  assert.equal(firstRequest?.type, "permission_request");
  const firstId = firstRequest?.type === "permission_request" ? firstRequest.request.id : "";
  assert.ok(firstId);

  assert.equal(ui.resolvePermission(firstId, "allow_always"), false, "forbidAlways 时不给一直允许");
  assert.equal(ui.resolvePermission(firstId, "deny"), true);
  assert.equal(await first, "deny");
  assert.equal(requests().length, 2, "第一条答完自动弹第二条");
  const secondRequest = requests()[1];
  assert.equal(secondRequest?.type, "permission_request");
  if (secondRequest?.type === "permission_request") {
    assert.equal(ui.resolvePermission(secondRequest.request.id, "allow_once"), true);
  }
  assert.equal(await second, "allow_once");

  // 处理完后再来一条：状态已清理，不会残留。
  assert.equal(ui.pendingPermission, undefined);
  assert.equal(ui.resolvePermission("不存在的 id", "deny"), false);
});

test("dispose 用拒绝放走所有等待中的权限，不会把工具永久挂住", async () => {
  const { ui } = makeUi();
  const pending = ui.ui.requestPermission(permission());
  ui.close();
  assert.equal(await pending, "deny");
  assert.equal(await ui.ui.requestPermission(permission()), "deny");
  await ui.waitUntilExit();
});

test("picker 回调的 outcome 原样还回；取消走 onCancel", async () => {
  const { ui, events } = makeUi();
  let cancelled = 0;
  ui.openPicker({
    title: "测试选择",
    options: [{ value: "a", label: "选项 A" }],
    onChoose: () => ({ kind: "notice", text: "选了 A" }),
    onCancel: () => {
      cancelled += 1;
    },
  });
  const request = events.find((event) => event.type === "picker_request");
  assert.equal(request?.type, "picker_request");
  if (request?.type !== "picker_request") throw new Error("no picker request");
  const result = await ui.resolvePicker(request.request.id, ["a"]);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.outcome, { kind: "notice", text: "选了 A" });

  ui.openPicker({
    title: "取消",
    options: [{ value: "x", label: "X" }],
    onChoose: () => ({ kind: "none" }),
    onCancel: () => {
      cancelled += 1;
    },
  });
  const next = events.filter((event) => event.type === "picker_request").at(-1);
  if (next?.type === "picker_request") assert.equal(ui.cancelPicker(next.request.id), true);
  assert.equal(cancelled, 1);
});

test("核心事件被翻译成浏览器事件，meta 跟着 RunningUi 的 setter 更新", () => {
  const { ui, events } = makeUi();
  ui.ui.emit({ kind: "assistant_delta", text: "你好" });
  ui.ui.emit({ kind: "turn_state", state: "streaming" });
  ui.setModel("新模型");
  ui.setContextWindow(64_000);
  ui.setPermissionMode("只读");
  assert.deepEqual(events.slice(0, 2), [
    { type: "assistant_delta", text: "你好" },
    { type: "turn_state", state: "streaming" },
  ]);
  assert.equal(ui.meta.model, "新模型");
  assert.equal(ui.meta.contextWindow, 64_000);
  assert.equal(ui.meta.permissionMode, "只读");
  assert.equal(ui.meta.busy, true);
  const meta = events.at(-1);
  assert.equal(meta?.type, "meta");
  if (meta?.type === "meta") {
    assert.equal(meta.model, "新模型");
    assert.equal(meta.contextWindow, 64_000);
  }
});

test("输入回调通过 submitInput 原样转给 start.ts 的 onInput（同一套命令路由）", async () => {
  const seen: string[] = [];
  const { ui } = makeUi({
    onInput: (text) => {
      seen.push(text);
      return { kind: "sent" };
    },
  });
  await ui.submitInput("/help");
  await ui.submitInput("普通的话");
  assert.deepEqual(seen, ["/help", "普通的话"]);
});

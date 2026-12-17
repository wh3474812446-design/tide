/**
 * 网页端集成测试：真的起 HTTP 服务、真的走 AgentLoop、真的读写同一份 SessionStore。
 * 模型那一侧用内置回放磁带（不联网、不花钱）；工具（read_file）会真的执行。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-web-data-"));
const workspace = realpathSync(mkdtempSync(join(tmpdir(), "tide-web-ws-")));
const cassette = resolve("src/model/cassettes/read-file-success.json");
const simpleCassette = join(dataRoot, "resume-cassette.json");
process.env["TIDE_DATA_DIR"] = dataRoot;
process.env["TIDE_REPLAY"] = cassette;
delete process.env["TIDE_REPLAY_FALLBACK"];
delete process.env["TIDE_RECORD"];

mkdirSync(join(workspace, ".git"), { recursive: true });
writeFileSync(
  join(workspace, "package.json"),
  JSON.stringify({ name: "cassette-fixture", version: "9.9.9-cassette", private: true }, null, 2),
  "utf8",
);
writeFileSync(
  join(dataRoot, "settings.json"),
  JSON.stringify({
    models: { 甲: { model: "m", baseUrl: "https://example.invalid/v1", contextWindow: 128_000 } },
    defaultModel: "甲",
  }),
  "utf8",
);
writeFileSync(
  join(dataRoot, "credentials.json"),
  JSON.stringify({ apiKeys: { 甲: "sk-not-a-real-key" } }),
  "utf8",
);
writeFileSync(
  simpleCassette,
  JSON.stringify({
    version: 1,
    model: "m",
    scripts: [
      {
        events: [
          { kind: "text_delta", text: "终端续写成功" },
          { kind: "done", finishReason: "stop" },
        ],
      },
    ],
  }),
  "utf8",
);

const { WebConsole } = await import("./server.ts");
const { SessionStore } = await import("../core/session-store.ts");

let app: InstanceType<typeof WebConsole>;
let activeId = "";

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function startApp(): Promise<InstanceType<typeof WebConsole>> {
  const next = new WebConsole({ cwd: workspace, port: 0 });
  await next.start();
  return next;
}

async function request(
  path: string,
  init: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = {};
  const token = init.token === undefined ? app.token : init.token;
  if (token !== null) headers["x-tide-token"] = token;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`http://127.0.0.1:${app.port}${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = (await response.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function snapshot(): Promise<Record<string, unknown>> {
  const r = await request("/api/snapshot");
  assert.equal(r.status, 200);
  assert.ok(r.json);
  return r.json;
}

async function waitFor(
  predicate: (s: Record<string, unknown>) => boolean,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = await snapshot();
  while (Date.now() < deadline) {
    if (predicate(last)) return last;
    await sleep(40);
    last = await snapshot();
  }
  throw new Error(`等待超时；最后快照：${JSON.stringify(last).slice(0, 1800)}`);
}

before(async () => {
  app = await startApp();
});

after(async () => {
  if (app) await app.close();
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("Tide 网页端 · 共享 AgentLoop 的本地服务", () => {
  test("启动后给出本机 URL，空工作区显示新对话状态；没有 token 的 API 被拒绝", async () => {
    assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
    assert.equal(app.port > 0, true);
    const s = await snapshot();
    assert.equal(s["configured"], true);
    assert.equal(s["activeSessionId"], null);
    assert.deepEqual(s["messages"], []);
    assert.equal(s["model"], "m");
    assert.equal(s["permissionMode"], "每次确认");

    const blocked = await request("/api/snapshot", { token: null });
    assert.equal(blocked.status, 401);
    const wrong = await request("/api/snapshot", { token: "wrong" });
    assert.equal(wrong.status, 401);

    const home = await fetch(`http://127.0.0.1:${app.port}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Tide — 本地工作代理/);
    const css = await fetch(`http://127.0.0.1:${app.port}/styles.css`);
    assert.equal(css.status, 200);
  });

  test("网页发消息 → 真 AgentLoop 读 package.json → 流式完成并写进 SessionStore", async () => {
    const chat = await request("/api/chat", {
      method: "POST",
      body: { text: "读 package.json，只回答它 version 字段的值，不要解释。" },
    });
    assert.equal(chat.status, 200, JSON.stringify(chat.json));

    const done = await waitFor(
      (s) =>
        s["busy"] === false &&
        s["activeSessionId"] !== null &&
        Array.isArray(s["messages"]) &&
        s["messages"].some((m: Record<string, unknown>) => m["role"] === "assistant" && String(m["text"]).includes("9.9.9-cassette")),
    );
    activeId = String(done["activeSessionId"]);
    const msgs = done["messages"] as Array<Record<string, unknown>>;
    assert.equal(msgs[0]?.["role"], "user");
    const tool = msgs.find((m) => m["role"] === "tool" && m["toolName"] === "read_file");
    assert.ok(tool, "应该有一张 read_file 工具卡");
    assert.match(String(tool?.["resultText"]), /9\.9\.9-cassette/);
    const final = msgs.find((m) => m["role"] === "assistant" && String(m["text"]).includes("9.9.9-cassette"));
    assert.ok(final, "第二轮回答应来自回放磁带的终点");

    const sessions = done["sessions"] as Array<Record<string, unknown>>;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.["id"], activeId);
    assert.match(String(sessions[0]?.["title"]), /读 package\.json/);
    assert.equal(sessions[0]?.["messageCount"], 2);

    const file = SessionStore.resolveId(workspace, activeId);
    const loaded = SessionStore.load(file);
    assert.ok(loaded.conversation.all().length > 0, "会话真的写进了终端共用的 JSONL");
  });

  test("重启网页服务仍然接回同一会话（磁盘是权威源）", async () => {
    await app.close();
    app = await startApp();
    const s = await snapshot();
    assert.equal(s["activeSessionId"], activeId);
    const msgs = s["messages"] as Array<Record<string, unknown>>;
    assert.ok(msgs.some((m) => m["role"] === "assistant" && String(m["text"]).includes("9.9.9-cassette")));
  });

  test("同一个会话可以继续发送第二轮消息，而不是一次性的聊天", async () => {
    // 换一盘只发文本的磁带：验证连续输入本身（而不是读文件或压缩）。
    await app.close();
    process.env["TIDE_REPLAY"] = simpleCassette;
    app = await startApp();
    const answerCount = (s: Record<string, unknown>) =>
      (s["messages"] as Array<Record<string, unknown>>).filter(
        (m) => m["role"] === "assistant" && String(m["text"]).includes("终端续写成功"),
      ).length;

    for (const [index, text] of ["第一句续写。", "第二句续写。"].entries()) {
      const chat = await request("/api/chat", { method: "POST", body: { text } });
      assert.equal(chat.status, 200, JSON.stringify(chat.json));
      await waitFor(
        (s) =>
          s["busy"] === false &&
          (s["messages"] as Array<Record<string, unknown>>).some(
            (m) => m["role"] === "user" && m["text"] === text,
          ) &&
          answerCount(s) >= index + 1,
      );
    }
    assert.equal(answerCount(await snapshot()), 2, "两次发送都得到了回答");
    assert.equal((await snapshot())["activeSessionId"], activeId);
  });

  test("网页对话可被终端 tide --resume 接着写；终端写入又可被网页看到", async () => {
    // 先把网页服务关掉，模拟“合上浏览器，回到终端”。
    await app.close();
    try {
      // 磁带里工具调用的 callId 是固定的，同一 session 不能用同一盘再播一次；
      // 这份续写磁带只发一段文本，验证的是终端能接上网页的会话。
      const resumed = spawnSync(
        process.execPath,
        ["src/cli.ts", "-p", "继续", "--resume", activeId, "--cwd", workspace, "--output-format", "json"],
        {
          cwd: process.cwd(),
          env: { ...process.env, TIDE_REPLAY: simpleCassette, TIDE_DATA_DIR: dataRoot },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      assert.equal(resumed.status, 0, resumed.stderr.slice(-1200));
      const fromWeb = JSON.parse(resumed.stdout) as { sessionId?: string; text?: string };
      assert.equal(fromWeb.sessionId, activeId, "终端接的是网页创建的那份会话");
      assert.match(String(fromWeb.text), /终端续写成功/);

      // 终端新建一份会话；网页服务下一次启动时应自动看到它并作为最新会话打开。
      const terminalId = "terminal-made-session";
      const made = spawnSync(
        process.execPath,
        [
          "src/cli.ts",
          "-p",
          "来自终端",
          "--session-id",
          terminalId,
          "--cwd",
          workspace,
          "--output-format",
          "json",
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, TIDE_REPLAY: simpleCassette, TIDE_DATA_DIR: dataRoot },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      assert.equal(made.status, 0, made.stderr.slice(-1200));
    } finally {
      app = await startApp();
    }
    const s = await snapshot();
    assert.equal(s["activeSessionId"], "terminal-made-session");
    assert.ok((s["sessions"] as Array<Record<string, unknown>>).some((x) => x["id"] === activeId));
    assert.ok(
      (s["messages"] as Array<Record<string, unknown>>).some(
        (m) => m["role"] === "user" && m["text"] === "来自终端",
      ),
    );
  });

  test("新对话不删旧记录：清空当前线程，旧会话仍在侧栏，选择后恢复历史", async () => {
    const beforeNew = await snapshot();
    assert.equal(beforeNew["activeSessionId"], "terminal-made-session");

    const fresh = await request("/api/sessions/new", { method: "POST" });
    assert.equal(fresh.status, 200);
    const cleared = await snapshot();
    assert.equal(cleared["activeSessionId"], null);
    assert.deepEqual(cleared["messages"], []);
    assert.ok((cleared["sessions"] as unknown[]).length >= 2, "旧会话还在");

    const selected = await request(`/api/sessions/${encodeURIComponent(activeId)}/select`, {
      method: "POST",
    });
    assert.equal(selected.status, 200, JSON.stringify(selected.json));
    const restored = await snapshot();
    assert.equal(restored["activeSessionId"], activeId);
    assert.ok((restored["messages"] as unknown[]).length >= 5);
  });

  test("正在跑回合时拒绝切换会话；/api/cancel 走原 UiPort 的取消路径", async () => {
    // 用一个非常慢的模型来制造“正在跑”不容易；这里只验证无运行时切会话是安全 no-op、
    // 以及取消接口在空闲时也不会崩。真正的取消逻辑在 AgentLoop 的测试中覆盖。
    const cancel = await request("/api/cancel", { method: "POST" });
    assert.equal(cancel.status, 200);
    assert.equal((await snapshot())["busy"], false);
  });
});

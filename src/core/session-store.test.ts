/**
 * 会话存档的测试 —— 第 46 项（单文件）+ 第 1.3 项（恢复权威源）+ 第 163.1 项（不许静默失败）
 *
 * 注意：`paths` 在模块加载时就把数据根目录定死了，所以这里**先设 TIDE_DATA_DIR
 * 再动态 import**——否则会写到真实的 %LOCALAPPDATA%\Tide 里去。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-session-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { SessionStore, RecordType } = await import("./session-store.ts");
const { createMessage, MessageKind } = await import("./message.ts");
const { TideError, ErrorKind } = await import("../errors.ts");
const { projectSlug } = await import("../paths.ts");

const scratch = mkdtempSync(join(tmpdir(), "tide-session-raw-"));

after(() => {
  for (const dir of [dataRoot, scratch]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结论。
    }
  }
});

describe("第 46 项 · 单文件存档", () => {
  test("消息、检查点、子助手记录写进同一个文件", () => {
    const store = SessionStore.create("C:\\some\\workspace");
    store.appendMessage(createMessage.user(1, "你好"));
    store.appendOpaque(RecordType.Checkpoint, { turn: 1, files: ["a.ts"] });
    store.appendOpaque(RecordType.Subagent, { id: "sub-1", status: "done" });

    const lines = readFileSync(store.path, "utf8").trim().split("\n");
    const types = lines.map((l) => (JSON.parse(l) as { type: string }).type);

    // 第 46 项：三类记录同处一文件；头部 meta 一行。
    assert.deepEqual(types, [
      RecordType.Meta,
      RecordType.Message,
      RecordType.Checkpoint,
      RecordType.Subagent,
    ]);
  });

  test("存了能原样读回来（第 1.3 项：存什么恢复什么）", () => {
    const store = SessionStore.create("C:\\some\\workspace");
    store.appendMessage(createMessage.user(1, "第一句"));
    store.appendMessage(createMessage.assistant(1, "第一答"));

    const loaded = SessionStore.load(store.path);

    assert.equal(loaded.info.id, store.id);
    assert.equal(loaded.info.workspaceRoot, "C:\\some\\workspace");
    assert.equal(loaded.conversation.all().length, 2);
    const first = loaded.conversation.all()[0];
    assert.ok(first && first.kind === MessageKind.User && first.text === "第一句");
    assert.equal(loaded.droppedLines, 0);
    assert.equal(loaded.droppedMessages, 0);
  });

  test("🔴 第 46 项：子助手记录和对话消息在同一个文件里，且能分别读回来", () => {
    /**
     * 决策原文：单文件——对话消息、文件快照记录、**子助手记录**混在一起，
     * 靠行内 `type` 区分。「连带好处是停掉的子助手能从主会话文件里复活」靠的就是它。
     *
     * 在这之前 `RecordType.Subagent` 是个**零生产者也零读者**的空槽。
     */
    const store = SessionStore.create("C:\\ws");
    store.appendMessage(createMessage.user(1, "帮我查一下"));
    store.appendOpaque(RecordType.Subagent, {
      agent: "查证员",
      ok: true,
      transcript: [{ kind: "assistant", text: "查完了" }],
    });
    store.appendOpaque(RecordType.Todo, { items: [] });
    store.appendMessage(createMessage.assistant(1, "查完了"));

    const loaded = SessionStore.load(store.path);

    // ① 真在同一个文件里。
    const raw = readFileSync(store.path, "utf8");
    assert.match(raw, /"type":"subagent"/, "子助手记录该和消息在同一个文件");
    assert.match(raw, /"type":"message"/);

    // ② 读回来时按类型分得开，不互相污染。
    assert.equal(loaded.subagentRecords.length, 1);
    assert.equal(
      (loaded.subagentRecords[0] as Record<string, unknown>)["agent"],
      "查证员",
    );
    assert.equal(loaded.conversation.all().length, 2, "子助手记录不许混进对话消息");
    assert.equal(loaded.todoRecords.length, 1, "待办那一类也不许被顺走");
    assert.equal(loaded.droppedLines, 0, "🔴 认识的记录类型不许被当成坏行丢掉");
  });
});

describe("第 1.3 项 · 坏数据的处理", () => {
  test("🔴 坏行被跳过并计数——数量要能返回给调用方报给用户，不能只埋日志", () => {
    const file = join(scratch, "broken.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "meta",
          version: 1,
          id: "s1",
          workspaceRoot: "C:\\w",
          createdAt: "2026-07-27T00:00:00.000Z",
        }),
        "{这行不是 JSON",
        JSON.stringify({
          type: "message",
          message: {
            kind: "user",
            id: "m1",
            ts: "2026-07-27T00:00:00.000Z",
            turn: 1,
            text: "好的消息",
          },
        }),
        JSON.stringify({ type: "message", message: { 认不出来: true } }),
      ].join("\n"),
      "utf8",
    );

    const loaded = SessionStore.load(file);

    assert.equal(loaded.droppedLines, 1, "坏 JSON 行要被计数");
    assert.equal(loaded.droppedMessages, 1, "认不出的消息要被计数");
    assert.equal(loaded.conversation.all().length, 1, "好的消息要保住");
  });

  test("缺头部记录时报错，而不是猜一个出来", () => {
    const file = join(scratch, "no-meta.jsonl");
    writeFileSync(file, JSON.stringify({ type: "message", message: {} }), "utf8");

    assert.throws(
      () => SessionStore.load(file),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.equal(err.kind, ErrorKind.Configuration);
        return true;
      },
    );
  });

  test("文件不存在时抛 NotFound", () => {
    assert.throws(
      () => SessionStore.load(join(scratch, "根本没有这个文件.jsonl")),
      (err: unknown) => err instanceof TideError && err.kind === ErrorKind.NotFound,
    );
  });
});

describe("第 163.1 项 · 存不下去必须当场报错", () => {
  test("🔴 目录建不出来时当场抛错，不许静默降级成「只在内存里」", () => {
    // 在会话目录该出现的位置先放一个**同名文件**挡住，这样 mkdir 必然失败。
    const workspace = "C:\\被挡住的工作区";
    const slug = projectSlug(workspace);
    mkdirSync(join(dataRoot, "sessions"), { recursive: true });
    writeFileSync(join(dataRoot, "sessions", slug), "我是文件不是目录", "utf8");

    assert.throws(
      () => SessionStore.create(workspace),
      (err: unknown) => {
        assert.ok(err instanceof TideError, "必须抛 TideError，不能吞掉");
        assert.match(err.message, /存不下来|建不了/);
        // 必须告诉用户去看哪里——静默失败的反面是给出可操作的指引。
        assert.ok(err.guidance && err.guidance.length > 0, "要带一句怎么办");
        return true;
      },
    );
  });
});

// ── 第 163 项：会话恢复三个旗标 ──────────────────────────────────────

/**
 * 🔴 **这三个旗标第 163 项定过，但 2026-07-31 之前一行代码都没有。**
 *
 * 而且施工记录里给的理由是「恢复到什么程度……从没定过」——
 * **那句是错的**，第 163 项定过旗标语义。查无出处的论据，一并改掉了。
 */
describe("第 163 项 · 会话恢复的三个旗标", () => {
  function work(): string {
    return mkdtempSync(join(tmpdir(), "tide-resume-work-"));
  }

  test("listFor：按最近聊过的排前面，不是按创建时间", () => {
    const root = work();
    const first = SessionStore.create(root);
    const second = SessionStore.create(root);
    // 让先建的那个"最近聊过"。
    first.appendMessage(createMessage.user(1, "我后说的话"));

    const { list } = SessionStore.listFor(root);
    assert.equal(list.length, 2);
    assert.equal(list[0]?.id, first.id, "🔴 排最前的该是最近写过的那个，不是最近建的");
    // 🔴 只验第一个不够：两个元素的数组里「first 在前」和「second 被排到后面」
    // 是同一件事的两半，漏掉后一半的话，list 里混进第三个也照样绿。
    assert.equal(list[1]?.id, second.id, "后建但没聊过的那个要排在后面");
    assert.equal(SessionStore.latestFor(root).latest?.id, first.id);
  });

  test("listFor：没有会话时是空数组，不抛", () => {
    assert.deepEqual(SessionStore.listFor(work()), { list: [], unreadable: [] });
    assert.deepEqual(SessionStore.latestFor(work()), { latest: undefined, unreadable: [] });
  });

  test("🔴 `latestFor` 必须把 `unreadable` 一起交出去——`--continue` 走的就是它", () => {
    /**
     * `listFor` 自己的注释点名的危险场景就是这条路：
     * 「最新那个存档要是 stat 不了，它会去接**第二新**的那个，然后宣告已接上会话」。
     * 修复当时给 `listFor` 加了返回值，`resolveId` 和 `/resume` 都接了，
     * **偏偏 `--continue` 这条把它丢了**——于是那道 Fail loud 在它最该生效的地方失效。
     *
     * 这里不去伪造一个 stat 不了的文件（Windows 上要改 ACL，脆），
     * 只锁**签名**：返回值里必须有 `unreadable` 这一格，
     * 有了它调用方才可能转述，没有它就一定转述不了。
     */
    const root = work();
    SessionStore.create(root);
    const out = SessionStore.latestFor(root);
    assert.ok("unreadable" in out, "🔴 丢了 unreadable ＝ --continue 那条路没法 Fail loud");
    assert.ok(Array.isArray(out.unreadable));
    assert.ok(out.latest !== undefined, "有会话时 latest 要在");
  });

  test("🔴 旗标一的 id 也要校验——不然 --resume ../别处 能读到别项目的存档", () => {
    const root = work();
    SessionStore.create(root);
    // 读比写更隐蔽：读成功了它一声不吭，而报错文案还写着"这个项目下没有这个会话"。
    assert.throws(() => SessionStore.resolveId(root, "../别的项目/x"), /只能是字母数字/);
    assert.throws(() => SessionStore.resolveId(root, ".."), /只能是字母数字/);
  });

  test("旗标一 · 精确恢复：按 id 找得到，找不到要报出有哪些", () => {
    const root = work();
    const made = SessionStore.create(root);
    made.appendMessage(createMessage.user(1, "接着聊这个"));

    const file = SessionStore.resolveId(root, made.id);
    const loaded = SessionStore.load(file);
    assert.equal(loaded.info.id, made.id);
    assert.equal(loaded.conversation.all().length, 1);

    // ⚠️ 这里的 id 必须是**合法但不存在**的：非法 id 会先被路径校验拦下，
    // 走不到"报出有哪些"那条路，那样这条断言就测了别的东西。
    assert.throws(
      () => SessionStore.resolveId(root, "no-such-session"),
      (err: unknown) =>
        err instanceof TideError &&
        err.kind === ErrorKind.NotFound &&
        (err.guidance ?? "").includes(made.id),
      "🔴 找不到时要告诉他有哪些，否则他只能一个个猜",
    );
  });

  test("🔴 旗标三 · --session-id 只用于新建：撞了要报错，不许悄悄变成「接着写」", () => {
    const root = work();
    const made = SessionStore.create(root, "nightly-build");
    assert.equal(made.id, "nightly-build");

    assert.throws(
      () => SessionStore.create(root, "nightly-build"),
      /已经被占了/,
      "🔴 悄悄续写的话，同一条命令有时新建有时续写，脚本根本分不清拿到的是哪一种",
    );
  });

  test("🔴 --session-id 的 id 要能安全当文件名（它直接拼进路径）", () => {
    const root = work();
    // 这几个如果放过去，`--session-id ../../别处` 就能把存档写到会话目录之外。
    assert.throws(() => SessionStore.create(root, "a/b"), /只能是字母数字/);
    assert.throws(() => SessionStore.create(root, ".."), /只能是字母数字/);
    assert.throws(() => SessionStore.create(root, "../../跑出去"), /只能是字母数字/);
    assert.throws(() => SessionStore.create(root, ""), /只能是字母数字/);
  });

  test("恢复回来的对话内容和存进去的一致", () => {
    const root = work();
    const made = SessionStore.create(root);
    made.appendMessage(createMessage.user(1, "第一句"));
    made.appendMessage(createMessage.user(2, "第二句"));

    const loaded = SessionStore.load(SessionStore.resolveId(root, made.id));
    const texts = loaded.conversation.all().map((m) => (m as { text?: string }).text);
    assert.deepEqual(texts, ["第一句", "第二句"]);
    assert.equal(loaded.droppedLines, 0);
    assert.equal(loaded.droppedMessages, 0);
  });
});

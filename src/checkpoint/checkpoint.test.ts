/**
 * 检查点与回滚的测试 —— 第 47 / 163 / 48 / 2.3 / 163.1 项
 *
 * 阶段 8 的验收原文：「`/rewind` 能列出检查点、能只回代码、能只回对话；
 * 跨压缩的回滚不出错。」——除了 `/rewind` 那个界面入口（见《施工顺序.md》
 * 阶段 8 的完工记录），语义部分全部在这里验。
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-ckpt-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { CheckpointStore, RewindScope, MAX_CHECKPOINTS, UNREADABLE } = await import(
  "./checkpoint.ts"
);
const { Conversation } = await import("../core/conversation.ts");
const { createMessage } = await import("../core/message.ts");
const { PermissionMode } = await import("../core/port.ts");
const { TideError } = await import("../errors.ts");

const workspaces: string[] = [];
function newWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-ckpt-ws-"));
  workspaces.push(dir);
  return dir;
}

after(() => {
  for (const dir of [...workspaces, dataRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

/** 造一个带一条用户消息的对话，方便验截断。 */
function conversationWithTurns(turns: number): InstanceType<typeof Conversation> {
  const conv = new Conversation();
  conv.append(createMessage.system(0, "系统提示词"));
  for (let t = 1; t <= turns; t += 1) {
    conv.append(createMessage.user(t, `第 ${t} 句`));
    conv.append(createMessage.assistant(t, `回答 ${t}`));
  }
  return conv;
}

let ws: string;
let store: InstanceType<typeof CheckpointStore>;
let records: unknown[];

beforeEach(() => {
  ws = newWorkspace();
  records = [];
  store = new CheckpointStore({
    workspaceRoot: ws,
    backupDir: join(ws, ".backups"),
    persist: (payload) => records.push(payload),
  });
});

// ── 第 47 项：粒度与懒惰增量 ────────────────────────────────────────

describe("第 47 项 · 检查点粒度 = 每次用户发话一个", () => {
  test("发三次话就有三个点，编号连续", () => {
    store.begin(1, "第一句", PermissionMode.Default);
    store.begin(2, "第二句", PermissionMode.Default);
    store.begin(3, "第三句", PermissionMode.Default);

    const list = store.list();
    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((c) => c.index),
      [0, 1, 2],
    );
    assert.deepEqual(
      list.map((c) => c.turn),
      [1, 2, 3],
    );
  });

  test("列表上显示的是当时说的那句话，不是消息序号", () => {
    // 第 47 项选这个粒度的理由就是心智：想回的是「我说那句话之前」。
    store.begin(1, "帮我把登录改成邮箱验证码", PermissionMode.Default);
    assert.equal(store.list()[0]?.preview, "帮我把登录改成邮箱验证码");
  });

  test("预览取首个非空行，超 60 字符截断", () => {
    store.begin(1, "\n\n  真正的第一行  \n第二行", PermissionMode.Default);
    assert.equal(store.list()[0]?.preview, "真正的第一行");

    store.begin(2, "长".repeat(80), PermissionMode.Default);
    const preview = store.list()[1]?.preview ?? "";
    assert.equal(preview.length, 61); // 60 个字 + 省略号
    assert.ok(preview.endsWith("…"));
  });

  test("建点本身不备份任何文件——备份是懒惰的", () => {
    store.begin(1, "只是说句话", PermissionMode.Default);
    assert.equal(store.list()[0]?.hasFileChanges, false);
    assert.equal(store.list()[0]?.changedFileCount, 0);
    assert.ok(!existsSync(join(ws, ".backups")), "没动文件就不该建备份目录");
  });
});

describe("第 47 项 · 懒惰增量备份", () => {
  test("🔴 同一回合里同一个文件改十次，只备份第一次的旧内容", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "原始内容", "utf8");

    store.begin(1, "改它", PermissionMode.Default);
    for (let i = 0; i < 10; i += 1) {
      await store.recordBeforeChange(file);
      writeFileSync(file, `第 ${i} 次改动`, "utf8");
    }

    assert.equal(store.list()[0]?.changedFileCount, 1);
    // 备份目录里只该有一份内容——就是"原始内容"。
    const backups = readdirSync(join(ws, ".backups"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(ws, ".backups", backups[0] as string), "utf8"), "原始内容");
  });

  test("内容一样的两个文件共用一份备份（按内容哈希存）", async () => {
    const a = join(ws, "a.txt");
    const b = join(ws, "b.txt");
    writeFileSync(a, "一样的内容", "utf8");
    writeFileSync(b, "一样的内容", "utf8");

    store.begin(1, "改两个", PermissionMode.Default);
    await store.recordBeforeChange(a);
    await store.recordBeforeChange(b);

    assert.equal(store.list()[0]?.changedFileCount, 2);
    assert.equal(readdirSync(join(ws, ".backups")).length, 1, "同样内容应该只存一份");
  });

  test("文件不存在时记 null——这是「新建的文件」的标记", async () => {
    store.begin(1, "新建一个", PermissionMode.Default);
    await store.recordBeforeChange(join(ws, "还不存在.txt"));

    assert.equal(store.list()[0]?.changedFileCount, 1);
    const cp = store.at(0);
    assert.equal(Object.values(cp?.before ?? {})[0], null);
  });

  test("还没有人发过话时，备份调用是空操作（不炸）", async () => {
    // 启动期的内部操作可能在第一个检查点之前发生。
    await store.recordBeforeChange(join(ws, "x.txt"));
    assert.equal(store.count, 0);
  });
});

describe("第 47 项 · 列表只读元数据", () => {
  test("🔴 画列表不碰备份内容", async () => {
    const file = join(ws, "big.txt");
    writeFileSync(file, "x".repeat(100_000), "utf8");
    store.begin(1, "改大文件", PermissionMode.Default);
    await store.recordBeforeChange(file);

    // 把备份内容删掉，列表照样画得出来——证明它压根没去读。
    // 只是为了画一张选择列表，不该把那些很大的文件内容快照实体化出来。
    rmSync(join(ws, ".backups"), { recursive: true, force: true });

    const list = store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.hasFileChanges, true);
    assert.equal(list[0]?.changedFileCount, 1);
  });
});

// ── 第 163 项：上限 100 滚动淘汰 ────────────────────────────────────

describe("第 163 项 · 上限 100 滚动淘汰", () => {
  test("超过 100 个点就从最老的开始丢", () => {
    for (let t = 1; t <= MAX_CHECKPOINTS + 5; t += 1) {
      store.begin(t, `第 ${t} 句`, PermissionMode.Default);
    }
    const list = store.list();
    assert.equal(list.length, MAX_CHECKPOINTS);
    // 最老的 5 个被丢了，现在第一个是第 6 回合。
    assert.equal(list[0]?.turn, 6);
    assert.equal(list[list.length - 1]?.turn, MAX_CHECKPOINTS + 5);
  });

  test("被淘汰的点，它独占的备份文件会被回收", async () => {
    const file = join(ws, "a.txt");

    // 第 1 个点备份内容 A，之后每个点都不动文件。
    writeFileSync(file, "内容A", "utf8");
    store.begin(1, "改", PermissionMode.Default);
    await store.recordBeforeChange(file);
    assert.equal(readdirSync(join(ws, ".backups")).length, 1);

    // 灌满到把第 1 个点挤掉。
    for (let t = 2; t <= MAX_CHECKPOINTS + 1; t += 1) {
      store.begin(t, `第 ${t} 句`, PermissionMode.Default);
    }

    assert.equal(store.list()[0]?.turn, 2, "第 1 个点应该被挤掉了");
    assert.equal(
      readdirSync(join(ws, ".backups")).length,
      0,
      "没有点再引用它，那份备份该被回收",
    );
  });
});

// ── 第 48 项 + 第 2.3 项：三种回滚 ──────────────────────────────────

describe("第 48 项 · 代码和对话能分开回滚", () => {
  /** 造一个场景：第 2 回合改了文件、新建了文件。 */
  async function scenario(): Promise<{ conv: InstanceType<typeof Conversation>; edited: string; created: string }> {
    const edited = join(ws, "已存在.txt");
    const created = join(ws, "新建的.txt");
    writeFileSync(edited, "改动前", "utf8");

    const conv = conversationWithTurns(1);

    store.begin(2, "帮我改代码", PermissionMode.AcceptEdits);
    conv.append(createMessage.user(2, "帮我改代码"));
    await store.recordBeforeChange(edited);
    writeFileSync(edited, "改动后", "utf8");
    await store.recordBeforeChange(created);
    writeFileSync(created, "模型新建的", "utf8");
    conv.append(createMessage.assistant(2, "改好了"));

    return { conv, edited, created };
  }

  test("只回代码：文件回去了，对话原样留着", async () => {
    const { conv, edited, created } = await scenario();
    const before = conv.all().length;

    const result = await store.rewind(0, RewindScope.Code, conv);

    assert.equal(readFileSync(edited, "utf8"), "改动前");
    assert.ok(!existsSync(created), "模型新建的文件该被删掉");
    assert.equal(result.filesRestored, 1);
    assert.equal(result.filesDeleted, 1);
    assert.equal(result.messagesDropped, 0);
    assert.equal(conv.all().length, before, "只回代码不该动对话");
  });

  test("只回对话：对话截断了，文件原样留着", async () => {
    // 决策原文给的用途：代码改对了但解释得一塌糊涂，让它重说一遍。
    const { conv, edited, created } = await scenario();

    const result = await store.rewind(0, RewindScope.Conversation, conv);

    assert.equal(readFileSync(edited, "utf8"), "改动后", "只回对话不该动文件");
    assert.ok(existsSync(created), "只回对话不该删文件");
    assert.equal(result.filesRestored, 0);
    assert.equal(result.messagesDropped, 2, "第 2 回合那两条（用户消息 + 回答）该被截掉，不多不少");
    assert.ok(!conv.all().some((m) => m.turn >= 2), "第 2 回合起的消息该没了");
  });

  test("一起回：两样都回", async () => {
    const { conv, edited, created } = await scenario();

    const result = await store.rewind(0, RewindScope.Both, conv);

    assert.equal(readFileSync(edited, "utf8"), "改动前");
    assert.ok(!existsSync(created));
    assert.equal(result.filesRestored, 1);
    assert.equal(result.filesDeleted, 1);
    assert.equal(result.messagesDropped, 2, "第 2 回合那两条（用户消息 + 回答）该被截掉，不多不少");
  });

  test("🔴 第 2.3 项：回滚还原当时的权限模式", async () => {
    const { conv } = await scenario();
    const result = await store.rewind(0, RewindScope.Both, conv);
    assert.equal(result.permissionMode, PermissionMode.AcceptEdits);
  });

  test("第 2.3 项：截断是按回合序号一刀切，系统提示词留着", async () => {
    const { conv } = await scenario();
    await store.rewind(0, RewindScope.Both, conv);

    const kinds = conv.all().map((m) => m.turn);
    assert.ok(kinds.every((t) => t <= 1));
    assert.ok(conv.all().some((m) => m.kind === "system"), "系统提示词不该被截掉");
  });

  test("回滚之后，这个点及之后的检查点就不存在了", async () => {
    const { conv } = await scenario();
    store.begin(3, "又说一句", PermissionMode.Default);
    assert.equal(store.count, 2);

    await store.rewind(0, RewindScope.Both, conv);
    assert.equal(store.count, 0, "回滚点之后的历史被抹掉了，那些点也该跟着走");
  });

  test("只回代码时不砍检查点——对话还在，那些点仍然有效", async () => {
    const { conv } = await scenario();
    await store.rewind(0, RewindScope.Code, conv);
    assert.equal(store.count, 1);
  });

  test("回到更早的点：跨多个回合，每个文件取最早那一笔备份", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "v1", "utf8");
    const conv = conversationWithTurns(0);

    store.begin(1, "第一次改", PermissionMode.Default);
    conv.append(createMessage.user(1, "第一次改"));
    await store.recordBeforeChange(file);
    writeFileSync(file, "v2", "utf8");

    store.begin(2, "第二次改", PermissionMode.Default);
    conv.append(createMessage.user(2, "第二次改"));
    await store.recordBeforeChange(file);
    writeFileSync(file, "v3", "utf8");

    // 回到第 1 个点 = 回到 v1，不是 v2。
    await store.rewind(0, RewindScope.Both, conv);
    assert.equal(readFileSync(file, "utf8"), "v1");
  });

  test("点不存在时抛错，不静默什么都不做", async () => {
    const conv = conversationWithTurns(1);
    await assert.rejects(
      () => store.rewind(9, RewindScope.Both, conv),
      (err: unknown) => err instanceof TideError,
    );
  });
});

// ── 跨压缩（验收点）────────────────────────────────────────────────

describe("跨压缩的回滚", () => {
  test("🔴 回滚点落在压缩之前：不出错，但必须报出「历史回不到原样」", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "改动前", "utf8");

    const conv = new Conversation();
    conv.append(createMessage.system(0, "系统提示词"));
    conv.append(createMessage.user(2, "第二句"));
    store.begin(2, "第二句", PermissionMode.Default);
    await store.recordBeforeChange(file);
    writeFileSync(file, "改动后", "utf8");

    // 模拟一次压缩：第 2 回合那些消息被摘要顶替掉了（第 12/14 项的形状）。
    conv.replaceAll([
      createMessage.system(0, "系统提示词"),
      createMessage.injection(9, "compaction_notice", "（这里是压缩摘要）"),
    ]);

    const result = await store.rewind(0, RewindScope.Both, conv);

    // 第 2.3 项接受了这个代价，但不能假装没发生。
    assert.equal(result.historyLostToCompaction, true);
    // 代码那一半照样回得去——文件备份和对话压缩是两回事。
    assert.equal(readFileSync(file, "utf8"), "改动前");
  });

  test("没跨压缩时这个标记是 false", async () => {
    const conv = conversationWithTurns(2);
    store.begin(2, "第二句", PermissionMode.Default);
    const result = await store.rewind(0, RewindScope.Both, conv);
    assert.equal(result.historyLostToCompaction, false);
  });
});

// ── Fail loud ──────────────────────────────────────────────────────

describe("Fail loud", () => {
  test("🔴 备份内容丢了：报进 failures，不假装还原成功", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "原内容", "utf8");
    const conv = conversationWithTurns(1);

    store.begin(2, "改", PermissionMode.Default);
    await store.recordBeforeChange(file);
    writeFileSync(file, "新内容", "utf8");

    // 备份被外力删了（磁盘清理、杀软之类）。
    rmSync(join(ws, ".backups"), { recursive: true, force: true });

    const result = await store.rewind(0, RewindScope.Code, conv);

    assert.equal(result.filesRestored, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0]?.path.toLowerCase(), file.toLowerCase());
    assert.equal(readFileSync(file, "utf8"), "新内容", "还原失败就该保持原状");
  });

  test("🔴 第 163.1 项：备份目录建不了，当场抛错不静默降级", async () => {
    // 把备份目录指到一个"存在但是文件"的路径上，mkdir 必失败。
    const blocker = join(ws, "占位");
    writeFileSync(blocker, "我是文件不是目录", "utf8");

    const blocked = new CheckpointStore({
      workspaceRoot: ws,
      backupDir: join(blocker, "子目录"),
    });
    blocked.begin(1, "改", PermissionMode.Default);

    const file = join(ws, "a.txt");
    writeFileSync(file, "内容", "utf8");

    await assert.rejects(
      () => blocked.recordBeforeChange(file),
      (err: unknown) => err instanceof TideError,
      "存不下去必须当场说，不许让用户以为有回滚点",
    );
  });
});

// ── 存档往返（第 46 + 1.3 项）──────────────────────────────────────

describe("第 46 项 · 检查点记录进会话存档，恢复会话时读回来", () => {
  test("落盘的记录能原样重建出检查点", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "原内容", "utf8");

    store.begin(1, "第一句", PermissionMode.Plan);
    store.begin(2, "第二句", PermissionMode.Default);
    await store.recordBeforeChange(file);

    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      records,
    );

    const list = restored.list();
    assert.equal(list.length, 2);
    assert.equal(list[0]?.preview, "第一句");
    assert.equal(restored.at(0)?.permissionMode, PermissionMode.Plan);
    assert.equal(list[1]?.changedFileCount, 1);
  });

  test("同一回合的多条记录，后来的覆盖先前的", async () => {
    const a = join(ws, "a.txt");
    const b = join(ws, "b.txt");
    writeFileSync(a, "A", "utf8");
    writeFileSync(b, "B", "utf8");

    store.begin(1, "改两个", PermissionMode.Default);
    await store.recordBeforeChange(a); // 落一条：1 个文件
    await store.recordBeforeChange(b); // 再落一条：2 个文件

    /**
     * 🔴 必须是**精确**条数，不能写 `>= 3`。
     *
     * 审查当天做过一次反向验证：把检查点改成**每次存两遍**，
     * **919 个测试全过、0 失败**——这条 `>=` 就是它溜过去的地方。
     * 存两遍会让 records 变成 5、6 条，`>= 3` 照样绿。
     *
     * 3 = 建点 1 条 + 每次 `recordBeforeChange` 各 1 条 × 2。
     */
    assert.equal(records.length, 3, "建点一条 + 每次备份一条，多一条就是存重了");

    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      records,
    );
    assert.equal(restored.list().length, 1, "同一回合只该有一个点");
    assert.equal(restored.list()[0]?.changedFileCount, 2, "该取最后那条完整的");
  });

  test("认不出来的记录跳过，不带崩整个恢复", () => {
    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      [null, "乱七八糟", { kind: "别的东西" }, { kind: "checkpoint", checkpoint: { turn: 1 } }],
    );
    assert.equal(restored.list().length, 1);
    assert.equal(restored.at(0)?.permissionMode, PermissionMode.Default, "缺字段时取默认值");
  });
});

// ── P1-j：备份读不出来 ≠ 文件不存在 ────────────────────────────────

describe("P1-j · 回滚不许删掉一个原本存在的文件", () => {
  test("🔴 文件存在但读不出来时，记的不是「那时不存在」", async () => {
    const ws = newWorkspace();
    const store = new CheckpointStore({ workspaceRoot: ws, backupDir: join(dataRoot, "p1j-1") });
    store.begin(1, "第一句", PermissionMode.Default);

    // 造一个"stat 成功、readFile 失败"的路径：目录。
    // 生产里的对应场景是文件被占用／权限不足／编码读不了——
    // 共同点是 **stat 已经告诉我们它在了**。
    const dir = join(ws, "是个目录");
    mkdirSync(dir, { recursive: true });

    await store.recordBeforeChange(dir);

    const conv = conversationWithTurns(1);
    const result = await store.rewind(0, RewindScope.Code, conv);

    assert.ok(existsSync(dir), "🔴 一个原本存在的东西被回滚删掉了——这正是 P1-j");
    assert.equal(result.filesDeleted, 0, "不许当成「那时不存在」去删");
    assert.equal(result.failures.length, 1, "而且必须报出来，不许静默跳过");
    assert.match(result.failures[0]?.reason ?? "", /没能备份/);
  });

  test("真的不存在的文件，回滚时照旧删掉（这条性质没被改坏）", async () => {
    const ws = newWorkspace();
    const store = new CheckpointStore({ workspaceRoot: ws, backupDir: join(dataRoot, "p1j-2") });
    store.begin(1, "第一句", PermissionMode.Default);

    const created = join(ws, "回合里新建的.txt");
    // 记的时候它确实不存在。
    await store.recordBeforeChange(created);
    // 然后这一回合把它建出来了。
    writeFileSync(created, "新建的内容", "utf8");

    const conv = conversationWithTurns(1);
    const result = await store.rewind(0, RewindScope.Code, conv);

    assert.equal(existsSync(created), false, "回合里新建的文件该被回滚掉");
    assert.equal(result.filesDeleted, 1);
  });

  test("正常备份的文件照旧还原", async () => {
    const ws = newWorkspace();
    const store = new CheckpointStore({ workspaceRoot: ws, backupDir: join(dataRoot, "p1j-3") });
    store.begin(1, "第一句", PermissionMode.Default);

    const file = join(ws, "改过的.txt");
    writeFileSync(file, "原来的内容", "utf8");
    await store.recordBeforeChange(file);
    writeFileSync(file, "改成了别的", "utf8");

    const conv = conversationWithTurns(1);
    const result = await store.rewind(0, RewindScope.Code, conv);

    assert.equal(readFileSync(file, "utf8"), "原来的内容");
    assert.equal(result.filesRestored, 1);
  });
});

/**
 * 🔴 第 221 项 · 接会话时把回滚点一并恢复，**并说清哪些已经空了**
 *
 * `restoreFromRecords` 曾经是「写好了、有测试、**只被测试调用**」——
 * `app/start.ts` 每次都把 `checkpointRecords` 完整读出来然后原地扔掉，
 * 于是 `/rewind` 回不到接会话之前的任何一个点。
 *
 * 接上之后冒出的新问题：**索引跟着会话走，快照内容是另一套文件**、归 `gc()` 管。
 * 同一个项目开过别的会话，索引还在、内容早没了。
 * 这时候必须**在用户动手之前**说，而不是等他敲下 `/rewind` 才逐个报错。
 */
describe("🔴 第 221 项 · 恢复回滚点 + 快照丢失要提前说", () => {
  test("🔴 快照文件都在时，缺失数是 0（别乱报警）", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "原内容", "utf8");
    store.begin(1, "第一句", PermissionMode.Default);
    await store.recordBeforeChange(file);

    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      records,
    );
    assert.equal(restored.count, 1, "前提：回滚点恢复出来了");
    assert.equal(restored.countMissingBackups(), 0, "快照都在就不该报缺失");
  });

  test("🔴 快照被清理掉之后，恢复时要数得出来", async () => {
    const file = join(ws, "a.txt");
    writeFileSync(file, "原内容", "utf8");
    store.begin(1, "第一句", PermissionMode.Default);
    await store.recordBeforeChange(file);

    // 模拟 gc 把备份清了（索引还在会话存档里，内容没了）。
    const backupDir = join(ws, ".backups");
    for (const name of readdirSync(backupDir)) rmSync(join(backupDir, name));

    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir },
      records,
    );
    assert.equal(restored.count, 1, "索引照样恢复——别因为内容没了就把回滚点整个吞掉");
    assert.equal(
      restored.countMissingBackups(),
      1,
      "🔴 数不出来 = 用户要等敲下 /rewind 才知道这个点是空的",
    );
  });

  test("🔴 `null`（当时文件不存在）不算快照丢失", () => {
    /**
     * `before` 里 `null` 表示"这个回合开始时该文件还不存在"，
     * 回滚它等于删掉，**不需要任何快照文件**。
     * 把它算进缺失数会让每一个"新建文件"的回合都虚报一次。
     */
    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      [
        {
          kind: "checkpoint",
          checkpoint: {
            turn: 1,
            preview: "建了个新文件",
            permissionMode: PermissionMode.Default,
            before: { [join(ws, "新的.txt")]: null },
          },
        },
      ],
    );
    assert.equal(restored.count, 1);
    assert.equal(restored.countMissingBackups(), 0, "🔴 新建文件的回合被虚报成快照丢失");
  });

  /**
   * 🔴 **第三态也不该算缺失**（2026-08-01 全量 review 查出）。
   *
   * `before` 是三态，而 `countMissingBackups` 原来只挡了 `null`——
   * `UNREADABLE` 是个字符串（`"tide:未能备份"`），躲得过 `ref === null`，
   * 于是去 `existsSync(backupDir/tide:未能备份)` **恒 false**，记成丢失。
   *
   * 后果不是数字差一点，是**用户看到一句假诊断**：
   * 「⚠️ 快照内容已经不在了（备份被清理过）」——而备份根本没被清理过，
   * 是当初就没备份成。他会去查一个不存在的清理问题。
   *
   * 上面那条 `null` 的测试写于第 221 项，写的时候第三态就已经存在了——
   * **只想到自己刚踩的那一档，没回去把三态列一遍**。所以这里三档都列上。
   */
  test("🔴 三态逐档核对：只有真哈希那一档才需要快照文件", () => {
    const ws = newWorkspace();
    const restored = CheckpointStore.restoreFromRecords(
      { workspaceRoot: ws, backupDir: join(ws, ".backups") },
      [
        {
          kind: "checkpoint",
          checkpoint: {
            turn: 1,
            preview: "三种都来一个",
            permissionMode: PermissionMode.Default,
            before: {
              [join(ws, "新建的.txt")]: null, // 当时不存在 → 回滚=删掉，不要快照
              [join(ws, "读不出来的.txt")]: UNREADABLE, // 当时存在但没备份成 → 回滚=不动
              [join(ws, "备份过的.txt")]: "0".repeat(64), // 真哈希，而文件不在 → 这一条才算丢
            },
          },
        },
      ],
    );

    assert.equal(
      restored.countMissingBackups(),
      1,
      "🔴 只有真哈希那一档该数——另外两档都不需要快照文件，数进来就是在编造诊断",
    );
  });
});

/**
 * 🔴 第 222 项 · `gc()` 不许删别人的回滚点
 *
 * `backupDir` 是**按项目**分的，不是按会话分的。而 `gc()` 原来把
 * "不在本 store 的 live 集合里"一律当垃圾删——于是同一个项目开两个 Tide，
 * B 做一次 `/rewind` 触发 gc，**A 的回滚点全被删光**。
 * A 那边会报「备份内容丢了」（不是静默），但东西已经没了。
 */
describe("🔴 第 222 项 · gc 只清自己经手的备份", () => {
  test("🔴 另一个实例写的备份，本实例的 gc 不许碰", async () => {
    const shared = join(ws, ".backups");

    // A 实例：写一份备份，并让它保持 live（就一个回合，不会被 evict）。
    const aRecords: unknown[] = [];
    const a = new CheckpointStore({
      workspaceRoot: ws,
      backupDir: shared,
      persist: (p) => aRecords.push(p),
    });
    const fileA = join(ws, "甲.txt");
    writeFileSync(fileA, "甲的原内容", "utf8");
    a.begin(1, "甲在干活", PermissionMode.Default);
    await a.recordBeforeChange(fileA);

    const backupsAfterA = readdirSync(shared);
    assert.ok(backupsAfterA.length > 0, "前提：A 确实写了备份");

    // B 实例：同一个项目、同一个备份目录，自己开了一堆回合把自己的挤掉，
    // 然后触发 gc（`rewind` 会调）。
    const b = new CheckpointStore({ workspaceRoot: ws, backupDir: shared });
    const fileB = join(ws, "乙.txt");
    writeFileSync(fileB, "乙的原内容", "utf8");
    b.begin(1, "乙在干活", PermissionMode.Default);
    await b.recordBeforeChange(fileB);
    for (let i = 2; i < MAX_CHECKPOINTS + 5; i += 1) b.begin(i, `第 ${i} 句`, PermissionMode.Default);
    await b.rewind(0, RewindScope.Both, new Conversation()).catch(() => undefined);

    const left = readdirSync(shared);
    for (const name of backupsAfterA) {
      assert.ok(
        left.includes(name),
        `🔴 B 的 gc 把 A 的备份删了（${name}）——A 的回滚点就此作废`,
      );
    }
  });

  test("自己经手的、已经没人引用的备份，照旧要清掉（别把 gc 关死）", async () => {
    const dir = join(ws, ".backups-own");
    const store = new CheckpointStore({ workspaceRoot: ws, backupDir: dir });
    const file = join(ws, "自己的.txt");
    writeFileSync(file, "原内容", "utf8");

    store.begin(1, "第一句", PermissionMode.Default);
    await store.recordBeforeChange(file);
    const afterWrite = readdirSync(dir).length;
    assert.ok(afterWrite > 0, "前提：写了备份");

    // 开够多的回合把第 1 个挤出去，再触发一次 gc。
    for (let i = 2; i < MAX_CHECKPOINTS + 5; i += 1) {
      store.begin(i, `第 ${i} 句`, PermissionMode.Default);
    }
    await store.rewind(0, RewindScope.Both, new Conversation()).catch(() => undefined);

    assert.ok(
      readdirSync(dir).length < afterWrite,
      "🔴 自己产生的垃圾也不清了 = 这道闸把 gc 整个关死了",
    );
  });
});

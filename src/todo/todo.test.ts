/**
 * 待办与催办的测试 —— 第 82 / 44 / 45.2 / 148 项
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { TodoStore, TODO_CANCELLED, type TodoItem } from "./store.ts";
import { buildNudge, MAX_NUDGES_PER_INPUT } from "./nudge.ts";
import { TodoStatus } from "../core/port.ts";
import { TideError } from "../errors.ts";

function item(id: string, title: string, status: TodoItem["status"], extra: Partial<TodoItem> = {}): TodoItem {
  return { id, title, status, ...extra };
}

// ── 第 82 项：形状 ─────────────────────────────────────────────────

describe("第 82 项 · 待办的形状", () => {
  test("五个字段都存得住", () => {
    const store = new TodoStore();
    store.replace([
      item("1", "改登录逻辑", TodoStatus.InProgress, {
        description: "换成邮箱验证码",
        activeForm: "正在改登录逻辑",
      }),
    ]);
    const got = store.list()[0];
    assert.equal(got?.activeForm, "正在改登录逻辑");
    assert.equal(got?.description, "换成邮箱验证码");
  });

  test("编号重复直接抛", () => {
    const store = new TodoStore();
    assert.throws(
      () => store.replace([item("1", "甲", TodoStatus.Pending), item("1", "乙", TodoStatus.Pending)]),
      (e: unknown) => e instanceof TideError,
    );
  });

  test("没有主题直接抛", () => {
    const store = new TodoStore();
    assert.throws(() => store.replace([item("1", "", TodoStatus.Pending)]), (e: unknown) => e instanceof TideError);
  });

  test("认不出的状态直接抛", () => {
    const store = new TodoStore();
    assert.throws(
      () => store.replace([item("1", "甲", "随便编一个" as TodoItem["status"])]),
      (e: unknown) => e instanceof TideError,
    );
  });

  test("整表替换：新表覆盖旧表", () => {
    const store = new TodoStore();
    store.replace([item("1", "甲", TodoStatus.Pending), item("2", "乙", TodoStatus.Pending)]);
    store.replace([item("3", "丙", TodoStatus.Pending)]);
    assert.deepEqual(store.list().map((t) => t.id), ["3"]);
  });
});

// ── 第 148 项：取消必须带原因 ───────────────────────────────────────

describe("🔴 第 148 项 · 标已取消必须写原因", () => {
  test("不写原因直接抛，且错误话说清为什么", () => {
    const store = new TodoStore();
    try {
      store.replace([item("1", "接支付", TODO_CANCELLED)]);
      assert.fail("应该抛");
    } catch (err) {
      assert.ok(err instanceof TideError);
      assert.match(err.message, /没写原因/);
      assert.match(err.guidance ?? "", /挂在那儿不说话|最难排查/);
    }
  });

  test("写了原因就放行", () => {
    const store = new TodoStore();
    store.replace([item("1", "接支付", TODO_CANCELLED, { cancelReason: "没有支付网关的密钥" })]);
    assert.equal(store.list()[0]?.cancelReason, "没有支付网关的密钥");
  });

  test("空白原因不算写了", () => {
    const store = new TodoStore();
    assert.throws(
      () => store.replace([item("1", "接支付", TODO_CANCELLED, { cancelReason: "   " })]),
      (e: unknown) => e instanceof TideError,
    );
  });

  test("已取消的不算「没做完」——它已经有交代了", () => {
    const store = new TodoStore();
    store.replace([
      item("1", "接支付", TODO_CANCELLED, { cancelReason: "缺密钥" }),
      item("2", "改登录", TodoStatus.Pending),
    ]);
    assert.deepEqual(store.unfinished().map((t) => t.id), ["2"]);
  });
});

// ── 第 44 项：落盘 ─────────────────────────────────────────────────

describe("第 44 项 · 落盘（不加锁）", () => {
  test("每次变更落一条快照，恢复取最后一条", () => {
    const records: unknown[] = [];
    const store = new TodoStore({ persist: (p) => records.push(p) });

    store.replace([item("1", "甲", TodoStatus.Pending)]);
    store.replace([item("1", "甲", TodoStatus.Completed), item("2", "乙", TodoStatus.Pending)]);

    assert.equal(records.length, 2);
    const restored = TodoStore.restore(records);
    assert.equal(restored.length, 2, "恢复的是最后那张表");
    assert.equal(restored[0]?.status, TodoStatus.Completed);
  });

  test("认不出来的记录跳过，不带崩整张表", () => {
    const restored = TodoStore.restore([
      null,
      "乱七八糟",
      { kind: "别的" },
      { kind: "todos", items: [{ id: "1", title: "好的", status: "pending" }, { 坏的: true }] },
    ]);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.id, "1");
  });

  /**
   * 🔴 **这条原来断言的是反的**（P1-k）。原标题：「界面只认三态，已取消的按已完成显示」。
   *
   * 把 `cancelled` 折成 `Completed` 的后果：「这条我不做了，因为缺密钥」
   * 在界面上和「做完了」长得一模一样，`cancelReason` 用户**一次都看不到**——
   * 第 148 项那句「不许装死」的全部意义就没了。
   */
  test("🔴 P1-k：取消是独立状态，不许伪装成已完成", () => {
    const store = new TodoStore();
    store.replace([item("1", "接支付", TODO_CANCELLED, { cancelReason: "缺密钥" })]);
    const ui = store.forUi()[0];
    assert.equal(ui?.status, TodoStatus.Cancelled, "🔴 取消被伪装成完成了——这正是 P1-k");
    assert.notEqual(ui?.status, TodoStatus.Completed);
  });

  test("🔴 P1-k：取消原因要跟着传到界面，不许只留在存储里", () => {
    const store = new TodoStore();
    store.replace([item("1", "接支付", TODO_CANCELLED, { cancelReason: "缺密钥" })]);
    assert.match(store.forUi()[0]?.title ?? "", /缺密钥/, "原因看不见等于没报");
  });

  test("P1-k：三个正常状态原样传（没把映射整个改坏）", () => {
    const store = new TodoStore();
    store.replace([
      item("1", "甲", TodoStatus.Pending),
      item("2", "乙", TodoStatus.InProgress),
      item("3", "丙", TodoStatus.Completed),
    ]);
    assert.deepEqual(
      store.forUi().map((t) => t.status),
      [TodoStatus.Pending, TodoStatus.InProgress, TodoStatus.Completed],
    );
    assert.deepEqual(
      store.forUi().map((t) => t.title),
      ["甲", "乙", "丙"],
      "没取消的标题不许被加尾巴",
    );
  });
});

// ── 第 45.2 + 148 项：催办 ─────────────────────────────────────────

describe("第 45.2 + 148 项 · 催办", () => {
  const base = {
    unfinished: [item("1", "改登录", TodoStatus.InProgress)],
    usedToolsThisTurn: false,
    nudgesSoFar: 0,
    verificationActive: false,
  };

  test("🔴 有未完成待办 + 这回合一个工具都没调 → 催", () => {
    const nudge = buildNudge(base);
    assert.ok(nudge);
    assert.match(nudge, /待办还没做完/);
    assert.match(nudge, /改登录/);
  });

  test("🔴 这回合调过工具就不催（它正在干活）", () => {
    assert.equal(buildNudge({ ...base, usedToolsThisTurn: true }), undefined);
  });

  test("待办都做完了就不催", () => {
    assert.equal(buildNudge({ ...base, unfinished: [] }), undefined);
  });

  test("🔴 第 45.2 项：每次输入最多催 2 次", () => {
    assert.ok(buildNudge({ ...base, nudgesSoFar: MAX_NUDGES_PER_INPUT - 1 }));
    assert.equal(buildNudge({ ...base, nudgesSoFar: MAX_NUDGES_PER_INPUT }), undefined);
  });

  test("🔴 第 148 项：验收流水线激活时催办让位", () => {
    // 两套机制同时朝模型喊话会互相打架。
    assert.equal(buildNudge({ ...base, verificationActive: true }), undefined);
  });

  test("🔴 催办文案必须写清「真被卡住就明说并标已取消」", () => {
    const nudge = buildNudge(base) ?? "";
    assert.match(nudge, /被外部卡住/);
    assert.match(nudge, /标成已取消/);
    assert.match(nudge, /写上原因/);
    assert.match(nudge, /挂在那儿不吭声/);
  });

  test("进行中和还没开始分开列", () => {
    const nudge =
      buildNudge({
        ...base,
        unfinished: [
          item("1", "改登录", TodoStatus.InProgress),
          item("2", "写测试", TodoStatus.Pending),
        ],
      }) ?? "";
    const inProgressAt = nudge.indexOf("进行中");
    const pendingAt = nudge.indexOf("还没开始");
    assert.ok(inProgressAt > 0 && pendingAt > inProgressAt, "两类要分开列，进行中在前");
  });
});

/**
 * 🔴 第 220 项 · 校验失败时不许留下半截状态
 *
 * `replace()` 曾经是**先赋值再校验**。`validate` 抛错时：
 * 新清单已经装进内存了，而 `persist` / `onChange` 都在抛点后面没跑到。
 * 于是三方分叉——内存是被拒的那份、界面还是旧的、磁盘也还是旧的。
 *
 * 🔴 上面那几条 `assert.throws` **全都只查了"抛没抛"**，
 * 一条都没查抛完之后 `store.list()` 是什么——把修复退回去它们照样绿。
 * 这一组才是真的回归测试。
 */
describe("🔴 第 220 项 · 待办校验失败要保持原样", () => {
  /** 造一个装了两条待办、并且记录了落盘和界面通知的 store。 */
  function loaded() {
    const persisted: unknown[] = [];
    const pushed: unknown[][] = [];
    const store = new TodoStore({
      persist: (p) => persisted.push(p),
      onChange: (items) => pushed.push([...items]),
    });
    store.replace([item("1", "甲", TodoStatus.Pending), item("2", "乙", TodoStatus.Pending)]);
    persisted.length = 0;
    pushed.length = 0;
    return { store, persisted, pushed };
  }

  const badLists: Array<[string, TodoItem[]]> = [
    ["编号重复", [item("1", "甲", TodoStatus.Pending), item("1", "乙", TodoStatus.Pending)]],
    ["没有主题", [item("1", "", TodoStatus.Pending)]],
    ["状态认不出", [item("1", "甲", "随便编一个" as TodoItem["status"])]],
  ];

  for (const [why, bad] of badLists) {
    test(`🔴 ${why} → 抛错之后原来那份清单必须一条不少`, () => {
      const { store, persisted, pushed } = loaded();

      assert.throws(() => store.replace(bad), (e: unknown) => e instanceof TideError);

      assert.equal(store.list().length, 2, `🔴 ${why}：被拒的清单装进内存了`);
      assert.deepEqual(
        store.list().map((t) => t.id),
        ["1", "2"],
        "内存里必须还是原来那两条",
      );
      assert.equal(persisted.length, 0, "没通过校验就不该落盘");
      assert.equal(pushed.length, 0, "没通过校验就不该通知界面");
    });
  }

  test("🔴 抛错之后 `unfinished()` 还得对——第 45.2 项那条督促全靠它", () => {
    /**
     * 这条是"后果"那一端：内存被清空之后没有报错，
     * 但「没干完不让收工」那道闸会**静默失效**——
     * 模型说完就能收工，而磁盘上还躺着两条没做完的。
     */
    const { store } = loaded();
    assert.equal(store.unfinished().length, 2, "前提：本来有两条没干完");

    assert.throws(
      () => store.replace([item("1", "甲", "乱写" as TodoItem["status"])]),
      (e: unknown) => e instanceof TideError,
    );

    assert.equal(store.unfinished().length, 2, "🔴 督促用的是它——被清空就等于闸没了");
  });

  test("校验通过的正常替换照旧生效（回归）", () => {
    const { store, persisted, pushed } = loaded();
    store.replace([item("9", "丙", TodoStatus.Pending)]);
    assert.deepEqual(store.list().map((t) => t.id), ["9"]);
    assert.equal(persisted.length, 1, "该落盘");
    assert.equal(pushed.length, 1, "该通知界面");
  });
});

/**
 * 🔴 第 221 项 · 接会话时待办要跟着回来
 *
 * `TodoStore.restore` 曾经是「写好了、有测试、**只被测试调用**」——
 * 存档里的待办每次都完整读出来然后原地扔掉。
 * 后果不只是"清单空了"：第 45.2 项那条「没干完不让收工」的督促
 * 也跟着没了依据，接上会话之后模型说完就能收工，
 * 而磁盘上还躺着几条没做完的。
 */
describe("🔴 第 221 项 · 恢复待办", () => {
  test("🔴 存档里的待办 → hydrate → 清单和「没干完」都对得上", () => {
    // ① 上一次会话：落了一份快照。
    const written: unknown[] = [];
    const before = new TodoStore({ persist: (p) => written.push(p) });
    before.replace([
      item("1", "接支付", TodoStatus.Completed),
      item("2", "写测试", TodoStatus.Pending),
      item("3", "改文案", TodoStatus.InProgress),
    ]);
    assert.ok(written.length > 0, "前提：确实落盘了");

    // ② 这一次会话：从存档读回来装进新 store。
    const revived = TodoStore.restore(written);
    const after = new TodoStore();
    after.hydrate(revived);

    assert.equal(after.list().length, 3, "🔴 三条都要回来");
    assert.deepEqual(after.list().map((t) => t.id), ["1", "2", "3"]);
    assert.equal(
      after.unfinished().length,
      2,
      "🔴 「没干完」要跟着回来——第 45.2 项那条督促全靠它",
    );
  });

  test("🔴 hydrate 不许回写存档——不然每接一次会话文件就长一截", () => {
    const written: unknown[] = [];
    const store = new TodoStore({ persist: (p) => written.push(p) });
    store.hydrate([item("1", "甲", TodoStatus.Pending)]);
    assert.equal(written.length, 0, "🔴 hydrate 回写了 = 存档里全是重复快照");
  });

  test("hydrate 要通知界面（接上会话之后待办面板得显示出来）", () => {
    const pushed: unknown[][] = [];
    const store = new TodoStore({ onChange: (items) => pushed.push([...items]) });
    store.hydrate([item("1", "甲", TodoStatus.Pending)]);
    assert.equal(pushed.length, 1);
    assert.equal((pushed[0] as unknown[]).length, 1);
  });

  test("🔴 存档里有认不出的旧数据时 hydrate 不许抛——一条脏数据不该毁掉整次恢复", () => {
    const revived = TodoStore.restore([
      { kind: "todos", items: [{ 这不是个待办: true }] },
      { kind: "todos", items: [{ id: "1", title: "甲", status: "pending" }] },
    ]);
    const store = new TodoStore();
    assert.doesNotThrow(() => store.hydrate(revived));
  });
});

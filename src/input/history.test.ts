/**
 * 输入历史的测试 —— 第 153 项
 *
 * 🔴 三条最要紧的：
 *   ① **历史文件里不许出现粘贴正文**——这一项存在的全部理由就是防它膨胀
 *   ② **跨会话召回要能展开**——芯片编号是会话内的，召回时必须重新登记
 *   ③ **内容捞不回来要明说**——不许留一个静默展开成字面量的悬空占位符
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { HISTORY_LIMIT, InputHistory } from "./history.ts";
import { PasteStore, pastePlaceholder } from "./paste.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-history-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** 造一段肯定超折叠阈值的内容。 */
function bigPaste(marker: string): string {
  return `${marker}\n${"内容行".repeat(40)}\n`.repeat(12);
}

describe("第 153 项 · 按项目存、上限 100 条", () => {
  test("存了能读回来，顺序是老的在前", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();

    history.add("第一句", store);
    history.add("第二句", store);

    assert.deepEqual(
      history.list().map((e) => e.text),
      ["第一句", "第二句"],
    );
  });

  test("空白输入不进历史", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    history.add("   ", new PasteStore());
    assert.equal(history.list().length, 0);
  });

  test("🔴 上限 100 条：砍掉最老的，留最新的", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();

    for (let i = 1; i <= HISTORY_LIMIT + 15; i += 1) history.add(`第 ${i} 句`, store);

    const list = history.list();
    assert.equal(list.length, HISTORY_LIMIT);
    assert.equal(list[0]?.text, `第 16 句`, "最老的 15 条该被砍掉");
    assert.equal(list.at(-1)?.text, `第 ${HISTORY_LIMIT + 15} 句`);
  });

  test("两个项目各存各的，互不串台", () => {
    const dir = tempDir();
    const a = new InputHistory("C:/work/proj-a", dir);
    const b = new InputHistory("C:/work/proj-b", dir);
    a.add("A 项目说的话", new PasteStore());
    b.add("B 项目说的话", new PasteStore());

    assert.deepEqual(a.list().map((e) => e.text), ["A 项目说的话"]);
    assert.deepEqual(b.list().map((e) => e.text), ["B 项目说的话"]);
  });
});

describe("🔴 第 153 项 · 大段粘贴外置，历史文件里只留引用", () => {
  test("历史文件里不含粘贴正文，只有哈希", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();

    const content = bigPaste("这是不该出现在历史文件里的正文");
    const entry = store.capture(content);
    assert.ok(entry, "这段得真的超阈值");
    history.add(`看看 ${pastePlaceholder(entry)}`, store);

    const raw = readFileSync(join(dir, `${readdirOne(dir)}`), "utf8");
    assert.ok(
      !raw.includes("这是不该出现在历史文件里的正文"),
      "🔴 粘贴正文绝不能落进历史文件——这一项存在的理由就是防它膨胀",
    );
    assert.match(raw, /"hash":"[0-9a-f]{64}"/, "该只留一个哈希引用");
    assert.match(raw, /"originalLength":\d+/, "原长度要留着，截断说明靠它");
  });

  test("同一段内容粘两次，磁盘上只有一份", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();
    const content = bigPaste("重复内容");

    const first = store.capture(content);
    const second = store.capture(content);
    assert.ok(first && second);
    history.add(pastePlaceholder(first), store);
    history.add(pastePlaceholder(second), store);

    const blobs = readdirAll(join(dir, "pastes"));
    assert.equal(blobs.length, 1, `同内容该只存一份，实际 ${blobs.length} 份`);
  });
});

describe("🔴 第 153 项 · 跨会话召回", () => {
  test("新会话召回：内容重新登记、编号跟着改写、展开得回原文", () => {
    const dir = tempDir();
    const content = bigPaste("跨会话要还能拿到的正文");

    // ── 会话一：粘贴 + 存历史 ──
    const sessionOne = new PasteStore();
    const entry = sessionOne.capture(content);
    assert.ok(entry);
    assert.equal(entry.id, 1);
    const historyOne = new InputHistory("C:/work/proj-a", dir);
    historyOne.add(`帮我看看 ${pastePlaceholder(entry)}`, sessionOne);

    // ── 会话二：store 是全新的，而且已经有别的芯片占了 #1 ──
    const sessionTwo = new PasteStore();
    sessionTwo.capture(bigPaste("会话二自己的粘贴"));
    const historyTwo = new InputHistory("C:/work/proj-a", dir);

    const recalled = historyTwo.recall(historyTwo.list()[0]!, sessionTwo);

    assert.ok(!recalled.includes("#1"), `旧编号该被改写掉，实际：${recalled}`);
    assert.match(recalled, /^帮我看看 \[粘贴内容 #2 ＋\d+ 行\]$/);
    assert.equal(
      sessionTwo.expand(recalled),
      `帮我看看 ${content}`,
      "展开出来必须是原文，一个字不差",
    );
  });

  test("🔴 内容文件丢了：召回时明说丢了，不留一个静默展开的悬空占位符", () => {
    const dir = tempDir();
    const store = new PasteStore();
    const entry = store.capture(bigPaste("待会儿要被删掉的正文"));
    assert.ok(entry);

    const history = new InputHistory("C:/work/proj-a", dir);
    history.add(`看看 ${pastePlaceholder(entry)}`, store);

    // 模拟用户清了数据目录里的内容池。
    rmSync(join(dir, "pastes"), { recursive: true, force: true });

    const fresh = new PasteStore();
    const recalled = new InputHistory("C:/work/proj-a", dir).recall(history.list()[0]!, fresh);

    assert.match(recalled, /已丢失/, "🔴 必须明说丢了");
    assert.equal(fresh.expand(recalled), recalled, "展开也不该变出内容来");
  });
});

describe("第 153 项 · 坏文件不许把程序带崩", () => {
  test("历史文件是坏 JSON：当作没有历史，不抛", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    history.add("先写一条把文件建出来", new PasteStore());
    writeFileSync(join(dir, readdirOne(dir)), "{这不是 JSON", "utf8");

    const reopened = new InputHistory("C:/work/proj-a", dir);
    assert.deepEqual(reopened.list(), []);
  });

  test("历史文件不存在：list 交出空数组而不是报错", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/从没写过的项目", dir);
    assert.deepEqual(history.list(), []);
    assert.ok(!existsSync(join(dir, "pastes")), "没写过就不该凭空建目录");
  });
});

// ── 小工具 ──────────────────────────────────────────────────────────

function readdirAll(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function readdirOne(dir: string): string {
  const found = readdirAll(dir).filter((f) => f.endsWith(".json"));
  assert.equal(found.length, 1, `该正好有一个历史文件，实际 ${found.length} 个`);
  return found[0]!;
}

// ── N-8 / N-9：翻历史的两个坑 ──────────────────────────────────────

describe("N-8 · 同一段粘贴在一个会话里只登记一次", () => {
  test("🔴 连按 5 次 ↑ 不该在 store 里塞 5 份一样的内容", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();

    const entry = store.capture(bigPaste("同一段内容"));
    assert.ok(entry);
    history.add(`看看这段 ${pastePlaceholder(entry)}`, store);

    // 换一个会话（新 store），模拟重开 Tide 之后翻历史。
    const later = new InputHistory("C:/work/proj-a", dir);
    const freshStore = new PasteStore();
    const list = later.list();
    const target = list[list.length - 1];
    assert.ok(target);

    const recalls = Array.from({ length: 5 }, () => later.recall(target, freshStore));

    // 🔴 五次召回必须拿到**同一个编号**——曾经是 #1…#5，一路涨。
    assert.equal(
      new Set(recalls).size,
      1,
      `🔴 翻 5 次历史得到 ${new Set(recalls).size} 种不同文本——每次都重新登记了一份`,
    );
    // 而且展开出来必须还是原内容（缓存没有把内容弄丢）。
    assert.match(freshStore.expand(recalls[0] ?? ""), /同一段内容/);
  });

  test("不同内容还是各登记各的（没把缓存做成一锅烩）", () => {
    const dir = tempDir();
    const history = new InputHistory("C:/work/proj-a", dir);
    const store = new PasteStore();

    const a = store.capture(bigPaste("内容甲"));
    const b = store.capture(bigPaste("内容乙"));
    assert.ok(a && b);
    history.add(`甲 ${pastePlaceholder(a)}`, store);
    history.add(`乙 ${pastePlaceholder(b)}`, store);

    const later = new InputHistory("C:/work/proj-a", dir);
    const freshStore = new PasteStore();
    const list = later.list();
    const textA = later.recall(list[list.length - 2] as never, freshStore);
    const textB = later.recall(list[list.length - 1] as never, freshStore);

    assert.notEqual(textA, textB);
    assert.match(freshStore.expand(textA), /内容甲/);
    assert.match(freshStore.expand(textB), /内容乙/);
  });
});

describe("N-9 · 历史存不进去要说给用户听", () => {
  test("🔴 写盘失败要走 onProblem，不是只记日志", () => {
    const dir = tempDir();
    const problems: string[] = [];
    const history = new InputHistory("C:/work/proj-a", dir, (t) => problems.push(t));
    // 把**历史目录本身**占成一个文件——底下再想建目录、写文件必然失败。
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "这不是目录", "utf8");

    history.add("会存不进去的一句话", new PasteStore());

    assert.equal(problems.length, 1, "🔴 存盘失败对用户完全无声——这正是 N-9");
    assert.match(problems[0] ?? "", /历史/);
  });

  test("存得进去时不打扰用户", () => {
    const dir = tempDir();
    const problems: string[] = [];
    const history = new InputHistory("C:/work/proj-a", dir, (t) => problems.push(t));
    history.add("正常的一句话", new PasteStore());
    assert.deepEqual(problems, []);
  });
});

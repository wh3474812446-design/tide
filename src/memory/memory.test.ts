/**
 * 记忆的存储与写入闸测试 —— 第 66 / 140 / 137 项
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-mem-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const store = await import("./store.ts");
const { MemoryWriteGuard } = await import("./guard.ts");
const { MemoryScope, MemoryType } = store;

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不该让测试挂掉。
  }
});

/** 在记忆目录里造一个作用域目录——查重闸只认记忆目录底下的路径。 */
function newMemoryDir(): string {
  const dir = join(dataRoot, "memory", `ws-${Math.floor(Math.random() * 1e9)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function card(name: string, description: string, body: string, type = MemoryType.Feedback): string {
  return store.renderCard({ name, description, type, body });
}

// ── 第 66 项：卡片形状 ──────────────────────────────────────────────

describe("第 66 项 · 卡片形状", () => {
  test("写出来的能原样读回去", () => {
    const original = {
      name: "示例-讲解要从零开始",
      description: "别默认对方懂行话，术语先解释再用",
      type: MemoryType.User,
      body: "他不是程序员，讲解时别堆代码符号。",
    };
    const parsed = store.parseCard(store.renderCard(original));
    assert.deepEqual(parsed, original);
  });

  test("🔴 四类型是闭集，别的类型一律认不出来", () => {
    const bogus = card("x", "y", "z").replace("type: feedback", "type: 随便编一个");
    assert.equal(store.parseCard(bogus), undefined);
  });

  test("缺字段的卡片认不出来（不许半张卡片进库）", () => {
    assert.equal(store.parseCard("---\nname: 只有名字\n---\n正文"), undefined);
    assert.equal(store.parseCard("没有 frontmatter 的一段话"), undefined);
  });

  test("认得出嵌套一层的 metadata.type 写法", () => {
    // 这正是日常使用中真实存在的卡片形状，必须认得出来。
    const text = "---\nname: a\ndescription: b\nmetadata:\n  type: project\n---\n\n正文";
    assert.equal(store.parseCard(text)?.type, MemoryType.Project);
  });
});

// ── 第 140 项：扫描参数 ─────────────────────────────────────────────

describe("第 140 项 · 扫目录的参数", () => {
  test("只读前 30 行也能拿到 frontmatter", () => {
    const dir = newMemoryDir();
    const long = card("长卡片", "描述", "正文\n".repeat(500));
    writeFileSync(join(dir, "long.md"), long, "utf8");

    const result = store.scanCards(dir, MemoryScope.Project);
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0]?.description, "描述");
  });

  test("目录页不算卡片", () => {
    const dir = newMemoryDir();
    writeFileSync(join(dir, "MEMORY.md"), "- [标题](a.md) — 钩子\n", "utf8");
    writeFileSync(join(dir, "a.md"), card("a", "描述", "正文"), "utf8");

    const result = store.scanCards(dir, MemoryScope.Project);
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0]?.name, "a");
  });

  test("🔴 认不出来的卡片要计数报出来，不许静默跳过", () => {
    const dir = newMemoryDir();
    writeFileSync(join(dir, "好的.md"), card("好的", "描述", "正文"), "utf8");
    writeFileSync(join(dir, "坏的.md"), "这不是一张卡片", "utf8");

    const result = store.scanCards(dir, MemoryScope.Project);
    assert.equal(result.cards.length, 1);
    assert.equal(result.unreadable, 1);
  });

  test("按修改时间新→旧排，超上限时先保住新的", () => {
    const dir = newMemoryDir();
    for (let i = 0; i < 5; i += 1) {
      const path = join(dir, `c${i}.md`);
      writeFileSync(path, card(`c${i}`, `描述${i}`, "正文"), "utf8");
      // 越大的 i 越新。
      const t = new Date(2026, 0, 1 + i);
      utimesSync(path, t, t);
    }

    const all = store.scanCards(dir, MemoryScope.Project);
    assert.equal(all.cards[0]?.name, "c4", "最新的排最前");

    const limited = store.scanCards(dir, MemoryScope.Project, 2);
    assert.deepEqual(limited.cards.map((c) => c.name), ["c4", "c3"]);
    assert.equal(limited.truncated, 3, "被截掉的数量要报出来");
  });
});

// ── 第 65 项：目录页硬顶 ────────────────────────────────────────────

describe("第 65 项 · 目录页的两个硬顶", () => {
  test("超过 200 行要截断并标记", () => {
    const dir = newMemoryDir();
    const lines = Array.from({ length: 300 }, (_, i) => `- [第${i}条](c${i}.md) — 钩子`);
    writeFileSync(join(dir, "MEMORY.md"), lines.join("\n"), "utf8");

    const page = store.readIndexPage(dir);
    assert.ok(page);
    assert.equal(page.truncated, true, "截断了就必须标出来");
    assert.ok(page.text.split("\n").length <= store.INDEX_MAX_LINES);
  });

  test("空目录页当作没有", () => {
    const dir = newMemoryDir();
    writeFileSync(join(dir, "MEMORY.md"), "   \n\n", "utf8");
    assert.equal(store.readIndexPage(dir), undefined);
  });
});

// ── 第 137 项：写入防重 ─────────────────────────────────────────────

describe("第 137 项 · 写入防重", () => {
  test("相似度：一样的是 1，毫不相干的接近 0", () => {
    assert.equal(store.similarity("完全一样的一句话", "完全一样的一句话"), 1);
    assert.ok(store.similarity("讨论数据库索引", "今天天气不错适合出门") < 0.2);
  });

  test("中文按字切——按空格切的话整句会变成一个 token", () => {
    // 这条防的是"中文全都算不相似"这种静默失效。
    assert.ok(store.similarity("他喜欢简洁的回复", "他喜欢简洁一点的回复") > 0.7);
  });

  test("🔴 写一张和已有的太像的卡片会被拦下", () => {
    const dir = newMemoryDir();
    writeFileSync(
      join(dir, "简洁.md"),
      card("简洁", "他要求回复简洁，不要铺垫", "回复要短，直接说事，不要开场白。"),
      "utf8",
    );

    const guard = new MemoryWriteGuard();
    const verdict = guard.check(
      join(dir, "简短.md"),
      card("简短", "他要求回复简短，不要铺垫", "回复要短，直接说事，不要开场白。"),
      1,
    );

    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /已经有一张很像的卡片/);
    assert.match(verdict.reason ?? "", /简洁/, "要指名道姓说是哪一张");
  });

  test("不像的放行", () => {
    const dir = newMemoryDir();
    writeFileSync(join(dir, "简洁.md"), card("简洁", "回复要简洁", "不要铺垫。"), "utf8");

    const guard = new MemoryWriteGuard();
    const verdict = guard.check(
      join(dir, "部署.md"),
      card("部署", "线上部署走 GitHub Actions，主干合并即发布", "改 workflow 要先本地跑一遍。"),
      1,
    );
    assert.equal(verdict.ok, true);
  });

  test("🔴 格式不对的卡片当场拒收，不许写进去等以后扫描才发现", () => {
    const dir = newMemoryDir();
    const guard = new MemoryWriteGuard();
    const verdict = guard.check(join(dir, "x.md"), "我就随便写点什么", 1);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /frontmatter/);
  });

  test("目录页不参与查重（它本来就该反复改）", () => {
    const dir = newMemoryDir();
    const guard = new MemoryWriteGuard();
    assert.equal(guard.check(join(dir, "MEMORY.md"), "- [a](a.md) — 钩子", 1).ok, true);
  });

  test("记忆目录之外的文件一律放行", () => {
    const guard = new MemoryWriteGuard();
    const outside = join(tmpdir(), "别的地方", "代码.ts");
    assert.equal(guard.check(outside, "随便什么内容", 1).ok, true);
  });

  test("🔴 第 178 项①：模型本回合写过记忆，后台抽取要能问出来", () => {
    const dir = newMemoryDir();
    const guard = new MemoryWriteGuard();

    assert.equal(guard.modelWroteMemoryThisTurn(1), false);
    guard.check(join(dir, "新的.md"), card("新的", "一条新记忆", "正文"), 1);
    assert.equal(guard.modelWroteMemoryThisTurn(1), true);

    // 回合一换，标记自动作废——不然第 2 回合会以为第 1 回合写过。
    assert.equal(guard.modelWroteMemoryThisTurn(2), false);
  });
});

// ── 记忆目录判定 ────────────────────────────────────────────────────

describe("记忆目录判定", () => {
  test("目录内外分得清（第 178 项的工具沙箱要靠它）", () => {
    assert.equal(store.isInsideMemoryDir(join(dataRoot, "memory", "a.md")), true);
    assert.equal(store.isInsideMemoryDir(join(dataRoot, "sessions", "a.jsonl")), false);
  });
});

// ── 第 65 + 140 项：召回选择器 ──────────────────────────────────────

const { MemoryRecall, RECALL_BUDGET } = await import("./recall.ts");
const { ScriptedProvider } = await import("../model/scripted-provider.ts");
const { StreamEventKind, FinishReason } = await import("../model/provider.ts");

/** 造一个只会回固定几行的"小模型"。 */
function selectorSaying(...lines: string[]) {
  return new ScriptedProvider({
    scripts: [
      { events: [{ kind: StreamEventKind.TextDelta, text: lines.join("\n") }, { kind: StreamEventKind.Done, finishReason: FinishReason.Stop }] },
    ],
  });
}

function recallFixture(cards: Array<{ name: string; body?: string }>) {
  const projectDir = newMemoryDir();
  const globalDir = newMemoryDir();
  for (const c of cards) {
    writeFileSync(join(projectDir, `${c.name}.md`), card(c.name, `${c.name} 的描述`, c.body ?? "正文"), "utf8");
  }
  return { projectDir, globalDir };
}

describe("第 65 + 140 项 · 召回选择器", () => {
  test("小模型挑中的卡片被读出来", async () => {
    const dirs = recallFixture([{ name: "甲", body: "甲的正文" }, { name: "乙" }]);
    const recall = new MemoryRecall({ selector: selectorSaying("甲"), ...dirs });

    const result = await recall.prefetch("讲讲甲", new AbortController().signal);
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0]?.name, "甲");
    assert.match(result.cards[0]?.text ?? "", /甲的正文/);
  });

  test("🔴 小模型说「无」就什么都不注入", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const recall = new MemoryRecall({ selector: selectorSaying("无"), ...dirs });
    const result = await recall.prefetch("完全不相干的问题", new AbortController().signal);
    assert.equal(result.cards.length, 0);
    assert.equal(MemoryRecall.format(result), undefined);
  });

  test("挑了不存在的卡片名就跳过，不炸", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const recall = new MemoryRecall({ selector: selectorSaying("根本没有这张"), ...dirs });
    const result = await recall.prefetch("问题", new AbortController().signal);
    assert.equal(result.cards.length, 0);
  });

  test("🔴 每回合最多 5 张", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const dirs = recallFixture(names.map((n) => ({ name: n })));
    const recall = new MemoryRecall({ selector: selectorSaying(...names), ...dirs });
    const result = await recall.prefetch("问题", new AbortController().signal);
    assert.equal(result.cards.length, RECALL_BUDGET.perTurnCards);
  });

  test("🔴 单张卡片超 4KB 要截断并说明", async () => {
    const dirs = recallFixture([{ name: "长的", body: "内容".repeat(5000) }]);
    const recall = new MemoryRecall({ selector: selectorSaying("长的"), ...dirs });
    const result = await recall.prefetch("问题", new AbortController().signal);
    const text = result.cards[0]?.text ?? "";
    assert.ok(Buffer.byteLength(text, "utf8") < RECALL_BUDGET.perFileBytes + 200);
    assert.match(text, /只读了开头/);
  });

  test("🔴 往轮注入过的不重复注入", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const recall = new MemoryRecall({
      selector: new ScriptedProvider({
        scripts: [
          { events: [{ kind: StreamEventKind.TextDelta, text: "甲" }, { kind: StreamEventKind.Done, finishReason: FinishReason.Stop }] },
        ],
      }),
      ...dirs,
    });

    const first = await recall.prefetch("问题一", new AbortController().signal);
    assert.equal(first.cards.length, 1);
    const second = await recall.prefetch("问题二", new AbortController().signal);
    assert.equal(second.cards.length, 0, "同一张卡不该注入第二次");
  });

  test("🔴 会话累计预算用完就彻底停止预取", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const recall = new MemoryRecall({ selector: selectorSaying("甲"), ...dirs });
    // 直接把累计额度顶满，验的是"停"这个行为本身。
    (recall as unknown as { sessionBytes: number }).sessionBytes = RECALL_BUDGET.perSessionBytes;

    assert.equal(recall.exhausted, true);
    const result = await recall.prefetch("问题", new AbortController().signal);
    assert.equal(result.stopped, "budget");
    assert.equal(result.cards.length, 0);
  });

  test("一张卡都没有时直接返回，不去调模型", async () => {
    const projectDir = newMemoryDir();
    const globalDir = newMemoryDir();
    const selector = selectorSaying("甲");
    const recall = new MemoryRecall({ selector, projectDir, globalDir });

    const result = await recall.prefetch("问题", new AbortController().signal);
    assert.equal(result.stopped, "empty");
    assert.equal(selector.callCount, 0, "没有卡片就不该白花一次小模型调用");
  });

  test("🔴 选择器挂了不抛，主回合不受影响", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const broken = {
      alias: "坏的",
      config: { model: "x", baseUrl: "http://invalid", contextWindow: 1000 },
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<never> {
        throw new Error("小模型挂了");
      },
    };
    const recall = new MemoryRecall({ selector: broken as never, ...dirs });
    const result = await recall.prefetch("问题", new AbortController().signal);
    assert.equal(result.stopped, "failed");
    assert.equal(result.cards.length, 0);
  });

  test("🔴 注入文本里必须带那条用法戒律", async () => {
    const dirs = recallFixture([{ name: "甲" }]);
    const recall = new MemoryRecall({ selector: selectorSaying("甲"), ...dirs });
    const result = await recall.prefetch("问题", new AbortController().signal);
    const text = MemoryRecall.format(result) ?? "";
    // 第 66 项：记忆写的是"当时"不是"现在"，每次注入都要跟着提醒。
    assert.match(text, /用之前先确认现在还在/);
  });
});

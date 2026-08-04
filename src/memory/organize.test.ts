/**
 * 整理消化与后台抽取的测试 —— 第 67 / 138 / 139 / 178 / 182 项
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-org-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { MemoryOrganizer, ORGANIZE_GATES, ORGANIZE_BUDGET, parseOrganizedCards, NOTHING_TO_DO } =
  await import("./organize.ts");
const { MemoryExtractor } = await import("./extract.ts");
const { ScriptedProvider, testModel } = await import("../model/scripted-provider.ts");
const { StreamEventKind, FinishReason } = await import("../model/provider.ts");
const { createMessage } = await import("../core/message.ts");

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不该让测试挂掉。
  }
});

function newDir(): string {
  const dir = join(dataRoot, "memory", `ws-${Math.floor(Math.random() * 1e9)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 造一个只会回固定内容的模型。 */
function modelSaying(text: string) {
  return new ScriptedProvider({
    scripts: [
      {
        events: [
          { kind: StreamEventKind.TextDelta, text },
          { kind: StreamEventKind.Done, finishReason: FinishReason.Stop },
        ],
      },
    ],
  });
}

const GOOD_CARD = [
  "=== 卡片: 部署约定.md ===",
  "---",
  "name: 部署约定",
  "description: 主干合并即发布，改 workflow 要先本地跑一遍",
  "metadata:",
  "  type: project",
  "---",
  "",
  "**为什么：** 线上出过一次事故。",
].join("\n");

function organizerFixture(logCount: number, reply: string) {
  const projectDir = newDir();
  const sessionsDir = join(projectDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const old = new Date(2026, 0, 1);
  for (let i = 0; i < logCount; i += 1) {
    const p = join(sessionsDir, `2026-01-0${i + 1}-sess.md`);
    writeFileSync(p, `第 ${i} 次会话的笔记`, "utf8");
    // 躲开第 139 项那道 5 分钟保护。
    utimesSync(p, old, old);
  }
  const provider = modelSaying(reply);
  return {
    projectDir,
    sessionsDir,
    provider,
    organizer: new MemoryOrganizer({ projectDir, sessionsDir, provider }),
  };
}

// ── 第 67 项：三道门 ────────────────────────────────────────────────

describe("第 67 项 · 整理的三道门", () => {
  test("会话日志不够 3 个就不跑", async () => {
    const f = organizerFixture(2, GOOD_CARD);
    const result = await f.organizer.run();
    assert.equal(result.skipped, "sessions");
    assert.equal(f.provider.callCount, 0, "门没过就不该花模型调用");
  });

  test("距上次整理不到 4 小时就不跑", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    writeFileSync(
      join(f.projectDir, ".organize.json"),
      JSON.stringify({ lastSuccessAt: new Date(Date.now() - 1000).toISOString() }),
      "utf8",
    );
    assert.equal((await f.organizer.run()).skipped, "interval");
  });

  test("别人正拿着锁就不跑", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    writeFileSync(
      join(f.projectDir, ".organize.json"),
      JSON.stringify({ startedAt: new Date().toISOString() }),
      "utf8",
    );
    assert.equal((await f.organizer.run()).skipped, "locked");
  });

  test("锁超过 1 小时没进展就可以抢", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    const stale = new Date(Date.now() - ORGANIZE_GATES.lockStaleMs - 1000).toISOString();
    writeFileSync(join(f.projectDir, ".organize.json"), JSON.stringify({ startedAt: stale }), "utf8");
    assert.equal((await f.organizer.run()).ran, true);
  });
});

// ── 第 182 项：产物是卡片，目录页保住 ───────────────────────────────

describe("第 182 项 · 整理产出卡片，目录页保住", () => {
  test("🔴 产出的是卡片，目录页只被重建成钩子行", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    const result = await f.organizer.run();

    assert.equal(result.ran, true);
    assert.equal(result.cardsWritten, 1);

    const cardText = readFileSync(join(f.projectDir, "部署约定.md"), "utf8");
    assert.match(cardText, /type: project/);

    const index = readFileSync(join(f.projectDir, "MEMORY.md"), "utf8");
    assert.match(index, /- \[部署约定\]\(部署约定\.md\) — /, "目录页只放钩子行");
    assert.ok(!index.includes("线上出过一次事故"), "🔴 目录页里不许出现正文");
  });

  test("整理完把已消化的会话日志删了", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    const result = await f.organizer.run();
    assert.equal(result.logsDeleted, 3);
    assert.equal(readdirSync(f.sessionsDir).length, 0);
  });

  test("🔴 第 139 项：5 分钟内改动过的日志跳过不删，且数量要报出来", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    // 模拟另一个会话正在写这一份。
    const fresh = join(f.sessionsDir, "2026-01-01-sess.md");
    const now = new Date();
    utimesSync(fresh, now, now);

    const result = await f.organizer.run();
    assert.equal(result.logsSkipped, 1);
    assert.equal(result.logsDeleted, 2);
    assert.ok(existsSync(fresh), "正在被写的那份必须留着");
  });
});

// ── P0-18：只读了一部分却把全部删掉 ─────────────────────────────────

describe("P0-18 · 没进整理输入的日志一份都不许删", () => {
  /**
   * 造一批**总量超过第 67 项字符预算**的日志：
   * 前面几份进得了模型输入，后面的被 `logsText` 的 break 截掉。
   * 曾经 `deleteLogs` 收到的是全量 —— 被截掉的、模型压根没看过的照删不误。
   */
  function bigLogsFixture(logCount: number, reply: string) {
    const projectDir = newDir();
    const sessionsDir = join(projectDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const old = new Date(2026, 0, 1);
    // 每份都占到预算的六成，两份就必然超。
    const body = "很长的会话记录。".repeat(Math.ceil((ORGANIZE_BUDGET.totalChars * 0.6) / 8));
    for (let i = 0; i < logCount; i += 1) {
      const p = join(sessionsDir, `2026-01-0${i + 1}-sess.md`);
      writeFileSync(p, `第 ${i} 次会话\n${body}`, "utf8");
      utimesSync(p, old, old); // 躲开第 139 项那道 5 分钟保护
    }
    const provider = modelSaying(reply);
    return {
      projectDir,
      sessionsDir,
      organizer: new MemoryOrganizer({ projectDir, sessionsDir, provider }),
    };
  }

  test("🔴 超预算被截掉的日志必须还在盘上（用户几小时的沉淀不许凭空消失）", async () => {
    const f = bigLogsFixture(3, GOOD_CARD);
    const before = readdirSync(f.sessionsDir).sort();
    assert.equal(before.length, 3);

    const result = await f.organizer.run();

    assert.equal(result.ran, true);
    const after = readdirSync(f.sessionsDir).sort();
    assert.ok(after.length > 0, "🔴 被截掉的日志被删光了——这正是 P0-18");
    assert.equal(
      result.logsDeleted + after.length,
      3,
      "删掉的 + 留下的 = 原来的，不许有凭空消失的",
    );
  });

  test("🔴 没消化的份数要报出来，不许埋在日志里", async () => {
    const f = bigLogsFixture(3, GOOD_CARD);
    const result = await f.organizer.run();

    assert.ok(result.logsNotDigested > 0, "有日志没进整理输入，这个数字必须非零");
    assert.equal(
      result.logsDeleted + result.logsNotDigested + result.logsSkipped,
      3,
      "每一份的去向都要交代清楚",
    );
  });

  test("🔴 `无需整理` 分支同样不许删没看过的（看了 2 份说无需整理、3 份全删）", async () => {
    const f = bigLogsFixture(3, NOTHING_TO_DO);
    const result = await f.organizer.run();

    assert.equal(result.ran, true);
    assert.equal(result.cardsWritten, 0);
    const after = readdirSync(f.sessionsDir);
    assert.ok(after.length > 0, "🔴 没看过的日志被 NOTHING_TO_DO 分支删光了");
    assert.equal(result.logsDeleted + after.length, 3);
  });

  test("没超预算时行为不变：看完了就全删（防我改过头）", async () => {
    const f = organizerFixture(3, GOOD_CARD);
    const result = await f.organizer.run();
    assert.equal(result.logsDeleted, 3);
    assert.equal(result.logsNotDigested, 0);
    assert.equal(readdirSync(f.sessionsDir).length, 0);
  });
});

// ── 第 138 项：质检 ────────────────────────────────────────────────

describe("第 138 项 · 整理产物的质检", () => {
  test("🔴 产出里没有一张合法卡片就拒收，一个文件都不动", async () => {
    const f = organizerFixture(3, "我觉得这次没什么好整理的，大概就这样吧。");
    const result = await f.organizer.run();

    assert.equal(result.ran, false);
    assert.equal(result.skipped, "rejected");
    assert.equal(readdirSync(f.sessionsDir).length, 3, "拒收时日志一份都不能删");
    assert.ok(!existsSync(join(f.projectDir, "MEMORY.md")), "拒收时目录页也不该被建出来");
  });

  test("🔴 拒收之后锁要回滚——不然下次门①以为刚整理过", async () => {
    const f = organizerFixture(3, "一段废话");
    await f.organizer.run();
    const lock = JSON.parse(readFileSync(join(f.projectDir, ".organize.json"), "utf8")) as {
      lastSuccessAt?: string;
      startedAt?: string;
    };
    assert.equal(lock.lastSuccessAt, undefined, "失败不许记成功时间戳");
    assert.equal(lock.startedAt, undefined, "锁要放掉");
  });

  test("模型说没东西可整理是正常结果，日志照删", async () => {
    const f = organizerFixture(3, NOTHING_TO_DO);
    const result = await f.organizer.run();
    assert.equal(result.ran, true);
    assert.equal(result.cardsWritten, 0);
    assert.equal(result.logsDeleted, 3);
  });

  test("解析器挡得住目录穿越", () => {
    const evil = GOOD_CARD.replace("部署约定.md", "../../../坏东西.md");
    const cards = parseOrganizedCards(evil);
    assert.equal(cards.length, 1);
    const name = cards[0]?.fileName ?? "";
    assert.ok(!name.includes("/") && !name.includes("\\"), `文件名不该带路径分隔符：${name}`);
    assert.ok(!name.startsWith("."), `文件名不该以点开头：${name}`);
  });
});

// ── 第 178 项：后台抽取 ─────────────────────────────────────────────

describe("第 178 项 · 后台抽取的三重节制", () => {
  const messages = [createMessage.user(1, "以后回复短一点"), createMessage.assistant(1, "好")];

  function extractorFixture(reply: string) {
    const projectDir = newDir();
    const provider = modelSaying(reply);
    return {
      projectDir,
      provider,
      extractor: new MemoryExtractor({
        projectDir,
        sessionsDir: join(projectDir, "sessions"),
        sessionId: "abcdef12",
        provider,
      }),
    };
  }

  test("回合结束抽出卡片并落盘", async () => {
    const f = extractorFixture(GOOD_CARD);
    const result = await f.extractor.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(result.ran, true);
    assert.equal(result.cardsWritten, 1);
    assert.ok(existsSync(join(f.projectDir, "部署约定.md")));
  });

  test("🔴 节制①：主模型本回合自己写过，后台就跳过", async () => {
    const f = extractorFixture(GOOD_CARD);
    const result = await f.extractor.onTurnComplete(messages, true, new AbortController().signal);
    assert.equal(result.ran, false);
    assert.match(result.skipped ?? "", /已经自己写过/);
    assert.equal(f.provider.callCount, 0, "跳过就不该花调用");
  });

  test("🔴 节制①：跳过时游标要推过去，下一轮不许再抽同一段", async () => {
    const f = extractorFixture(GOOD_CARD);
    await f.extractor.onTurnComplete(messages, true, new AbortController().signal);
    const again = await f.extractor.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(again.skipped, "没有新内容");
  });

  test("模型说「无」就不写卡片", async () => {
    const f = extractorFixture("无");
    const result = await f.extractor.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(result.ran, true);
    assert.equal(result.cardsWritten, 0);
  });

  test("🔴 抽出来的卡片一样要过查重（第 137 项）", async () => {
    const f = extractorFixture(GOOD_CARD);
    await f.extractor.onTurnComplete(messages, false, new AbortController().signal);

    // 另起一个抽取器，让它对着同一个目录吐同一张卡。
    const second = new MemoryExtractor({
      projectDir: f.projectDir,
      sessionsDir: join(f.projectDir, "sessions"),
      sessionId: "abcdef12",
      provider: modelSaying(GOOD_CARD),
    });
    const result = await second.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(result.cardsWritten, 0, "同一张卡不该写第二遍");
  });

  test("🔴 抽取失败不抛，主回合不受影响", async () => {
    const projectDir = newDir();
    const broken = {
      alias: "坏的",
      config: testModel({ model: "x", baseUrl: "http://invalid", contextWindow: 1000 }),
      async *stream(): AsyncIterable<never> {
        throw new Error("挂了");
      },
    };
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir: join(projectDir, "sessions"),
      sessionId: "abcdef12",
      provider: broken as never,
    });
    const result = await extractor.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(result.ran, false);
    assert.equal(result.skipped, "抽取调用失败");
  });

  test("🔴 第 172 项：会话内关掉记忆就不再抽取", async () => {
    const projectDir = newDir();
    const provider = modelSaying(GOOD_CARD);
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir: join(projectDir, "sessions"),
      sessionId: "abcdef12",
      provider,
      isEnabled: () => false,
    });
    const result = await extractor.onTurnComplete(messages, false, new AbortController().signal);
    assert.equal(result.ran, false);
    assert.equal(provider.callCount, 0);
  });
});

// ── 第 172 项：flush ───────────────────────────────────────────────

describe("第 172 项 · flush 写会话日志", () => {
  const messages = [createMessage.user(1, "定了部署走主干合并"), createMessage.assistant(1, "记下了")];

  test("刷出一份会话日志（整理的原料）", async () => {
    const projectDir = newDir();
    const sessionsDir = join(projectDir, "sessions");
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir,
      sessionId: "abcdef12",
      provider: modelSaying("## 这次聊了什么\n\n定了部署走主干合并。"),
    });

    const result = await extractor.flush(messages, new AbortController().signal);
    assert.equal(result.written, true);
    const files = readdirSync(sessionsDir);
    assert.equal(files.length, 1);
    assert.match(readFileSync(join(sessionsDir, files[0] as string), "utf8"), /主干合并/);
  });

  test("🔴 内容几乎一样的不重复写（反复 flush 会白烧整理预算）", async () => {
    const projectDir = newDir();
    const sessionsDir = join(projectDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(sessionsDir, "旧的.md"), "## 这次聊了什么\n\n定了部署走主干合并。", "utf8");

    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir,
      sessionId: "abcdef12",
      provider: modelSaying("## 这次聊了什么\n\n定了部署走主干合并。"),
    });
    const result = await extractor.flush(messages, new AbortController().signal);
    assert.equal(result.written, false);
    assert.match(result.reason ?? "", /几乎一样/);
  });

  test("🔴 第 205 项：减压把对话折短之后，flush 不许静默交白卷", async () => {
    const projectDir = newDir();
    const sessionsDir = join(projectDir, "sessions");
    const provider = new ScriptedProvider({
      scripts: [
        {
          events: [
            { kind: StreamEventKind.TextDelta, text: "## 这次聊了什么\n\n定了部署走主干合并。" },
            { kind: StreamEventKind.Done, finishReason: FinishReason.Stop },
          ],
        },
        {
          events: [
            { kind: StreamEventKind.TextDelta, text: "## 这次聊了什么\n\n后来把数据库换成了 Postgres。" },
            { kind: StreamEventKind.Done, finishReason: FinishReason.Stop },
          ],
        },
      ],
    });
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir,
      sessionId: "abcdef12",
      provider,
    });

    // 先刷一次长对话，游标推到 12。
    const long = Array.from({ length: 12 }, (_, i) => createMessage.user(i + 1, `第 ${i} 句`));
    assert.equal((await extractor.flush(long, new AbortController().signal)).written, true);

    // 招④把那 12 条折成 2 条投影——**数组比游标短了**。
    const folded = [
      createMessage.assistant(13, "旧回合已折叠成投影"),
      createMessage.user(14, "接着说数据库选型"),
    ];
    const result = await extractor.flush(folded, new AbortController().signal);

    assert.equal(
      result.written,
      true,
      "🔴 游标失效必须重置：否则 slice(cursor) 永远返回空数组，" +
        "压力越大（招④越是动手折叠）越刷不出东西，而且一声不吭",
    );
  });

  test("🔴 第 206 项：模型调不通要标 failed——那是记忆真丢了，不是「没必要刷」", async () => {
    const projectDir = newDir();
    /** 一个必然失败的 provider：`flush` 对它的错是 `return` 不是 `throw`，正是要验这条路。 */
    const failing = {
      alias: "x",
      config: testModel({ model: "x", baseUrl: "http://x.invalid/v1", contextWindow: 128_000 }),
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<never> {
        throw new Error("网络挂了");
      },
    };
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir: join(projectDir, "sessions"),
      sessionId: "abcdef12",
      provider: failing,
    });

    const result = await extractor.flush(
      [createMessage.user(1, "定了部署走主干合并")],
      new AbortController().signal,
    );

    assert.equal(result.written, false);
    assert.equal(
      result.failed,
      true,
      "🔴 模型调不通是 return 回来的、不抛异常——不标 failed，调用方就分不出它和「没有新内容可刷」",
    );
    assert.match(result.reason ?? "", /刷盘失败/);
  });

  test("正常跳过不标 failed（「没必要刷」不是「出事了」）", async () => {
    const projectDir = newDir();
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir: join(projectDir, "sessions"),
      sessionId: "abcdef12",
      provider: modelSaying("随便"),
    });

    const result = await extractor.flush([], new AbortController().signal);
    assert.equal(result.written, false);
    assert.equal(
      result.failed,
      undefined,
      "没有新内容可刷是常态，标成 failed 会让真正的失败淹在警告堆里",
    );
  });

  test("没有新内容就不刷", async () => {
    const projectDir = newDir();
    const extractor = new MemoryExtractor({
      projectDir,
      sessionsDir: join(projectDir, "sessions"),
      sessionId: "abcdef12",
      provider: modelSaying("随便"),
    });
    const result = await extractor.flush([], new AbortController().signal);
    assert.equal(result.written, false);
  });
});

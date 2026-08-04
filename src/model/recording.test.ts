/**
 * 录制／回放的测试 —— 第 125 项②
 *
 * 第 125 项原文：**没有它，任何改动都得真花钱调一次模型才能验证。**
 * 所以这一批要验的核心性质是：**录下来的东西能原样放回去**。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-rec-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { RecordingProvider, fallbackCassettePath, loadCassette, scrub, reviveError, serializeError } =
  await import("./recording-provider.ts");
const { ScriptedProvider } = await import("./scripted-provider.ts");
const { StreamEventKind, FinishReason } = await import("./provider.ts");
const { TideError, ErrorKind } = await import("../errors.ts");

import type { ModelProvider, StreamEvent } from "./provider.ts";

const work = mkdtempSync(join(tmpdir(), "tide-rec-work-"));

after(() => {
  for (const dir of [dataRoot, work]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

const signal = new AbortController().signal;

function say(text: string): StreamEvent[] {
  return [
    { kind: StreamEventKind.TextDelta, text },
    { kind: StreamEventKind.Done, finishReason: FinishReason.Stop },
  ];
}

async function drain(provider: ModelProvider): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of provider.stream({ messages: [], tools: [] }, signal)) out.push(e);
  return out;
}

describe("第 125 项② · 录制", () => {
  test("🔴 透传一字不改（录的是副本，不能影响真实行为）", async () => {
    const inner = new ScriptedProvider({ scripts: [{ events: say("你好") }] });
    const rec = new RecordingProvider(inner, join(work, "a.json"));
    const events = await drain(rec);
    assert.deepEqual(events, say("你好"), "吐出来的必须和内层一模一样");
    assert.equal(rec.alias, inner.alias, "别名要透传");
    assert.equal(rec.config.model, inner.config.model, "配置要透传");
  });

  test("落盘的磁带能被 ScriptedProvider 原样回放", async () => {
    const file = join(work, "b.json");
    const inner = new ScriptedProvider({
      scripts: [{ events: say("第一次") }, { events: say("第二次") }],
    });
    const rec = new RecordingProvider(inner, file);
    await drain(rec);
    await drain(rec);
    assert.equal(rec.recorded, 2);

    const cassette = loadCassette(file);
    assert.equal(cassette.scripts.length, 2);

    // 🔴 核心性质：拿磁带喂回去，产出与录的时候相同。
    const replay = new ScriptedProvider({ scripts: cassette.scripts });
    assert.deepEqual(await drain(replay), say("第一次"));
    assert.deepEqual(await drain(replay), say("第二次"));
  });

  /**
   * 🔴 **换模型不许把已经录到的磁带弄丢**（2026-08-01 全量 review）。
   *
   * `flush()` 是 `writeFileSync` **整份覆盖**，写的是这个实例内存里那份 `scripts`。
   * 所以「换模型时新造一个录制器」是**最坏的修法**——新实例从空列表开始，
   * 第一次落盘就把之前花钱录到的整盘覆盖掉。
   *
   * 原来的 bug 是另一头：装配点给 `applyModelSwitch` 的 `buildProvider`
   * 造的是**裸 provider**，换完模型 `TIDE_RECORD` **静默停录**。
   * 两个失败方向都要钉住，所以这条测试同时验"接着录"和"旧的还在"。
   */
  test("🔴 换模型走 swapInner：接着录同一盘，之前录的一条都不能少", async () => {
    const file = join(work, "swap.json");
    const pro = new ScriptedProvider({ scripts: [{ events: say("我是 pro") }] });
    const rec = new RecordingProvider(pro, file);
    await drain(rec);
    assert.equal(loadCassette(file).scripts.length, 1);

    // 换模型：换掉里面那个，录制器本身不动。
    const flash = new ScriptedProvider({ scripts: [{ events: say("我是 flash") }] });
    rec.swapInner(flash);
    assert.equal(rec.config.model, flash.config.model, "换完之后配置要透传新那个");
    await drain(rec);

    const cassette = loadCassette(file);
    assert.equal(cassette.scripts.length, 2, "🔴 换模型之后停录了，或者把旧的覆盖掉了");
    // 逐条回放，确认两次都在、顺序也对。
    const replay = new ScriptedProvider({ scripts: cassette.scripts });
    assert.deepEqual(await drain(replay), say("我是 pro"), "🔴 换模型前录的那条被覆盖了");
    assert.deepEqual(await drain(replay), say("我是 flash"));
  });

  test("🔴 出错的那一次也录下来——错误路径才是最值得回放的", async () => {
    // 撤回、重试、换备用模型这些逻辑只在出错时才走到，
    // 而真花钱去复现一个 429 是最难的。
    const file = join(work, "c.json");
    const boom = new TideError(ErrorKind.Upstream, "服务过载", { retryable: true });
    const inner = new ScriptedProvider({
      scripts: [{ throwAfter: 1, error: boom, events: say("半截") }],
    });
    const rec = new RecordingProvider(inner, file);
    await assert.rejects(() => drain(rec), /服务过载/);

    const cassette = loadCassette(file);
    assert.equal(cassette.scripts.length, 1, "失败那次也要在磁带里");
    assert.ok("throwAfter" in cassette.scripts[0]!, "要录成会抛错的那种脚本");
  });

  test("每次调用后就落盘（中途崩了不丢已录到的）", async () => {
    const file = join(work, "d.json");
    const inner = new ScriptedProvider({ scripts: [{ events: say("一") }] });
    const rec = new RecordingProvider(inner, file);
    await drain(rec);
    // 不等第二次就能读到第一次。
    assert.equal(loadCassette(file).scripts.length, 1);
  });

  test("磁带里印着「提交前自己看一眼」的警告", async () => {
    const file = join(work, "e.json");
    const rec = new RecordingProvider(
      new ScriptedProvider({ scripts: [{ events: say("x") }] }),
      file,
    );
    await drain(rec);
    const raw = readFileSync(file, "utf8");
    assert.match(raw, /提交进 git 之前请自己看一眼/);
  });

  test("🔴 版本对不上要报错，不勉强兼容", () => {
    // 勉强能读的后果是回放行为与录制时不同——测试会过，但验的不是那件事。
    const file = join(work, "old.json");
    writeFileSync(file, JSON.stringify({ version: 99, scripts: [] }), "utf8");
    assert.throws(() => loadCassette(file), /只认版本 1/);
  });

  test("scripts 不是数组也要报", () => {
    const file = join(work, "bad.json");
    writeFileSync(file, JSON.stringify({ version: 1 }), "utf8");
    assert.throws(() => loadCassette(file), /没有 scripts/);
  });
});

describe("第 125 项② · 脱敏", () => {
  test("常见前缀式密钥被替换", () => {
    assert.match(scrub("key=sk-abcdefghij0123456789"), /«已脱敏:密钥»/);
    assert.match(scrub("token ghp_ABCDEFGHIJKLMNOPQRSTU"), /«已脱敏:密钥»/);
    assert.doesNotMatch(scrub("key=sk-abcdefghij0123456789"), /abcdefghij/);
  });

  test("Bearer 头和 JWT 被替换", () => {
    assert.match(scrub("Authorization: Bearer abcdefghijklmnopqrstuv"), /Bearer «已脱敏»/);
    assert.match(
      scrub("t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p"),
      /«已脱敏:JWT»/,
    );
  });

  test("正常代码不该被误伤", () => {
    const code = "const skipList = ['a','b']; // sk 只是变量名的一部分";
    assert.equal(scrub(code), code);
  });

  test("录制时事件里的密钥会被脱掉", async () => {
    const file = join(work, "scrub.json");
    const inner = new ScriptedProvider({
      scripts: [{ events: say("这是密钥 sk-verysecretvalue1234567") }],
    });
    const rec = new RecordingProvider(inner, file);
    const passed = await drain(rec);

    // 🔴 透传给调用方的是**原文**（不能影响真实行为）……
    assert.match((passed[0] as { text: string }).text, /sk-verysecretvalue/);
    // ……但落盘的那份必须脱敏。
    const raw = readFileSync(file, "utf8");
    assert.doesNotMatch(raw, /verysecretvalue/, "磁带里不该留下密钥");
    assert.match(raw, /已脱敏/);
  });
});

/**
 * 🔴 第 220 项 · 录下来的错误必须**完整**回放
 *
 * `message`／`stack` 在 `Error` 上是不可枚举的，`JSON.stringify` 一个 `TideError`
 * 出来只剩 `{"name","kind","retryable"}`——话没了。回放时抛的是普通对象，
 * `toTideError` 认不出来 → `"[object Object]"` + `retryable: false`。
 *
 * 后果正好打在这个功能的立身之本上：录下来的 429 回放成**不可重试的 Internal**，
 * 于是重试、退避、换备用模型**一条都走不到**——
 * 而文件头写着「错误路径才是最值得回放的」。
 *
 * 🔴 原来那条测试只断言 `"throwAfter" in cassette.scripts[0]`，
 * **从没查过那个错误本身活没活下来**——等于给坏形状背书。
 */
describe("🔴 第 220 项 · 磁带里的错误要能完整复活", () => {
  test("🔴 过一遍 JSON 之后，话、分类、可重试位都还在", () => {
    const original = new TideError(ErrorKind.Upstream, "被限流了（HTTP 429）", {
      retryable: true,
      guidance: "等一会儿再试。",
    });

    // 这就是磁带真正经历的那一趟：序列化 → 落盘 → 读回来。
    const roundTripped = JSON.parse(
      JSON.stringify(serializeError(original)),
    ) as ReturnType<typeof serializeError>;
    const revived = reviveError(roundTripped);

    assert.ok(revived instanceof TideError, "🔴 复活出来的必须是真 TideError");
    assert.equal(revived.message, "被限流了（HTTP 429）", "🔴 话丢了就没法定位");
    assert.equal(revived.kind, ErrorKind.Upstream, "分类要在——重试策略按它分档");
    assert.equal(
      revived.retryable,
      true,
      "🔴 `retryable` 就是重试逻辑的开关，丢了它整条错误路径的回放都是假的",
    );
    assert.equal(revived.guidance, "等一会儿再试。");
  });

  test("🔴 裸 `JSON.stringify(错误)` 确实会把话弄丢——这就是当初的病灶", () => {
    // 反向立个证：说明上面那层包装不是多余的。
    const naive = JSON.parse(
      JSON.stringify(new TideError(ErrorKind.Upstream, "被限流了", { retryable: true })),
    ) as Record<string, unknown>;
    assert.equal(naive["message"], undefined, "message 在 Error 上不可枚举");
    assert.ok(!("stack" in naive), "stack 同理");
  });

  test("不是 TideError 的抛出物也收得住（归一成 Internal，话留着）", () => {
    const revived = reviveError(serializeError(new Error("随便什么错")));
    assert.equal(revived.message, "随便什么错");
    assert.equal(revived.retryable, false, "认不出的东西不该假定可重试");
  });

  test("已经是 TideError 的直接放行（回放旧磁带／内存里造的脚本）", () => {
    const e = new TideError(ErrorKind.Internal, "原装的");
    assert.equal(reviveError(e), e);
  });
});

/**
 * 🔴 第 223 项 · 磁带里的错误也要脱敏
 *
 * ⚠️ **这个洞是修复本身开出来的**：
 * 修之前 `JSON.stringify(err)` 把 message 整个丢了（`Error` 上它不可枚举），
 * 密钥根本没机会落盘；修完 message 真的写进磁带了，**脱敏却没跟上**。
 *
 * 而错误的 message 恰恰是最可能带敏感内容的地方——`classifyHttpError`
 * 会把服务端原话拼进去，而磁带是要进 git 的。
 */
describe("🔴 第 223 项 · serializeError 要走同一套脱敏", () => {
  test("🔴 message 里的密钥形状必须被抹掉", () => {
    const withKey = new TideError(
      ErrorKind.Upstream,
      "服务端出错（HTTP 500）：bad key sk-abcdefghijklmnopqrstuvwxyz012345",
      { retryable: true },
    );
    const out = serializeError(withKey);
    assert.ok(
      !out.message.includes("sk-abcdefghijklmnopqrstuvwxyz012345"),
      `🔴 密钥原样进了磁带：${out.message}`,
    );
  });

  test("🔴 guidance 里的也要抹", () => {
    const e = new TideError(ErrorKind.Configuration, "密钥被拒", {
      guidance: "当前用的是 sk-abcdefghijklmnopqrstuvwxyz012345，换一个",
    });
    const out = serializeError(e);
    assert.ok(
      out.guidance !== undefined && !out.guidance.includes("sk-abcdefghijklmnopqrstuvwxyz012345"),
      `🔴 密钥从 guidance 漏进磁带：${out.guidance}`,
    );
  });

  test("脱敏之后仍然认得出是什么错（别把话抹没了）", () => {
    const out = serializeError(
      new TideError(ErrorKind.Upstream, "被限流了（HTTP 429）", { retryable: true }),
    );
    assert.match(out.message, /429|限流/, "没有敏感内容的话一个字都不该动");
    assert.equal(out.retryable, true);
  });

  test("和事件流用的是同一个 `scrub`（两套脱敏迟早有一套忘了更新）", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
    assert.equal(
      serializeError(new TideError(ErrorKind.Internal, secret)).message,
      scrub(secret),
    );
  });
});

/**
 * 第 252 项：录制侧原来**完全不包备用模型**（裸 `buildProvider`），
 * 于是录制途中一旦换到备用模型，那一侧的交互静默丢掉——
 * 而「换备用模型」恰恰是最值得回放的那条错误路径。
 *
 * 落法照回放侧（`TIDE_REPLAY_FALLBACK`）对称：**备用模型自己一盘**。
 */
describe("第 252 项 · 备用模型那盘的路径", () => {
  test("按主磁带派生，后缀前插 .fallback", () => {
    assert.equal(fallbackCassettePath("tape.json"), "tape.fallback.json");
    assert.equal(
      fallbackCassettePath(join("a", "b", "read-file-success.json")),
      join("a", "b", "read-file-success.fallback.json"),
    );
  });

  test("大小写不敏感地认 .json，没有后缀也能派生", () => {
    assert.equal(fallbackCassettePath("tape.JSON"), "tape.fallback.json");
    assert.equal(fallbackCassettePath("tape"), "tape.fallback.json");
  });

  test("🔴 派生出来的路径必须和主磁带不同——同名就等于两个录制器写一个文件", () => {
    for (const main of ["t.json", "t", join("d", "x.json"), "a.b.json"]) {
      assert.notEqual(fallbackCassettePath(main), main, `🔴 ${main} 派生出了自己`);
    }
  });
});

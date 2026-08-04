/**
 * 错误路径的回放 —— 第 7.x / 第 8 项
 *
 * ## 为什么这几盘磁带是**手写**的
 *
 * 成功路径那盘是真录的（`read-file-success.json`）。错误路径不行：
 * **真去撞一个 429／503 既贵又不可控**，而这几条路恰恰只有出错才走到——
 * 撤回、重试、退避、换备用模型，正常跑一百次一次都碰不到。
 *
 * 磁带格式本来就是为这件事留的口子：`throwAfter` + `error`
 * （`SerializedError` 带 `kind` / `retryable`）。有了 `TIDE_REPLAY` 之后，
 * 手写一盘就能从**真实入口**（`tide -p` 子进程）把整条错误路径跑一遍，一分钱不花。
 *
 * ## 🔴 判据落在哪：屏幕 + 结构化日志
 *
 * headless 里 `TurnState.Retrying` **根本没有渲染**（`-p` 的输出里看不见重试），
 * 所以"重试过没有"只能去日志里认（`model.retrying` / `model.rolled_back`）。
 * 那不是退而求其次的弱判据——**日志是这条路上真实留下的痕迹**，
 * 而且第 120 项本来就要求错误留痕。
 *
 * 撤回那条则是**屏幕上就能验**的：`RolledBack` 会把攒着的正文清空，
 * 所以"半截内容有没有跟着最终答案一起输出"直接可见。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

const cassette = (name: string): string => resolve("src/model/cassettes", name);

const temps: string[] = [];

after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

interface Run {
  code: number;
  /** stdout + stderr。错误往哪条流走是实现细节，判据不该挂在上面。 */
  screen: string;
  /** 结构化日志全文（`<数据根>/logs/unified.jsonl`）。 */
  logs: string;
}

/** 真敲一次 `tide -p`，模型那一侧走给定的磁带。 */
function runWithTape(
  tape: string,
  options: { fallbackModel?: string; fallbackTape?: string } = {},
): Run {
  const dataRoot = mkdtempSync(join(tmpdir(), "tide-err-data-"));
  const ws = mkdtempSync(join(tmpdir(), "tide-err-ws-"));
  temps.push(dataRoot, ws);
  mkdirSync(join(ws, ".git"), { recursive: true });

  /**
   * 🔴 `baseUrl` 一律指向 `.invalid`（RFC 2606 保留域名，永远解析不了）：
   * 回放接线万一断了退回真请求，**当场失败，而不是偷偷打到某个真地址上**。
   */
  const models: Record<string, unknown> = {
    甲: { model: "m", baseUrl: "https://example.invalid/v1", contextWindow: 128_000 },
  };
  if (options.fallbackModel !== undefined) {
    models[options.fallbackModel] = {
      model: "m2",
      baseUrl: "https://example.invalid/v2",
      contextWindow: 128_000,
    };
  }

  writeFileSync(
    join(dataRoot, "settings.json"),
    JSON.stringify({
      models,
      defaultModel: "甲",
      ...(options.fallbackModel === undefined ? {} : { fallbackModel: options.fallbackModel }),
    }),
    "utf8",
  );
  writeFileSync(
    join(dataRoot, "credentials.json"),
    JSON.stringify({ apiKeys: { 甲: "sk-not-a-real-key", 乙: "sk-not-a-real-key" } }),
    "utf8",
  );

  const r = spawnSync(process.execPath, ["src/cli.ts", "-p", "随便问一句", "--cwd", ws], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TIDE_DATA_DIR: dataRoot,
      TIDE_REPLAY: tape,
      ...(options.fallbackTape === undefined ? {} : { TIDE_REPLAY_FALLBACK: options.fallbackTape }),
    } as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
    input: "",
    timeout: 180_000,
  });

  const logFile = join(dataRoot, "logs", "unified.jsonl");
  return {
    code: r.status ?? -1,
    screen: (r.stdout ?? "") + (r.stderr ?? ""),
    logs: existsSync(logFile) ? readFileSync(logFile, "utf8") : "",
  };
}

describe("🔴 第 8 项 · 吐了半截才失败：撤回 → 重试 → 成功", () => {
  const run = runWithTape(cassette("retry-after-rollback.json"));

  test("🔴 撤回掉的半截**绝不许**出现在最终输出里", () => {
    assert.doesNotMatch(
      run.screen,
      /被撤回的半截/,
      "🔴 撤回没清干净的话，半截内容会跟重发的内容拼在一起——用户看到的是一段前后矛盾的话",
    );
  });

  test("重试拿到的那句话要真的输出，退出码 0", () => {
    assert.match(run.screen, /重试之后的最终答案/, "重试成功了就该按成功输出");
    assert.equal(run.code, 0);
  });

  test("🔴 撤回和重试都要留痕（第 120 项：错误不许静默）", () => {
    assert.match(run.logs, /model\.rolled_back/, "撤回了却不留痕，事后无从查起");
    assert.match(run.logs, /model\.retrying/, "🔴 这条同时证明「重试真的发生过」——headless 屏幕上看不见它");
  });
});

describe("🔴 第 7.3 项 · 确定性错误：一次都不许重试，而且要转述服务端的原话", () => {
  const run = runWithTape(cassette("non-retryable-400.json"));

  test("🔴 一次都不重试", () => {
    assert.doesNotMatch(
      run.logs,
      /model\.retrying/,
      "🔴 模型名写错这种事重试多少次都是同样的 400，重试只是在烧钱和拖时间",
    );
  });

  test("🔴 服务端说了原因就必须转述——不能只剩一句「请求失败」（方法论⑩）", () => {
    assert.match(
      run.screen,
      /Model Not Exist/,
      "🔴 真事：界面只给「请求失败（HTTP 400）」，而服务端明明说了模型名不存在，人对着它干瞪眼",
    );
  });

  test("失败就要有失败的退出码（第 86 项：脚本靠它判成败）", () => {
    assert.notEqual(run.code, 0);
  });
});

/**
 * 🔴 第 7.1 项 · 一直过载 → 把重试预算耗光 → 停下来把现状摆给用户
 *
 * ⚠️ **这一组会真的等三次退避**（约 2+4+8 秒，带抖动）。慢是它本身的性质：
 * 退避时长不可从外部注入（`AgentLoop` 收 `retryBudget`，而装配点没传），
 * 想快只能改产线代码——**那就变成"为了测试好跑而改产品行为"，不干**。
 */
describe("🔴 第 7.1 项 · 重试预算用尽：停下来，并且说清是**为什么**在重试", () => {
  const run = runWithTape(cassette("always-overloaded.json"));

  test("预算真的封顶了：重试次数不多不少就是 perCall 那么多次", () => {
    const retries = run.logs.split("model.retrying").length - 1;
    assert.equal(retries, 3, "🔴 默认 perCall = 3。多了就是硬预算没兜住，少了就是提前放弃");
    assert.match(run.logs, /model\.retry_budget_exhausted/, "用尽了要留痕");
  });

  test("🔴 停下来那句话里必须有**服务端的原话**，不能只有「重试预算用尽」", () => {
    assert.match(run.screen, /重试预算用尽/, "先得说清是我们主动停的，不是又失败了一次");
    assert.match(
      run.screen,
      /overloaded/,
      "🔴 方法论⑩：分类不能替代原因。只说「预算用尽」，用户不知道到底是限流、是模型名写错、还是网断了——" +
        "而这三件事的下一步完全不同",
    );
  });

  test("失败退出码", () => {
    assert.notEqual(run.code, 0);
  });
});

/**
 * 🔴 第 7.2 项 · 连续过载 → 换备用模型 → 备用模型答出来
 *
 * 主模型那盘是「一直过载」，备用模型自己一盘（`TIDE_REPLAY_FALLBACK`）。
 * **一盘磁带 = 一个 provider 收到的那串流**，混在一起就分不清哪句是谁答的了。
 *
 * ⚠️ 这一组同时钉住一件**我自己差点漏掉**的事：`start.ts` 里备用模型原来
 * 无条件走裸 `buildProvider`，于是回放时它是个**真** provider——一换过去就真打网络，
 * 而"离线、免费、可重复"正是回放的全部意义。形状和 2026-08-01 查出的
 * 「`/model` 换模型走裸 builder → `TIDE_RECORD` 静默停录」一模一样。
 */
describe("🔴 第 7.2 项 · 连续过载就换备用模型", () => {
  const run = runWithTape(cassette("always-overloaded.json"), {
    fallbackModel: "乙",
    fallbackTape: cassette("fallback-succeeds.json"),
  });

  test("🔴 换过去了，而且是**备用模型**答的那句话落到了输出上", () => {
    assert.match(
      run.screen,
      /这句只可能是备用模型答的/,
      "🔴 主模型那盘磁带里根本没有这句话——它出现了，就说明真的换过去并且答出来了",
    );
    assert.equal(run.code, 0, "换备用模型之后成功了，那这一趟就是成功");
  });

  test("换模型要留痕（第 120 项）", () => {
    assert.match(run.logs, /model\.switched_to_fallback/, "换了主模型却不留痕，事后查不出来");
  });

  test("🔴 连续过载的**次数**是判据：不到阈值不许换", () => {
    // FallbackTracker 的阈值是 2：第一次过载只该重试，不该换。
    assert.match(run.logs, /model\.retrying/, "第一次过载走的是重试那条路");
    assert.equal(
      run.logs.split("model.switched_to_fallback").length - 1,
      1,
      "🔴 只许换一次——`FallbackTracker` 的 `switched` 闸就是干这个的，换来换去等于两边都在烧",
    );
  });

  test("🔴 回放时**一个真请求都不许发**（不然「离线」是假的）", () => {
    assert.doesNotMatch(
      run.screen,
      /example\.invalid|ENOTFOUND|getaddrinfo/,
      "🔴 配置里那个 baseUrl 是永远解析不了的保留域名——它出现在输出里，就说明回放漏到真网络上去了",
    );
  });
});

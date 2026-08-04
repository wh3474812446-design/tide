/**
 * 磁带回放 —— 第 125 项②的**另一半**
 *
 * ## 这个文件补的是哪个洞
 *
 * 《交接文档》十节「测试上的欠账」第一条：**`tide -p` 的完整成功路径没有端到端测试。**
 * 原因不是懒——那条路**只能子进程测**（`cli.ts` 文件底部直接跑 `main()`，坑 26），
 * 而子进程会真的去调模型：要么花钱，要么像 `start.test.ts` 那样指一个假地址
 * （`https://example.com/v1`），验到"没死在 TTY 闸上"就为止，**再往后一步都走不到**。
 *
 * 2026-08-03 录了一盘真磁带（`src/model/cassettes/read-file-success.json`），
 * 并给装配点补上了 `TIDE_REPLAY`。于是这条路第一次能**离线、免费、可重复**地整条跑通。
 *
 * ## 🔴 这条测试到底证明了什么
 *
 * 磁带第 0 段**只有一个 `tool_call`，一个字的正文都没有**；
 * 最终那句答案在第 1 段。而 `ScriptedProvider` 是**按调用次序发牌**的——
 * 第 1 段要被取出来，前提是主循环**真的发起了第二次模型调用**，
 * 而它只有在「工具调用被派发 → 工具真跑完 → 结果回填进对话」之后才会发起。
 *
 * 所以「屏幕上出现 `9.9.9-cassette`」这一句断言，串起来的是：
 * 系统提示词组装 → 请求发出 → 流式事件解析 → 工具调用派发 → 权限闸 → 工具执行 →
 * 结果回填 → 第二轮请求 → 正文流式输出 → 落屏 → 退出码 0。
 * **链条上任何一环断了，那串字符就不会出现。**
 *
 * ⚠️ 反过来它**不能**证明什么：模型那一侧是录好的，
 * 所以它验的是**接线**，不是"模型答得对不对"。别拿它当模型行为的测试。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

const CASSETTE = resolve("src/model/cassettes/read-file-success.json");

/**
 * 🔴 **录制当时工作区里就是这份 `package.json`**，一个字都不许改。
 *
 * 磁带里那次 `read_file` 读的就是它，模型看到的 version 就是这里的值。
 * 改了这里而不重录，回放出来的答案就和工具结果对不上——
 * 测试照样绿（答案是录好的），但它讲的故事是假的。
 */
const FIXTURE_PACKAGE_JSON = `{
  "name": "cassette-fixture",
  "version": "9.9.9-cassette",
  "private": true
}
`;

/** 磁带里模型最后答的那句。挑一个**不可能碰巧出现**的值，正是为了这条断言。 */
const RECORDED_ANSWER = "9.9.9-cassette";

/** 录制当时敲的那句话。回放不看请求内容，但照抄一份是为了别人读得懂这盘磁带。 */
const PROMPT = "读 package.json，只回答它 version 字段的值，不要解释。";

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
  screen: string;
}

/** 真敲一次 `tide -p`，模型那一侧走磁带。 */
function runReplay(extraEnv: Record<string, string> = {}): Run {
  const dataRoot = mkdtempSync(join(tmpdir(), "tide-replay-data-"));
  const ws = mkdtempSync(join(tmpdir(), "tide-replay-ws-"));
  temps.push(dataRoot, ws);

  // 工作区要有 `.git`，`findWorkspaceRoot` 才把它当根（不然会一路往上走到家目录）。
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, "package.json"), FIXTURE_PACKAGE_JSON, "utf8");

  writeFileSync(
    join(dataRoot, "settings.json"),
    JSON.stringify({
      models: { 甲: { model: "m", baseUrl: "https://example.invalid/v1", contextWindow: 128_000 } },
      defaultModel: "甲",
    }),
    "utf8",
  );
  /**
   * 🔴 密钥是**故意留着的假货**：回放根本不发请求。
   * 它在这里只为了过 `buildProvider` 那一关——
   * 而 `baseUrl` 指向 `.invalid`（RFC 2606 保留域名，永远解析不了）：
   * **万一哪天回放接线断了退回真请求，它会当场失败，而不是偷偷打到某个真地址上。**
   */
  writeFileSync(
    join(dataRoot, "credentials.json"),
    JSON.stringify({ apiKeys: { 甲: "sk-not-a-real-key" } }),
    "utf8",
  );

  const r = spawnSync(process.execPath, ["src/cli.ts", "-p", PROMPT, "--cwd", ws], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TIDE_DATA_DIR: dataRoot,
      TIDE_REPLAY: CASSETTE,
      ...extraEnv,
    } as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
    // 关掉输入：万一它去起向导，要当场失败而不是挂住。
    input: "",
    timeout: 120_000,
  });

  return { code: r.status ?? -1, screen: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("🔴 第 125 项② · `tide -p` 的完整成功路径（离线回放整条跑通）", () => {
  test("🔴 一次跑完：工具真派发了、结果回填了、第二轮的答案落到屏幕上、退出码 0", () => {
    const r = runReplay();

    assert.match(
      r.screen,
      new RegExp(RECORDED_ANSWER),
      "🔴 这串字符只在「工具派发 → 执行 → 回填 → 第二轮」全都成立时才出得来（见文件头）",
    );
    assert.equal(r.code, 0, "🔴 第 86 项：成功就是 0，脚本靠退出码判成败");
  });

  test("回放中必须说出来——屏幕上的话不是模型现在说的", () => {
    const r = runReplay();

    assert.match(
      r.screen,
      /回放磁带/,
      "🔴 不说的话，人会拿一段回放去判断模型行为对不对（坑 20：界面不许给假的肯定答复）",
    );
  });

  test("🔴 `TIDE_RECORD` 和 `TIDE_REPLAY` 同时设：当场报错，不许照跑", () => {
    const out = join(mkdtempSync(join(tmpdir(), "tide-replay-both-")), "覆盖不得.json");
    temps.push(out);
    const r = runReplay({ TIDE_RECORD: out });

    assert.notEqual(r.code, 0, "🔴 照跑的话，录下来的是磁带自己的回声");
    assert.match(
      r.screen,
      /不能同时设/,
      "要说清为什么——它还会把那盘**花钱录来的**磁带整份覆盖掉",
    );
  });
});

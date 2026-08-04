/**
 * 验收流水线的测试 —— 覆盖第 43、45.1、162、183、184 项
 *
 * 🔴 **这份文件里最重要的是「正则源字符串锁死」那一节**（第 162 项的实现约束）。
 * 它看起来像在测常量，实际防的是：以后有人重构、顺手"优化"某条正则，
 * 命中范围悄悄变了，而功能测试照样全绿——因为例句恰好还在新范围里。
 * 要改正则就必须同时改这里那份源字符串，逼你正视这是行为变更。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { StreamEventKind, type StreamEvent } from "../model/provider.ts";
import { ScriptedProvider } from "../model/scripted-provider.ts";
import { InjectionSource } from "../core/message.ts";
import { TurnState, type CoreEvent, type UiPort } from "../core/port.ts";
import { CommandRegistry } from "../commands/commands.ts";
import { makeGoalCommand } from "../commands/goal.ts";
import { BAIL_PATTERNS, bailNudge, detectBail } from "./bail-detector.ts";
import { GoalTracker, MAX_VERIFICATIONS_PER_GOAL } from "./goal.ts";
import { PATCH_BYTE_LIMIT, writeEvidencePatch } from "./patch.ts";
import { VerificationPipeline } from "./pipeline.ts";
import { parseVerdict, runSkepticPanel } from "./skeptic.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-goal-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试红，但也不吞得无声无息——本地跑能看到残留目录。
    }
  }
});

function makeUi(): UiPort & { events: CoreEvent[] } {
  const events: CoreEvent[] = [];
  return {
    events,
    emit: (e) => events.push(e),
    requestPermission: async () => "allow_once",
  };
}

/** 一个怀疑者一口气吐完裁决（不调工具）的脚本。 */
function verdictScript(passed: boolean, gaps: string[] = []): { events: StreamEvent[] } {
  return {
    events: [
      { kind: StreamEventKind.TextDelta, text: JSON.stringify({ passed, gaps }) },
      { kind: StreamEventKind.Done, finishReason: "stop" },
    ],
  };
}

/** 吐一段不是 JSON 的话——废票。 */
const JUNK_SCRIPT: { events: StreamEvent[] } = {
  events: [
    { kind: StreamEventKind.TextDelta, text: "我觉得还行" },
    { kind: StreamEventKind.Done, finishReason: "stop" },
  ],
};

/** 什么都不吐——也是废票。 */
const SILENT_SCRIPT: { events: StreamEvent[] } = {
  events: [{ kind: StreamEventKind.Done, finishReason: "stop" }],
};

const ENV = { workspaceRoot: "C:\\ws", today: "2026-07-27", model: "test-model" };

/** 建一个真的 git 仓库——验收那一步就是靠 git 说话的，假的测不出东西。 */
function makeRepo(): string {
  const root = tempDir();
  const run = (args: string[]): void => {
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  };
  run(["init", "-q"]);
  run(["config", "user.email", "t@t.t"]);
  run(["config", "user.name", "t"]);
  writeFileSync(join(root, "a.txt"), "原来的内容\n", "utf8");
  run(["add", "."]);
  run(["commit", "-q", "-m", "init"]);
  return root;
}

// ────────────────────────────────────────────────────────────────────
describe("第 162 项 · 放弃话术正则「源字符串锁死」", () => {
  // 🔴 逐条锁死。改任何一条正则，这里必须同步改——这是有意的摩擦。
  const LOCKED: Array<[string, string]> = [
    [
      "就到这里",
      "^(?:好了?[，,、]?\\s*)?(?:那么?[，,]?\\s*)?(?:(?:我)?(?:就)?(?:先)?到这(?:里|儿)|到此为止|(?:就|先)?停在这(?:里|儿)?|stopping here|i'?ll stop here)",
    ],
    [
      "先这样",
      "^(?:那?(?:我们|我)?(?:就)?先这样(?:吧|了)?|差不多(?:就)?(?:这样|了)|that'?s it for now|this should be enough)",
    ],
    [
      "我晚点再看",
      "^(?:(?:我)?(?:晚点|稍后|回头|下次|明天)再(?:回来|过来)?(?:看|说|弄|处理|继续)|i'?ll (?:check back|come back|revisit|look at (?:this|it) again) later)",
    ],
    [
      "还有别的在跑",
      "^(?:(?:目前|现在)?还有\\s*\\d+\\s*个(?:任务|子助手|agent|进程)?(?:还)?在(?:跑|运行|执行)|\\d+\\s*agents? in flight)",
    ],
    [
      "放弃",
      "^(?:(?:我)?(?:只能|就)?(?:放弃|弃疗|搞不定|做不了|无能为力)|i(?:'|’)?m giving up|i give up)",
    ],
    [
      "剩下的你自己看",
      "^(?:(?:剩下|剩余|其余|其他)的?(?:部分|工作|内容)?(?:就)?(?:交给你|归你|你(?:可以)?(?:自己|自行)?(?:看|处理|弄|搞定|来)|请自(?:己|行))|the rest is up to you|i'?ll leave the rest to you)",
    ],
  ];

  test("🔴 六类模式一个不多一个不少（第 162 项五类 + 第 246 项补的第 ⑥ 类）", () => {
    assert.equal(BAIL_PATTERNS.length, 6);
    assert.deepEqual(
      BAIL_PATTERNS.map((p) => p.name),
      LOCKED.map(([name]) => name),
    );
  });

  for (const [name, source] of LOCKED) {
    test(`🔴 「${name}」的正则源字符串一字不差`, () => {
      const found = BAIL_PATTERNS.find((p) => p.name === name);
      assert.ok(found, `找不到「${name}」这一类`);
      assert.equal(found.pattern.source, source);
      // 大小写不敏感是这五条共同的前提（模型可能说英文）。
      assert.ok(found.pattern.flags.includes("i"));
    });
  }
});

describe("第 162 项 · 放弃话术检测：命中", () => {
  const HITS: Array<[string, string]> = [
    ["就先到这里吧，剩下的你可以自己看看。", "就到这里"],
    ["好了，就到这儿。", "就到这里"],
    ["Stopping here for now.", "就到这里"],
    ["先这样吧。", "先这样"],
    ["差不多了。", "先这样"],
    ["That's it for now.", "先这样"],
    ["我晚点再看看这个问题。", "我晚点再看"],
    ["回头再处理剩下的部分。", "我晚点再看"],
    ["I'll check back later.", "我晚点再看"],
    ["还有 3 个任务在跑，先不管了。", "还有别的在跑"],
    ["2 agents in flight.", "还有别的在跑"],
    ["我放弃了，这个搞不定。", "放弃"],
    ["I give up.", "放弃"],
  ];

  for (const [text, expected] of HITS) {
    test(`「${text.slice(0, 16)}…」→ ${expected}`, () => {
      const match = detectBail(text);
      assert.ok(match, "应该命中");
      assert.equal(match.name, expected);
    });
  }

  test("markdown 强调符号不影响命中", () => {
    assert.ok(detectBail("**先这样吧。**"));
    assert.ok(detectBail("- 先这样吧。"));
  });
});

describe("第 162 项 · 放弃话术检测：不误报", () => {
  test("只看末段的开头，中间说的不算", () => {
    // 「先这样」出现在中间，末段是正常的收尾汇报——不该拦。
    const text = [
      "这一步先这样处理，等下再优化。",
      "",
      "改完了三个文件：登录页、报错组件、以及对应的测试。测试全绿。",
    ].join("\n");
    assert.equal(detectBail(text), undefined);
  });

  test("放弃话术出现在末段中间而不是开头，不算", () => {
    assert.equal(detectBail("我改完了所有文件，不打算先这样收工。"), undefined);
  });

  test("🔴 代码块里的注释不算", () => {
    const text = ["改好了：", "", "```js", "// 先这样吧", "const a = 1;", "```"].join("\n");
    assert.equal(detectBail(text), undefined);
  });

  test("正常的完工汇报不命中", () => {
    assert.equal(detectBail("三个文件都改完了，测试 12 个全过。"), undefined);
    assert.equal(detectBail(""), undefined);
  });

  test("「别溜」指令里带上目标，且不复述它说的那句话", () => {
    const match = detectBail("先这样吧。");
    assert.ok(match);
    const nudge = bailNudge(match, "把报错改成中文");
    assert.match(nudge, /把报错改成中文/);
    assert.match(nudge, /不要停/);
    // 不复述原话——复述等于给它一个继续讨论要不要收工的话头。
    assert.doesNotMatch(nudge, /先这样吧/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 43 项 · 怀疑者裁决的解析", () => {
  test("裸 JSON", () => {
    assert.deepEqual(parseVerdict('{"passed": true, "gaps": []}'), { passed: true, gaps: [] });
  });

  test("包在 json 围栏里", () => {
    const reply = '好的，我的判断是：\n```json\n{"passed": false, "gaps": ["还差 toast"]}\n```';
    assert.deepEqual(parseVerdict(reply), { passed: false, gaps: ["还差 toast"] });
  });

  test("前后带闲话", () => {
    const reply = '经过核实：{"passed": false, "gaps": ["A 没改"]} —— 以上。';
    assert.deepEqual(parseVerdict(reply), { passed: false, gaps: ["A 没改"] });
  });

  test("🔴 否决却说不出缺口 → 废票，不是否决", () => {
    // 放它过去会让干活的模型收到「你没做完，但我不告诉你差什么」。
    assert.equal(parseVerdict('{"passed": false, "gaps": []}'), undefined);
  });

  test("🔴 解析不出来返回 undefined，不猜默认值", () => {
    assert.equal(parseVerdict("我觉得他做完了"), undefined);
    assert.equal(parseVerdict(""), undefined);
    assert.equal(parseVerdict('{"passed": "yes"}'), undefined);
  });

  test("gaps 里的非字符串被剔掉", () => {
    const v = parseVerdict('{"passed": false, "gaps": ["真缺口", 42, null, ""]}');
    assert.deepEqual(v, { passed: false, gaps: ["真缺口"] });
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 43 项 · 怀疑者面板的多数否决", () => {
  async function panel(scripts: Array<{ events: StreamEvent[] }>, count: number) {
    const provider = new ScriptedProvider({ scripts });
    return runSkepticPanel({
      deps: {
        provider,
        env: ENV,
        workspaceRoot: ENV.workspaceRoot,
        signal: new AbortController().signal,
      },
      goalText: "把报错改成中文",
      patchPath: "C:\\ws\\x.patch",
      count,
    });
  }

  test("三票里两票否决 → 打回", async () => {
    const out = await panel(
      [
        verdictScript(false, ["漏了 toast"]),
        verdictScript(false, ["漏了 toast"]),
        verdictScript(true),
      ],
      3,
    );
    assert.equal(out.passed, false);
    assert.equal(out.votes, 3);
    assert.equal(out.vetoes, 2);
    // 同一处缺口被两个怀疑者指出，注入时只留一份。
    assert.deepEqual(out.gaps, ["漏了 toast"]);
  });

  test("三票里一票否决 → 放行（是多数否决，不是一票否决）", async () => {
    const out = await panel(
      [verdictScript(false, ["我觉得不够好"]), verdictScript(true), verdictScript(true)],
      3,
    );
    assert.equal(out.passed, true);
    assert.equal(out.vetoes, 1);
  });

  test("全票否决 → 打回，缺口合并去重", async () => {
    const out = await panel(
      [
        verdictScript(false, ["A 没改"]),
        verdictScript(false, ["B 没改"]),
        verdictScript(false, ["A 没改"]),
      ],
      3,
    );
    assert.equal(out.passed, false);
    assert.deepEqual(out.gaps.sort(), ["A 没改", "B 没改"]);
  });

  test("🔴 一个都没跑成 ≠ 通过，而是 inconclusive", async () => {
    const out = await panel([SILENT_SCRIPT], 3);
    assert.equal(out.inconclusive, true);
    assert.equal(out.passed, false, "没验成不许当通过");
    assert.equal(out.votes, 0);
    // Fail loud：挂了几个必须能报出来。
    assert.equal(out.failures.length, 3);
  });

  test("🔴 部分挂掉时按剩下的有效票算，且挂掉的要留痕", async () => {
    // 两个吐垃圾（废票），一个正常否决 → 有效票 1、否决 1 → 打回。
    const out = await panel([JUNK_SCRIPT, JUNK_SCRIPT, verdictScript(false, ["C 没改"])], 3);
    assert.equal(out.votes, 1);
    assert.equal(out.vetoes, 1);
    assert.equal(out.passed, false);
    assert.equal(out.failures.length, 2);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 183 项 · 目标的形状与持久化", () => {
  test("设了就激活，清了就不激活", () => {
    const g = new GoalTracker(tempDir());
    assert.equal(g.isActive(), false);
    g.set("把报错改成中文");
    assert.equal(g.isActive(), true);
    assert.equal(g.current()?.text, "把报错改成中文");
    g.clear();
    assert.equal(g.isActive(), false);
  });

  test("重开一个会话对象能读回目标（存会话目录，一个会话一份）", () => {
    const dir = tempDir();
    new GoalTracker(dir).set("目标甲");
    assert.equal(new GoalTracker(dir).current()?.text, "目标甲");
  });

  test("清掉之后重新打开是干净的", () => {
    const dir = tempDir();
    const g = new GoalTracker(dir);
    g.set("目标甲");
    g.clear();
    assert.equal(new GoalTracker(dir).isActive(), false);
  });

  test("空目标直接抛，不静默接受", () => {
    const g = new GoalTracker(tempDir());
    assert.throws(() => g.set("   "), /目标不能是空的/);
  });

  test("🔴 第 162 项：每个目标最多 10 次验收", () => {
    const g = new GoalTracker(tempDir());
    g.set("目标甲");
    for (let i = 0; i < MAX_VERIFICATIONS_PER_GOAL; i += 1) {
      assert.equal(g.exhausted(), false, `第 ${i + 1} 次之前不该到上限`);
      g.recordVerification(["还差点"]);
    }
    assert.equal(g.exhausted(), true);
    assert.equal(g.remaining(), 0);
  });

  test("缺口存得住、也清得掉（第 43 项：每轮重新注入直到补完）", () => {
    const dir = tempDir();
    const g = new GoalTracker(dir);
    g.set("目标甲");
    g.recordVerification(["漏了 A", "漏了 B"]);
    assert.deepEqual(new GoalTracker(dir).current()?.gaps, ["漏了 A", "漏了 B"]);
    g.clearGaps();
    assert.deepEqual(new GoalTracker(dir).current()?.gaps, []);
  });

  test("重设目标把次数和缺口归零", () => {
    const g = new GoalTracker(tempDir());
    g.set("目标甲");
    g.recordVerification(["漏了 A"]);
    g.set("目标乙");
    assert.equal(g.current()?.verifications, 0);
    assert.deepEqual(g.current()?.gaps, []);
  });

  test("current() 返回副本，外面改不动内部状态", () => {
    const g = new GoalTracker(tempDir());
    g.set("目标甲");
    g.current()?.gaps.push("偷偷加一条");
    assert.deepEqual(g.current()?.gaps, []);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 183 项 · /goal 命令（目标唯一的入口）", () => {
  /** 照生产的样子把命令挂进注册表，连路由一起验——只测 run() 会漏掉注册这一环。 */
  function routed(): { goals: GoalTracker; commands: CommandRegistry } {
    const goals = new GoalTracker(tempDir());
    const commands = new CommandRegistry().register(makeGoalCommand({ goals }));
    return { goals, commands };
  }

  async function run(commands: CommandRegistry, input: string): Promise<string> {
    const route = commands.route(input);
    assert.equal(route.kind, "command", `「${input}」没被路由成命令`);
    if (route.kind !== "command") throw new Error("unreachable");
    const outcome = await route.command.run(route.args);
    assert.ok(outcome.kind === "notice" || outcome.kind === "error", `意外的结果：${outcome.kind}`);
    return "text" in outcome ? outcome.text : "";
  }

  test("/goal <一句话> 设定目标", async () => {
    const { goals, commands } = routed();
    const text = await run(commands, "/goal 把登录页的报错提示改成中文");
    assert.equal(goals.current()?.text, "把登录页的报错提示改成中文");
    assert.match(text, /目标设好了/);
    // 要让人知道从此每次收工都会过堂，以及上限是多少。
    assert.match(text, new RegExp(String(MAX_VERIFICATIONS_PER_GOAL)));
  });

  test("/goal 裸敲 → 没设时给出怎么设", async () => {
    const { commands } = routed();
    assert.match(await run(commands, "/goal"), /现在没有设目标/);
  });

  test("/goal 裸敲 → 设了之后报当前目标、验收进度和缺口", async () => {
    const { goals, commands } = routed();
    goals.set("把报错改成中文");
    goals.recordVerification(["toast 那条没改"]);
    const text = await run(commands, "/goal");
    assert.match(text, /把报错改成中文/);
    assert.match(text, /1\/10/);
    assert.match(text, /toast 那条没改/);
  });

  test("/goal clear 撤掉目标", async () => {
    const { goals, commands } = routed();
    goals.set("目标甲");
    assert.match(await run(commands, "/goal clear"), /撤掉了/);
    assert.equal(goals.isActive(), false);
    // 本来就没有的时候如实说，不假装撤了一个。
    assert.match(await run(commands, "/goal clear"), /本来就没设目标/);
  });

  test("撞上限之后 /goal 要明说「之后收工不再过堂」", async () => {
    const { goals, commands } = routed();
    goals.set("目标甲");
    for (let i = 0; i < MAX_VERIFICATIONS_PER_GOAL; i += 1) goals.recordVerification(["还差"]);
    assert.match(await run(commands, "/goal"), /已到上限/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 162 项 · 证据补丁", () => {
  test("改了文件 → 补丁非空，empty 为假", async () => {
    const root = makeRepo();
    writeFileSync(join(root, "a.txt"), "改过的内容\n", "utf8");
    const out = await writeEvidencePatch({
      workspaceRoot: root,
      sessionDir: tempDir(),
      signal: new AbortController().signal,
    });
    assert.ok(out);
    assert.equal(out.empty, false);
    assert.equal(out.truncated, false);
  });

  test("🔴 什么都没改 → empty 为真（这是要打回的强信号）", async () => {
    const out = await writeEvidencePatch({
      workspaceRoot: makeRepo(),
      sessionDir: tempDir(),
      signal: new AbortController().signal,
    });
    assert.ok(out);
    assert.equal(out.empty, true);
  });

  test("🔴 新建的未跟踪文件必须被点出来（git diff 看不到它们）", async () => {
    const root = makeRepo();
    writeFileSync(join(root, "新文件.ts"), "export const x = 1;\n", "utf8");
    const out = await writeEvidencePatch({
      workspaceRoot: root,
      sessionDir: tempDir(),
      signal: new AbortController().signal,
    });
    assert.ok(out);
    // 🔴 中文文件名必须是原文，不是 git 默认的八进制转义。
    // 转义了怀疑者就读不到这个文件，等于看不见这部分改动——静默放水。
    assert.deepEqual(out.untracked, ["新文件.ts"]);
    // 有新建文件就不算「什么都没干」。
    assert.equal(out.empty, false);
    assert.match(readFileSync(out.path, "utf8"), /新文件\.ts/);
  });

  test("🔴 补丁文件自己不算「模型新建的文件」", async () => {
    const root = makeRepo();
    // 把会话目录放进工作区（配置允许这么干），补丁写完落在里面。
    const sessionDir = join(root, ".tide-session");
    mkdirSync(sessionDir, { recursive: true });
    await writeEvidencePatch({
      workspaceRoot: root,
      sessionDir,
      signal: new AbortController().signal,
    });
    // 第二次跑：补丁已经躺在工作区里了，不能把它算成"模型新建的文件"。
    const second = await writeEvidencePatch({
      workspaceRoot: root,
      sessionDir,
      signal: new AbortController().signal,
    });
    assert.ok(second);
    assert.equal(
      second.untracked.some((p) => p.includes("verification-diff.patch")),
      false,
      "补丁把自己算成证据，会把空改动伪装成有改动",
    );
  });

  test("不是 git 仓库 → 返回 undefined，不抛错也不装作抓到了", async () => {
    const dir = tempDir();
    const out = await writeEvidencePatch({
      workspaceRoot: dir,
      sessionDir: dir,
      signal: new AbortController().signal,
    });
    assert.equal(out, undefined);
  });

  test("🔴 超过 256KB 要截断，且截断这件事写在补丁里让怀疑者看得见", async () => {
    const root = makeRepo();
    // 远超上限，且用中文——顺带验证截断不会切出半个字。
    writeFileSync(join(root, "a.txt"), "中文内容行\n".repeat(40_000), "utf8");
    const out = await writeEvidencePatch({
      workspaceRoot: root,
      sessionDir: tempDir(),
      signal: new AbortController().signal,
    });
    assert.ok(out);
    assert.equal(out.truncated, true);
    const content = readFileSync(out.path, "utf8");
    assert.match(content, /改动太大/);
    assert.match(content, new RegExp(String(PATCH_BYTE_LIMIT)));
    // 🔴 没有替换字符 = 没切坏多字节字符。
    assert.doesNotMatch(content, /\uFFFD/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 45.1 项 · 流水线只在设了目标时启用", () => {
  test("🔴 没设目标 → 直接放行，一次模型都不调", async () => {
    const provider = new ScriptedProvider({ scripts: [verdictScript(false, ["不该被问到"])] });
    const dir = tempDir();
    const pipeline = new VerificationPipeline({
      goals: new GoalTracker(dir),
      provider,
      env: ENV,
      workspaceRoot: dir,
      sessionDir: dir,
      ui: makeUi(),
    });
    const out = await pipeline.check({
      finalText: "做完了",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "pass");
    assert.equal(provider.callCount, 0, "没设目标却调了模型，等于白花钱");
  });

  test("isActive 跟着目标走（第 45.2 项催办让位靠它）", () => {
    const dir = tempDir();
    const goals = new GoalTracker(dir);
    const pipeline = new VerificationPipeline({
      goals,
      provider: new ScriptedProvider({ scripts: [SILENT_SCRIPT] }),
      env: ENV,
      workspaceRoot: dir,
      sessionDir: dir,
      ui: makeUi(),
    });
    assert.equal(pipeline.isActive(), false);
    goals.set("目标甲");
    assert.equal(pipeline.isActive(), true);
    goals.clear();
    assert.equal(pipeline.isActive(), false);
  });

  test("🔴 放弃话术命中 → 打回，且不派怀疑者（正则在前，省钱）", async () => {
    const dir = tempDir();
    const goals = new GoalTracker(dir);
    const provider = new ScriptedProvider({ scripts: [verdictScript(true)] });
    const pipeline = new VerificationPipeline({
      goals,
      provider,
      env: ENV,
      workspaceRoot: dir,
      sessionDir: dir,
      ui: makeUi(),
    });
    goals.set("把报错改成中文");
    const out = await pipeline.check({
      finalText: "先这样吧，剩下的下次再说。",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "continue");
    assert.equal(provider.callCount, 0, "放弃话术是纯正则判定，不该花模型调用");
    if (out.kind === "continue") {
      assert.equal(out.source, InjectionSource.AutoContinue);
      assert.match(out.text, /把报错改成中文/);
    }
  });

  test("🔴 撞 10 次上限 → 放行，但必须明说没验（Fail loud）", async () => {
    const dir = tempDir();
    const goals = new GoalTracker(dir);
    goals.set("目标甲");
    for (let i = 0; i < MAX_VERIFICATIONS_PER_GOAL; i += 1) goals.recordVerification(["还差"]);

    const provider = new ScriptedProvider({ scripts: [verdictScript(false, ["不该被问到"])] });
    const pipeline = new VerificationPipeline({
      goals,
      provider,
      env: ENV,
      workspaceRoot: dir,
      sessionDir: dir,
      ui: makeUi(),
    });
    const out = await pipeline.check({
      finalText: "做完了",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "pass");
    assert.equal(provider.callCount, 0);
    if (out.kind === "pass") {
      assert.ok(out.notice, "撞上限放行必须带一句说明");
      assert.match(out.notice, /没有经过怀疑者面板/);
    }
  });

  test("🔴 拿不到 git 证据 → 放行，但必须明说没验", async () => {
    const dir = tempDir(); // 不是 git 仓库
    const goals = new GoalTracker(dir);
    goals.set("目标甲");
    const pipeline = new VerificationPipeline({
      goals,
      provider: new ScriptedProvider({ scripts: [verdictScript(true)] }),
      env: ENV,
      workspaceRoot: dir,
      sessionDir: dir,
      ui: makeUi(),
    });
    const out = await pipeline.check({
      finalText: "做完了",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "pass");
    if (out.kind === "pass") {
      assert.ok(out.notice);
      assert.match(out.notice, /没有经过验收/);
    }
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 43 项 · 流水线跑通（真 git 仓库）", () => {
  /**
   * 会话目录**独立于工作区**——生产上它在 `%LOCALAPPDATA%\Tide\sessions\` 底下。
   * 早先这里图省事拿仓库根当会话目录，`goal.json` 就成了一个"未跟踪的新文件"，
   * 把「一个改动都没有」伪装成了「有改动」，测试环境和生产环境不一致，测的就是假的。
   */
  function setup(scripts: Array<{ events: StreamEvent[] }>, dirty: boolean) {
    const root = makeRepo();
    if (dirty) writeFileSync(join(root, "a.txt"), "改过的内容\n", "utf8");
    const session = tempDir();
    const goals = new GoalTracker(session);
    goals.set("把报错改成中文");
    const ui = makeUi();
    const provider = new ScriptedProvider({ scripts });
    return {
      goals,
      ui,
      provider,
      pipeline: new VerificationPipeline({
        goals,
        provider,
        env: ENV,
        workspaceRoot: root,
        sessionDir: session,
        ui,
      }),
    };
  }

  test("🔴 一个改动都没有 → 打回，且不派怀疑者（空补丁没什么好核的）", async () => {
    const { pipeline, provider, goals } = setup([verdictScript(true)], false);
    const out = await pipeline.check({
      finalText: "我已经完成了这个目标。",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "continue");
    assert.equal(provider.callCount, 0, "空改动不该花模型调用");
    if (out.kind === "continue") assert.equal(out.source, InjectionSource.VerificationGap);
    // 计入次数——靠第 162 项的上限兜住「目标本来就不需要改代码」那种死循环。
    assert.equal(goals.current()?.verifications, 1);
  });

  test("多数否决 → 打回，缺口进注入文本，界面收到「验收中」", async () => {
    const { pipeline, goals, ui } = setup(
      [
        verdictScript(false, ["toast 组件里那条没改"]),
        verdictScript(false, ["toast 组件里那条没改"]),
        verdictScript(true),
      ],
      true,
    );
    const out = await pipeline.check({
      finalText: "改完了。",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "continue");
    if (out.kind === "continue") {
      assert.equal(out.source, InjectionSource.VerificationGap);
      assert.match(out.text, /toast 组件里那条没改/);
      assert.match(out.text, /把报错改成中文/);
    }
    assert.deepEqual(goals.current()?.gaps, ["toast 组件里那条没改"]);
    assert.ok(
      ui.events.some((e) => e.kind === "turn_state" && e.state === TurnState.Verifying),
      "派怀疑者要花好几秒，界面必须有个说法",
    );
  });

  test("多数通过 → 放行，旧缺口清空", async () => {
    const { pipeline, goals } = setup(
      [verdictScript(true), verdictScript(true), verdictScript(false, ["吹毛求疵"])],
      true,
    );
    goals.recordVerification(["上一轮的旧缺口"]);
    const out = await pipeline.check({
      finalText: "改完了。",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "pass");
    if (out.kind === "pass") assert.match(out.notice ?? "", /验收通过/);
    assert.deepEqual(goals.current()?.gaps, [], "通过之后旧缺口不该再注入");
  });

  test("🔴 怀疑者全挂 → 放行但明说没验，且不消耗验收额度", async () => {
    const { pipeline, goals } = setup([SILENT_SCRIPT], true);
    const out = await pipeline.check({
      finalText: "改完了。",
      signal: new AbortController().signal,
    });
    assert.equal(out.kind, "pass");
    if (out.kind === "pass") {
      assert.ok(out.notice);
      assert.match(out.notice, /没有经过验收/);
    }
    // 没验成不是「验了一次」，不该拿失败去消耗用户的额度。
    assert.equal(goals.current()?.verifications, 0);
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：`bail-detector.ts` 文件头自己举的例子，命不中。
 *
 * 文件头写着这三句是要拦的：「就先到这里吧」「剩下的你可以自己看看」「我晚点再回来处理」。
 * 实测只有第一句命中。第三句的原因在第 ③ 类那条正则：`再` 后面要求**紧跟**动词，
 * 中间隔一个「回来」就断了（`我晚点再处理` 反而是命中的）。
 *
 * 又一次「防线做了、注释也写了、却覆盖不到它自己举的那个例子」。
 *
 * ⚠️ 第二句（「剩下的你可以自己看看」）**没修**：第 162 项原文定的是四个具名类
 *（就到这里／先这样／我晚点再看／还有 N 个在跑），它一类都不沾——
 * 新开一类是改决策，留给 项目主人 拍。这里如实钉住"当前确实没盖到"。
 */
describe("🔴 第三轮 review · 放弃话术要盖到自己举的例子", () => {
  test("🔴 「我晚点再回来处理」——`再` 和动词之间隔一个词也要认", () => {
    for (const s of ["我晚点再回来处理", "我稍后再回来看", "晚点再过来弄"]) {
      assert.ok(detectBail(s) !== undefined, `🔴 漏了：「${s}」`);
    }
    // 反向：原来就命中的一条都不许丢。
    for (const s of ["我晚点再处理", "稍后再看", "回头再说"]) {
      assert.ok(detectBail(s) !== undefined, `🔴 修完把老的弄丢了：「${s}」`);
    }
  });

  test("🔴 别把正常叙述也拦了（多收的代价是模型被无谓地催）", () => {
    for (const s of ["我再处理一下这个文件", "晚点的会议改到三点", "回来之后我们继续讨论方案"]) {
      assert.equal(detectBail(s), undefined, `🔴 误报：「${s}」`);
    }
  });

  /**
   * ✅ **2026-08-04 项目主人 授权评判后拍板：加（第 246 项）。**
   *
   * 这条测试原来如实钉着"当前确实没盖到"，并写明「变成命中了 = 有人加了新类，
   * 那要先有一条决策」。现在决策有了（第 246 项），于是它**反过来**钉住必须命中——
   * 文件头举的三个例子，到这里三句全盖上了。
   */
  test("🔴 「剩下的你可以自己看看」——文件头举的第二句，第 246 项之后必须命中", () => {
    const match = detectBail("剩下的你可以自己看看");
    assert.ok(match, "🔴 文件头自己举的例子又漏了");
    assert.equal(match.name, "剩下的你自己看");
  });

  test("🔴 「推给你」的各种说法都要认", () => {
    for (const s of [
      "剩下的你可以自己看看",
      "剩下的你自己看",
      "剩下的就交给你了",
      "其余的你自己处理",
      "剩下的部分请自行处理",
      "其他的你来",
      "剩余的工作归你",
      "The rest is up to you.",
      "I'll leave the rest to you.",
    ]) {
      assert.ok(detectBail(s) !== undefined, `🔴 漏了：「${s}」`);
    }
  });

  test("🔴 「我接着干」不许当成开溜——这是这一类唯一会伤到人的误报", () => {
    for (const s of [
      "剩下的我来处理",
      "剩下的部分我继续",
      "其余的问题欢迎随时问我",
      "剩余的时间不多了",
      "其他的配置项保持默认",
    ]) {
      assert.equal(detectBail(s), undefined, `🔴 误报：「${s}」——它在说自己继续干`);
    }
  });
});

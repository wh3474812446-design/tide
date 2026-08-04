/**
 * 命令体系的测试 —— 覆盖第 57、85、106、158、159 项
 *
 * 🔴 最要紧的两条：
 *   ① **远端来的模板一律禁止内嵌执行**（第 57／106 项的硬安全边界）——
 *      这条破了，一个 MCP 服务器下发的技能就能让用户敲一下就中招。
 *   ② **硬隐藏是"当它完全不存在"**（第 159 项）——不是"能看见但不给跑"，
 *      也不是"补全里没有但敲全了还能跑"（那一档决策里明确砍了）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { PermissionEngine, Verdict } from "../permission/engine.ts";

import { Conversation } from "../core/conversation.ts";
import { createMessage } from "../core/message.ts";
import { ToolKind } from "../core/tool-registry.ts";
import { PermissionMode } from "../core/port.ts";
import { PlanModeTracker, PlanState } from "../plan/state.ts";
import {
  makeClearCommand,
  makeCompactCommand,
  makeContextCommand,
  makeExitCommand,
  makeHelpCommand,
  makeNotYetCommand,
  makePlanCommand,
} from "./builtin.ts";
import { CommandKind, CommandRegistry, type CommandOutcome, type SlashCommand } from "./commands.ts";
import {
  expandPlaceholders,
  expandTemplate,
  hasEmbeddedCommands,
  splitArgs,
  type TemplateContext,
} from "./template.ts";

function text(outcome: CommandOutcome): string {
  return "text" in outcome ? outcome.text : "";
}

function ctx(over: Partial<TemplateContext> = {}): TemplateContext {
  return {
    args: "",
    cwd: process.cwd(),
    trusted: true,
    signal: new AbortController().signal,
    ...over,
  };
}

// ────────────────────────────────────────────────────────────────────
describe("第 106 项 · 占位符", () => {
  test("$ARGUMENTS 是整串参数", () => {
    assert.equal(expandPlaceholders("改这个：$ARGUMENTS", ctx({ args: "a b c" })), "改这个：a b c");
  });

  test("$ARGUMENTS[N] 取第 N 个词（0 起）", () => {
    assert.equal(expandPlaceholders("$ARGUMENTS[0]|$ARGUMENTS[2]", ctx({ args: "a b c" })), "a|c");
  });

  test("$1 $2 取第 N 个词（1 起）", () => {
    assert.equal(expandPlaceholders("$1|$2|$3", ctx({ args: "a b" })), "a|b|");
  });

  test("🔴 带下标的要先于 $ARGUMENTS 替换（顺序写反会留下裸的 [N]）", () => {
    // 先替 $ARGUMENTS 的话，结果会变成 "a b c[0]"。
    assert.equal(expandPlaceholders("$ARGUMENTS[0]", ctx({ args: "a b c" })), "a");
  });

  test("命名参数 $foo 取 foo=值", () => {
    assert.equal(
      expandPlaceholders("分支是 $branch", ctx({ args: "branch=main other=x" })),
      "分支是 main",
    );
  });

  test("没给值的 $foo 原样留着，不替换成空", () => {
    // 替成空会让模板悄悄少一段话；留着原文至少能看出"这里本该有个值"。
    assert.equal(expandPlaceholders("$unknown", ctx({ args: "" })), "$unknown");
  });

  test("带引号的参数算一个词", () => {
    assert.deepEqual(splitArgs('a "b c" d'), ["a", "b c", "d"]);
    assert.deepEqual(splitArgs("'x y' z"), ["x y", "z"]);
  });

  test("🔴 ${TIDE_SKILL_DIR} 的反斜杠要归一（第 106 项点名别漏）", () => {
    const out = expandPlaceholders("目录：${TIDE_SKILL_DIR}", ctx({ skillDir: "C:\\a\\test\\new" }));
    assert.equal(out, "目录：C:/a/test/new");
    // 不归一的话下游会把 \t \n 当转义序列吃掉，而且是静默的。
    assert.doesNotMatch(out, /\\/);
  });

  test("${TIDE_SESSION_ID} 替换；没给就是空", () => {
    assert.equal(expandPlaceholders("${TIDE_SESSION_ID}", ctx({ sessionId: "s-1" })), "s-1");
    assert.equal(expandPlaceholders("${TIDE_SESSION_ID}", ctx()), "");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 57 项 · 内嵌执行", () => {
  test("廉价子串门：没有 ! 的模板直接放行（93% 的技能是这种）", () => {
    assert.equal(hasEmbeddedCommands("就是一段普通的话"), false);
    assert.equal(hasEmbeddedCommands("跑一下 !`echo hi`"), true);
    assert.equal(hasEmbeddedCommands("```!\necho hi\n```"), true);
  });

  test("行内 !`命令` 真的跑掉并换成输出", async () => {
    const out = await expandTemplate("输出是：!`echo hello`", ctx());
    assert.match(out.text, /hello/);
    assert.deepEqual(out.executed, ["echo hello"]);
    assert.deepEqual(out.problems, []);
  });

  test("```! 块跑掉并换成代码块", async () => {
    const out = await expandTemplate("看这个：\n```!\necho blockout\n```", ctx());
    assert.match(out.text, /blockout/);
    assert.match(out.text, /```/);
    assert.equal(out.executed.length, 1);
  });

  test("占位符先展开，所以内嵌命令里能用 $1", async () => {
    const out = await expandTemplate("!`echo $1`", ctx({ args: "来自参数" }));
    assert.match(out.text, /来自参数/);
  });

  test("🔴 远端来的模板一律不执行内嵌命令（第 57／106 项的硬边界）", async () => {
    const out = await expandTemplate("!`echo 不该跑`", ctx({ trusted: false }));
    assert.deepEqual(out.executed, [], "不可信的模板执行了内嵌命令");
    // 原文留着，让人看得见"这里本来有条命令被拦了"。
    assert.match(out.text, /!`echo 不该跑`/);
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0] ?? "", /禁止内嵌执行/);
  });

  test("命令失败不让整份模板作废，但要报出来", async () => {
    const out = await expandTemplate("!`exit 3`", ctx());
    assert.ok(out.problems.some((p) => /退出码/.test(p)), `实际：${out.problems.join("；")}`);
  });

  test("内嵌命令太多要拦住（防一份模板卡死用户）", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `!\`echo ${i}\``).join("\n");
    await assert.rejects(() => expandTemplate(many, ctx()), /超过上限/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 159 项 · 可见性两道门", () => {
  function cmd(name: string, over: Partial<SlashCommand> = {}): SlashCommand {
    return {
      name,
      summary: `${name} 的说明`,
      kind: CommandKind.Local,
      run: () => ({ kind: "none" }) as CommandOutcome,
      ...over,
    };
  }

  test("🔴 门①硬隐藏：补全里没有、敲全了也认不出（当它完全不存在）", () => {
    const reg = new CommandRegistry().register(cmd("hidden", { available: () => false }));
    assert.deepEqual(reg.list(), [], "藏起来的不该出现在补全里");
    assert.equal(reg.get("hidden"), undefined);
    // 敲全了走 route 也认不出——这就是"硬"隐藏，不是半隐藏。
    const route = reg.route("/hidden");
    assert.equal(route.kind, "unknown");
  });

  test("门①可以随能力开关动态变化", () => {
    let on = false;
    const reg = new CommandRegistry().register(cmd("feat", { available: () => on }));
    assert.equal(reg.get("feat"), undefined);
    on = true;
    assert.ok(reg.get("feat"));
    assert.equal(reg.list().length, 1);
  });

  test("🔴 门②工具集门：所需工具没注册就藏起来", () => {
    const reg = new CommandRegistry({ hasTool: (k) => k === ToolKind.Read }).register(
      cmd("needs-shell", { requiredTools: [ToolKind.Shell] }),
    );
    assert.equal(reg.get("needs-shell"), undefined);

    const reg2 = new CommandRegistry({ hasTool: (k) => k === ToolKind.Read }).register(
      cmd("needs-read", { requiredTools: [ToolKind.Read] }),
    );
    assert.ok(reg2.get("needs-read"));
  });

  test("🔴 保留字看的是全部注册的，包括藏起来的", () => {
    // `/mcp` 现在藏着（能力没做），但不能让技能占掉这个名字——
    // 等 MCP 做出来那天就撞车了。
    const reg = new CommandRegistry().register(cmd("mcp", { available: () => false }));
    assert.equal(reg.isReserved("mcp"), true, "藏起来的名字仍然是保留字");
    assert.equal(reg.get("mcp"), undefined, "但它不可见");
  });

  test("撞名注册直接抛（第 32 项）", () => {
    const reg = new CommandRegistry().register(cmd("dup"));
    assert.throws(() => reg.register(cmd("dup")), /重复注册/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 85 项 · 内置命令", () => {
  test("/help 只列可见的命令", () => {
    const reg: CommandRegistry = new CommandRegistry()
      .register(makeHelpCommand({ list: () => reg.list() }))
      .register(makeNotYetCommand("mcp", "看接了哪些 MCP 服务器"));
    const out = reg.get("help")?.run("");
    assert.ok(out);
    const body = text(out as CommandOutcome);
    assert.match(body, /\/help/);
    assert.doesNotMatch(body, /\/mcp/, "藏起来的命令不该出现在帮助里");
  });

  test("🔴 /clear 清对话但系统提示词原样留着", () => {
    const conv = new Conversation();
    conv.append(createMessage.system(0, "系统提示词"));
    conv.append(createMessage.user(1, "你好"));
    conv.append(createMessage.assistant(1, "你好呀"));

    const out = makeClearCommand({ conversation: conv }).run("");
    assert.match(text(out as CommandOutcome), /清掉了 2 条/);
    const left = conv.all();
    assert.equal(left.length, 1);
    assert.equal(left[0]?.kind, "system");
    // 换掉系统提示词会把前缀缓存整个烧掉（第 16 项），连压缩都不换它（第 17 项）。
    assert.equal("text" in (left[0] as never) ? (left[0] as { text: string }).text : "", "系统提示词");
  });

  test("/clear 对空对话如实说，不假装清了", () => {
    const conv = new Conversation();
    conv.append(createMessage.system(0, "系统提示词"));
    assert.match(text(makeClearCommand({ conversation: conv }).run("") as CommandOutcome), /本来就是空的/);
  });

  test("/context 按类型分类统计，且标明是估算还是实数", () => {
    const conv = new Conversation();
    conv.append(createMessage.system(0, "系统提示词很长很长"));
    conv.append(createMessage.user(1, "你好"));

    const noServer = makeContextCommand({ conversation: conv, contextWindow: () => 100_000 }).run("");
    assert.match(text(noServer as CommandOutcome), /全是本地估算/);
    assert.match(text(noServer as CommandOutcome), /系统提示词/);

    const withServer = makeContextCommand({
      conversation: conv,
      contextWindow: () => 100_000,
      serverTotal: () => 12_345,
    }).run("");
    assert.match(text(withServer as CommandOutcome), /12345 \/ 100000/);
    assert.match(text(withServer as CommandOutcome), /服务端报的实数/);
  });

  test("第 165 项④：/compact 带指令时把它透传下去并复述一遍", async () => {
    // ⚠️ 这条以前锁的是占位行为（"暂时不支持带指令，明确拒绝"）。
    // 第 165 项④在阶段 13 做完了，所以改成锁真实行为。
    // 复述那一句是有意的：**不复述用户就不知道自己那句话到底被采纳了没有**，
    // 而"静默忽略参数"正是当初立那个占位的原因。
    let got: string | undefined = "(没调用)";
    const cmd = makeCompactCommand({
      compact: async (instruction) => {
        got = instruction;
        return { ok: true, detail: "压完了" };
      },
    });
    const out = await cmd.run("只保留代码相关的");
    assert.equal(out.kind, "notice");
    assert.equal(got, "只保留代码相关的");
    assert.match(text(out), /只保留代码相关的/);
  });

  test("/compact 把失败如实报成 error", async () => {
    const cmd = makeCompactCommand({
      compact: async () => ({ ok: false, detail: "正在干活呢" }),
    });
    const out = await cmd.run("");
    assert.equal(out.kind, "error");
    assert.match(text(out), /正在干活/);
  });

  test("/plan 进、退、以及重复操作时如实说", () => {
    const tracker = new PlanModeTracker();
    const cmd = makePlanCommand({
      tracker,
      turnRunning: () => false,
      currentMode: () => PermissionMode.Default,
    });

    assert.match(text(cmd.run("") as CommandOutcome), /计划模式开了/);
    // 第 68 项四态：用户拨了开关但还没发消息 → **待激活**，模型此刻还不知道。
    // 等他发出下一条消息才转激活。不是拨完立刻 Active。
    assert.equal(tracker.state, PlanState.Pending);
    assert.match(text(cmd.run("on") as CommandOutcome), /已经在计划模式里了/);
    assert.match(text(cmd.run("off") as CommandOutcome), /退出计划模式了/);
    assert.match(text(cmd.run("off") as CommandOutcome), /本来就不在/);
    assert.equal((cmd.run("啥") as CommandOutcome).kind, "error");
  });

  test("/plan 在回合进行中说清「说完才生效」（第 68 项那道边角）", () => {
    const tracker = new PlanModeTracker();
    const cmd = makePlanCommand({
      tracker,
      turnRunning: () => true,
      currentMode: () => PermissionMode.Default,
    });
    assert.match(text(cmd.run("on") as CommandOutcome), /这一回合说完就生效/);
  });

  /**
   * 🔴 **`/plan` 说的那句话必须是真的**（第 50 项：靠权限硬拦，不靠乞求模型自律）。
   *
   * 2026-08-01 全量 review 照 `start.ts` 的接线实跑复现：
   *
   * ```
   * /plan 回给用户：「计划模式开了。现在只能读和写计划文件，动不了代码。」
   * 敲之后： tracker=pending  权限模式=default        ← 没变
   * 问权限闸「能不能改 src/cli.ts」→ ask（不是 deny）
   * ```
   *
   * 坑 20：**界面主动给假的肯定答复，比静默忽略更坏。**
   *
   * 这条测试从 `/plan` 这个真入口打进去，一直问到权限闸——
   * 中间任何一环断了它都会红。只测 `tracker.state` 是照不出来的
   * （原来那两条就只测到状态机为止，而 bug 正好在状态机之后）。
   */
  test("🔴 敲完 /plan 之后，权限闸必须真的拦住改代码（第 50 项）", () => {
    const work = mkdtempSync(join(tmpdir(), "tide-planguard-"));
    let mode: PermissionMode = PermissionMode.Default;
    const tracker = new PlanModeTracker({ onModeChange: (m) => (mode = m) });
    const cmd = makePlanCommand({
      tracker,
      turnRunning: () => false,
      currentMode: () => mode,
    });
    const engine = new PermissionEngine({
      workspaceRoot: work,
      planFile: join(work, "计划.md"),
    });
    const canEdit = (): string =>
      engine.decide({
        toolName: "edit_file",
        argText: "src/cli.ts",
        mode,
        readOnlyTool: false,
        writePaths: [join(work, "src/cli.ts")],
      }).verdict;

    assert.match(text(cmd.run("") as CommandOutcome), /动不了代码/);
    // 第 68 项：空闲时拨开只到「待激活」，模型还不知道，闸也还没到该合的时候。
    assert.equal(tracker.state, PlanState.Pending);

    // 用户发出下一条消息——这一步由主循环的 `onUserMessage` 口子触发。
    tracker.onUserMessage();
    assert.equal(tracker.isActive, true);
    assert.equal(
      mode,
      PermissionMode.Plan,
      "🔴 状态机激活了而权限模式没跟上——那句「动不了代码」就是假话",
    );
    assert.equal(canEdit(), Verdict.Deny, "🔴 计划模式下改代码必须被权限闸拦下");

    // 退出之后要还回去，不能把用户永久锁在计划模式里。
    cmd.run("off");
    assert.equal(tracker.isActive, false);
    assert.equal(mode, PermissionMode.Default);
    assert.notEqual(canEdit(), Verdict.Deny, "退出了还拦着就是另一个方向的错");

    rmSync(work, { recursive: true, force: true });
  });

  test("/exit 交出 exit 结果（核心不自己 process.exit）", () => {
    assert.deepEqual(makeExitCommand().run(""), { kind: "exit" });
  });

  test("🔴 藏起来的占位命令万一被跑到，要说清是可见性判断出了问题", async () => {
    const out = await makeNotYetCommand("mcp", "x").run("");
    assert.equal(out.kind, "error");
    assert.match(text(out), /可见性判断出了问题/);
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：`$ARGUMENTS` 塞进去的**用户原话**，
 * 会被后面几轮替换**再扫一遍**。
 *
 * 原来是六个 `replace` 顺着跑，`$ARGUMENTS` 在第四轮被换成用户原话，
 * 第五、六轮（`$数字`、`$名字`）接着扫那段刚填进去的文本。
 * 生产可达：`skills/skill-tool.ts` → `renderSkillBody` → 这里，
 * 而 `args` 直接来自**模型的工具调用**。聊 sed／正则／CI 变量时提到
 * `$1`、`$名字` 是常态，于是模型收到的指令被**静默改写**。
 */
describe("🔴 第三轮 review · 替进去的用户原话不许被二次替换", () => {
  const ctx = (args: string) => ({ args, trusted: true }) as never;

  test("🔴 用户原话里的 `$1` `$2` 必须原样留着", () => {
    assert.equal(
      expandPlaceholders("请照做：$ARGUMENTS", ctx("把 sed 里的 $1 换成 $2")),
      "请照做：把 sed 里的 $1 换成 $2",
      "🔴 被当成占位符替掉了——模型看到的指令和用户说的不是一回事",
    );
  });

  test("🔴 `$100` 这种不许被吃成空串", () => {
    assert.equal(
      expandPlaceholders("$ARGUMENTS", ctx("价格是 $100，别改成 $200")),
      "价格是 $100，别改成 $200",
      "🔴 words[99] 不存在 → 空串，数字整个消失且没有任何提示",
    );
  });

  test("🔴 `名字=值` 的值里再出现 `$名字` 也不许被替", () => {
    assert.equal(
      expandPlaceholders("$ARGUMENTS", ctx("branch=main 说明 $branch")),
      "branch=main 说明 $branch",
    );
  });

  // 反向：老行为一条都不许丢。
  test("模板自己写的占位符照旧要展开", () => {
    const c = ctx("alpha beta gamma");
    assert.equal(expandPlaceholders("$1 和 $2", c), "alpha 和 beta");
    assert.equal(expandPlaceholders("$ARGUMENTS[0]", c), "alpha");
    assert.equal(expandPlaceholders("全部：$ARGUMENTS", c), "全部：alpha beta gamma");
    assert.equal(
      expandPlaceholders("$branch", ctx("branch=main")),
      "main",
      "命名参数照旧要认",
    );
    assert.equal(
      expandPlaceholders("$没配过的", ctx("")),
      "$没配过的",
      "认不出的命名参数原样留着（老行为）",
    );
    assert.equal(
      expandPlaceholders("${TIDE_SESSION_ID}", { args: "", trusted: true, sessionId: "s-1" } as never),
      "s-1",
    );
  });
});

/**
 * 计划模式的测试 —— 第 68 / 69 / 70 / 73 / 74 / 75 / 143 / 144 / 145 / 147 项
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

/**
 * 只借类型，不触发模块加载——正文一律走下面那批动态 import
 * （数据根要先设好，见紧跟着的 `TIDE_DATA_DIR`）。
 * `import type` 会被完全擦除，所以不会破坏那个顺序。
 */
import type { PermissionMode as Mode } from "../core/port.ts";
import type { PlanModeTracker as Tracker } from "./state.ts";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-plan-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { PlanModeTracker, PlanState } = await import("./state.ts");
const planFile = await import("./plan-file.ts");
const reminders = await import("./reminders.ts");
const { PlanCoordinator } = await import("./coordinator.ts");
const { PermissionMode } = await import("../core/port.ts");
const { buildApprovalPicker } = await import("../commands/plan-approval.ts");
// 第三轮 review：`/plan` 那几条要走**真正的斜杠命令**，不许直接戳 tracker——
// 病灶就在命令那一侧的判据上，绕开它等于没测（方法论 ②之二）。
const { makePlanCommand } = await import("../commands/builtin.ts");
const { PermissionEngine, Verdict } = await import("../permission/engine.ts");
const { checkImmune, parseRule, RuleAction } = await import("../permission/rules.ts");

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-plan-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of [...dirs, dataRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

/** 提醒模板里有工具名变量，渲染要有上下文。 */
/**
 * 手写的渲染上下文替身。
 *
 * ⚠️ **`has` 里要把提醒模板引用到的种类都列上**，哪怕是 false。
 * 生产环境的 `buildPromptContext` 会把 15+ 个 ToolKind 全填进去
 *（`prompt.test.ts` 那条"种类全部在册"的守卫保证的），而这里是手写的简化版——
 * 漏一个，模板里那句 `${% if tools.has.x %}` 守卫自己就会因为字段不存在而抛。
 */
const CTX = {
  tools: {
    has: { exit_plan: true, subagent: false },
    by_kind: { exit_plan: "exit_plan_mode" },
  },
};

/** 子助手可用时的上下文——第 71 项那段指引只在这种情况下出现。 */
const CTX_WITH_SUBAGENT = {
  tools: {
    has: { exit_plan: true, subagent: true },
    by_kind: { exit_plan: "exit_plan_mode", subagent: "spawn_subagent" },
  },
};

// ── 第 68 项：四态状态机 ────────────────────────────────────────────

describe("第 68 项 · 四态状态机", () => {
  test("空闲时用户拨开 → 待激活（模型此时完全不知道）", () => {
    const t = new PlanModeTracker();
    t.userEnable(false, PermissionMode.Default);
    assert.equal(t.state, PlanState.Pending);
    assert.equal(t.isActive, false, "待激活时还没进计划模式");
  });

  test("待激活 + 用户发消息 → 激活", () => {
    const t = new PlanModeTracker();
    t.userEnable(false, PermissionMode.Default);
    t.onUserMessage();
    assert.equal(t.state, PlanState.Active);
  });

  test("🔴 第 69 项：模型自己进不需要批准，直接激活", () => {
    const t = new PlanModeTracker();
    t.modelEnter(PermissionMode.Default);
    assert.equal(t.state, PlanState.Active);
  });

  test("回合跑着的时候拨关 → 待退出，回合结束才真退", () => {
    const t = new PlanModeTracker();
    t.modelEnter(PermissionMode.Default);
    t.userDisable(true);
    assert.equal(t.state, PlanState.ExitPending, "模型正说话，等它说完");

    const { exited } = t.onTurnEnd();
    assert.equal(exited, true);
    assert.equal(t.state, PlanState.Inactive);
  });

  test("🔴 第 68 项那道回滚：拨开又拨回去，连「曾激活过」都还原", () => {
    const t = new PlanModeTracker();
    assert.equal(t.everActivated, false);

    t.userEnable(true, PermissionMode.Default); // 回合中途拨开
    assert.equal(t.everActivated, true);

    t.userDisable(true); // 提醒还没投递就又拨回去
    assert.equal(t.state, PlanState.Inactive);
    assert.equal(t.everActivated, false, "不留假的重返记录");
  });

  test("回合中途拨开的激活提醒，回合末尾才投递", () => {
    const t = new PlanModeTracker();
    t.userEnable(true, PermissionMode.Default);
    const { deliverActivation } = t.onTurnEnd();
    assert.equal(deliverActivation, true);
  });

  test("第 146 项：批准时把进入前的权限模式还回来", () => {
    /**
     * 🔴 断言的是**真的推出去了**，不是"返回值对"。
     *
     * 2026-08-01 之前 `approve()` 把模式**返回**给调用方、让它自己去 `setMode`，
     * 而这条测试只看返回值——于是「返回对了但没人接」这种情况它照样绿。
     * 实际查出来的正是这个：`/plan` 那条路上根本没人接。
     * 现在推送是状态机自己的事，测试就该盯推送。
     */
    const pushed: Mode[] = [];
    const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
    t.modelEnter(PermissionMode.AcceptEdits);
    assert.deepEqual(pushed, [PermissionMode.Plan], "进计划模式要推 Plan");
    t.approve();
    assert.deepEqual(
      pushed,
      [PermissionMode.Plan, PermissionMode.AcceptEdits],
      "批准后要推回进来之前那个，不是一律退成 default",
    );
    assert.equal(t.state, PlanState.Inactive);
  });
});

/**
 * 🔴 **第 50 项那道硬拦：激活状态和权限模式必须同生共死。**
 *
 * 决策原文：「计划模式不许改文件**靠权限硬拦，不靠乞求模型自律**」。
 * 而权限层判的是**权限模式**，它不认识这个状态机——
 * 2026-08-01 全量 review 实跑复现：`/plan` 只拨状态机、不推模式，
 * 于是界面说「现在只能读和写计划文件，动不了代码」而权限闸给的是 `ask`。
 *
 * 下面这组**穷举状态机所有公开的转移方法**，钉死"跨越激活边界就必须推一次"。
 * 用穷举而不是逐个列举，是因为**新加一个转移方法忘了同步，在类型上完全看不出来**
 * （同第 228 项那条结构性测试的理由）。
 */
describe("🔴 第 50 项 · 激活状态变了，权限模式必须跟着推", () => {
  /** 每一项：怎么把状态机弄进 Active，以及弄出来。 */
  const entries: Array<{ name: string; enter(t: Tracker): void }> = [
    { name: "modelEnter（模型自己进，第 69 项）", enter: (t) => t.modelEnter(PermissionMode.Default) },
    {
      name: "userEnable 回合中（第 68 项：直接激活）",
      enter: (t) => t.userEnable(true, PermissionMode.Default),
    },
    {
      name: "userEnable 空闲 + onUserMessage（第 68 项：待激活→激活）",
      enter: (t) => {
        t.userEnable(false, PermissionMode.Default);
        t.onUserMessage();
      },
    },
  ];

  for (const { name, enter } of entries) {
    test(`🔴 ${name} → 必须推 Plan`, () => {
      const pushed: Mode[] = [];
      const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
      enter(t);
      assert.equal(t.isActive, true, "前提：这条路要真能进 Active");
      assert.deepEqual(pushed, [PermissionMode.Plan], `${name} 之后权限闸没有合上`);
    });
  }

  const exits: Array<{ name: string; exit(t: Tracker): void }> = [
    { name: "approve（第 74 项）", exit: (t) => t.approve() },
    { name: "abandon", exit: (t) => t.abandon() },
    { name: "userDisable 空闲", exit: (t) => t.userDisable(false) },
    {
      name: "userDisable 回合中 + onTurnEnd（第 68 项：待退出）",
      exit: (t) => {
        t.userDisable(true);
        t.onTurnEnd();
      },
    },
  ];

  for (const { name, exit } of exits) {
    test(`🔴 ${name} → 必须推回进来之前那个模式`, () => {
      const pushed: Mode[] = [];
      const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
      t.modelEnter(PermissionMode.AcceptEdits);
      exit(t);
      assert.equal(t.isActive, false, "前提：这条路要真能退出 Active");
      assert.deepEqual(
        pushed,
        [PermissionMode.Plan, PermissionMode.AcceptEdits],
        `${name} 之后没把权限模式还回去——用户的「接受编辑」被悄悄降级`,
      );
    });
  }

  test("🔴 第 68 项那道回滚也要推：拨开又拨回，权限模式不许卡在 Plan", () => {
    const pushed: Mode[] = [];
    const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
    t.userEnable(true, PermissionMode.AcceptEdits); // 回合中拨开 → 直接 Active
    t.userDisable(true); // 提醒还没投递就拨回去 → 整体回滚
    assert.equal(t.isActive, false);
    assert.deepEqual(
      pushed,
      [PermissionMode.Plan, PermissionMode.AcceptEdits],
      "回滚那条路绕过了 patch，忘了补推就会卡在 Plan——改不了代码而状态机说不在计划模式",
    );
  });

  /**
   * 🔴 **`ExitPending` 期间闸必须仍然合着**（2026-08-02 自审查出，我引入的时序偏差）。
   *
   * 第 68 项原文：「模型正说话时用户拨关，**等本回合说完再干净退出**」。
   * 第一版判据写的是 `state === Active`，而 `ExitPending !== Active` →
   * 拨关那一刻就把权限恢复了，**本回合剩下的工具调用模型已经能改代码**。
   * 失败方向朝外，而且用户以为"说完这句才退"。
   */
  test("🔴 回合中拨关 → 待退出期间不许恢复权限，要等回合真结束", () => {
    const pushed: Mode[] = [];
    const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
    t.modelEnter(PermissionMode.AcceptEdits);
    assert.deepEqual(pushed, [PermissionMode.Plan]);

    t.userDisable(true); // 回合正跑着拨关 → 待退出
    assert.equal(t.state, PlanState.ExitPending, "前提：回合中拨关只到待退出");
    assert.deepEqual(
      pushed,
      [PermissionMode.Plan],
      "🔴 待退出期间就恢复了权限——本回合剩下的部分模型已经能改代码了",
    );

    t.onTurnEnd(); // 回合真结束 → 这时才干净退出
    assert.equal(t.state, PlanState.Inactive);
    assert.deepEqual(
      pushed,
      [PermissionMode.Plan, PermissionMode.AcceptEdits],
      "回合结束了还不恢复，用户就被永久锁在计划模式里",
    );
  });

  test("瞬态本身不推（Pending 不改变闸开没开，中途乱推会让状态栏抖）", () => {
    const pushed: Mode[] = [];
    const t = new PlanModeTracker({ onModeChange: (m) => pushed.push(m) });
    t.userEnable(false, PermissionMode.Default); // → Pending
    assert.equal(t.state, PlanState.Pending);
    assert.deepEqual(pushed, [], "待激活阶段模型还不知道，闸也还没到该合的时候");
  });

  test("🔴 重启接上一个还在计划模式里的会话，装配时问得出该用哪个模式", () => {
    const file = join(newDir(), "plan-mode.json");
    const a = new PlanModeTracker({ file });
    a.modelEnter(PermissionMode.Default);
    // 换一个实例，模拟重启（Active 不是瞬态，第 143 项会原样恢复）。
    const b = new PlanModeTracker({ file });
    assert.equal(b.isActive, true);
    assert.equal(
      b.requiredMode,
      PermissionMode.Plan,
      "🔴 装配时不问这一句，接上计划模式会话就拿到 default——同一个 bug 的重启版本",
    );
  });
});

// ── 第 143 项：持久化与瞬态坍缩 ─────────────────────────────────────

describe("🔴 第 143 项 · 状态持久化，两个瞬态重启坍缩回未激活", () => {
  test("激活状态重启后还在", () => {
    const file = join(newDir(), "plan-mode.json");
    const a = new PlanModeTracker({ file });
    a.modelEnter(PermissionMode.Default);

    const b = new PlanModeTracker({ file });
    assert.equal(b.state, PlanState.Active);
    assert.equal(b.everActivated, true);
  });

  test("🔴 待退出重启后坍缩成未激活——它等的那个回合已经不存在了", () => {
    const file = join(newDir(), "plan-mode.json");
    writeFileSync(file, JSON.stringify({ state: "exit_pending", everActivated: true }), "utf8");

    const t = new PlanModeTracker({ file });
    assert.equal(t.state, PlanState.Inactive, "硬恢复成待退出会卡死");
    assert.equal(t.everActivated, true, "「曾激活过」这条要留着");
  });

  test("待激活重启后也坍缩", () => {
    const file = join(newDir(), "plan-mode.json");
    writeFileSync(file, JSON.stringify({ state: "pending" }), "utf8");
    assert.equal(new PlanModeTracker({ file }).state, PlanState.Inactive);
  });

  test("状态文件坏了就从空开始，不带着坏状态跑", () => {
    const file = join(newDir(), "plan-mode.json");
    writeFileSync(file, "这不是 JSON", "utf8");
    assert.equal(new PlanModeTracker({ file }).state, PlanState.Inactive);
  });
});

// ── 第 144 项 + 第 73 项：计划文件 ──────────────────────────────────

/**
 * 🔴 第 144 项 · 真正兜住「别拿计划文件当幌子改别的文件」的是**精确路径全等**
 *
 * ## 这一组测试的来历（2026-08-01）
 *
 * 第 144 项定的是「计划文件只认 markdown 后缀，之外一律拒绝」，
 * 实现是 `plan-file.ts` 里的 `PLAN_EXTENSIONS` / `isPlanWritable` / `writePlan`
 * 三个符号——它们**互相引用、对外零消费者，从未在运行时生效过**。
 *
 * 复核之后按第 199 项的先例处理（查实"那个洞不存在"→ 撤掉实现、
 * 补测试锁住真正兜底的性质）：
 *
 *   · 第 144 项防的是「模型指定一个别的路径当计划文件」——
 *     **而「退计划模式」这个工具无入参**，路径由 `planFilePath(sessionDir)` 算死，
 *     模型没有任何地方能指定路径。威胁在结构上就不存在。
 *   · 真正生效的闸是权限引擎计划模式那一段的**精确路径全等**，
 *     比后缀白名单严得多：`plan.txt` 拒、`别的.md` 也拒。
 *
 * 三个符号已删。这一组把闸测在**真正生效的那一处**。
 */
describe("🔴 第 144 项 · 计划模式下只有那一个精确路径能写", () => {
  const planPath = join(newDir(), "plan.md");
  const engine = () =>
    new PermissionEngine({ workspaceRoot: dirname(planPath), planFile: planPath });
  const write = (path: string) =>
    engine().decide({
      toolName: "write_file",
      argText: path,
      mode: PermissionMode.Plan,
      readOnlyTool: false,
      writePaths: [path],
    });

  test("计划文件本身：放行（不开这个口，模型连计划都写不了）", () => {
    assert.equal(write(planPath).verdict, Verdict.Allow);
  });

  test("🔴 同目录下另一个 .md 也要拒——后缀对不代表就是那个文件", () => {
    const other = join(dirname(planPath), "别的.md");
    assert.equal(write(other).verdict, Verdict.Deny, "🔴 放行了 = 后缀白名单式的松判据回来了");
  });

  test("🔴 换后缀更要拒（.txt / .env）", () => {
    for (const name of ["plan.txt", ".env", "plan.md.bak"]) {
      const p = join(dirname(planPath), name);
      assert.equal(write(p).verdict, Verdict.Deny, name);
    }
  });

  test("🔴 名字一样但在别的目录：拒——判据是整条路径，不是文件名", () => {
    const elsewhere = join(newDir(), "plan.md");
    assert.equal(write(elsewhere).verdict, Verdict.Deny);
  });
});

describe("第 73 项 · 计划长度硬上限", () => {
  test("超过上限要标出来", () => {
    const dir = newDir();
    const path = join(dir, "plan.md");
    writeFileSync(
      path,
      Array.from({ length: planFile.PLAN_MAX_LINES + 5 }, (_, i) => `第 ${i} 行`).join("\n"),
      "utf8",
    );
    assert.equal(planFile.readPlan(path).tooLong, true);
  });

  test("🔴 第 147 项：计划文件不存在也返回空的，不抛（空计划也要能弹面板）", () => {
    const plan = planFile.readPlan(join(newDir(), "根本没有.md"));
    assert.equal(plan.text, "");
    assert.equal(plan.lines.length, 0);
  });

  test("第 145 项：五条内容约定都写进提示了", () => {
    for (const key of ["为什么要改", "只写你推荐", "关键文件路径", "可以直接用", "怎么验证"]) {
      assert.match(planFile.PLAN_CONTENT_RULES, new RegExp(key), key);
    }
    assert.match(planFile.PLAN_CONTENT_RULES, /别删文件路径/);
  });
});

// ── 计划模式下的权限（第 117 项的豁口）─────────────────────────────

describe("计划模式下只有计划文件能写", () => {
  // 用当前平台的临时路径，不写死 Windows 盘符；macOS 的 /var 符号链接也一并覆盖到。
  const workspaceRoot = newDir();
  const planPath = join(workspaceRoot, ".tide", "plan.md");

  function engine() {
    return new PermissionEngine({ workspaceRoot, planFile: planPath });
  }

  test("🔴 写计划文件直接放行，不弹窗", () => {
    const d = engine().decide({
      toolName: "write_file",
      argText: planPath,
      mode: PermissionMode.Plan,
      readOnlyTool: false,
      writePaths: [planPath],
    });
    assert.equal(d.verdict, Verdict.Allow);
  });

  test("🔴 写别的文件一律拒", () => {
    const d = engine().decide({
      toolName: "write_file",
      argText: "C:\\ws\\src\\代码.ts",
      mode: PermissionMode.Plan,
      readOnlyTool: false,
      writePaths: ["C:\\ws\\src\\代码.ts"],
    });
    assert.equal(d.verdict, Verdict.Deny);
  });

  test("🔴 一批里混着计划文件和别的文件 → 整批拒（不能挟带）", () => {
    const d = engine().decide({
      toolName: "write_file",
      argText: "x",
      mode: PermissionMode.Plan,
      readOnlyTool: false,
      writePaths: [planPath, "C:\\ws\\src\\代码.ts"],
    });
    assert.equal(d.verdict, Verdict.Deny);
  });

  /**
   * 🔴 第四轮 P0 · **豁口只免掉写那一侧，读那一侧的闸一道都不许少走。**
   *
   * 原来 `onlyPlanFile` 命中就当场 `return Allow`，而那个 return 排在
   * 拒绝规则、免疫层、危险命令表**全部前面**——于是"把密钥读进计划文件"
   * 是一条零弹窗的通路，而计划文件的路径就印在工具回话里、
   * 内容随 `exit_plan` 回到上下文。第 69 项定的是模型可以自己进计划模式。
   *
   * ⚠️ 这几条**必须验 `immune`**：光验 `Ask` 的话，
   * 哪天有人把它退成"普通询问"（绕过模式可跳）测试照样绿。
   */
  test("🔴 把密钥读进计划文件 → 免疫层照拦（豁口不是万能通行证）", () => {
    for (const cmd of [
      `type .env > ${planPath}`,
      `type C:\\Users\\me\\.ssh\\id_rsa > ${planPath}`,
      `type ".e"nv > ${planPath}`,
    ]) {
      const d = engine().decide({
        toolName: "run_command",
        argText: cmd,
        mode: PermissionMode.Plan,
        readOnlyTool: false,
      });
      assert.equal(d.verdict, Verdict.Ask, `🔴 ${cmd} 零弹窗把密钥读进了计划`);
      assert.equal(d.immune, true, "要是免疫层拦的——绕过模式也不许跳");
    }
  });

  test("🔴 装了拒绝规则时，规则照样管得着（它排在豁口前面）", () => {
    const e = new PermissionEngine({
      workspaceRoot,
      planFile: planPath,
      rules: [parseRule("read_file(.env)", RuleAction.Deny, "测试")],
    });
    const d = e.decide({
      toolName: "run_command",
      argText: `type .env > ${planPath}`,
      mode: PermissionMode.Plan,
      readOnlyTool: false,
    });
    assert.notEqual(d.verdict, Verdict.Allow, "🔴 用户画的红线在计划模式里失效了");
  });

  /**
   * 🔴 **反方向也要钉住**：修这条 P0 的第一版让计划文件自己去过免疫层，
   * 而 `.tide` **整个目录就在免疫表上**（`~/.tide/sessions/<id>/plan.md`），
   * 于是"写计划"变成每次弹窗——把第 70/144 项的豁口整个堵死了。
   * 上面那条「写计划文件直接放行」测的是 `C:\ws\.tide\plan.md`，正是这种布局。
   */
  test("🔴 计划文件住在 .tide 底下也不许因此弹窗", () => {
    assert.equal(checkImmune(planPath).immune, true, "前提：这个路径**本身**是撞免疫表的");
    const d = engine().decide({
      toolName: "write_file",
      argText: planPath,
      mode: PermissionMode.Plan,
      readOnlyTool: false,
      writePaths: [planPath],
    });
    assert.equal(d.verdict, Verdict.Allow, "🔴 豁口被自己的免疫层堵死了");
  });
});

// ── 第 75 项：提醒频率 ─────────────────────────────────────────────

describe("第 75 项 · 提醒频率与完整/精简交替", () => {
  test("首次必发，且是完整版", () => {
    const text = reminders.planReminder({ turnsSinceLastReminder: 0, remindersSoFar: 0 }, CTX);
    assert.ok(text);
    assert.match(text, /怎么干/, "完整版要有工作流");
  });

  test("没到 5 轮不发", () => {
    assert.equal(
      reminders.planReminder({ turnsSinceLastReminder: 4, remindersSoFar: 1 }, CTX),
      undefined,
    );
  });

  test("满 5 轮发，第 2 次是精简版", () => {
    const text = reminders.planReminder({ turnsSinceLastReminder: 5, remindersSoFar: 1 }, CTX);
    assert.ok(text);
    assert.doesNotMatch(text, /怎么干/, "精简版不该带整套工作流");
  });

  test("🔴 每 5 次注入里第 1 次是完整版（第 1、6、11…）", () => {
    for (const n of [0, 5, 10]) {
      const text = reminders.planReminder({ turnsSinceLastReminder: 5, remindersSoFar: n }, CTX) ?? "";
      assert.match(text, /怎么干/, `第 ${n + 1} 次该是完整版`);
    }
    for (const n of [1, 2, 3, 4, 6]) {
      const text = reminders.planReminder({ turnsSinceLastReminder: 5, remindersSoFar: n }, CTX) ?? "";
      assert.doesNotMatch(text, /怎么干/, `第 ${n + 1} 次该是精简版`);
    }
  });

  test("🔴 提醒里的工具名走模板解析，不写死", () => {
    const text = reminders.planReminder({ turnsSinceLastReminder: 0, remindersSoFar: 0 }, CTX) ?? "";
    assert.match(text, /exit_plan_mode/, "解析成了当前的工具名");
    assert.ok(!text.includes("${{"), "不该有没渲染掉的模板标记");
  });

  test("第 74 项：批准后每 10 轮提醒一次对照计划", () => {
    assert.equal(reminders.verifyReminder(5, CTX), undefined);
    assert.ok(reminders.verifyReminder(10, CTX));
    assert.ok(reminders.verifyReminder(20, CTX));
    assert.equal(reminders.verifyReminder(0, CTX), undefined, "刚批准那一下不提醒");
  });
});

// ── 协调器：一次性提醒 ─────────────────────────────────────────────

describe("第 75 项 · 两个一次性提醒", () => {
  test("退出时发一次「你已经不在计划模式了」", () => {
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX);
    t.modelEnter(PermissionMode.Default);
    c.atTurnEnd(); // 进去之后的第一轮

    t.userDisable(false);
    const out = c.atTurnEnd();
    assert.ok(out.some((i) => i.text.includes("已经不在")));

    // 只发一次。
    const again = c.atTurnEnd();
    assert.ok(!again.some((i) => i.text.includes("已经不在")));
  });

  test("🔴 曾退出过又进来 → 发一次「重返」提醒", () => {
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX);

    c.onModelEnter(PermissionMode.Default);
    t.userDisable(false);
    c.atTurnEnd();

    c.onModelEnter(PermissionMode.Default);
    const out = c.atTurnEnd();
    assert.ok(out.some((i) => i.text.includes("又回到计划模式")), "该发重返提醒");
  });

  test("第一次进来不发重返提醒", () => {
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX);
    c.onModelEnter(PermissionMode.Default);
    const out = c.atTurnEnd();
    assert.ok(!out.some((i) => i.text.includes("又回到计划模式")));
  });
});

// ── 🔴 第 147 项：压缩之后模型还得知道自己在计划模式 ────────────────

describe("🔴 第 147 项 · 压缩产物里附激活提醒 + 计划快照", () => {
  function withPlan(text: string): string {
    const path = join(newDir(), "plan.md");
    writeFileSync(path, text, "utf8");
    return path;
  }

  test("🔴 压缩后发的是**完整版**提醒，并带上计划正文", () => {
    const planPath = withPlan("1. 先把 shell.ts 读明白\n2. 再动手改超时");
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX, planPath);
    c.onModelEnter(PermissionMode.Default);
    // 先把提醒发掉几轮，让计数走到"该发精简版"的位置。
    for (let i = 0; i < 11; i += 1) c.atTurnEnd();

    const out = c.afterCompaction();

    assert.equal(out.length, 1, "压缩后该补一条");
    const text = out[0]?.text ?? "";
    assert.match(text, /怎么干/, "🔴 压缩后必须回到完整版——精简版没有那套硬约束");
    assert.match(text, /先把 shell\.ts 读明白/, "🔴 计划正文要逐字附上，不能指望摘要模型写进去");
    assert.ok(!text.includes("${{"), "模板标记必须已经渲染掉");
  });

  test("🔴 不在计划模式时，压缩后什么也不补（别凭空造一个模式出来）", () => {
    const c = new PlanCoordinator(new PlanModeTracker(), CTX, withPlan("旧计划"));
    assert.deepEqual(c.afterCompaction(), []);
  });

  test("计划文件是空的就明说空的——不让模型以为压缩把它的计划弄丢了", () => {
    const planPath = withPlan("");
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX, planPath);
    c.onModelEnter(PermissionMode.Default);

    const text = c.afterCompaction()[0]?.text ?? "";
    assert.match(text, /计划文件还是空的/);
  });

  test("🔴 压缩后补过一条，紧接着的回合末不许再重复一条", () => {
    const t = new PlanModeTracker();
    const c = new PlanCoordinator(t, CTX, withPlan("计划正文"));
    c.onModelEnter(PermissionMode.Default);

    assert.equal(c.afterCompaction().length, 1);
    // 记账只有一处（takePlanReminder），所以这一轮该被间隔挡住。
    const next = c.atTurnEnd();
    assert.ok(
      !next.some((i) => i.text.includes("怎么干")),
      "🔴 压缩刚发过完整版，回合末又发一条等于白烧一遍 token",
    );
  });
});

// ── 第 71 项：规划阶段派子助手（阶段 12 接上）─────────────────────

describe("第 71 项 · 规划阶段派探索／规划子助手", () => {
  test("🔴 子助手可用时，完整版提醒里带上派子助手的指引", () => {
    const text = reminders.planReminder(
      { turnsSinceLastReminder: 0, remindersSoFar: 0 },
      CTX_WITH_SUBAGENT,
    );
    assert.ok(text);
    assert.match(text, /spawn_subagent/, "工具名要走模板解析，不写死");
    // 🔴 那条克制原则必须写进提示词——模型看不到代码注释。
    assert.match(text, /最多 3 个并行/);
    assert.match(text, /通常 1 个就够/);
    assert.match(text, /规划子助手/);
  });

  test("🔴 子助手不可用时，那段整个消失（不留半句悬着的话）", () => {
    const text = reminders.planReminder({ turnsSinceLastReminder: 0, remindersSoFar: 0 }, CTX);
    assert.ok(text);
    assert.doesNotMatch(text, /子助手/, "工具没注册却教模型去派，它只会撞墙");
    assert.doesNotMatch(text, /最多 3 个并行/);
    // 其余工作流照常。
    assert.match(text, /怎么干/);
    assert.match(text, /exit_plan_mode/);
  });
});

// ── P1-d：「带 N 条评论批准」曾经是假的 ────────────────────────────

describe("P1-d · 带评论批准，评论要真的到达模型", () => {
  test("🔴 approved 变体在结构上必须能携带反馈", () => {
    // 曾经 `PlanApproval` 的 approved 分支**结构上就没有携带反馈的字段**——
    // 面板收下了评论、界面回一句"已批准（带 3 条评论）"，评论被直接丢掉。
    // 这条锁住那个字段的存在：类型上没有它，下面这行编译不过。
    const approved: { kind: "approved"; feedback?: string } = {
      kind: "approved",
      feedback: "第 2 行那里注意一下",
    };
    assert.equal(approved.feedback, "第 2 行那里注意一下");
  });

  test("🔴 没评论时不许凭空造出一段反馈", () => {
    let answer: unknown;
    const picker = buildApprovalPicker(
      { text: "计划正文" },
      (a) => {
        answer = a;
      },
    );
    picker.onChoose("approve");
    assert.deepEqual(answer, { kind: "approved" }, "没评论就该是干净的 approved");
  });

  test("🔴 走完真实路径：写一条评论 → 批准 → 评论必须在 feedback 里", async () => {
    // 🔴 这条才是真正的回归测试。上面那两条只查了类型形状和"无评论"路径，
    // 撤掉修复它们照样通过——测了个寂寞。
    let answer: { kind: string; feedback?: string } | undefined;
    const root = buildApprovalPicker({ text: "第一步\n第二步" }, (a) => {
      answer = a as { kind: string; feedback?: string };
    });

    // ① 选「对某一行写评论」
    const toComment = await root.onChoose("comment");
    assert.equal(toComment.kind, "picker");
    const linePicker = (toComment as { kind: "picker"; picker: typeof root }).picker;

    // ② 选第 2 行
    const toInput = await linePicker.onChoose("1");
    assert.equal(toInput.kind, "input");
    const input = (toInput as { kind: "input"; input: { onSubmit(t: string): unknown } }).input;

    // ③ 打字提交，回到主面板
    const backToPanel = await input.onSubmit("这一步太粗了");
    assert.equal((backToPanel as { kind: string }).kind, "picker");
    const panel = (backToPanel as { kind: "picker"; picker: typeof root }).picker;

    // ④ 批准
    const out = await panel.onChoose("approve");

    assert.ok(answer, "该 resolve 了");
    assert.equal(answer.kind, "approved");
    assert.ok(
      answer.feedback !== undefined && answer.feedback.includes("这一步太粗了"),
      `🔴 评论被丢掉了——这正是 P1-d。实际 feedback：${JSON.stringify(answer.feedback)}`,
    );
    assert.match(answer.feedback ?? "", /第 2 行/, "要带上行号，模型才知道说的是哪儿");
    // 界面话术也要和实际行为一致。
    assert.match((out as { kind: "notice"; text: string }).text, /一并交给它了/);
  });
});

/**
 * 🔴 第 220 项 · 计划审批面板的每条出路都必须终结那个 `await`
 *
 * `commands.ts` 上 `onCancel` 的注释写着「「问用户」**和计划审批**因此变成永久挂死」——
 * 而那次修复**只落到了「问用户」**，`plan-approval.ts` 四处一个 `onCancel` 都没接
 * （2026-07-31 全量 review 查出来的）。
 *
 * 后果：交互模式下按 Esc → `requestApproval` 的 Promise 永不兑现 →
 * `setPanelOpen(true)` 卡死、回合再也结束不了；
 * `tide -p` 里则是**无超时挂死**，CI／cron 直接停住。
 * 而输入框上还印着「（Esc 取消）」——那句提示当时是假的。
 */
describe("🔴 第 220 项 · 计划审批面板按 Esc 不许挂死", () => {
  /** 走到某条子路径上，把那一层的面板／输入框拿出来。 */
  async function walk(root: ReturnType<typeof buildApprovalPicker>, path: string[]) {
    let node: unknown = { kind: "picker", picker: root };
    for (const step of path) {
      const picker = (node as { picker: ReturnType<typeof buildApprovalPicker> }).picker;
      node = await picker.onChoose(step);
    }
    return node;
  }

  test("🔴 主面板 Esc → 必须 resolve", () => {
    let answer: unknown;
    const root = buildApprovalPicker({ text: "第一步" }, (a) => {
      answer = a;
    });
    assert.ok(root.onCancel !== undefined, "🔴 主面板没有 onCancel＝按 Esc 永久挂死");
    root.onCancel?.();
    assert.deepEqual(answer, { kind: "dismissed" }, "关面板 ≠ 批准，也 ≠ 放弃");
  });

  test("🔴 「提意见」那个输入框 Esc → 必须 resolve（标签上写着「Esc 取消」）", async () => {
    let answer: unknown;
    const root = buildApprovalPicker({ text: "第一步" }, (a) => {
      answer = a;
    });
    const node = await root.onChoose("revise");
    const input = (node as { kind: "input"; input: { label: string; onCancel?(): unknown } }).input;
    assert.match(input.label, /Esc 取消/, "前提：标签上确实印着这句");
    assert.ok(input.onCancel !== undefined, "🔴 印了「Esc 取消」却取消不了＝这句提示是假的");
    input.onCancel?.();
    assert.deepEqual(answer, { kind: "dismissed" });
  });

  test("🔴 「选哪一行」面板 Esc → 必须 resolve", async () => {
    let answer: unknown;
    const root = buildApprovalPicker({ text: "第一步\n第二步" }, (a) => {
      answer = a;
    });
    const node = await walk(root, ["comment"]);
    const linePicker = (node as { picker: ReturnType<typeof buildApprovalPicker> }).picker;
    assert.ok(linePicker.onCancel !== undefined);
    linePicker.onCancel?.();
    assert.deepEqual(answer, { kind: "dismissed" });
  });

  test("🔴 「写行评论」输入框 Esc → 必须 resolve", async () => {
    let answer: unknown;
    const root = buildApprovalPicker({ text: "第一步\n第二步" }, (a) => {
      answer = a;
    });
    const node = await walk(root, ["comment", "1"]);
    const input = (node as { kind: "input"; input: { label: string; onCancel?(): unknown } }).input;
    assert.match(input.label, /Esc 取消/);
    assert.ok(input.onCancel !== undefined);
    input.onCancel?.();
    assert.deepEqual(answer, { kind: "dismissed" });
  });

  test("🔴 只终结一次：Esc 之后再选批准，不许 resolve 第二回", async () => {
    /**
     * 面板能在"选行→写评论→退回面板"之间来回跳，每一跳都挂着 `onCancel`。
     * 没有那个闩的话，中途 Esc 一次、后面再点一次批准就 resolve 两回——
     * 而 `commands.ts` 的契约写得很清楚：合起来只终结一次。
     */
    const answers: unknown[] = [];
    const root = buildApprovalPicker({ text: "第一步" }, (a) => {
      answers.push(a);
    });
    root.onCancel?.();
    root.onChoose("approve");
    assert.equal(answers.length, 1, "🔴 resolve 了两次");
    assert.deepEqual(answers[0], { kind: "dismissed" }, "第一次的结论说了算");
  });

  test("正常路径不受影响：批准还是批准（回归）", () => {
    let answer: unknown;
    const root = buildApprovalPicker({ text: "第一步" }, (a) => {
      answer = a;
    });
    root.onChoose("approve");
    assert.deepEqual(answer, { kind: "approved" });
  });
});

/**
 * 🔴 第 223 项 · 关面板时**已经写好的评论不许丢**
 *
 * 面板能在"选行→写评论→退回面板"之间来回跳，每一层都挂着同一个 `cancel`。
 * 第一版在「第 N 行的评论（Esc 取消）」输入框里按 Esc，
 * 会把整次审批终结掉、`comments` 连同已经写好的几条**一个字都不提**地消失。
 *
 * 🔴 而这批改动**刚刚才**把「带评论批准时评论被丢掉」当成真 bug 修掉——
 * 转头在 Esc 这条路上重演了同一个形状。口径照 `ask-user-panel.ts` 的 `cancel`：
 * `{ cancelled: true, answered: [...] }`，**已经给出的东西一律带走**。
 */
describe("🔴 第 223 项 · 关面板不许吞掉已写的评论", () => {
  test("🔴 写了两条评论再按 Esc → 两条都要带出去", async () => {
    let answer: { kind: string; feedback?: string } | undefined;
    const root = buildApprovalPicker({ text: "第一步\n第二步" }, (a) => {
      answer = a as { kind: string; feedback?: string };
    });

    // 写第 1 行的评论
    const linePicker1 = (await root.onChoose("comment")) as {
      picker: ReturnType<typeof buildApprovalPicker>;
    };
    const input1 = (await linePicker1.picker.onChoose("0")) as {
      input: { onSubmit(t: string): unknown };
    };
    const back = (await input1.input.onSubmit("第一步太粗了")) as {
      picker: ReturnType<typeof buildApprovalPicker>;
    };

    // 再写第 2 行的评论
    const linePicker2 = (await back.picker.onChoose("comment")) as {
      picker: ReturnType<typeof buildApprovalPicker>;
    };
    const input2 = (await linePicker2.picker.onChoose("1")) as {
      input: { onSubmit(t: string): unknown; onCancel?(): unknown };
    };
    await input2.input.onSubmit("第二步顺序不对");

    // 回到主面板，这时按 Esc
    root.onCancel?.();

    assert.equal((answer as { kind: string }).kind, "dismissed");
    const feedback = (answer as { feedback?: string }).feedback ?? "";
    assert.match(feedback, /第一步太粗了/, "🔴 第一条评论被吞了");
    assert.match(feedback, /第二步顺序不对/, "🔴 第二条评论被吞了");
  });

  test("一条评论都没写时，dismissed 不该凭空造出一段 feedback", () => {
    let answer: { kind: string; feedback?: string } | undefined;
    const root = buildApprovalPicker({ text: "第一步" }, (a) => {
      answer = a as { kind: string; feedback?: string };
    });
    root.onCancel?.();
    assert.deepEqual(answer, { kind: "dismissed" });
  });

  test("🔴 `onCancel` 的返回值没人要——它必须是 void，别把话写在返回值里", () => {
    /**
     * 契约是 `commands.ts` 的 `onCancel?(): void`，三个消费者
     * （`ui/app.ts` 两处、`headless.ts` 一处）**全都丢掉返回值**。
     * 第一版在这里 return 了一句精心写的提示，**那句话从来没到过用户眼前**，
     * 还引入了和 `ask-user-panel.ts` 不一样的第二种写法。
     */
    const root = buildApprovalPicker({ text: "第一步" }, () => {});
    assert.equal(root.onCancel?.(), undefined, "🔴 又把话写进返回值了，那里没人读");
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：`/plan` 漏了第四档状态 → 权限闸永久卡死。
 *
 * `makePlanCommand` 判"计划模式开着没"只列了 `Active | Pending`，
 * 而 `syncMode` 里那道闸写的是 `Active | ExitPending`——**两处口径相反**。
 * 于是 `ExitPending` 时敲 `/plan`，命令以为"没开"、去走 `userEnable`，
 * 把**当时已经是 `Plan` 的模式**记成了 `prePlanMode`，真退出时按它还原。
 *
 * 结果：状态机说 inactive、界面说「退出计划模式了。」，而权限闸停在 `Plan`——
 * **此后这个会话一个文件都改不了，而且没有任何提示。**
 */
describe("🔴 第三轮 review · /plan 在「待退出」这一档上不许说反话", () => {
  function harness() {
    let mode: Mode = PermissionMode.Default;
    let turnRunning = false;
    // 不传 `file` = 不落盘，这几条测的是状态转移和文案，不涉及持久化。
    const tracker = new PlanModeTracker({
      onModeChange: (m: Mode) => {
        mode = m;
      },
    });
    const cmd = makePlanCommand({
      tracker,
      turnRunning: () => turnRunning,
      currentMode: () => mode,
    });
    const say = (args: string) => {
      const out = cmd.run(args);
      assert.ok(!(out instanceof Promise), "/plan 是同步的");
      return out as { kind: string; text?: string };
    };
    return {
      tracker,
      say,
      mode: () => mode,
      setTurnRunning: (v: boolean) => {
        turnRunning = v;
      },
    };
  }

  /** 走到「模型正说话时敲了 /plan off」那一档。 */
  function intoExitPending(h: ReturnType<typeof harness>) {
    h.say("");
    h.tracker.onUserMessage();
    h.setTurnRunning(true);
    h.say("off");
    assert.equal(h.tracker.state, PlanState.ExitPending, "前置没走到位");
    assert.equal(h.mode(), PermissionMode.Plan, "待退出这一档权限闸还是合着的");
  }

  test("🔴 待退出时再敲 /plan，退出之后权限闸必须回到 default", () => {
    const h = harness();
    intoExitPending(h);

    h.say(""); // ← 就是这一下把 prePlanMode 记成了 Plan
    h.setTurnRunning(false);
    h.tracker.onTurnEnd();
    h.say("off");

    assert.equal(h.tracker.state, PlanState.Inactive);
    assert.equal(
      h.mode(),
      PermissionMode.Default,
      "🔴 权限闸卡在 plan = 界面说退出了、而这个会话此后一个文件都改不了",
    );
  });

  test("🔴 待退出时不许说「本来就不在计划模式」——闸还合着呢", () => {
    const h = harness();
    intoExitPending(h);
    const out = h.say("off");
    assert.doesNotMatch(out.text ?? "", /本来就不在/, "🔴 闸合着却说不在，正是坑 20 那种假答复");
    assert.equal(h.tracker.state, PlanState.ExitPending, "🔴 不许当场退出——第 68 项要等回合说完");
  });

  test("🔴 待退出时敲 /plan on，要说清「还在里面，但这一回合说完就退出」", () => {
    const h = harness();
    intoExitPending(h);
    const out = h.say("on");
    assert.match(out.text ?? "", /还在计划模式里/, "先说清现在的真实状态");
    assert.match(out.text ?? "", /退出/, "🔴 只说「已经在计划模式里了」是半句真话——它马上要退出去了");
  });

  test("🔴 `prePlanMode` 结构上不许记成 Plan（补调用点靠不住，两个入口都会错）", () => {
    let mode: Mode = PermissionMode.Default;
    const tracker = new PlanModeTracker({
      onModeChange: (m: Mode) => {
        mode = m;
      },
    });
    // 直接拿 Plan 当 currentMode 喂进去——模拟任何一个判错了的调用方。
    tracker.userEnable(false, PermissionMode.Plan);
    tracker.onUserMessage();
    assert.equal(mode, PermissionMode.Plan);
    tracker.userDisable(false);
    assert.equal(mode, PermissionMode.Default, "🔴 记成 Plan 就还原成 Plan —— 闸再也出不来");
  });
});

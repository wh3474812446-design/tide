/**
 * 进／退计划模式两个工具的行为测试 —— 第 69/70/72/146/147 项 + P1-d
 *
 * 🔴 **T-10：`plan-tools.ts` 此前"加载了但行为零测试"**——被 import 过、被注册过，
 * 但**从来没有任何测试真的执行过它**。
 *
 * 最要害的一条，源码注释自己标了 🔴：
 * **「切权限模式那根线不接，计划模式就是个空壳」**——
 * 那道「计划模式下只有计划文件能写」的闸是按**权限模式**判的（第 117 项），
 * 状态机自己变成 Active **并不会**让那道闸生效。
 * 所以这里每一条都盯着 `setMode` 有没有真被调到。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { makeEnterPlanTool, makeExitPlanTool } from "./plan-tools.ts";
import { PlanModeTracker } from "../plan/state.ts";
import { PlanCoordinator } from "../plan/coordinator.ts";
import { PermissionMode } from "../core/port.ts";

/** 渲染提醒用的最小上下文（和 `plan.test.ts` 那份同形）。 */
const CTX = {
  tools: {
    has: { exit_plan: true, subagent: false },
    by_kind: { exit_plan: "exit_plan_mode" },
  },
};
import type { PlanApproval } from "./plan-tools.ts";
import type { ToolContext } from "../core/tool-registry.ts";

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

interface Harness {
  enter: ReturnType<typeof makeEnterPlanTool>;
  exit: ReturnType<typeof makeExitPlanTool>;
  tracker: PlanModeTracker;
  /** 真协调器——第 74／75 项那两个计数挂在它身上，测试要从它身上取证。 */
  coordinator: PlanCoordinator;
  sessionDir: string;
  /** 权限模式被推的历史——计划模式的死活全看它。 */
  modes: PermissionMode[];
  asked: number;
}

function harness(answer: () => PlanApproval): Harness {
  const sessionDir = mkdtempSync(join(tmpdir(), "tide-plan-"));
  temps.push(sessionDir);
  mkdirSync(sessionDir, { recursive: true });

  const state = {
    modes: [] as PermissionMode[],
    asked: 0,
    mode: PermissionMode.Default as PermissionMode,
  };
  /**
   * 🔴 **推权限模式那根线 2026-08-01 挪了位置**：原来是 `PlanToolDeps.setMode`，
   * 由每个调用点自己记得调；现在挂在状态机的 `onModeChange` 上（`state.ts`），
   * 因为 `/plan` 那条路上**没人记得调**，实跑复现界面说了假话。
   * 这里照生产的样子接：状态机推 → 影子变量跟着变 → `currentMode()` 读它。
   */
  const tracker = new PlanModeTracker({
    onModeChange: (m) => {
      state.modes.push(m);
      state.mode = m;
    },
  });
  // 事件出口走**真的**协调器，不用桩——第 74/75 项那两个计数就挂在它身上。
  const coordinator = new PlanCoordinator(tracker, CTX as never);
  const deps = {
    tracker,
    sessionDir,
    requestApproval: async (): Promise<PlanApproval> => {
      state.asked += 1;
      return answer();
    },
    currentMode: (): PermissionMode => state.mode,
    events: () => coordinator,
  };

  return {
    enter: makeEnterPlanTool(deps),
    exit: makeExitPlanTool(deps),
    tracker,
    coordinator,
    sessionDir,
    get modes() {
      return state.modes;
    },
    get asked() {
      return state.asked;
    },
  };
}

function ctx(mode: PermissionMode = PermissionMode.Default): ToolContext {
  return {
    workspaceRoot: "C:\\w",
    permissionMode: mode,
    signal: new AbortController().signal,
    turn: 1,
  };
}

/** 往会话目录里放一份计划。路径要和工具算出来的一致。 */
function writePlan(h: Harness, text: string): void {
  writeFileSync(join(h.sessionDir, "plan.md"), text, "utf8");
}

describe("🔴 T-10 · 进计划模式", () => {
  test("🔴 必须真的把权限模式切成 Plan——不切的话这个模式就是个空壳", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());

    assert.deepEqual(h.modes, [PermissionMode.Plan], "🔴 `setMode` 没被调到 = 那道写文件的闸根本没生效");
    assert.equal(h.tracker.isActive, true, "状态机也要跟着变");
  });

  test("第 69 项：不需要批准，直接进（不该弹任何面板）", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());
    assert.equal(h.asked, 0);
  });

  test("回话要告诉模型「现在不能改代码」和计划写到哪", async () => {
    const h = harness(() => ({ kind: "approved" }));
    const out = await h.enter.execute({}, ctx());

    assert.match(out, /不能改代码/);
    assert.match(out, /plan\.md/, "要给出计划文件的位置，否则它不知道往哪写");
    assert.match(out, /退计划模式/, "要告诉它怎么交卷");
  });
});

describe("🔴 T-10 · 退计划模式", () => {
  test("🔴 第 147 项：不在计划模式时调用要直接拒绝并说明", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await assert.rejects(() => h.exit.execute({}, ctx()), /不在计划模式/);
    assert.equal(h.asked, 0, "都没进过计划模式，不该弹面板打扰用户");
  });

  test("🔴 计划内容从磁盘读，不从入参拿——防止对话里的和文件里的分叉", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "文件里真正写着的计划");

    // 入参给的是空对象——内容只能是从磁盘读来的。
    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));
    assert.match(out, /文件里真正写着的计划/);
  });

  test("🔴 第 147 项：空计划也要弹面板，不静默放行", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());
    // 不写计划文件 = 空计划
    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));

    assert.equal(h.asked, 1, "🔴 空计划静默放行的话，用户根本不知道它没写出东西来");
    assert.match(out, /计划是空的/);
  });

  test("🔴 第 72 项：用户要求修改时，计划模式保持激活（可以来回迭代）", async () => {
    const h = harness(() => ({ kind: "revise", feedback: "第二步写得太糊" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "初版计划");

    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));

    assert.match(out, /第二步写得太糊/, "用户的意见必须原样带给模型");
    assert.match(out, /仍然不能改代码/);
    assert.equal(h.tracker.isActive, true, "🔴 要改就说明还没定稿，不能提前放它出去写代码");
    assert.deepEqual(h.modes, [PermissionMode.Plan], "🔴 改的时候不该切回可写模式");
  });

  test("🔴 第 146 项：批准之后要把权限模式恢复回去", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "定稿计划");

    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));

    assert.equal(h.tracker.isActive, false, "批准之后就不在计划模式里了");
    assert.equal(h.modes.length, 2, "进的时候切一次、批准的时候切回来一次");
    assert.notEqual(h.modes[1], PermissionMode.Plan, "🔴 批准了还锁在计划模式的话，它没法动手");
    assert.match(out, /可以开始写代码/);
    assert.match(out, /定稿计划/, "批准后要把计划全文回给模型");
  });

  test("🔴 P1-d：带意见批准时，那些意见必须真的到达模型", async () => {
    // 界面已经跟用户说"一并交给它了"——这里不放进去，那句话就是假的。
    const h = harness(() => ({ kind: "approved", feedback: "记得顺手补个测试" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "定稿计划");

    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));
    assert.match(out, /记得顺手补个测试/);
    assert.match(out, /留了意见/);
  });

  test("用户放弃时，退出计划模式并把模式恢复回去", async () => {
    const h = harness(() => ({ kind: "abandoned" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "不要了");

    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));

    assert.equal(h.tracker.isActive, false);
    assert.equal(h.modes.length, 2);
    assert.notEqual(h.modes[1], PermissionMode.Plan);
    assert.match(out, /放弃/);
  });

  test("🔴 面板弹出期间要标记 panelOpen，弹完要复位（异常也要复位）", async () => {
    const h = harness(() => {
      throw new Error("面板炸了");
    });
    await h.enter.execute({}, ctx());
    writePlan(h, "计划");

    await assert.rejects(() => h.exit.execute({}, ctx(PermissionMode.Plan)));
    // 🔴 `finally` 里复位——不复位的话状态会永远停在"面板开着"，
    // 而第 30 项那条「面板开着时提示要画在面板里」会一直走错分支。
    assert.equal(h.tracker.snapshot.panelOpen, false, "抛异常也必须复位");
  });

  test("能力位：进计划只读可并发，退计划不可并发（它要弹面板等人）", () => {
    const h = harness(() => ({ kind: "approved" }));
    assert.deepEqual(h.enter.capabilities, { readOnly: true, concurrencySafe: true });
    assert.deepEqual(h.exit.capabilities, { readOnly: true, concurrencySafe: false });
  });
});

/**
 * 🔴 第 220 项 · 用户把审批面板关掉（Esc）
 *
 * 语义上它**既不是批准也不是放弃**：计划模式保持激活、权限模式一动不动、
 * 计划文件原样留着。模型该做的是问一句，而不是自作主张往下写代码——
 * 那正是计划模式要防的事。
 */
describe("🔴 第 220 项 · 关掉审批面板不算做过决定", () => {
  test("🔴 权限模式不许动——关个面板就把闸放开是最坏的失败方向", async () => {
    const h = harness(() => ({ kind: "dismissed" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "1. 改这里");
    assert.deepEqual(h.modes, [PermissionMode.Plan], "前提：进计划模式时切过一次");

    await h.exit.execute({}, ctx(PermissionMode.Plan));

    assert.deepEqual(
      h.modes,
      [PermissionMode.Plan],
      "🔴 关掉面板之后权限模式被改了＝那道写文件的闸被一个 Esc 放开了",
    );
    assert.equal(h.tracker.isActive, true, "🔴 计划模式必须还开着");
  });

  test("🔴 回给模型的话要让它去问，不许读起来像批准了", async () => {
    const h = harness(() => ({ kind: "dismissed" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "1. 改这里");

    const out = await h.exit.execute({}, ctx(PermissionMode.Plan));
    const text = typeof out === "string" ? out : JSON.stringify(out);

    assert.match(text, /没有做决定|没做决定/, "要明说没做决定");
    assert.match(text, /仍然不能改代码|不能改代码/, "要重申约束还在");
    assert.ok(
      !/可以开始写代码/.test(text),
      "🔴 读起来像批准了＝模型会直接开工，这正是计划模式要防的",
    );
  });

  test("计划文件原样留着，没被当成放弃清掉（回归）", async () => {
    const h = harness(() => ({ kind: "dismissed" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "1. 别弄丢我");
    await h.exit.execute({}, ctx(PermissionMode.Plan));
    assert.match(readFileSync(join(h.sessionDir, "plan.md"), "utf8"), /别弄丢我/);
  });
});

/**
 * 🔴 **第 74 项「批准之后每 10 轮对照计划验证」——从真入口打进去。**
 *
 * ## 为什么非要有这一组
 *
 * 2026-08-01 自审实测：把 `deps.events().onApproved()` **改回原来那个 bug**
 *（`deps.tracker.approve()`，绕过协调器），`plan-tools.test.ts` + `plan.test.ts`
 * **73 条一条都不挂**。也就是说这条修复当时**零测试覆盖**——
 * 正是第八节⑬那条「"改了"和"验过了"是两件事」，同一轮里又踩了一次。
 *
 * `verifyReminder` 自己的单测一直是绿的（函数没错），
 * `onApproved()` 自己也测得到——但**"批准这个动作会不会启动那个计数"**
 * 谁都没验过。这就是这个项目的头号形状：函数在、单测全绿、就是没接上。
 *
 * 所以判据必须是**走 `exit_plan_mode` 工具真批准一次**，然后看
 * 协调器在第 10 个回合末真的吐出那条提醒。
 */
describe("🔴 第 74 项 · 批准之后要开始数「对照计划验证」的轮次", () => {
  /** 跑 n 个回合末，把注入的东西全收起来。 */
  const runTurns = (h: Harness, n: number): string[] => {
    const out: string[] = [];
    for (let i = 0; i < n; i += 1) {
      for (const item of h.coordinator.atTurnEnd()) out.push(item.text);
    }
    return out;
  };

  test("🔴 批准之后第 10 个回合末，要提醒对照计划验证", async () => {
    const h = harness(() => ({ kind: "approved" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "1. 干活");
    await h.exit.execute({}, ctx(PermissionMode.Plan));
    assert.equal(h.tracker.isActive, false, "前提：批准之后要退出计划模式");

    // 第 1～9 个回合末：还不到点，不该提醒。
    const early = runTurns(h, 9);
    assert.ok(
      !early.some((t) => /对照|验证/u.test(t)),
      `🔴 提前提醒了（第 74 项定的是每 10 轮）：${JSON.stringify(early)}`,
    );

    // 第 10 个：必须响。
    const tenth = runTurns(h, 1);
    assert.ok(
      tenth.some((t) => /对照|验证/u.test(t)),
      "🔴 批准之后那个计数根本没启动——第 74 项全链路空转（实测过：把批准改回绕开协调器，一条测试都不挂）",
    );
  });

  test("🔴 没批准过就永远不该提醒（计数没启动 ≠ 从 0 开始数）", async () => {
    // 放弃计划：清场，但**不开**验证计数——没有计划要对照。
    const h = harness(() => ({ kind: "abandoned" }));
    await h.enter.execute({}, ctx());
    writePlan(h, "1. 算了");
    await h.exit.execute({}, ctx(PermissionMode.Plan));

    const injected = runTurns(h, 25);
    assert.ok(
      !injected.some((t) => /对照|验证/u.test(t)),
      `🔴 没批准过却在提醒"对照计划验证"——模型会去对照一份被放弃的计划：${JSON.stringify(injected)}`,
    );
  });
});

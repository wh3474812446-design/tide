/**
 * 验收流水线 —— 第 43 项 + 第 45.1 项 + 第 162 项
 *
 * ## 流水线的顺序（第 43 项原文）
 *
 *   待办催办 → 目标检查 → 并行派怀疑者读真实改动、多数否决 → 缺口每轮重新注入
 *   → 正则检测放弃话术
 *
 * 代码里的实际排布**按「先便宜后贵」重排过**，这不改变任何一环的语义：
 *
 *   ① 没设目标 → 直接放行（第 45.1 项那个开关，零成本）
 *   ② 放弃话术正则 → 命中就打回（纯本地正则，零成本）
 *   ③ 撞 10 次上限 → 放行，**但明说没验**（第 162 项，零成本）
 *   ④ 抓证据补丁 → 抓不到就放行，**但明说没验**（跑两条 git 命令）
 *   ⑤ 改动为空 → 打回，**不派怀疑者**（省钱：空改动没什么好核的）
 *   ⑥ 派怀疑者面板 → 多数否决（贵：默认 3 次主模型调用）
 *
 * 催办（①之前的那一环）不在这个文件里——它本来就在主循环的收工分支上，
 * 而且第 45.2 项定了「验收流水线激活时催办让位」，让位靠的是
 * `AgentLoop` 的 `verificationActive` 回调，接的就是这里的 `isActive()`。
 *
 * ## 🔴 三种「放行但没真验」都必须明说
 *
 * 撞上限、抓不到 git 证据、怀疑者全挂——这三种情况下我们放行，
 * 但**都会往对话里留一条明确说明**。理由是 Fail loud 那条规矩：
 * 不能 100% 确认成功就明说，严禁默默按成功处理。
 * 用户以为过了堂而实际一次都没验，是这条流水线最坏的失败方式。
 */

import { InjectionSource } from "../core/message.ts";
import { TurnState } from "../core/port.ts";
import type { UiPort } from "../core/port.ts";
import { log } from "../log/logger.ts";
import type { ModelProvider } from "../model/provider.ts";
import type { PromptEnvironment } from "../prompt/context.ts";
import { bailNudge, detectBail } from "./bail-detector.ts";
import { GoalTracker, MAX_VERIFICATIONS_PER_GOAL } from "./goal.ts";
import { writeEvidencePatch } from "./patch.ts";
import { runSkepticPanel } from "./skeptic.ts";

/** 流水线对这一次收工的裁决。 */
export type VerificationOutcome =
  /** 放行。`notice` 非空时表示「放行了，但有话要说」——调用方必须把它注入对话。 */
  | { kind: "pass"; notice?: string }
  /** 打回：把这段文字注入对话，让模型接着干。 */
  | { kind: "continue"; source: InjectionSource; text: string };

export interface VerificationDeps {
  goals: GoalTracker;
  /** 第 184 项：怀疑者用**主模型**。 */
  provider: ModelProvider;
  env: PromptEnvironment;
  workspaceRoot: string;
  sessionDir: string;
  ui: UiPort;
  /** 派几个怀疑者，不传取默认值 3。 */
  skepticCount?: number;
}

export class VerificationPipeline {
  private readonly deps: VerificationDeps;

  constructor(deps: VerificationDeps) {
    this.deps = deps;
  }

  /**
   * 第 45.2 项：验收流水线激活时催办让位。
   * `AgentLoop` 的 `verificationActive` 回调接的就是这个。
   */
  isActive(): boolean {
    return this.deps.goals.isActive();
  }

  /**
   * 模型想收工了，过一遍流水线。
   *
   * @param finalText 模型这一回合最后说的那段话，放弃话术检测要看它。
   */
  async check(input: { finalText: string; signal: AbortSignal }): Promise<VerificationOutcome> {
    const { goals } = this.deps;
    const goal = goals.current();

    // ① 第 45.1 项：没设目标就完全不启用。
    if (goal === undefined) return { kind: "pass" };

    // ② 放弃话术（第 43、162 项）。纯正则，零成本，所以排在派怀疑者前面。
    const bail = detectBail(input.finalText);
    if (bail !== undefined) {
      log.info("goal.bail_detected", { pattern: bail.name });
      return {
        kind: "continue",
        source: InjectionSource.AutoContinue,
        text: bailNudge(bail, goal.text),
      };
    }

    // ③ 第 162 项：10 次上限是花钱的闸。撞了就不再派怀疑者——但要明说。
    if (goals.exhausted()) {
      log.warn("goal.verification_exhausted", { verifications: goal.verifications });
      return {
        kind: "pass",
        notice:
          `⚠️ 这个目标已经过了 ${MAX_VERIFICATIONS_PER_GOAL} 次验收，到上限了，` +
          `**这一次收工没有经过怀疑者面板**。\n` +
          `目标：${goal.text}\n` +
          `要继续验收就用 /goal 重新设一次目标。`,
      };
    }

    // ④ 抓证据。抓不到（不在 git 仓库里、git 没装）不该让人收不了工，但必须明说。
    const patch = await writeEvidencePatch({
      workspaceRoot: this.deps.workspaceRoot,
      sessionDir: this.deps.sessionDir,
      signal: input.signal,
    });
    if (patch === undefined) {
      return {
        kind: "pass",
        notice:
          `⚠️ **这一次收工没有经过验收**：拿不到 git 改动作为证据` +
          `（可能没在 git 仓库里，或者 git 跑不起来）。\n` +
          `怀疑者面板要靠 git diff 才能核实，所以这次直接放行了。`,
      };
    }

    // ⑤ 一个改动都没有。派怀疑者是浪费钱——它们看着空补丁必然否决。
    //    直接打回，**但计入次数**：靠第 162 项那个上限兜住"目标本来就不需要改代码"
    //    （比如"调研一下 X"）那种情况，最多循环 10 轮就会放行并明说。
    if (patch.empty) {
      goals.recordVerification(["一个代码改动都没有：git diff 是空的，也没有新建文件。"]);
      log.info("goal.empty_diff_rejected", { verifications: goal.verifications + 1 });
      return {
        kind: "continue",
        source: InjectionSource.VerificationGap,
        text: [
          `验收没通过：**你没有做出任何代码改动**（git diff 是空的，也没有新建文件）。`,
          ``,
          `目标是：${goal.text}`,
          ``,
          `如果这个目标本来就不需要改代码，直接说清楚"这个目标不涉及代码改动，`,
          `结论是什么"，不要含糊收尾——那样我还会再拦你。`,
          `如果需要改代码，现在去改。`,
        ].join("\n"),
      };
    }

    // ⑥ 派怀疑者面板（第 43、162、184 项）。这是唯一花模型调用的一环。
    const count = this.deps.skepticCount;
    this.deps.ui.emit({
      kind: "turn_state",
      state: TurnState.Verifying,
      detail: `派 ${count ?? 3} 个怀疑者读改动核实目标…`,
    });

    const panel = await runSkepticPanel({
      deps: {
        provider: this.deps.provider,
        env: this.deps.env,
        workspaceRoot: this.deps.workspaceRoot,
        signal: input.signal,
      },
      goalText: goal.text,
      patchPath: patch.path,
      ...(count === undefined ? {} : { count }),
    });

    // 🔴 一个有效裁决都没有 ≠ 通过。不计入次数（没验成不该消耗额度），但必须明说。
    if (panel.inconclusive) {
      log.warn("goal.panel_inconclusive", { failures: panel.failures.length });
      return {
        kind: "pass",
        notice:
          `⚠️ **这一次收工没有经过验收**：派出去的 ${panel.failures.length} 个怀疑者一个都没跑成。\n` +
          `原因：${panel.failures.slice(0, 3).join("；")}\n` +
          `（这次不计入验收次数。）`,
      };
    }

    if (panel.passed) {
      goals.recordVerification([]);
      goals.clearGaps();
      const suffix =
        panel.failures.length > 0
          ? `（另有 ${panel.failures.length} 个怀疑者没跑成，没参与表决。）`
          : "";
      log.info("goal.verified", { votes: panel.votes, vetoes: panel.vetoes });
      return {
        kind: "pass",
        notice: `✅ 验收通过：${panel.votes} 个怀疑者读了你的改动，${panel.vetoes} 票否决。${suffix}`,
      };
    }

    // 第 43 项：找出的缺口**每轮重新注入**，直到补完。
    goals.recordVerification(panel.gaps);
    const remaining = this.deps.goals.remaining();
    log.info("goal.rejected", { votes: panel.votes, vetoes: panel.vetoes, gaps: panel.gaps.length });
    return {
      kind: "continue",
      source: InjectionSource.VerificationGap,
      text: [
        `验收没通过：${panel.votes} 个怀疑者读了你的真实改动，其中 ${panel.vetoes} 个投了否决。`,
        ``,
        `目标是：${goal.text}`,
        ``,
        `它们找出的缺口：`,
        ...panel.gaps.map((g, i) => `${i + 1}. ${g}`),
        ``,
        `逐条补完再收工。补不了的那条要明确说清卡在哪。`,
        `（这个目标还剩 ${remaining} 次验收机会。）`,
      ].join("\n"),
    };
  }
}

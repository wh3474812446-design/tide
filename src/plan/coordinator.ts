/**
 * 计划模式的协调器 —— 把状态机、提醒、回合计数拢在一处
 *
 * 主循环只认一个接口「回合结束时要塞什么」，不认计划模式的任何细节。
 * 这样第 3.1 项（注入放在回合末尾）那条规矩在主循环里只落一处，
 * 以后再加别的回合末注入也走同一个口子。
 */

import { InjectionSource } from "../core/message.ts";
import type { PermissionMode } from "../core/port.ts";
import type { PromptContextTree } from "../prompt/engine.ts";
import { readPlan } from "./plan-file.ts";
import { PlanModeTracker } from "./state.ts";
import {
  exitReminder,
  planReminder,
  reentryReminder,
  verifyReminder,
  REMINDER_EVERY_TURNS,
} from "./reminders.ts";

export interface TurnEndInjection {
  source: InjectionSource;
  text: string;
}

export class PlanCoordinator {
  private readonly tracker: PlanModeTracker;
  private readonly ctx: PromptContextTree;
  /** 距上次注入计划提醒过了几轮。 */
  private turnsSinceReminder = Number.POSITIVE_INFINITY;
  /** 第 74 项：计划批准之后过了几轮。undefined = 还没批准过。 */
  private turnsSinceApproval: number | undefined;
  /** 这次进入是不是"重返"（第 75 项那条一次性提醒）。 */
  private pendingReentry = false;
  /** 第 147 项：压缩后要附的计划快照从这儿读。不传就只发提醒、不发快照。 */
  private readonly planPath: string | undefined;

  constructor(tracker: PlanModeTracker, ctx: PromptContextTree, planPath?: string) {
    this.tracker = tracker;
    this.ctx = ctx;
    this.planPath = planPath;
  }

  get isActive(): boolean {
    return this.tracker.isActive;
  }

  /** 用户发消息时叫：待激活 → 激活。 */
  onUserMessage(): void {
    const wasActive = this.tracker.isActive;
    const everBefore = this.tracker.everActivated;
    this.tracker.onUserMessage();
    // 曾经退出过、现在又进来了 → 发一次"重返"提醒（第 75 项）。
    if (!wasActive && this.tracker.isActive && everBefore) this.pendingReentry = true;
  }

  /** 模型自己进计划模式。 */
  onModelEnter(mode: PermissionMode): void {
    const everBefore = this.tracker.everActivated;
    this.tracker.modelEnter(mode);
    if (everBefore) this.pendingReentry = true;
    // 刚进来，下一回合末就该发完整版提醒。
    this.turnsSinceReminder = Number.POSITIVE_INFINITY;
  }

  /**
   * 计划被批准：清场 + 开始数"对照计划验证"的轮次（第 74 项）。
   *
   * 🔴 **清场和计数必须绑在一起。** 2026-08-01 全量 review 查出：
   * 这个方法**全项目只有定义那一行**，连测试都没调过——
   * 批准走的是 `plan-tools.ts` 里的 `tracker.approve()`，绕开了协调器，
   * 于是 `turnsSinceApproval` 恒 `undefined`，第 74 项那条
   * 「批准后每 10 轮对照计划验证」**全链路空转**。
   * 而 `verifyReminder` 自己的单测全绿——因为函数本身没错，只是没人调它。
   *
   * 把 `tracker.approve()` 收进来是为了**让"批准了但没开始计数"写不出来**：
   * 只要还有人调 `approve`，计数就一定跟着走。
   */
  onApproved(): void {
    this.tracker.approve();
    this.turnsSinceApproval = 0;
  }

  /** 用户放弃计划：清场，但不开验证计数（没有计划要对照）。 */
  onAbandoned(): void {
    this.tracker.abandon();
  }

  /** 压缩之后提醒计数重置回完整版（第 75 项）。 */
  onCompacted(): void {
    this.tracker.onCompacted();
    this.turnsSinceReminder = Number.POSITIVE_INFINITY;
  }

  /**
   * 第 3.1 项：回合末尾要塞的东西。
   *
   * 顺序有讲究：**一次性提醒排在周期提醒前面**——
   * 「你已经不在计划模式了」这种话晚一步说就没意义了。
   */
  atTurnEnd(): TurnEndInjection[] {
    const out: TurnEndInjection[] = [];

    // 把待退出真正落实、把缓存的激活提醒放出来（第 68 项那道边角）。
    const { exited } = this.tracker.onTurnEnd();
    if (exited) this.turnsSinceReminder = Number.POSITIVE_INFINITY;

    // ── 一次性：退出提醒 ──
    if (this.tracker.takeExitReminder()) {
      out.push({ source: InjectionSource.PlanModeReminder, text: exitReminder(this.ctx) });
    }

    // ── 一次性：重返提醒 ──
    if (this.pendingReentry && this.tracker.isActive) {
      this.pendingReentry = false;
      out.push({ source: InjectionSource.PlanModeReminder, text: reentryReminder(this.ctx) });
    }

    // ── 周期：计划模式提醒（第 75 项）──
    if (this.tracker.isActive) {
      this.turnsSinceReminder =
        this.turnsSinceReminder === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : this.turnsSinceReminder + 1;
      const text = this.takePlanReminder();
      if (text !== undefined) {
        out.push({ source: InjectionSource.PlanModeReminder, text });
      }
    }

    // ── 周期：批准后的对照验证（第 74 项）──
    if (this.turnsSinceApproval !== undefined && !this.tracker.isActive) {
      this.turnsSinceApproval += 1;
      const text = verifyReminder(this.turnsSinceApproval, this.ctx);
      if (text !== undefined) {
        out.push({ source: InjectionSource.DriftReminder, text });
      }
    }

    return out;
  }

  /**
   * 🔴 第 147 项：**压缩刚做完**，往压缩产物里补一条激活提醒 + 计划快照。
   *
   * 为什么非补不可：压缩把整段对话换成一份摘要，
   * 而「你在计划模式」这件事**摘要模型不保证会写进去**——
   * 之前的提醒都是注入消息，压缩之后一条不剩。
   *
   * 🔴 **后果不是"体验差一点"**：第 50 项那道「计划模式不许改文件」是**权限硬拦**。
   * 模型不知道自己在计划模式，就会一路撞墙——它看到的只是工具一个接一个被拒，
   * 而且完全不知道为什么。
   *
   * 决策原文：「状态保留，并在压缩产物里附一条激活提醒 + 计划快照」。
   *
   * ⚠️ 状态本身**不需要抢救**：它在状态机里，还落了盘（第 143 项），
   * 压缩动的只是对话消息。丢的是**模型对这件事的知觉**。
   */
  afterCompaction(): TurnEndInjection[] {
    // 第 75 项原有语义：压缩后计数重置，下一条回到完整版。
    this.onCompacted();
    if (!this.tracker.isActive) return [];

    // 计数刚被重置成 0，`planReminder` 的「首次必发」分支必然命中 → 拿到的是完整版。
    const reminder = this.takePlanReminder();
    const snapshot = this.planSnapshot();
    // 🔴 万一将来判据改动导致这里拿不到提醒，宁可只发快照也不能什么都不发——
    // 上面那道硬拦全靠模型知道自己在计划模式。
    const parts = [reminder, snapshot].filter((p): p is string => p !== undefined);
    if (parts.length === 0) return [];
    return [{ source: InjectionSource.PlanModeReminder, text: parts.join("\n\n") }];
  }

  /**
   * 第 75 项：该发就发、发了就记账。
   * 🔴 **计数只在这一处动**——回合末和压缩后共用它。
   * 两处各写一遍就是两处各错一遍（第 129／111 项刚踩过这个）。
   */
  private takePlanReminder(): string | undefined {
    const text = planReminder(
      {
        turnsSinceLastReminder:
          this.turnsSinceReminder === Number.POSITIVE_INFINITY
            ? REMINDER_EVERY_TURNS
            : this.turnsSinceReminder,
        remindersSoFar: this.tracker.snapshot.reminderCount,
      },
      this.ctx,
    );
    if (text === undefined) return undefined;
    this.tracker.bumpReminderCount();
    this.turnsSinceReminder = 0;
    return text;
  }

  /** 第 147 项那半：计划写到哪儿了，逐字附上（计划本来就有 40 行硬上限，不用截）。 */
  private planSnapshot(): string | undefined {
    if (this.planPath === undefined) return undefined;
    const plan = readPlan(this.planPath);
    if (plan.text.trim() === "") {
      // Fail loud 的另一面：空就说空，别让模型以为压缩把它的计划弄丢了。
      return `【计划快照】计划文件还是空的（${this.planPath}），继续往里写。`;
    }
    return `【计划快照·压缩前写到这里】\n${plan.text}`;
  }
}

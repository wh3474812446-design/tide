/**
 * 计划模式状态机 —— 第 68 项 + 第 143 项
 *
 * ## 为什么是独立状态机而不是"权限模式之一"
 *
 * 把计划模式当成权限模式的一个取值最省事。
 * 第 68 项没走那条路，选了**独立四态状态机**，理由是时序：
 * 「模型正吐字时用户切模式」这类事在权限模式那套里很容易出怪事。
 *
 *   未激活 Inactive     —— 正常干活
 *   待激活 Pending      —— **用户拨了开关但还没发消息，模型此时完全不知道**
 *   激活   Active       —— 注入过指令了，只准改计划文件
 *   待退出 ExitPending  —— 模型正说话时用户拨关，等本回合说完再干净退出
 *
 * 中间那两个是**瞬态**：它们描述的是"一个动作正做到一半"。
 *
 * ## 🔴 第 143 项：瞬态重启时坍缩回未激活
 *
 * 状态要持久化（重启能接着来），但**两个瞬态不能硬恢复**。
 * 道理在「待退出」上最清楚：它的含义是「有个回合正说到一半」——
 * 重启之后那个回合已经不存在了，硬恢复成待退出会**卡死**，
 * 因为等的那个"回合结束"永远不会来。
 *
 * ## 🔴 第 68 项那道边角打磨
 *
 * 回合进行中途用户拨开计划模式：激活提醒**先缓存**，等安全时机（回合末尾）投递。
 * 如果投递之前用户又拨回去了：**整体回滚**，连"曾激活过"的标记都还原——
 * 不留一条假的重返记录，否则下次真进计划模式时会莫名其妙收到"欢迎回来"。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "../log/logger.ts";
import { PermissionMode } from "../core/port.ts";

export const PlanState = {
  Inactive: "inactive",
  Pending: "pending",
  Active: "active",
  ExitPending: "exit_pending",
} as const;
export type PlanState = (typeof PlanState)[keyof typeof PlanState];

/** 第 143 项：这两个是瞬态，重启时坍缩回未激活。 */
const TRANSIENT: readonly PlanState[] = [PlanState.Pending, PlanState.ExitPending];

/** 第 143 项要持久化的东西。 */
export interface PlanSnapshot {
  state: PlanState;
  /** 曾经激活过——决定再次进入时发不发"重返"提醒（第 75 项）。 */
  everActivated: boolean;
  /** 第 75 项：防跑偏提醒发过几次。 */
  reminderCount: number;
  /** 第 75 项：有一条"你已经不在计划模式了"的一次性提醒待发。 */
  pendingExitReminder: boolean;
  /** 第 143 项：审批面板是不是还挂着。 */
  panelOpen: boolean;
  /** 第 146 项：进计划模式之前是哪个权限模式，批准后要恢复回去。 */
  prePlanMode?: PermissionMode;
}

function emptySnapshot(): PlanSnapshot {
  return {
    state: PlanState.Inactive,
    everActivated: false,
    reminderCount: 0,
    pendingExitReminder: false,
    panelOpen: false,
  };
}

/**
 * 记「进计划模式之前是什么模式」时的归一化。
 * 🔴 `Plan` 一律记成"没记"——理由见 `syncMode` 上方那段。
 */
function rememberPreMode(currentMode: PermissionMode): PermissionMode | undefined {
  return currentMode === PermissionMode.Plan ? undefined : currentMode;
}

export class PlanModeTracker {
  private snap: PlanSnapshot = emptySnapshot();
  private readonly file: string | undefined;
  /**
   * 第 68 项那道边角：回合进行中拨开计划模式时，激活提醒先缓存在这里。
   * 里面记着"回滚时要还原成什么样"。
   */
  private deferred: { previous: PlanSnapshot } | undefined;
  private readonly onModeChange: ((mode: PermissionMode) => void) | undefined;

  constructor(
    options: {
      file?: string;
      /**
       * 🔴 **激活/退出计划模式时，权限模式必须跟着变**（第 50 项）。
       *
       * ## 为什么这根线挂在状态机上，而不是各个调用点自己记得推
       *
       * 第 50 项原文：「计划模式不许改文件**靠权限硬拦，不靠乞求模型自律**」。
       * 而权限层那道闸（`engine.ts` 第 117 项那段）判的是**权限模式**，
       * 它根本不认识这个状态机——状态机自己变成 Active 不会让那道闸生效一分一毫。
       *
       * 🔴 **2026-08-01 全量 review 实跑复现的后果**：`/plan` 走的
       * `makePlanCommand` 结构上就没有推模式这根线（只有模型侧的
       * `enter_plan_mode` 工具有），于是——
       *
       * ```
       * 敲之前： tracker=inactive  权限模式=default
       * /plan 回给用户：「计划模式开了。现在只能读和写计划文件，动不了代码。」
       * 敲之后： tracker=pending   权限模式=default      ← 没变
       * 问权限闸「能不能改 src/cli.ts」→ ask（不是 deny）
       * ```
       *
       * **那句话是假的**，而坑 20 写着「界面主动给假的肯定答复，比静默忽略更坏」。
       * 更怪的是子助手反而被锁住了（`runner.ts` 读的是 tracker 状态），主模型没有。
       *
       * ## 为什么不是"给 `/plan` 也补一行"
       *
       * 能改变激活状态的入口有 7 个（`userEnable`／`modelEnter`／`onUserMessage`／
       * `userDisable`／`onTurnEnd` 的待退出落实／`approve`／`abandon`），
       * **补调用点 = 留下 7 次忘记的机会**，而漏一次不报错、不崩，
       * 只是那道硬拦静默失效。第 230 项明确要的是
       * 「把按值捕获改成**惰性/可推送**」而不是「补齐那几处」，
       * 第 228 项要的是「把漏掉某一档变成**结构上不可能**」。
       *
       * 所以推送挂在 `patch()` 上——那是所有状态转移的**唯一漏斗**。
       * 新加一个转移方法也自动带上，忘不了。
       *
       * ⚠️ 不传就不推（测试里绝大多数用例不关心权限模式）。
       * 装配点漏传由 `start.test.ts` 那条结构性测试盯着。
       */
      onModeChange?: (mode: PermissionMode) => void;
    } = {},
  ) {
    this.file = options.file;
    this.onModeChange = options.onModeChange;
    if (this.file !== undefined) this.load();
  }

  get state(): PlanState {
    return this.snap.state;
  }

  get isActive(): boolean {
    return this.snap.state === PlanState.Active;
  }

  /**
   * 🔴 当前状态**要求**的权限模式——装配时拿它初始化。
   *
   * 之后的变化靠 `onModeChange` 推，但**开场那一次推不出来**：
   * 构造函数里 `load()` 直接改 `snap`、不走 `patch`（也不该走，那不是一次转移）。
   * 而 `Active` 不是瞬态，**重启后会被原样恢复**（第 143 项）——
   * 于是"接上一个正在计划模式里的会话"就会拿到 `default`，那道硬拦一样失效。
   * 这是同一个 bug 的重启版本。
   */
  get requiredMode(): PermissionMode | undefined {
    return this.isActive ? PermissionMode.Plan : undefined;
  }

  get everActivated(): boolean {
    return this.snap.everActivated;
  }

  get snapshot(): PlanSnapshot {
    return { ...this.snap };
  }

  // ── 进入 ──────────────────────────────────────────────────────────

  /**
   * 用户拨开开关。
   *
   * @param turnRunning 回合正在跑——那就走"先缓存、回合末尾再投递"那条路（第 68 项）。
   */
  userEnable(turnRunning: boolean, currentMode: PermissionMode): void {
    if (this.snap.state === PlanState.Active || this.snap.state === PlanState.Pending) return;

    if (turnRunning) {
      // 缓存一份"拨开之前的样子"，万一用户又拨回去要整体回滚。
      this.deferred = { previous: { ...this.snap } };
      this.patch({
        state: PlanState.Active,
        everActivated: true,
        prePlanMode: rememberPreMode(currentMode),
      });
      return;
    }

    // 空闲时拨开 → 待激活。**模型此时完全不知道**，要等用户真发了消息才注入指令。
    this.patch({ state: PlanState.Pending, prePlanMode: rememberPreMode(currentMode) });
  }

  /**
   * 模型自己调「进计划模式」工具。
   * 第 69 项：**不需要用户批准**——计划模式只读无风险，那道弹窗拦不住任何危险操作。
   */
  modelEnter(currentMode: PermissionMode): void {
    this.patch({
      state: PlanState.Active,
      everActivated: true,
      prePlanMode: this.snap.prePlanMode ?? rememberPreMode(currentMode),
    });
  }

  /** 用户发了消息：待激活 → 激活。 */
  onUserMessage(): void {
    if (this.snap.state === PlanState.Pending) {
      this.patch({ state: PlanState.Active, everActivated: true });
    }
  }

  // ── 退出 ──────────────────────────────────────────────────────────

  /**
   * 用户拨关开关。
   *
   * 🔴 第 68 项那道回滚：如果这次拨关发生在"拨开的提醒还没投递出去"之前，
   * **整体回滚**——连"曾激活过"的标记都还原，不留假的重返记录。
   */
  userDisable(turnRunning: boolean): void {
    if (this.deferred !== undefined) {
      const previous = this.deferred.previous;
      this.deferred = undefined;
      // 🔴 这条路**绕过 `patch`**（它是整体还原，不是一次转移），所以要自己补一次
      // 推送——否则回滚之后状态机退回未激活、而权限模式还卡在 `Plan`，
      // 表现成"计划模式明明拨回去了，却还是改不了代码"。
      const before = this.snap;
      this.snap = previous;
      this.persist();
      this.syncMode(before);
      log.info("plan.enable_rolled_back");
      return;
    }

    if (this.snap.state === PlanState.Inactive) return;

    /**
     * 模型正说着话，等它说完再干净退出（第 68 项）。
     *
     * 🔴 **`ExitPending` 也要走这条路**（2026-08-04 补）：已经在待退出途中、
     * 用户又敲了一次 `/plan off`，那就是"知道了，还是等回合末尾"——
     * 掉到下面 `deactivate()` 就成了**当场退出**，正是这一档要避免的事。
     * 打到同一个状态是幂等的（`syncMode` 里 `wasActive === nowActive` 直接返回）。
     *
     * ⚠️ 这条路 2026-08-04 之前**从命令那侧走不到**：`makePlanCommand` 当时
     * 漏判 `ExitPending`，`/plan off` 在这一档会被"本来就不在计划模式"挡回去。
     * 那个漏判修好之后它就通了，所以这里必须跟着补——否则修一个漏出一个。
     */
    if (
      turnRunning &&
      (this.snap.state === PlanState.Active || this.snap.state === PlanState.ExitPending)
    ) {
      this.patch({ state: PlanState.ExitPending });
      return;
    }
    this.deactivate();
  }

  /** 回合结束时叫这个：把待退出真正落实，把缓存的激活提醒放出去。 */
  onTurnEnd(): { deliverActivation: boolean; exited: boolean } {
    const deliverActivation = this.deferred !== undefined;
    this.deferred = undefined;

    if (this.snap.state === PlanState.ExitPending) {
      this.deactivate();
      return { deliverActivation, exited: true };
    }
    if (deliverActivation) this.persist();
    return { deliverActivation, exited: false };
  }

  /**
   * 计划被批准：清场。
   * 第 146 项：权限**恢复到进入计划模式之前的那个模式**——
   * 由 `syncMode` 统一推，调用方不用再自己接一次。
   *
   * ⚠️ 这里原来把 `prePlanMode` **返回**给调用方、让它自己去 `setMode`。
   * 2026-08-01 收成一个 owner：返回值没人用了就该消失，
   * 留着一个"谁都可以不理"的返回值，下一个人照样会漏接（本次查出的就是这个）。
   */
  approve(): void {
    this.deactivate();
  }

  /** 用户放弃计划：和批准一样清场，只是模型收到的话不同。 */
  abandon(): void {
    this.approve();
  }

  private deactivate(): void {
    this.patch({
      state: PlanState.Inactive,
      // 第 75 项：退出时要发一条一次性提醒告诉模型"你已经不在计划模式了"。
      pendingExitReminder: true,
      reminderCount: 0,
      panelOpen: false,
      prePlanMode: undefined,
    });
  }

  // ── 第 75 项的提醒计数 ────────────────────────────────────────────

  bumpReminderCount(): number {
    this.patch({ reminderCount: this.snap.reminderCount + 1 });
    return this.snap.reminderCount;
  }

  /** 取走那条待发的退出提醒（取一次就没了）。 */
  takeExitReminder(): boolean {
    if (!this.snap.pendingExitReminder) return false;
    this.patch({ pendingExitReminder: false });
    return true;
  }

  /** 压缩之后提醒计数要重置回完整版（第 75 项）。 */
  onCompacted(): void {
    this.patch({ reminderCount: 0 });
  }

  setPanelOpen(open: boolean): void {
    this.patch({ panelOpen: open });
  }

  // ── 持久化（第 143 项）────────────────────────────────────────────

  private patch(next: Partial<PlanSnapshot>): void {
    const before = this.snap;
    this.snap = { ...this.snap, ...next };
    if (next.prePlanMode === undefined && "prePlanMode" in next) {
      delete this.snap.prePlanMode;
    }
    this.persist();
    this.syncMode(before);
  }

  /**
   * 🔴 激活状态变了就推权限模式（第 50 项那道硬拦全靠它）。
   *
   * **进**：一律 `Plan`。
   * **出**：回到 `prePlanMode`——第 146 项定的「批准后恢复到进来之前那个模式」。
   *   要读 `before` 那一份，因为 `deactivate()` 正是把 `prePlanMode` 清掉的那次 patch，
   *   等它落完再读就永远是 `undefined`、于是一律退成 `Default`，
   *   把用户进计划模式之前的「接受编辑」悄悄降级成「每次确认」。
   *
   * 🔴 **判据是「闸该不该合着」，不是 `state === Active`**（2026-08-02 自审查出）。
   *
   * 两者在 `ExitPending` 上分叉：那一档的含义是
   * 「模型正说着话、用户拨了关，**等本回合说完再干净退出**」（第 68 项），
   * **本回合剩下的部分仍然受计划模式约束**。
   * 按 `Active` 判的话，拨关那一刻就把权限恢复了——实测：
   *
   * ```
   * 进计划模式      state=active        推送=[plan]
   * 回合中拨关      state=exit_pending  推送=[plan, acceptEdits]   ← 早了
   * 回合结束        state=inactive      推送=[plan, acceptEdits]
   * ```
   *
   * 后果是**失败方向朝外**：用户以为"说完这句就退"，而模型在这一回合剩下的
   * 工具调用里已经能改代码了。真正的退出由 `onTurnEnd()` 的 `deactivate()` 落实，
   * 那一次会走 `patch` → 这里照样推得出来，只是推在对的时刻。
   *
   * `Pending` 反过来：那一档模型**还不知道**自己在计划模式（第 68 项原文），
   * 闸也还没到该合的时候，所以它算"没合"。
   */
  /**
   * 🔴 **`prePlanMode` 永远不许记成 `Plan`**（2026-08-04 第三轮审出来的 P0）。
   *
   * ## 病灶
   *
   * `prePlanMode` 的语义是「退出计划模式之后回到哪个模式」。把 `Plan` 记进去
   * 等于说"退出之后回到计划模式"——**那是一句自相矛盾的话**，
   * 而它的表现是权限闸**再也出不来**。
   *
   * 实跑复现（走真正的 `/plan` 命令）：
   *
   * ```
   * /plan（空闲）→ 发消息          闸=plan
   * 模型正说话时 /plan off          闸=plan   state=exit_pending
   * 紧接着再敲 /plan               闸=plan   ← builtin 漏了 ExitPending 这一档，
   *                                            以为"没开"，于是把当时的 plan 记成了 prePlanMode
   * 回合结束 → /plan off           界面说「退出计划模式了。」
   *                                🔴 state=inactive 而闸=plan，此后一个文件都改不了
   * ```
   *
   * ## 为什么修在这里，而不是只修 `builtin.ts` 那个判据
   *
   * 那个判据当然也要修（已修）。但**能记 `prePlanMode` 的入口有两个**
   * （`userEnable` / `modelEnter`），而每个入口的 `currentMode` 都来自调用方——
   * 调用方判错一次就卡死一次，**不报错、不崩、没有任何提示**。
   *
   * 照第 228 项「把漏掉某一档变成**结构上不可能**」和上面 `patch()` 那段的先例：
   * 在**记进去的那一刻**就把这种值拦掉，比在每个调用点上小心更可靠。
   * 拦掉之后最坏也只是退回 `Default`（`syncMode` 里 `?? PermissionMode.Default`），
   * **失败方向是"权限变松一档"而不是"锁死"** —— 而锁死是不可恢复的那一种。
   */
  private syncMode(before: PlanSnapshot): void {
    /** 这个状态下，权限闸该不该是计划模式。 */
    const gateShut = (s: PlanState): boolean =>
      s === PlanState.Active || s === PlanState.ExitPending;
    const wasActive = gateShut(before.state);
    const nowActive = gateShut(this.snap.state);
    if (wasActive === nowActive) return;
    this.onModeChange?.(
      nowActive ? PermissionMode.Plan : (before.prePlanMode ?? PermissionMode.Default),
    );
  }

  private persist(): void {
    if (this.file === undefined) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.snap), "utf8");
    } catch (err) {
      // 状态存不下只影响重启后的恢复，不影响本次会话；但要留痕。
      log.warn("plan.persist_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private load(): void {
    if (this.file === undefined || !existsSync(this.file)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (typeof parsed !== "object" || parsed === null) return;
      const raw = parsed as Partial<PlanSnapshot>;
      const state = typeof raw.state === "string" ? (raw.state as PlanState) : PlanState.Inactive;

      this.snap = {
        // 🔴 第 143 项：两个瞬态**坍缩回未激活**。
        // 「待退出」尤其致命——它等的那个"回合结束"在重启后永远不会来。
        state: TRANSIENT.includes(state) ? PlanState.Inactive : state,
        everActivated: raw.everActivated === true,
        reminderCount: typeof raw.reminderCount === "number" ? raw.reminderCount : 0,
        pendingExitReminder: raw.pendingExitReminder === true,
        panelOpen: raw.panelOpen === true,
        ...(typeof raw.prePlanMode === "string" ? { prePlanMode: raw.prePlanMode } : {}),
      };
      if (TRANSIENT.includes(state)) {
        log.info("plan.transient_collapsed", { from: state });
      }
    } catch {
      // 认不出来就当没有——比带着一份坏状态跑安全。
      this.snap = emptySnapshot();
    }
  }
}

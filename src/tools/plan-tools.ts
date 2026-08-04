/**
 * 进／退计划模式的两个工具 —— 第 69 项 + 第 147 项 + 第 80 项
 *
 * ## 第 69 项：进计划模式**不需要用户批准**
 *
 * 计划模式只读无风险，那道弹窗实际上拦不住任何危险操作，纯粹是打扰。
 * （也有产品反过来要求批准，我们不跟。）
 *
 * ## 🔴 退出工具**无入参，计划从磁盘读**
 *
 * 道理很直白：**用户看到的就是磁盘上写的**，
 * 防止模型上下文里的计划和实际文件内容分叉。
 * 如果计划走工具入参传进来，模型完全可以"嘴上说的一套、文件里写的另一套"。
 *
 * ## 第 147 项：不在计划模式时调退出工具**直接拒绝并说明**
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { PLAN_CONTENT_RULES, planFilePath, readPlan } from "../plan/plan-file.ts";
import { PlanModeTracker } from "../plan/state.ts";
import type { ToolDefinition } from "./define.ts";

export interface PlanToolDeps {
  tracker: PlanModeTracker;
  /** 计划文件在哪（会话目录，第 70 项）。 */
  sessionDir: string;
  /** 弹审批面板。返回用户的决定。 */
  requestApproval(plan: { text: string }): Promise<PlanApproval>;
  /** 当前权限模式，进计划模式时要记下来（第 146 项：批准后恢复）。 */
  currentMode(): ToolContext["permissionMode"];
  /**
   * 🔴 计划模式的**事件出口**——进入、批准、放弃都从这里走。
   *
   * ## 为什么不直接调 `tracker`
   *
   * 状态机只管"现在是哪一态"，而**第 74／75 项那两个计数挂在协调器上**
   * （批准后每 10 轮对照验证、重返提醒、下一条发不发完整版）。
   * 2026-08-01 全量 review 查出：这里原来直接调 `tracker.modelEnter()`／
   * `tracker.approve()`，把协调器整个绕过去了，于是
   * `PlanCoordinator.onApproved` **全项目零调用点**（连测试都没有）、
   * `onModelEnter` 生产零调用——两条决策的提醒全链路空转，
   * 而它们各自的单测全绿，因为函数本身没错、只是没人调。
   *
   * ## 为什么是个函数（惰性）
   *
   * 协调器要等 `createRegistry` 把 `promptContext` 还回来之后才建得出来，
   * 而工具真正跑起来时它早就在了。取不到就让它当场炸（TDZ），
   * **别兜成"安静地什么都不做"**——那正是这次要修的病。
   */
  events(): PlanModeEvents;
}

/** 计划模式的事件出口。实现是 `PlanCoordinator`，这里只声明工具用得到的那几个。 */
export interface PlanModeEvents {
  /** 模型自己进计划模式（第 69 项：不需要用户批准）。 */
  onModelEnter(mode: ToolContext["permissionMode"]): void;
  /** 计划被批准：清场 + 开始数对照验证的轮次（第 74 项）。 */
  onApproved(): void;
  /** 用户放弃计划：清场。 */
  onAbandoned(): void;
}

export type PlanApproval =
  /**
   * 批准。
   *
   * 🔴 `feedback` 是第 72 项那条「**带 N 条评论批准**」的落点（P1-d）。
   * 曾经这个变体**结构上就没有携带反馈的字段**——面板收下了评论、
   * 界面还回一句"已批准（带 3 条评论）"，而那几条评论**被直接丢掉了**。
   * 界面说了话、内容没送到，比不支持这个功能更坏。
   */
  | { kind: "approved"; feedback?: string }
  /** 用户要求改：带着他的意见回给模型，**计划模式保持激活**可以来回迭代（第 72 项）。 */
  | { kind: "revise"; feedback: string }
  | { kind: "abandoned" }
  /**
   * 🔴 Esc 把面板关了——用户此刻不想决定。
   *
   * **这一档非有不可**：面板的每条出路都得终结那个 `await`。
   * 曾经 `plan-approval.ts` 四处**一个 `onCancel` 都没接**
   * （`ask-user-panel.ts` 接了，计划审批漏了），于是按 Esc 的后果是：
   * 交互模式下 `requestApproval` 的 Promise **永不兑现**，回合再也结束不了；
   * `tide -p` 里则是**无超时挂死**，CI／cron 直接停住。
   * 而输入框上还印着「（Esc 取消）」——那句提示当时是假的。
   *
   * 语义上它**不是放弃**：计划模式保持激活、计划文件原样留着，
   * 模型该做的是问一句而不是接着写代码。
   *
   * 🔴 `feedback` 装的是**关面板之前已经写好的行内评论**。
   * 没有它的话，用户在「第 N 行的评论」输入框里按一下 Esc，
   * 前面写的几条评论就**一个字都不提**地消失了——
   * 而这个文件下面刚把「带评论批准时评论被丢掉」当成真 bug 修过（P1-d）。
   * 同一个形状不许在另一条路上重演。
   */
  | { kind: "dismissed"; feedback?: string };

export function makeEnterPlanTool(deps: PlanToolDeps): ToolDefinition {
  return {
    kind: ToolKind.EnterPlan,
    name: "enter_plan_mode",
    displayName: "进计划模式",
    description: [
      "进入计划模式：先把要做的事想清楚、写成计划给用户过目，再动手。",
      "改动涉及多个文件、或者做法有好几种选择时用它。改个错别字就别用了。",
      "进去之后**不能改代码**，只能读、搜、写计划文件。",
    ].join("\n"),
    parameters: { type: "object", properties: {} },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(_args, ctx) {
      // 第 69 项：不需要批准，直接进。
      // 权限模式由状态机自己推（`state.ts` 的 `syncMode`）——
      // 这里原来跟着写一行 `setMode(Plan)`，而 `/plan` 那条路上没人写，
      // 于是同一件事有两个 owner、漏了一个（2026-08-01 全量 review）。
      deps.events().onModelEnter(ctx.permissionMode);
      return [
        "已进入计划模式。现在只能读、搜、写计划文件，不能改代码。",
        "",
        `计划写到：${planFilePath(deps.sessionDir)}`,
        "",
        PLAN_CONTENT_RULES,
        "",
        "写好了调「退计划模式」交卷，用户会看到审批面板。",
      ].join("\n");
    },
  };
}

export function makeExitPlanTool(deps: PlanToolDeps): ToolDefinition {
  return {
    kind: ToolKind.ExitPlan,
    name: "exit_plan_mode",
    displayName: "退计划模式",
    description: [
      "计划写好了，交给用户过目。**不用传计划内容**——它会直接从计划文件读，",
      "这样用户看到的就是文件里真正写着的东西。",
      "用户可以批准、可以逐行提意见让你改、也可以放弃。",
    ].join("\n"),
    parameters: { type: "object", properties: {} },
    capabilities: { readOnly: true, concurrencySafe: false },

    async execute(_args, _ctx) {
      // 🔴 第 147 项：不在计划模式时调用**直接拒绝并说明**。
      if (!deps.tracker.isActive) {
        throw new TideError(ErrorKind.InvalidArgument, "现在不在计划模式，没有计划可以交", {
          guidance: "要先调「进计划模式」，写好计划之后才用这个交卷。",
        });
      }

      const planPath = planFilePath(deps.sessionDir);
      // 🔴 从磁盘读，不从入参拿——防止上下文里的计划和文件里的分叉。
      const plan = readPlan(planPath);

      // 第 147 项：**空计划也弹面板**。比静默放行好，至少用户知道它没写出东西来。
      deps.tracker.setPanelOpen(true);
      let answer: PlanApproval;
      try {
        answer = await deps.requestApproval({ text: plan.text });
      } finally {
        deps.tracker.setPanelOpen(false);
      }

      if (answer.kind === "revise") {
        // 第 72 项：计划模式**保持激活**，可以来回迭代。
        return [
          "用户看了计划，要你改：",
          "",
          answer.feedback,
          "",
          "改完再调一次「退计划模式」。你还在计划模式里，仍然不能改代码。",
        ].join("\n");
      }

      if (answer.kind === "abandoned") {
        deps.events().onAbandoned();
        return "用户放弃了这个计划，也退出了计划模式。问问他接下来想怎么做。";
      }

      if (answer.kind === "dismissed") {
        /**
         * 🔴 关掉面板 ≠ 批准，也 ≠ 放弃。**什么都不改**：
         * 计划模式保持激活、权限模式不动、计划文件原样留着。
         *
         * 措辞要让模型**去问**而不是接着干：它手里没有任何决定，
         * 这时候自作主张开始写代码，正是计划模式要防的那件事。
         */
        return [
          "用户把审批面板关掉了，没有做决定（既没批准也没放弃）。",
          "",
          "你还在计划模式里，**仍然不能改代码**。计划文件原样留着。",
          "问一句他是想让你改计划、还是想直接批准，别自己往下做。",
          // 🔴 关面板之前写过的评论要交给模型——用户写都写了，不能当没发生。
          ...(answer.feedback === undefined || answer.feedback.trim() === ""
            ? []
            : ["", "⚠️ 他在关掉面板之前已经写了这些行内意见，问的时候把它们考虑进去：", answer.feedback.trim()]),
        ].join("\n");
      }

      /**
       * ── 批准（第 146 项）──
       *
       * 🔴 **兜底落在"批准"上这件事本身是危险的**，所以这里加一道穷尽检查。
       *
       * 上面是一串 `if`，走到这儿就当批准——而批准是**最宽松**的那个结局
       * （切回原权限模式、放模型去改代码）。以后谁往 `PlanApproval` 上加一个变体
       * 又忘了在上面加分支，它就会静默地被当成"用户批准了"。
       *
       * 这个赋值让**类型系统**去管这件事：漏一个分支就编译不过，
       * 而不是等到线上放错一次代码。
       * （2026-07-31 加 `dismissed` 那一档时补的——正是自己往这个联合里加变体，
       * 才看出兜底方向是反的。）
       */
      const exhaustive: { kind: "approved"; feedback?: string } = answer;
      void exhaustive;

      /**
       * 第 146 项：权限恢复成进计划模式之前那个。**现在由状态机自己推**
       * （`state.ts` 的 `syncMode`），所以这里不再自己 `setMode`，
       * 而是**前后各读一次**来如实汇报——报的是真发生的事，
       * 不是"我以为我设成了什么"。
       */
      const modeBefore = deps.currentMode();
      deps.events().onApproved();
      const modeAfter = deps.currentMode();
      /**
       * 批准之后重读一次，和面板打开时那份比对（第 146 项：改过的要标出来）。
       *
       * ⚠️ 这句注释原来写的是「用户可能**在面板里**改过」——**面板里没有编辑入口**
       * （只有 批准／提意见／写行评论／放弃），注释在描述一个不存在的功能
       * （2026-07-31 全量 review 查出）。真实的可达路径是：**面板阻塞等待期间
       * 用户切到编辑器改了 `plan.md`**。这条路是通的，所以这个比对不是死代码。
       */
      const finalPlan = readPlan(planPath, plan.text !== readPlan(planPath).text);

      return [
        "计划已批准，可以开始写代码了。如果适用，先把待办清单更新一下。",
        // 🔴 P1-d：带评论批准时，评论必须**真的到达模型**。
        // 界面已经跟用户说"一并交给它了"，这里不放进去那句话就是假的。
        ...(answer.feedback === undefined || answer.feedback.trim() === ""
          ? []
          : ["", "⚠️ 用户在批准的同时留了意见，照着做：", answer.feedback.trim()]),
        "",
        `计划保存在：${planPath}`,
        finalPlan.editedByUser ? "⚠️ **这份计划被用户编辑过**，下面是最终版：" : "计划全文：",
        "",
        finalPlan.text === "" ? "（计划是空的）" : finalPlan.text,
        "",
        modeAfter === modeBefore ? "" : `权限模式已恢复成：${modeAfter}`,
      ]
        .filter((line) => line !== "")
        .join("\n");
    },
  };
}

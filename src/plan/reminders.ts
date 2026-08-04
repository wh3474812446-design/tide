/**
 * 计划模式的提醒 —— 第 75 项 + 第 74 项 + 第 145 项
 *
 * ## 频率（第 75 项）
 *
 * **每 5 轮注入一次**（首次必发），每 5 次注入里**第 1 次发完整版**、其余精简版。
 * 也就是第 1、6、11…次注入是完整版。
 *
 * 频率这件事可以差 5 倍：另一种做法是每轮都注入，提示词开销明显更高。
 * 结构（完整版／精简版交替）则是普遍一致的。
 *
 * 另有两个**一次性**提醒：
 *   - **重返**：曾经退出过、现在又进来了，发一次
 *   - **退出**：刚离开计划模式，发一次告诉模型"你已经不在计划模式了"
 *
 * 计数遇到退出提醒就重置——下次再进来又从完整版开始。
 *
 * ## 批准之后还要管（第 74 项）
 *
 * **每 10 轮注入一次「对照计划验证」**。防的是它批完计划就把计划忘了。
 * 这一条没有现成的机制可以参照，是本项目自己加的。
 *
 * ## 🔴 提醒里的工具名全部走模板解析（第 172 项最后一条）
 *
 * 不许写死。写死了，工具一改名就会出现"提示里提到的工具不存在"——
 * 那正是第 51 项换模板引擎要根治的病。
 */

import { render, type PromptContextTree } from "../prompt/engine.ts";
import { PLAN_CONTENT_RULES } from "./plan-file.ts";

/** 第 75 项：每几轮注入一次。 */
export const REMINDER_EVERY_TURNS = 5;
/** 第 75 项：每几次注入里有一次是完整版。 */
export const FULL_EVERY_N_REMINDERS = 5;
/** 第 74 项：批准之后每几轮提醒一次对照计划验证。 */
export const VERIFY_EVERY_TURNS = 10;

/**
 * 完整版。
 *
 * 🔴 **第 71 项那套派子助手的指引就在这里**（阶段 12 接上）。
 *
 * 决策原文：探索子助手和多视角规划子助手**都派**，
 * 同时带上那条**克制原则**——「探索子助手最多 3 个并行，且**范围不确定
 * 或跨多个区域才多开，通常 1 个就够**」。
 *
 * 已知代价（决策原文也写了）：一次规划要烧不少模型调用。所以那条克制原则
 * 必须**写进提示词里**而不只是写在注释里——模型看不到注释。
 */
export const FULL_TEMPLATE = [
  "<计划模式>",
  "你现在在**计划模式**。这个模式下**不许改任何代码**——",
  "只能读、只能搜、只能写那一份计划文件。",
  "",
  "怎么干：",
  "1. 先把相关的代码读明白，别凭印象写计划",
  // 🔴 第 52 项：引用别的工具必须套守卫——子助手工具没注册时（测试、精简装配）
  // 这几行要整段消失，否则渲染时当场炸。
  "${%- if tools.has.subagent %}",
  `   范围大或者跨好几块的时候，用 \${{ tools.by_kind.subagent }} 派探索子助手去查——`,
  "   **最多 3 个并行，而且通常 1 个就够**。范围明确的活自己读更快，别为了并行而并行。",
  "   方案不止一种走法时，派几个规划子助手各写一版再自己挑",
  "   （每个交代清楚从哪个角度想：最简实现／最稳妥／改动面最小）。",
  "${%- endif %}",
  "2. 找一找有没有同类的功能已经做过，照着它的路子走",
  "3. 拿不准的地方问用户——**只问代码里查不到的**（需求、偏好、取舍）",
  "4. 把计划写进计划文件",
  // 🔴 第 52 项守卫：`exit_plan` 是条件注册的，没装时这一行要整条消失。
  "${%- if tools.has.exit_plan %}",
  `5. 写好了调 \${{ tools.by_kind.exit_plan }} 交卷`,
  "${%- else %}",
  "5. 写好了就告诉用户计划已就绪，等他过目",
  "${%- endif %}",
  "",
  PLAN_CONTENT_RULES,
  "",
  // 🔴 同上：`exit_plan` 没装时这句话会引用到不存在的种类，渲染当场炸。
  "${%- if tools.has.exit_plan %}",
  `🔴 **这一回合只能用两种方式结束**：问用户，或者调 \${{ tools.by_kind.exit_plan }}。`,
  "不要用一句话问「这个计划行吗」——那样用户看不到审批面板，也没法逐行给你意见。",
  "${%- else %}",
  "🔴 **这一回合只能以问用户结束**。",
  "${%- endif %}",
  "</计划模式>",
].join("\n");

/** 精简版。省 token，只提醒"你还在计划模式"。 */
export const BRIEF_TEMPLATE = [
  "<计划模式>",
  "${%- if tools.has.exit_plan %}",
  `还在计划模式：只读，不许改代码；写完计划调 \${{ tools.by_kind.exit_plan }} 交卷。`,
  "${%- else %}",
  "还在计划模式：只读，不许改代码。",
  "${%- endif %}",
  "</计划模式>",
].join("\n");

export const REENTRY_TEMPLATE = [
  "<计划模式>",
  "你又回到计划模式了。之前那份计划文件还在，**在它上面改**，别重写一份。",
  "</计划模式>",
].join("\n");

export const EXIT_TEMPLATE = [
  "<计划模式>",
  "你**已经不在**计划模式了，可以正常改代码。",
  "</计划模式>",
].join("\n");

export const VERIFY_TEMPLATE = [
  "<对照计划>",
  "停一下，把已经做完的和计划对一遍：漏了哪条？跑偏了没有？",
  "计划本身需要改就明说，别默默换个做法往下走。",
  "</对照计划>",
].join("\n");

export interface ReminderInput {
  /** 从上次注入到现在过了几轮。 */
  turnsSinceLastReminder: number;
  /** 已经注入过几次（第 75 项：决定发完整版还是精简版）。 */
  remindersSoFar: number;
}

/**
 * 该不该注入计划模式提醒、注入哪一版。
 *
 * 首次必发：`remindersSoFar === 0` 时不看轮数间隔。
 */
export function planReminder(input: ReminderInput, ctx: PromptContextTree): string | undefined {
  const first = input.remindersSoFar === 0;
  if (!first && input.turnsSinceLastReminder < REMINDER_EVERY_TURNS) return undefined;

  // 第 1、6、11… 次是完整版。
  const full = input.remindersSoFar % FULL_EVERY_N_REMINDERS === 0;
  return render(full ? FULL_TEMPLATE : BRIEF_TEMPLATE, ctx);
}

export function reentryReminder(ctx: PromptContextTree): string {
  return render(REENTRY_TEMPLATE, ctx);
}

export function exitReminder(ctx: PromptContextTree): string {
  return render(EXIT_TEMPLATE, ctx);
}

/** 第 74 项：批准之后每 10 轮一次的对照验证。 */
export function verifyReminder(turnsSinceApproval: number, ctx: PromptContextTree): string | undefined {
  if (turnsSinceApproval === 0 || turnsSinceApproval % VERIFY_EVERY_TURNS !== 0) return undefined;
  return render(VERIFY_TEMPLATE, ctx);
}

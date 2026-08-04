/**
 * 用量累加 —— 第 86 项（计费字段语义）+ 第 115 项（归不上账必须标脏）
 *
 * 这本账**两个消费者共用**：`-p` 那条程序化调用（`app/headless.ts`，一次调用一本账）
 * 和终端界面（`ui/app.ts`，**一个回合一本账**，第 80 项那行「本回合 …」靠它）。
 *
 * 🔴 从 `app/headless.ts` 提出来的，不是新写的。提出来的理由：第 80 项要在界面上
 * 打回合用量，而累加规则（整数 tick、标脏传染、按模型分账）一个字都不该有第二份实现——
 * 两份迟早会在"什么算不完整"上分叉，而那种分叉在界面上看不出来。
 */

import type { UsageReport } from "./port.ts";

/**
 * 成本的整数刻度：**1 元 = 10^10 tick**。
 *
 * 用整数刻度是为了**保证逐次求和能与服务端导出对账**——
 * 浮点数累加会有误差，一千次调用之后总额和账单差几分钱，谁都说不清是哪儿漏了。
 */
export const COST_TICKS_PER_YUAN = 10_000_000_000;

/** 累计用量。第 86 项那套字段语义的落点。 */
export class UsageLedger {
  /** 未命中缓存的输入 token。 */
  inputTokens = 0;
  /** 缓存读取的 token，单列。 */
  cacheReadTokens = 0;
  outputTokens = 0;
  /** 全量（服务端口径）。 */
  totalTokens = 0;
  /** 成本累加，**整数 tick**，不用浮点。 */
  costTicks = 0;
  /**
   * 🔴 有任何一次调用归不上账就置 true。
   * 一旦为真，**所有成本字段整体省略**——防把部分账单当全账。
   */
  incomplete = false;
  /** 标脏的原因。要能说清楚"为什么这笔账不准"，不然用户只看到一个布尔值。 */
  incompleteReasons: string[] = [];

  /** 显式标脏（第 115 项）。原因会进日志和输出。 */
  markIncomplete(reason: string): void {
    this.incomplete = true;
    if (!this.incompleteReasons.includes(reason)) this.incompleteReasons.push(reason);
  }
  /** 第 86 项：只数**主** agent 的模型轮次。 */
  modelCalls = 0;
  /** 按模型别名分账。 */
  readonly byModel = new Map<string, { modelCalls: number; inputTokens: number; outputTokens: number }>();

  add(usage: UsageReport): void {
    this.inputTokens += usage.inputTokens;
    this.cacheReadTokens += usage.cacheReadTokens;
    this.outputTokens += usage.outputTokens;
    this.totalTokens += usage.totalTokens;
    this.modelCalls += 1;

    const per = this.byModel.get(usage.modelAlias) ?? {
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    per.modelCalls += 1;
    per.inputTokens += usage.inputTokens;
    per.outputTokens += usage.outputTokens;
    this.byModel.set(usage.modelAlias, per);

    /**
     * 🔴 第 115 项那个标脏位在这里汇总成"整份账单不完整"。
     *
     * **走 `markIncomplete` 而不是直接置位**：这个字段上面那行注释写着
     * 「要能说清楚"为什么这笔账不准"，不然用户只看到一个布尔值」，
     * 而 2026-08-01 全量 review 查出——**最常见的那条路正是从这里走的**，
     * 它只置了布尔位、一个原因都没留。于是界面上只有一句「费用未计入」，
     * 用户无从知道是"某次调用自己报了不准"还是"这个模型没有定价"。
     * 两者的处置完全不同（前者等下次，后者要去配价格）。
     */
    if (usage.incomplete) {
      this.markIncomplete(`模型「${usage.modelAlias}」有一次调用报告用量不完整`);
      return;
    }
    if (usage.costCny === undefined) {
      this.markIncomplete(`模型「${usage.modelAlias}」这次调用没有回传费用`);
      return;
    }
    // 转成整数 tick 再累加。`Math.round` 而不是截断：截断会系统性少算。
    this.costTicks += Math.round(usage.costCny * COST_TICKS_PER_YUAN);
  }

  /** 成本字段。**不完整就返回 undefined，调用方整块省略。** */
  costFields(): { costTicks: number; costYuan: number } | undefined {
    if (this.incomplete) return undefined;
    return {
      costTicks: this.costTicks,
      // 给人看的那份从整数换算回来，保证两个字段永远一致。
      costYuan: this.costTicks / COST_TICKS_PER_YUAN,
    };
  }
}

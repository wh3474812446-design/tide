/**
 * 小模型判卷的**契约**：怎么要求它输出、怎么解析它的输出 —— 第 247 项
 *
 * ## 为什么单独一个文件
 *
 * 2026-08-04 第三轮 review 的「重复实现专项」查出：**同一套判卷契约有两份实现**——
 * `hooks/executors.ts` 的 `runPromptHook`（小模型看事件 JSON）和
 * `app/start.ts` 的 `spawnVerifier`（子助手能翻文件、跑命令）。
 * 两边各自写了一遍"输出 `PASS` 或 `FAIL: 说明`"的措辞，又各自写了一遍
 * `/^\s*FAIL\b/i` 的解析。
 *
 * 🔴 **危险在解析是 fail-open**（`passed = !failed`）：
 * 只要改一处的措辞——比如让模型改输出「不通过：」或一段 JSON——
 * **另一条执行器就静默变成永远放行**，而且它一路绿灯，没有任何地方会报错。
 * 「一道质量门永远放行」和「这道门不存在」是一回事，但看起来完全像在工作。
 *
 * 所以格式契约和解析器必须是**同一份**：改措辞就必然改到解析，逼你正视这是行为变更。
 *
 * ## ⚠️ fail-open 是有意的，不是疏忽
 *
 * 两处调用方原本就都写着「不确定就放行——拦错了比放过更烦人」。
 * 这里**保持**那个语义，只是把它写在一个地方、并明确说出来。
 * 要改成 fail-closed 得先拍一条新决策：那会让「小模型抽风」直接变成「活干不下去」。
 *
 * ## 谁在用
 *
 * · `hooks/executors.ts` → `runPromptHook`（小模型判卷钩子）
 * · `app/start.ts` → `spawnVerifier`（第 55 项第三种执行器，派子助手核实）
 */

/**
 * 🔴 **输出格式的契约，逐字**。两处调用方都把它拼进自己的提示词里。
 *
 * 各自的**角色描述不同**（一个只看事件 JSON，一个能翻文件跑命令），那部分留在各自那边；
 * 共用的只有「输出成什么样」这一段——因为只有这一段和下面的解析器绑死。
 */
export const JUDGE_OUTPUT_CONTRACT = [
  "只输出一行：",
  "  通过 → `PASS`",
  "  不通过 → `FAIL: <一句话说明哪里不对>`",
  "",
  "不确定就 PASS——拦错了比放过更烦人。",
].join("\n");

/** 判卷结论。 */
export interface JudgeVerdict {
  /** 放不放行。🔴 认不出来的输出一律算**放行**，见文件头。 */
  passed: boolean;
  /** 去掉 `PASS` / `FAIL:` 前缀之后的说明，直接给人看。 */
  report: string;
}

/**
 * 解析判卷输出。
 *
 * 🔴 **判据只有一条**：整段话是不是以 `FAIL` 开头（前面允许空白，大小写不敏感）。
 * 其余一切——`PASS`、空串、模型话多、模型答非所问——**都算放行**。
 *
 * ⚠️ 别把这条判据"顺手改宽"（比如改成全文搜 `FAIL`）：
 * 模型在说明里提一句「避免 FAIL 的办法是…」就会被当成拦截。
 * 要动它，连着 `JUDGE_OUTPUT_CONTRACT` 一起动，并补测试。
 */
export function parseJudgeVerdict(reply: string): JudgeVerdict {
  const failed = /^\s*FAIL\b/i.test(reply);
  return { passed: !failed, report: reply.replace(/^\s*(PASS|FAIL):?\s*/i, "") };
}

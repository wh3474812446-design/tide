/**
 * 工具输出太大时落盘换预览 —— 第 24 项
 *
 * 第 24 项：单块超阈值就写文件，对话里留**预览和路径**，要全量模型自己再读；
 * **并且整条消息有合计预算**，超了从最大的块开始逐个落盘。
 *
 * 🔴 「整条消息算预算」这一条**还清了第 5 项欠的债**（第 24 项原文）——
 * 并行执行会让多份结果同时回来，按整条消息算预算正是为此设计的；
 * 只按单块做统一截断的话没有这一层保护。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";

/** 单块超过这个字符数就落盘。 */
export const SPILL_SINGLE_CHARS = 30_000;
/** 一整条消息（同一批工具的所有结果）的合计预算。 */
export const SPILL_TOTAL_CHARS = 60_000;
/** 落盘后在对话里留多长的预览。 */
export const PREVIEW_CHARS = 2_000;

export interface SpillOutcome {
  text: string;
  spilledTo?: string;
}

/**
 * 落盘目录的分桶键 —— **传进来的是回合号**（`String(ctx.turn)`），不是会话 ID。
 *
 * 三处调用点（`shell-tools.ts` / `search-tools.ts` / `agent-loop.ts`）都这么传。
 * 后果是**不同会话的第 3 回合共用 `<数据根>/spill/3/`**——文件名带随机串所以不撞车，
 * 只是目录是混的。《施工顺序.md》「顺带发现、没有自己动的三件事」已记在案：
 * 不影响正确性，要改得三处一起改。
 *
 * 🔴 这个参数以前叫 `sessionId`，**名字在说谎**——照着名字读代码的人会以为
 * 目录是按会话分的。改叫 `turnKey`，行为一个字节没变。
 */
export type SpillTurnKey = string;

/**
 * 算出这一块**将要**落到哪个文件——纯计算，不碰磁盘。
 *
 * 和真正写盘拆开，是为了让调用方能**先拿路径算出预览有多长、再决定要不要落**。
 * （整批预算那条路要用：落一块已经是预览的内容一个字符都省不出来，
 * 合起来算完发现不划算就该直接跳过，而不是白写一个文件再后悔。）
 */
function plannedSpillPath(turnKey: string, label: string): string {
  const dir = join(paths.dataRoot, "spill", turnKey);
  const safeLabel = label.replace(/[^\p{L}\p{N}._-]+/gu, "-").slice(0, 40);
  return join(dir, `${safeLabel}-${randomUUID().slice(0, 8)}.txt`);
}

async function writeSpill(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
  log.info("tool.output_spilled", { file, chars: content.length });
}

async function spillToDisk(turnKey: string, label: string, content: string): Promise<string> {
  const file = plannedSpillPath(turnKey, label);
  await writeSpill(file, content);
  return file;
}

function preview(content: string, file: string): string {
  const head = content.slice(0, PREVIEW_CHARS);
  return (
    `${head}\n\n` +
    `……输出太长（共 ${content.length} 字符），只显示了开头。\n` +
    `全文已写到：${file}\n` +
    `要看全部就用读文件工具读它。`
  );
}

/** 单块落盘：一个工具结果自己就超标。 */
export async function spillIfTooLarge(
  turnKey: SpillTurnKey,
  label: string,
  content: string,
): Promise<SpillOutcome> {
  if (content.length <= SPILL_SINGLE_CHARS) return { text: content };
  const file = await spillToDisk(turnKey, label, content);
  return { text: preview(content, file), spilledTo: file };
}

/** 一个待过合计预算的块。 */
export interface SpillBatchItem {
  label: string;
  text: string;
  /**
   * 这一块**已经单独落过盘了**（`text` 现在装的是预览，不是原文）。
   *
   * 🔴 这种块**不再落第二遍**——那只会得到一份「预览的预览」，
   * 既腾不出多少空间，又让模型看到两层"全文已写到…"的套娃。
   * **但它的预览长度照样计进合计**：那才是真正进对话的字节数。
   */
  alreadySpilled?: boolean;
}

/**
 * 整批落盘：同一批并行工具的结果加起来超标。
 * 🔴 第 24 项：**从最大的块开始逐个落盘**，直到总量落回预算内——
 * 先落最大的那块，能用最少的落盘次数腾出最多空间。
 */
export async function spillBatchIfTooLarge(
  turnKey: SpillTurnKey,
  items: readonly SpillBatchItem[],
): Promise<Array<{ label: string; text: string; spilledTo?: string }>> {
  const out = items.map((item) => ({ ...item }) as { label: string; text: string; spilledTo?: string });
  let total = out.reduce((sum, item) => sum + item.text.length, 0);
  if (total <= SPILL_TOTAL_CHARS) return out;

  // 按大小降序处理。
  const order = out
    .map((item, index) => ({ index, size: item.text.length }))
    .sort((a, b) => b.size - a.size);

  for (const { index } of order) {
    if (total <= SPILL_TOTAL_CHARS) break;
    const item = out[index];
    if (!item || item.text.length <= PREVIEW_CHARS) continue;
    if (items[index]?.alreadySpilled === true) continue;

    /**
     * 🔴 **落盘之前先算一下：这一落到底省不省得出空间。**
     *
     * 判据是**算术**，不是猜：预览的长度 ≈ 2000 字 + 一段固定说明 + 文件路径。
     * 一块**已经是预览**的内容再落一遍，新预览几乎和原文一样长——
     * **一个字符都省不出来，却白写一个文件、还让模型看到两层套娃的"全文已写到…"**。
     *
     * **这个洞是实测复现出来的**（2026-07-30 全审）：
     * `shell-tools` / `search-tools` 调完 `spillIfTooLarge` **只 return 了 `.text`、
     * 把 `spilledTo` 丢掉了**，所以消息上没有 `spilloverPath`，
     * 上面那道 `alreadySpilled` 守卫在这条路上**永远收不到 true**。
     * 30 条各 4 万字符的并行结果（各自单块落盘后剩 2131 字）**30 条全被二次落盘**。
     *
     * 🔴 用「省不省得出空间」当判据，比用「是不是已经落过盘」更硬：
     * 它**不依赖上游记得传字段**，也不靠嗅探正文长什么样。
     */
    const file = plannedSpillPath(turnKey, item.label);
    const shrunk = preview(item.text, file);
    /**
     * 🔴 判据是「**至少砍掉一半**」，不是「省下哪怕一个字符」。
     *
     * 第一版写成 `shrunk.length >= item.text.length` 就跳过——**不够**，
     * 重跑复现脚本时当场露馅：2131 字的预览再落一遍**确实省了 16 个字符**，
     * 于是照落不误，30 条一条没拦住。
     * 省 16 个字符却白写一个文件、还让模型看到两层套娃的"全文已写到…"，
     * 这笔账怎么算都是亏的。
     */
    if (shrunk.length * 2 > item.text.length) {
      // 砍不掉一半 → **连文件都不写**，直接跳过。
      log.info("tool.spill_skipped_no_gain", {
        label: item.label,
        chars: item.text.length,
        wouldBe: shrunk.length,
      });
      continue;
    }
    await writeSpill(file, item.text);
    total -= item.text.length - shrunk.length;
    item.text = shrunk;
    item.spilledTo = file;
  }

  // 🔴 Fail loud（第 201 项）：全落完了还是超预算，说明这一批里
  // **不可落盘的部分**（已落过盘的预览、或每块都小于预览长度的碎块）自己就撑爆了。
  // 不许装作已经压回去了——压不下去就说出来，让调用方和日志都看得见。
  if (total > SPILL_TOTAL_CHARS) {
    log.warn("tool.batch_over_budget_after_spill", {
      total,
      budget: SPILL_TOTAL_CHARS,
      blocks: out.length,
    });
  }

  return out;
}

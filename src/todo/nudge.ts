/**
 * 待办催办 —— 第 45.2 项 + 第 148 项
 *
 * ## 判据（第 148 项：收工前的一道待办闸）
 *
 * 两个条件同时成立才催：
 *   ① 还有待办没做完（待办中／进行中）
 *   ② 模型**这一回合没调任何工具就想收工**
 *
 * ②那条是要害。只看①的话，模型正常干活的每一回合都会被催——
 * 它当然还有待办没做完，它正在做。真正值得催的是「一个工具都没调、
 * 话说完就想走」，那才像是把没干完的事扔下了。
 *
 * ## 上限（第 45.2 项）
 *
 * 默认开，**每次用户输入最多触发 2 次**。
 * 默认开这条和通行做法不同——通行做法默认关，但那是面向大量用户的保守选择；
 * 催办很便宜（不调模型，只是塞一句提醒），自用场景默认开划算。
 * 上限则一定要有，防死循环式反复催。
 *
 * ## 🔴 善后（第 148 项，Fail loud 在待办上的落地）
 *
 * 催办的文案里必须写清：**真有外部阻塞（缺凭证／权限被拒／断网）就明说，
 * 并在同一回合把受影响的待办标成已取消附原因**。
 * 被卡住不说、把待办一直挂着，是最难排查的一种失败。
 *
 * ## 让位（第 148 项）
 *
 * 第 45.1 项那条验收流水线激活时，催办**让位**——
 * 两套机制同时朝模型喊话会互相打架。
 */

import { TodoStatus } from "../core/port.ts";
import type { TodoItem } from "./store.ts";

/** 第 45.2 项：每次用户输入最多催这么多次。 */
export const MAX_NUDGES_PER_INPUT = 2;

export interface NudgeInput {
  unfinished: readonly TodoItem[];
  /** 这一回合模型调过工具没有。 */
  usedToolsThisTurn: boolean;
  /** 这次用户输入已经催过几次。 */
  nudgesSoFar: number;
  /** 第 148 项：验收流水线激活时催办让位。 */
  verificationActive: boolean;
}

/** 该催就返回催办文案，不该催返回 undefined。 */
export function buildNudge(input: NudgeInput): string | undefined {
  if (input.verificationActive) return undefined; // 让位
  if (input.nudgesSoFar >= MAX_NUDGES_PER_INPUT) return undefined;
  if (input.usedToolsThisTurn) return undefined;
  if (input.unfinished.length === 0) return undefined;

  const pending = input.unfinished.filter((t) => t.status === TodoStatus.Pending);
  const inProgress = input.unfinished.filter((t) => t.status === TodoStatus.InProgress);

  const lines = ["待办还没做完，但你这一回合一个工具都没调就要收工了。"];

  if (inProgress.length > 0) {
    lines.push("", "**进行中**：");
    for (const t of inProgress) lines.push(`- ${t.title}`);
  }
  if (pending.length > 0) {
    lines.push("", "**还没开始**：");
    for (const t of pending) lines.push(`- ${t.title}`);
  }

  lines.push(
    "",
    "**现在就推进下一条。**",
    "",
    "🔴 如果是真的被外部卡住了（缺凭证、权限被拒、断网、要等别人），",
    "那就**明说卡在哪**，并且**在这一回合就把受影响的待办标成已取消、写上原因**。",
    "把它挂在那儿不吭声，比直接说做不了糟糕得多。",
  );

  return lines.join("\n");
}

/** 一次用户输入内的催办计数。用户一发话就清零。 */
export class NudgeCounter {
  private count = 0;

  reset(): void {
    this.count = 0;
  }

  get used(): number {
    return this.count;
  }

  record(): void {
    this.count += 1;
  }
}

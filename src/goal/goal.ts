/**
 * 目标（goal）—— 第 183 项 + 第 45.1 项 + 第 162 项
 *
 * ## 这是什么
 *
 * 「目标」是**用户明确设定的、这一轮要达成什么**。敲 `/goal <一句话>` 设定，
 * 从此这个会话进入「过堂模式」：模型每次想收工，都要先过怀疑者面板（第 43 项）。
 *
 * ## 为什么要有这么个开关（第 45.1 项）
 *
 * 派怀疑者过堂每次都要花好几次模型调用。改个错别字也过堂，既烦又白花钱。
 * 所以重量级验收挂在「用户明确设了目标」这个开关上——没设目标就完全不启用。
 *
 * ## 与计划模式的关系：没关系（第 183 项）
 *
 * 拍板结论是**两者各管各的**。计划和目标本来就是两套东西。
 * 「批准计划算不算设了目标」那条路被明确否掉了，理由记在《决策顺序.md》第 183 项。
 *
 * ## 🔴 第 162 项：10 次上限是花钱的闸
 *
 * 每个目标最多跑 10 次验收。撞线之后**不再派怀疑者、直接放行，但必须明说**——
 * 「这次收工没经过验收，因为这个目标已经验了 10 次」。
 * 装作验过了是最坏的做法：用户会以为过了堂。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";

/** 第 162 项：每个目标最多跑几次验收。 */
export const MAX_VERIFICATIONS_PER_GOAL = 10;

export interface GoalSnapshot {
  /** 用户设的原话。怀疑者拿它当验收标准，所以**逐字保存**，不做任何加工。 */
  text: string;
  /** 第 162 项：这个目标已经跑过几次验收。 */
  verifications: number;
  /** 设定时刻，ISO 字符串。只用于展示。 */
  setAt: string;
  /**
   * 上一轮怀疑者找出的缺口（第 43 项：找出的缺口**每轮重新注入**直到补完）。
   * 空数组表示上一轮全票通过、或者还没验过。
   */
  gaps: string[];
}

export function goalFilePath(sessionDir: string): string {
  return join(sessionDir, "goal.json");
}

/**
 * 目标的存放与读取。
 *
 * 存会话目录，一个会话一份——照第 70 项计划文件的做法。理由一样：
 * 目标是「这一轮要干什么」，跨会话继承会让人莫名其妙地还在过堂。
 */
export class GoalTracker {
  private snap: GoalSnapshot | undefined;
  private readonly file: string | undefined;

  constructor(sessionDir?: string) {
    this.file = sessionDir === undefined ? undefined : goalFilePath(sessionDir);
    this.load();
  }

  private load(): void {
    if (this.file === undefined || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<GoalSnapshot>;
      if (typeof raw.text !== "string" || raw.text.trim() === "") return;
      this.snap = {
        text: raw.text,
        verifications: typeof raw.verifications === "number" ? raw.verifications : 0,
        setAt: typeof raw.setAt === "string" ? raw.setAt : new Date().toISOString(),
        gaps: Array.isArray(raw.gaps) ? raw.gaps.filter((g) => typeof g === "string") : [],
      };
    } catch (err) {
      // 存坏了不该让整个会话起不来，但**必须留痕**——静默当成"没设过目标"，
      // 用户会以为过堂模式还开着，实际早就没了。
      log.warn("goal.load_failed", {
        file: this.file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private persist(): void {
    if (this.file === undefined) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (this.snap === undefined) {
        writeFileSync(this.file, JSON.stringify({ text: "" }), "utf8");
        return;
      }
      writeFileSync(this.file, JSON.stringify(this.snap, null, 2), "utf8");
    } catch (err) {
      // Fail loud：存不下去就当场报错。目标存不住意味着重启后过堂模式会悄悄消失。
      throw new TideError(ErrorKind.ExecutionFailed, `目标存不下去：${this.file}`, {
        cause: err instanceof Error ? err : undefined,
        guidance: "检查会话目录是不是只读或者磁盘满了。",
      });
    }
  }

  /** 第 45.1 项那个开关：设了目标才启用验收流水线。 */
  isActive(): boolean {
    return this.snap !== undefined;
  }

  current(): GoalSnapshot | undefined {
    return this.snap === undefined ? undefined : { ...this.snap, gaps: [...this.snap.gaps] };
  }

  set(text: string): GoalSnapshot {
    const trimmed = text.trim();
    if (trimmed === "") {
      throw new TideError(ErrorKind.InvalidArgument, "目标不能是空的", {
        guidance: "写一句话说明这次要达成什么，比如 /goal 把登录页的报错提示改成中文。",
      });
    }
    this.snap = {
      text: trimmed,
      verifications: 0,
      setAt: new Date().toISOString(),
      gaps: [],
    };
    this.persist();
    log.info("goal.set", { length: trimmed.length });
    return { ...this.snap, gaps: [] };
  }

  clear(): void {
    this.snap = undefined;
    this.persist();
    log.info("goal.cleared", {});
  }

  /** 第 162 项：还剩几次验收额度。 */
  remaining(): number {
    if (this.snap === undefined) return 0;
    return Math.max(0, MAX_VERIFICATIONS_PER_GOAL - this.snap.verifications);
  }

  /** 第 162 项：撞上限了没有。撞了就不再派怀疑者，但要明说。 */
  exhausted(): boolean {
    return this.snap !== undefined && this.snap.verifications >= MAX_VERIFICATIONS_PER_GOAL;
  }

  /**
   * 记一次验收。
   *
   * 🔴 只在**怀疑者真的跑起来并给出裁决**时调用。怀疑者全挂那种情况不算数——
   * 那不是"验了一次"，是"没验成"，计入次数等于拿失败去消耗用户的额度。
   */
  recordVerification(gaps: readonly string[]): void {
    if (this.snap === undefined) return;
    this.snap.verifications += 1;
    this.snap.gaps = [...gaps];
    this.persist();
  }

  /** 缺口补完了（全票通过），清掉待注入的缺口。 */
  clearGaps(): void {
    if (this.snap === undefined || this.snap.gaps.length === 0) return;
    this.snap.gaps = [];
    this.persist();
  }
}

/**
 * 睡眠／唤醒的零成本兜底 —— 第 176 项
 *
 * ## 第 176 项**不做**什么
 *
 * 决策原文写得很清楚：**不做睡眠／唤醒感知机制**。理由是可参考的先例都极弱——
 * 能查到的线索只有一行描述、一个文件名，具体实现方式无从考证，
 * Windows 上的睡眠支持更是没有可靠先例。想做等于从零自己设计，超出这一项的范围。
 *
 * ## 做的是那条零成本兜底
 *
 * **长任务恢复时对比时间戳，发现中间隔了异常久（机器睡过）就把状态标成
 * 「可能已中断」显式报出来，不假装正常。**
 *
 * 对齐的是 Fail loud：休眠期间后台任务的行为是未定义的，出问题重跑就行，
 * 但**不能让它默默按成功处理**。与第 163.1 项（数据目录只读不许静默失败）同源。
 *
 * ## 怎么判"机器睡过"
 *
 * 靠**两个时钟的分歧**：
 *   · 挂钟时间（`Date.now()`）在睡眠期间照常前进；
 *   · 单调时钟（`performance.now()`）在多数系统上睡眠期间**不前进或前进得少**。
 *
 * 两者差出一大截，就说明中间有一段"世界在走、我们没在跑"的时间。
 *
 * ⚠️ **这个判据不保证准**，而且各平台行为不一致。所以它只用来**加一句提醒**，
 * 绝不用来做任何自动决策（不重跑、不撤销、不改状态）。
 * 判错的代价因此只是多说一句话——这正是"零成本兜底"里"零成本"的意思。
 */

/** 隔多久算"异常久"。取 2 分钟：正常的回合、工具调用都远远短于它。 */
export const SLEEP_GAP_THRESHOLD_MS = 2 * 60 * 1000;

/**
 * 两个时钟分歧多少算睡过。
 *
 * 留一点余量：单调时钟和挂钟本来就会有毫秒级漂移，
 * 卡太紧会把正常的长任务误报成"睡过"。
 */
export const CLOCK_DRIFT_TOLERANCE_MS = 30 * 1000;

export interface TimePoint {
  /** 挂钟。睡眠期间照常走。 */
  wall: number;
  /** 单调时钟。睡眠期间多数系统不走或走得少。 */
  monotonic: number;
}

export function now(clock?: { wall(): number; monotonic(): number }): TimePoint {
  return {
    wall: clock?.wall() ?? Date.now(),
    monotonic: clock?.monotonic() ?? performance.now(),
  };
}

export interface GapVerdict {
  /** 中间隔了多久（挂钟）。 */
  elapsedMs: number;
  /** 两个时钟分歧多少。 */
  driftMs: number;
  /** 判定：可能睡过。 */
  suspectedSleep: boolean;
  /**
   * 给人和模型看的一句话。`suspectedSleep` 为假时是 undefined。
   *
   * 🔴 措辞必须是「**可能**已中断」而不是「已中断」——
   * 判据本身不保证准，把猜测说成结论比不说更糟。
   */
  notice?: string;
}

/**
 * 一个长任务从 `started` 到现在，中间是不是隔了异常久。
 *
 * @param label 任务的名字，写进提醒里。
 */
export function checkGap(
  started: TimePoint,
  current: TimePoint,
  label: string,
): GapVerdict {
  const elapsedMs = Math.max(0, current.wall - started.wall);
  const monotonicMs = Math.max(0, current.monotonic - started.monotonic);
  // 挂钟走了很多、单调钟没跟上 → 中间那段时间我们没在跑。
  const driftMs = Math.max(0, elapsedMs - monotonicMs);

  const suspectedSleep =
    elapsedMs >= SLEEP_GAP_THRESHOLD_MS && driftMs >= CLOCK_DRIFT_TOLERANCE_MS;

  if (!suspectedSleep) return { elapsedMs, driftMs, suspectedSleep: false };

  const minutes = Math.round(elapsedMs / 60000);
  return {
    elapsedMs,
    driftMs,
    suspectedSleep: true,
    notice: [
      `⚠️ **「${label}」可能已中断。**`,
      "",
      `从它开始到现在过了约 ${minutes} 分钟，但程序自己只跑了约 ${Math.round(monotonicMs / 60000)} 分钟——`,
      "中间有一大段时间机器大概是睡过去了。",
      "",
      "🔴 **休眠期间后台任务的行为是未定义的**，所以：",
      `· 不要假设「${label}」正常跑完了；`,
      "· 它的结果如果重要，**重跑一次**再下结论；",
      "· 这条只是提醒，Tide 没有替你做任何撤销或重试。",
    ].join("\n"),
  };
}

/**
 * 后台任务：monitor 与定时任务 —— 第 87 项（+ 第 165 项②）
 *
 * ## 两者的分工，一句话
 *
 *   **定时任务管周期性检查，monitor 管实时事件流。**
 *
 * - monitor：跑一个长驻脚本（`tail -f`、`npm run build --watch` 这类），
 *   **标准输出每一行变成一条通知**；产出太多自动停；能唤醒模型开新回合。
 * - 定时任务：按间隔周期性地拿一句话唤醒模型（"每 5 分钟查一下 CI"）。
 *
 * ## 🔴 一条纪律要写进工具描述：**永远不要裸灌日志**
 *
 * 第 87 项原文点名的。`monitor("tail -f app.log")` 会把每一行日志都变成一条通知，
 * 一个正常的服务日志一秒几十行——上下文窗口几分钟就烧光，而且全是噪音。
 * 正确姿势是**在脚本里就过滤好**：`tail -f app.log | grep -i error`。
 *
 * ## 我自主定的两件事（没有现成数值可依）
 *
 * 1. **自动停的阈值**：500 行**或** 256KB，先到哪个算哪个。
 *    可依据的只有"产出太多会被自动停掉"这条定性描述，没给数。
 *    取这个量级的理由：500 行按每行 40 字算约 2 万 token，
 *    已经是一个 128K 窗口的 15%——再多就该由用户重新想清楚过滤条件，而不是我们硬扛。
 * 2. **不做 `persistent` 字段**。有的实现会给一个 `persistent: true` 表示"全会话存活"，
 *    但 Tide 是一个进程一个会话，**每个 monitor 本来就活到会话结束**——
 *    加这个字段就是加一个永远为真的开关。项目里有明确的反面教材
 *    （技能的 `model`/`effort`/`shell` 字段"解析了但不生效"），不再添一个。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { killProcessTree, shellSpawnPlan } from "../tools/shell.ts";
import { AWAIT_BUDGET_MS } from "../subagent/spawn-tool.ts";
import { checkGap, now as timeNow, type TimePoint } from "./sleep-guard.ts";

/** 第 87 项：定时任务上限 50 个。沿用成熟实现的数值。 */
export const MAX_SCHEDULED_TASKS = 50;
/** 第 87 项：定时任务 7 天过期。同上。 */
export const SCHEDULED_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 定时任务最短间隔。比这更密的"周期性检查"是在刷屏，不是在检查。 */
export const MIN_SCHEDULE_INTERVAL_MS = 30_000;

/** monitor 自动停的两条线（我自主定的，见文件头）。 */
export const MONITOR_MAX_LINES = 500;
export const MONITOR_MAX_BYTES = 256 * 1024;

/** 🔴 第 163 项：一次批量等待最多盯 20 个。决策原文写死的数。 */
export const MAX_WAIT_TARGETS = 20;

/**
 * 批量等待的预算，毫秒。
 *
 * 🔴 **直接复用子助手那份占坑预算，不另写一个 600_000**——
 * 它们防的是同一件事（别让一次等待把主回合永久钉死），
 * 写两份的下场是改了一个另一个静默漂移，而两边都没人会发现。
 *
 * 超时**不杀任何东西**（和第 163 项"非破坏性转后台"同一个取向），
 * 只是回来告诉模型"这几个还没好"，任务照常在后台跑、干完照常发通知。
 */
export const WAIT_BUDGET_MS = AWAIT_BUDGET_MS;

/** 已经结束的任务留多少条结果给「等」用。上限抄第 163 项文件快照那条（100 条滚动淘汰）。 */
export const MAX_REMEMBERED_OUTCOMES = 100;

/** 单条结果留多长。全量正文模型已经从通知里看过了，这里只是给等待方一份回执。 */
const OUTCOME_TEXT_CHARS = 4_000;

/** 一个后台任务的终局。 */
export interface TaskOutcome {
  taskId: string;
  /** 结束时那条通知的正文——和 `onNotice` 收到的是同一份，不另造一套措辞。 */
  text: string;
}

export interface WaitResult {
  /** 这次等到的。 */
  done: TaskOutcome[];
  /** 还没好的。`wait_any` 只等一个就回来，所以正常情况下这里也会有东西。 */
  stillRunning: string[];
  /** 🔴 是不是预算烧完才回来的。**必须往上报**，不然"没等到"会被当成"都干完了"。 */
  timedOut: boolean;
}

/** 攒给模型看的一条后台动静。 */
export interface BackgroundNotice {
  /** 哪个任务发出来的。 */
  taskId: string;
  /** 给人和模型看的一句话。 */
  text: string;
}

export interface MonitorHandle {
  id: string;
  command: string;
  /** 第 176 项：起跑时的两个时钟，收尾时用来判中间有没有睡过。 */
  startedAt?: TimePoint;
  /** 已经吐了多少行。 */
  lines: number;
  /** 被自动停了没有，以及为什么。 */
  stoppedReason?: string;
  running: boolean;
}

export interface ScheduledTask {
  id: string;
  /** 到点之后拿这句话唤醒模型。 */
  prompt: string;
  intervalMs: number;
  /** 建的时间。7 天过期按它算。 */
  createdAt: number;
  /** 跑过几次。 */
  fired: number;
  /** 一次性任务跑完就撤。 */
  once: boolean;
}

export interface BackgroundDeps {
  workspaceRoot: string;
  /**
   * 有新动静时叫一声。
   *
   * 🔴 **实现方必须做到"模型正在跑就攒着、空闲就唤醒开新回合"**——
   * 不能在回合中间硬插消息（第 37 项的插话有三档优先级，后台动静不该抢那条路）。
   */
  onNotice(notice: BackgroundNotice): void;
  /** 现在时间。测试里换掉，免得真等好几秒。 */
  now?: () => number;
  /**
   * 定时任务的最短间隔。**测试里压小用**，生产别动。
   *
   * 留这个注入口的理由：不留的话"到点会不会响""过期会不会自撤"
   * 这两条只能靠等 30 秒来验，实际结果是没人写这两个测试——
   * 而它们恰恰是这块最容易悄悄坏掉的地方。
   */
  minIntervalMs?: number;
}

/** 第 87 项：这个任务过期了吗（建了超过 7 天）。提成纯函数好单测。 */
export function isScheduleExpired(createdAt: number, now: number): boolean {
  return now - createdAt > SCHEDULED_TASK_TTL_MS;
}

/**
 * 后台任务的总台。
 *
 * 一个会话一个实例。装配点持有它，工具通过它增删查。
 */
export class BackgroundTasks {
  private readonly deps: BackgroundDeps;
  private readonly monitors = new Map<string, { handle: MonitorHandle; child: ChildProcess }>();
  private readonly scheduled = new Map<string, { task: ScheduledTask; timer: NodeJS.Timeout }>();
  /** 已经结束的任务的终局。滚动淘汰，上限 `MAX_REMEMBERED_OUTCOMES`。 */
  private readonly outcomes = new Map<string, TaskOutcome>();
  /** 正在等某个任务的人。任务一结束就全部叫醒。 */
  private readonly waiters = new Map<string, Array<(outcome: TaskOutcome) => void>>();
  /**
   * 🔴 **在飞的整树杀**（第 111 项）。
   *
   * `stopMonitor` 有意**不 await** 那个杀（要立刻返回，见它自己的注释），
   * 但"没人 await"和"没人等得到"是两件事——**总得有人能等到它落地**：
   * 不然进程退出时杀还在半路上，子进程就活下来了。
   *
   * 2026-08-03 实测：`background.test.ts` 跑完会漏下 monitor 的孙进程，
   * 而它们继承着测试运行器的 stdout 管道 → **整套测试跑完不退**，
   * 表现是"卡死"而不是"失败"，真正的信息全被淹在超时里。
   */
  private readonly pendingKills = new Set<Promise<void>>();
  private nextId = 1;

  constructor(deps: BackgroundDeps) {
    this.deps = deps;
  }

  /**
   * 🔴 **任务真正结束时的唯一出口**：记账 → 叫醒在等的人 → 照常发通知。
   *
   * 所有终局路径都必须走这里。漏一条，那条路上结束的任务就**永远等不到**——
   * 而表现是 `wait_all` 一直挂到预算烧完才回来，看起来像"任务很慢"，
   * 不像"我们忘了通知"。这类假象最难查，所以出口只留一个。
   */
  private settle(notice: BackgroundNotice, options?: { notify: boolean }): void {
    const text =
      notice.text.length > OUTCOME_TEXT_CHARS
        ? `${notice.text.slice(0, OUTCOME_TEXT_CHARS)}\n……（回执截断，完整输出见上面那条通知）`
        : notice.text;
    const outcome: TaskOutcome = { taskId: notice.taskId, text };

    this.outcomes.set(notice.taskId, outcome);
    // 滚动淘汰：Map 是插入序，最老的排在最前面。
    while (this.outcomes.size > MAX_REMEMBERED_OUTCOMES) {
      const oldest = this.outcomes.keys().next().value;
      if (oldest === undefined) break;
      this.outcomes.delete(oldest);
    }

    const waiting = this.waiters.get(notice.taskId);
    if (waiting !== undefined) {
      this.waiters.delete(notice.taskId);
      for (const wake of waiting) wake(outcome);
    }

    /**
     * 🔴 **叫醒等待者和发通知是两件事，不许合并。**
     *
     * 手动 `stopMonitor`（以及收摊时的批量停）本来就不发通知——那是模型/用户
     * 自己刚下的令，再报一遍是噪音。但**等它的人照样得叫醒**，
     * 否则 `wait_all` 会一直挂到预算烧完，看起来像"任务很慢"。
     */
    if (options?.notify !== false) this.deps.onNotice(notice);
  }

  /**
   * 第 163 项：批量等待。`mode` 决定等一个还是等全部。
   *
   * 超时不杀任何东西，只是把"谁还没好"报回去。
   */
  async waitFor(
    ids: readonly string[],
    mode: "any" | "all",
    budgetMs: number = WAIT_BUDGET_MS,
  ): Promise<WaitResult> {
    if (ids.length === 0) {
      throw new TideError(ErrorKind.InvalidArgument, "批量等待至少要给一个任务 id");
    }
    if (ids.length > MAX_WAIT_TARGETS) {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `一次最多等 ${MAX_WAIT_TARGETS} 个，给了 ${ids.length} 个（第 163 项定的上限）`,
      );
    }

    const unique = [...new Set(ids)];

    /**
     * 🔴 Fail loud：等一个不存在的 id 会**一直等到预算烧完**，
     * 而模型只会看到"等了很久什么都没等到"，永远猜不到是自己把 id 拼错了。
     */
    const unknown = unique.filter((id) => !this.monitors.has(id) && !this.outcomes.has(id));
    if (unknown.length > 0) {
      const periodic = unknown.filter((id) => this.scheduled.has(id));
      throw new TideError(
        ErrorKind.NotFound,
        periodic.length > 0
          ? `定时任务是周期性的、永远不会「做完」，等不了：${periodic.join("、")}`
          : `没有这些后台任务：${unknown.join("、")}`,
        { guidance: "用盯输出工具的 `list` 看看现在有哪些在跑。" },
      );
    }

    const done: TaskOutcome[] = [];
    const pending: string[] = [];
    for (const id of unique) {
      const settled = this.outcomes.get(id);
      if (settled === undefined) pending.push(id);
      else done.push(settled);
    }

    const enough = (): boolean => (mode === "any" ? done.length > 0 : pending.length === 0);
    if (enough()) return { done, stillRunning: [...pending], timedOut: false };

    return await new Promise<WaitResult>((resolve) => {
      let settled = false;
      const registered: Array<[string, (o: TaskOutcome) => void]> = [];

      const cleanup = (): void => {
        clearTimeout(timer);
        for (const [id, fn] of registered) {
          const list = this.waiters.get(id);
          if (list === undefined) continue;
          const at = list.indexOf(fn);
          if (at >= 0) list.splice(at, 1);
          if (list.length === 0) this.waiters.delete(id);
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ done, stillRunning: [...pending], timedOut: true });
      }, budgetMs);
      // 别让这个定时器把进程钉住不退出。
      timer.unref();

      for (const id of [...pending]) {
        const wake = (outcome: TaskOutcome): void => {
          if (settled) return;
          done.push(outcome);
          const at = pending.indexOf(id);
          if (at >= 0) pending.splice(at, 1);
          if (!enough()) return;
          settled = true;
          cleanup();
          resolve({ done, stillRunning: [...pending], timedOut: false });
        };
        registered.push([id, wake]);
        const list = this.waiters.get(id);
        if (list === undefined) this.waiters.set(id, [wake]);
        else list.push(wake);
      }
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private id(prefix: string): string {
    const id = `${prefix}-${this.nextId}`;
    this.nextId += 1;
    return id;
  }

  // ── monitor ────────────────────────────────────────────────────────

  /**
   * 起一个 monitor。
   *
   * 输出**按行**切开变通知。用第 110 项那个 UTF-8 切帧器接字节流——
   * 直接 `toString()` 会在多字节字符中间切断，中文日志会变成一串问号。
   */
  startMonitor(command: string): MonitorHandle {
    if (command.trim() === "") {
      throw new TideError(ErrorKind.InvalidArgument, "monitor 要给一条命令");
    }

    const id = this.id("monitor");
    const handle: MonitorHandle = { id, command, lines: 0, running: true, startedAt: timeNow() };

    // 走 shell：monitor 的命令里几乎一定有管道（`tail -f x | grep err`），
    // 那正是「永远不要裸灌日志」那条纪律要求用户写的形状。
    const child = spawnShell(command, this.deps.workspaceRoot);

    let bytes = 0;
    /**
     * 🔴 **用流式 `TextDecoder`，不用 `Utf8FrameSplitter`。**
     *
     * 那个类是第 110 项的**16KB 攒帧器**（给 `runCommand` 那套 100ms 推帧用的）：
     * 不满 16KB 时 `push()` 返回空串。monitor 要的是**逐行、低延迟**，
     * 攒到 16KB 才吐等于永远不吐——第一版就是这么写的，
     * 测试里一行通知都收不到，是它逮出来的。
     *
     * 跨 chunk 的多字节字符照样安全：`{stream:true}` 会把半个字符留在解码器里，
     * 那本来就是 `Utf8FrameSplitter` 多字节安全性的来源。
     */
    const decoder = new TextDecoder("utf-8");
    let carry = "";

    /**
     * 🔴 **上限触发之后就彻底闭嘴**（第 222 项）。
     *
     * 原来 `onNotice` 排在行数检查**前面**，而且触发 `autoStop` 之后：
     * `stdout.on("data")` 监听器**从来不摘**，`killProcessTree` 又是异步的
     * （SIGTERM → 等一秒 → SIGKILL）。于是杀进程那一秒里到达的每一行**照样发通知**，
     * `autoStop` 因为 `monitors` 里已经删掉了而空转——闸看起来在，实际拦不住。
     * `monitor("tail -f 高频日志")` 正是这道闸要防的场景。
     */
    let silenced = false;

    const consume = (chunk: Buffer, stream: "out" | "err"): void => {
      if (silenced) return;
      bytes += chunk.length;
      const text = decoder.decode(chunk, { stream: true });
      const combined = carry + text;
      const parts = combined.split(/\r?\n/);
      // 最后一段可能是半行，留到下次。
      carry = parts.pop() ?? "";

      for (const line of parts) {
        if (line.trim() === "") continue;
        /**
         * 🔴 **先记数、先判闸，再决定发不发。**
         * 顺序反了的话，第 501 行会先被发出去再触发上限——
         * 那一行是"超出上限之后的"，本来就不该出现。
         */
        handle.lines += 1;
        if (handle.lines > MONITOR_MAX_LINES) {
          silenced = true;
          this.autoStop(id, `吐了 ${handle.lines - 1} 行（上限 ${MONITOR_MAX_LINES} 行）`);
          return;
        }
        this.deps.onNotice({
          taskId: id,
          text: `［monitor ${id}${stream === "err" ? " stderr" : ""}］${line}`,
        });
      }
      if (bytes >= MONITOR_MAX_BYTES) {
        silenced = true;
        this.autoStop(id, `吐了 ${Math.round(bytes / 1024)}KB（上限 ${MONITOR_MAX_BYTES / 1024}KB）`);
      }
    };

    child.stdout?.on("data", (c: Buffer) => consume(c, "out"));
    child.stderr?.on("data", (c: Buffer) => consume(c, "err"));

    /**
     * 🔴 **听 `close` 不是 `exit`。**
     *
     * `exit` 在进程终止时就触发，而管道里的数据**可能还没送完**——
     * 那时读输出会读到空的。`close` 是 stdio 全部关闭之后才触发。
     * 这条是测试逼出来的：后台命令那条路第一版听的 `exit`，
     * 结果每次都报"（没有输出）"，而命令明明打印了东西。
     */
    child.on("close", (code) => {
      const entry = this.monitors.get(id);
      if (entry === undefined) return; // 已经被停掉了
      entry.handle.running = false;
      this.monitors.delete(id);
      // 最后一行可能没有换行符收尾，那半行还压在 carry 里——**要吐出来**，
      // 不吐就是静默丢掉最后一行（而最后一行往往正是那句报错）。
      const last = (carry + decoder.decode()).trim();
      if (last !== "") {
        handle.lines += 1;
        this.deps.onNotice({ taskId: id, text: `［monitor ${id}］${last}` });
        carry = "";
      }
      // 第 176 项：跑了异常久且两个时钟分歧很大 → 加一句「可能已中断」。
      const gap =
        handle.startedAt === undefined
          ? undefined
          : checkGap(handle.startedAt, timeNow(), `monitor ${id}`);
      // 终局：走 settle，等它的人要被叫醒。
      this.settle({
        taskId: id,
        text:
          `［monitor ${id}］进程退出了（退出码 ${code ?? "未知"}）。命令：${command}` +
          (gap?.notice === undefined ? "" : `

${gap.notice}`),
      });
    });

    child.on("error", (err: Error) => {
      const entry = this.monitors.get(id);
      if (entry === undefined) return;
      entry.handle.running = false;
      entry.handle.stoppedReason = err.message;
      this.monitors.delete(id);
      // Fail loud：起不来要说，不然模型会一直等一个永远不会来的输出。
      this.settle({ taskId: id, text: `［monitor ${id}］起不来：${err.message}` });
    });

    this.monitors.set(id, { handle, child });
    log.info("background.monitor_started", { id, command });
    return handle;
  }

  /** 产出超线自动停。**要明确通知**，不能悄悄没了。 */
  private autoStop(id: string, why: string): void {
    const entry = this.monitors.get(id);
    if (entry === undefined) return;
    entry.handle.stoppedReason = why;
    // `settle: false`：这条路自己发一条信息量更大的通知，见下。
    this.stopMonitor(id, { settle: false });
    this.settle({
      taskId: id,
      text:
        `［monitor ${id}］**已自动停掉**：${why}。\n` +
        `要接着盯就重起一个，但**先把过滤条件收紧**` +
        `（比如 \`| grep -i error\`）——裸灌日志会把上下文窗口烧光。`,
    });
  }

  /**
   * 停一个 monitor。
   *
   * 默认会**记账并叫醒等它的人**，但**不发通知**——停是刚刚下的令，再报一遍是噪音。
   *
   * `settle: false` 只给 `autoStop` 用：那条路紧接着自己 settle 一条信息量更大的。
   * **其余任何路径都不许传它**——不记账的话，正在 `wait_all` 它的人会一直等到预算烧完。
   */
  stopMonitor(id: string, options?: { settle: boolean }): boolean {
    const entry = this.monitors.get(id);
    if (entry === undefined) return false;
    entry.handle.running = false;
    this.monitors.delete(id);
    if (options?.settle !== false) {
      // 后台一次性命令（`bg-*`）也在 `monitors` 表里，措辞要跟着它的身份走——
      // 给一条后台命令回执写「［monitor bg-1］」是在说一件不对的事。
      const what = id.startsWith("bg-") ? "后台命令" : "monitor";
      this.settle({ taskId: id, text: `［${what} ${id}］已停止。` }, { notify: false });
    }
    // 整树杀（第 111 项）：只杀 shell 的话，管道里的 tail 会变孤儿继续跑。
    // 🔴 用 `shell.ts` 那一份（进程组 + SIGTERM 梯队），这里不许再写第二份。
    // 不 await：`stopMonitor` 要立刻返回，杀进程的梯队在后台走完（同 `shell.ts:357`）。
    // 但要**记下来**，让收摊的人等得到（见 `pendingKills` / `settleKills`）。
    const killing = killProcessTree(entry.child);
    this.pendingKills.add(killing);
    // `killProcessTree` 按契约只 resolve、不 reject（它内部把失败都咽成 log.warn），
    // 所以这里不接 `catch` 也不会漏未处理的拒绝。
    void killing.then(() => this.pendingKills.delete(killing));
    log.info("background.monitor_stopped", { id });
    return true;
  }

  listMonitors(): MonitorHandle[] {
    return [...this.monitors.values()].map((e) => ({ ...e.handle }));
  }

  // ── 后台一次性命令（第 129 项）────────────────────────────────────

  /**
   * 把一条命令扔后台跑，跑完通知。
   *
   * 和 monitor 的区别：monitor 盯的是**持续输出**（每行一条通知），
   * 这个盯的是**一件事做完没有**（只在结束时报一次，带上输出）。
   * 第 129 项那个 `background: true` 参数走的是这条路。
   */
  runInBackground(command: string): { id: string } {
    if (command.trim() === "") {
      throw new TideError(ErrorKind.InvalidArgument, "后台运行要给一条命令");
    }
    const id = this.id("bg");
    const child = spawnShell(command, this.deps.workspaceRoot);

    // 输出攒起来，结束时一次性报。**要截断**——一个后台命令可能吐几十兆。
    const chunks: string[] = [];
    let bytes = 0;
    let truncated = false;
    // 同样用流式 TextDecoder，理由见 startMonitor 里那段注释。
    const decoder = new TextDecoder("utf-8");
    const take = (c: Buffer): void => {
      if (truncated) return;
      bytes += c.length;
      if (bytes > MONITOR_MAX_BYTES) {
        truncated = true;
        return;
      }
      chunks.push(decoder.decode(c, { stream: true }));
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);

    // 这个 handle 也进 monitors 表：这样 watchingLine 能算上它、
    // shutdown 时也会被一并杀掉（不然它会变成孤儿进程）。
    const handle: MonitorHandle = { id, command, lines: 0, running: true, startedAt: timeNow() };
    this.monitors.set(id, { handle, child });

    // 🔴 同样听 `close` 不是 `exit`——见 startMonitor 里那段注释。
    child.on("close", (code) => {
      const entry = this.monitors.get(id);
      if (entry === undefined) return;
      entry.handle.running = false;
      this.monitors.delete(id);
      // 把解码器里可能剩的半个字符吐出来，再拼总输出。
      const output = (chunks.join("") + decoder.decode()).trim();
      this.settle({
        taskId: id,
        text: [
          `［后台命令 ${id}］跑完了，退出码 ${code ?? "未知"}。`,
          `命令：${command}`,
          output === "" ? "（没有输出）" : `输出：\n${output}`,
          // 🔴 截断了必须说。悄悄截会让模型拿半份输出下结论。
          truncated ? `⚠️ 输出超过 ${MONITOR_MAX_BYTES / 1024}KB，上面只是前一段。` : "",
          // 第 176 项：这条命令跑的过程中机器可能睡过。
          (handle.startedAt === undefined
            ? undefined
            : checkGap(handle.startedAt, timeNow(), `后台命令 ${id}`).notice) ?? "",
        ]
          .filter((l) => l !== "")
          .join("\n"),
      });
    });

    child.on("error", (err: Error) => {
      const entry = this.monitors.get(id);
      if (entry === undefined) return;
      this.monitors.delete(id);
      this.settle({ taskId: id, text: `［后台命令 ${id}］起不来：${err.message}` });
    });

    log.info("background.command_started", { id, command });
    return { id };
  }

  // ── 定时任务 ────────────────────────────────────────────────────────

  /**
   * 建一个定时任务。
   *
   * 第 87 项那两条闸都在这儿：**上限 50 个、7 天过期**。
   */
  schedule(options: { prompt: string; intervalMs: number; once?: boolean }): ScheduledTask {
    if (options.prompt.trim() === "") {
      throw new TideError(ErrorKind.InvalidArgument, "定时任务要给一句话（到点让模型干什么）");
    }
    if (this.scheduled.size >= MAX_SCHEDULED_TASKS) {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `定时任务已经有 ${this.scheduled.size} 个，到上限 ${MAX_SCHEDULED_TASKS} 了`,
        { guidance: "先撤掉几个不用的（列一下看看），再建新的。" },
      );
    }
    const minInterval = this.deps.minIntervalMs ?? MIN_SCHEDULE_INTERVAL_MS;
    if (options.intervalMs < minInterval) {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `间隔太短：最少 ${MIN_SCHEDULE_INTERVAL_MS / 1000} 秒`,
        { guidance: "比这更密的不叫周期性检查，叫刷屏。要盯实时输出请用 monitor。" },
      );
    }

    const id = this.id("task");
    const task: ScheduledTask = {
      id,
      prompt: options.prompt,
      intervalMs: options.intervalMs,
      createdAt: this.now(),
      fired: 0,
      once: options.once === true,
    };

    const timer = setInterval(() => {
      const entry = this.scheduled.get(id);
      if (entry === undefined) return;

      // 🔴 第 87 项：7 天过期。到期自撤并说一声——
      // 悄悄不响会让人以为它还在跑（这类"安静失效"最难查）。
      if (isScheduleExpired(entry.task.createdAt, this.now())) {
        this.cancelSchedule(id);
        this.deps.onNotice({
          taskId: id,
          text: `［定时任务 ${id}］建了超过 7 天，已按规矩自动撤销。要继续就重新建一个。`,
        });
        return;
      }

      entry.task.fired += 1;
      this.deps.onNotice({ taskId: id, text: `［定时任务 ${id}］到点了：${entry.task.prompt}` });
      if (entry.task.once) this.cancelSchedule(id);
    }, options.intervalMs);

    // 定时器不该拖着进程不退出——用户敲 /exit 时不能因为有定时任务就退不掉。
    timer.unref?.();

    this.scheduled.set(id, { task, timer });
    log.info("background.task_scheduled", { id, intervalMs: options.intervalMs });
    return task;
  }

  cancelSchedule(id: string): boolean {
    const entry = this.scheduled.get(id);
    if (entry === undefined) return false;
    clearInterval(entry.timer);
    this.scheduled.delete(id);
    log.info("background.task_cancelled", { id });
    return true;
  }

  listScheduled(): ScheduledTask[] {
    return [...this.scheduled.values()].map((e) => ({ ...e.task }));
  }

  // ── 给界面看的 ──────────────────────────────────────────────────────

  /**
   * 第 87 项那条 **watching 状态行**。
   *
   * 常见形态是输入框上方常驻一行 `◎ watching · 2 monitors · 1 loop`。
   * 第 87 项原文说「**行内模式下改成每回合打一行**」，所以这里只产出文字，
   * 挂在哪由界面决定（核心不碰屏幕，第 0.5 项）。
   *
   * 没有后台活时返回 undefined——没事就别占那一行。
   */
  watchingLine(): string | undefined {
    const parts: string[] = [];
    const monitors = this.monitors.size;
    const tasks = this.scheduled.size;
    if (monitors > 0) parts.push(`${monitors} 个 monitor`);
    if (tasks > 0) parts.push(`${tasks} 个定时任务`);
    if (parts.length === 0) return undefined;
    return `◎ 后台还有 ${parts.join(" · ")} 在跑`;
  }

  /** 有后台活在跑吗。第 165 项②要用它判"这次请求是不是后台来源"。 */
  get active(): boolean {
    return this.monitors.size > 0 || this.scheduled.size > 0;
  }

  /** 会话收摊：全停。不停的话 monitor 的子进程会变孤儿留在系统里。 */
  shutdown(): void {
    for (const id of [...this.monitors.keys()]) this.stopMonitor(id);
    for (const id of [...this.scheduled.keys()]) this.cancelSchedule(id);
  }

  /**
   * 等所有在飞的整树杀落地。
   *
   * 🔴 `shutdown()` 是同步的（调用方都在同步路径上），它只**发起**杀；
   * 谁要断言"进程真的没了"、或者要在退出前确保不留孤儿，就得再 `await` 这一下。
   */
  async settleKills(): Promise<void> {
    await Promise.all([...this.pendingKills]);
  }
}

/**
 * 起一个 shell 跑命令。
 *
 * 🔴 **Windows 编码那一步不能省**（《施工顺序.md》坑 4）：
 * cmd.exe 默认代码页是 936（GBK），中文输出的字节按 UTF-8 解码就是乱码，
 * 而第 110 项那套按 UTF-8 边界切帧的前提是"输出本来就是 UTF-8"。
 * 这里的写法和 `tools/shell.ts` 的 `runCommand` **保持一致**——
 * 那边已经为此栽过一次，没理由在这里再栽一次。
 *
 * ⚠️ 这条是测试逼出来的：第一版直接 `spawn("cmd.exe", [..., command])`，
 * monitor 抓到的中文日志全是乱码，断言 `/第一行/` 当场不匹配。
 */
function spawnShell(command: string, cwd: string): ChildProcess {
  /**
   * 🔴 第 249 项：**装配走 `tools/shell.ts` 的 `shellSpawnPlan`，这里不再自己算一遍。**
   *
   * 上面那句「和 `runCommand` 保持一致」原来是靠人记着的，而这一份里的
   * `windowsVerbatimArguments` 写的正是那边记录过的**旧 bug 写法**
   * （`process.platform === "win32"`）——只走 cmd 分支时恰好对，
   * 一旦后台任务也支持 PowerShell 就会原样重演。现在两处共用一份，不会再分叉。
   */
  const { file, args, verbatim } = shellSpawnPlan(command, "default");
  return spawn(file, [...args], {
    cwd,
    // 第 151 项：与控制终端断开，免得孙进程往终端喷转义码冲烂自绘活动区。
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    // 非 Windows 上开新进程组，第 111 项的整树杀要靠它。
    detached: process.platform !== "win32",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
}

/**
 * 🔴 整树杀**没有第二份实现**——用 `tools/shell.ts` 的 `killProcessTree`。
 *
 * 这里原来有一份自己的 `killTree`，非 Windows 分支是 `child.kill("SIGKILL")`。
 * 两个毛病：
 *   ① **没走进程组**（应该是 `process.kill(-pid, …)`）。而上面 spawn 时特意加了
 *      `detached: true`「非 Windows 上开新进程组，第 111 项的整树杀要靠它」——
 *      **那个铺垫因此完全白费**，杀掉的只是 shell，管道里的 `tail` 照样变孤儿。
 *      这正是这个文件自己的注释警告过的后果。
 *   ② **没有 SIGTERM 梯队**。第 111 项原文定的是
 *      「非 Windows 走进程组 SIGTERM → 等 1 秒 → SIGKILL」，
 *      直接 SIGKILL 等于不给子进程任何收尾机会（临时文件、端口都可能留着）。
 *
 * `shell.ts` 那份两条都做对了。**删掉这份、共用那份**——
 * 两份实现慢慢长歪，而"歪了"的表现就是这种：一份对、一份错，谁也不知道自己在用哪份。
 */

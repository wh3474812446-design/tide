/**
 * 后台任务的测试 —— 第 87 项 + 第 129 项 + 第 165 项②
 *
 * ⚠️ monitor 和后台命令**真起子进程**，所以这里按《施工顺序.md》坑 6 那条办：
 * 用"等到条件真成立或超时失败"，不用纯微任务等待——
 * 后者会在进程还没吐字时就断言，而"没收到通知"这个断言在"还没轮到它"时**恰好也成立**。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-bg-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const {
  BackgroundTasks,
  MAX_SCHEDULED_TASKS,
  MAX_WAIT_TARGETS,
  MIN_SCHEDULE_INTERVAL_MS,
  SCHEDULED_TASK_TTL_MS,
} = await import("./tasks.ts");
const { RetryBudget } = await import("../model/retry.ts");
const { TideError } = await import("../errors.ts");

import type { BackgroundNotice } from "./tasks.ts";

const work = mkdtempSync(join(tmpdir(), "tide-bg-work-"));
const engines: Array<{ shutdown(): void; settleKills(): Promise<void> }> = [];

after(async () => {
  for (const e of engines) {
    try {
      e.shutdown();
      /**
       * 🔴 **必须等整树杀落地**（2026-08-03 踩的）。
       *
       * `shutdown()` 只**发起**杀就返回。不等的话，测试文件这个进程一退出，
       * 杀还在半路上，monitor 的孙进程就活了下来——而它继承着测试运行器的
       * stdout 管道，管道不关，**`node --test` 跑完永远不退**。
       * 表现是"卡死"不是"失败"：实测挂了 15 分钟、25 个 node 进程，
       * 而真正的测试结果早就跑完了，全被淹在超时里。
       */
      await e.settleKills();
    } catch {
      /* 清理失败不影响结论 */
    }
  }
  for (const dir of [dataRoot, work]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 同上 */
    }
  }
});

function engine(now?: () => number) {
  const notices: BackgroundNotice[] = [];
  const bg = new BackgroundTasks({
    workspaceRoot: work,
    onNotice: (n) => notices.push(n),
    ...(now === undefined ? {} : { now }),
  });
  engines.push(bg);
  return { bg, notices };
}

/**
 * 这个 pid 还活着吗。
 *
 * `kill(pid, 0)` 不发信号，只做一次"存在性检查"——存在就返回，不存在抛 ESRCH。
 * 跨平台都成立，不用去 shell 里 `tasklist`/`ps` 抓一遍。
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 等到条件成立，或超时失败。**不用纯微任务等待**（坑 6）。 */
async function until(cond: () => boolean, label: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等超时了：${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * 一条在两个平台上都能吐两行的命令。
 *
 * 🔴 **用 `node -e` 而不是 `echo 中文`**，这一条是调试出来的：
 * Windows 上 `cmd /c "echo 第一行"` 出来的字节是 **GBK**，
 * 而且**加 `chcp 65001` 也救不了**——命令行里的中文字面量在 cmd 启动时
 * 就已经按启动时的代码页转换过了，chcp 之后再 echo 仍是 GBK
 * （实测字节 `b5da d2bb d0d0`）。
 * chcp 能救的是「被调程序自己输出中文」（git、npm 那类），救不了命令行字面量。
 * `node -e` 属于前者：Node 往管道写的是 UTF-8。
 */
const TWO_LINES = `node -e "console.log('第一行');console.log('第二行')"`;

// ── monitor（第 87 项）────────────────────────────────────────────────

describe("第 87 项 · monitor", () => {
  test("命令每吐一行就变一条通知", async () => {
    const { bg, notices } = engine();
    bg.startMonitor(TWO_LINES);
    await until(() => notices.length >= 2, "收到两行通知");
    const texts = notices.map((n) => n.text).join("\n");
    assert.match(texts, /第一行/);
    assert.match(texts, /第二行/);
  });

  test("进程退出时明确通知（不是安静消失）", async () => {
    const { bg, notices } = engine();
    bg.startMonitor(TWO_LINES);
    await until(() => notices.some((n) => n.text.includes("进程退出")), "收到退出通知");
    assert.match(
      notices.find((n) => n.text.includes("进程退出"))?.text ?? "",
      /退出码/,
      "要带上退出码，不然不知道是正常结束还是崩了",
    );
  });

  test("🔴 起不来要明确报，不能让模型等一个永远不来的输出", async () => {
    const { bg, notices } = engine();
    // 一个几乎肯定不存在的可执行文件。
    bg.startMonitor("这个命令肯定不存在-zzz-9f8a7b");
    // 两种表现都算对：shell 起来了但命令找不到（吐 stderr 后退出），或者 spawn 直接 error。
    await until(
      () => notices.some((n) => /起不来|进程退出|stderr/.test(n.text)),
      "收到失败通知",
    );
  });

  test("列出来的能看到 id、命令和已吐行数", async () => {
    const { bg, notices } = engine();
    const h = bg.startMonitor(TWO_LINES);

    /**
     * 🔴 T-4/T-6：**断言不许罩在 `if` 里。**
     *
     * 原来是先等输出、再列表，然后把断言包进 `if (list.length > 0)`，
     * 理由写的是"可能已经退出并被摘掉了，那也算对"——
     * 于是 `listMonitors()` **永远返回空数组它也照样绿**，这条测试等于没有。
     *
     * 改法不是删掉那个 `if`（那会变成偶发失败），而是**把时机挪到没有竞态的位置**：
     * 刚 `startMonitor` 返回、还没 await 过任何东西，它必然还在表里。
     */
    const listed = bg.listMonitors();
    assert.equal(listed.length, 1, "🔴 刚起的 monitor 必须能列出来");
    assert.equal(listed[0]?.id, h.id);
    assert.equal(listed[0]?.command, TWO_LINES);
    assert.equal(listed[0]?.running, true, "刚起就该是在跑的状态");

    // 吐过行之后，行数要真的涨上去（这才是"已吐行数"那一半）。
    await until(() => notices.length >= 1, "至少吐了一行");
    await until(() => (bg.listMonitors()[0]?.lines ?? 0) > 0 || bg.listMonitors().length === 0,
      "行数要跟着涨（或者它已经跑完被摘掉了）");
  });

  test("停掉之后不在清单里", async () => {
    const { bg } = engine();
    // `timeout`/`sleep` 之类保证它活一会儿，好让我们停它。
    const long = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30";
    const h = bg.startMonitor(long);
    assert.equal(bg.listMonitors().length, 1);
    assert.equal(bg.stopMonitor(h.id), true);
    assert.equal(bg.listMonitors().length, 0);
    assert.equal(bg.stopMonitor(h.id), false, "停第二次应该说没有这个");
  });

  test("空命令直接拒", () => {
    const { bg } = engine();
    assert.throws(() => bg.startMonitor("   "), TideError);
  });
});

// ── 后台一次性命令（第 129 项）──────────────────────────────────────

describe("第 129 项 · 后台命令", () => {
  test("跑完通知一次，带退出码和真实输出", async () => {
    const { bg, notices } = engine();
    bg.runInBackground(TWO_LINES);
    await until(() => notices.some((n) => n.text.includes("跑完了")), "收到完成通知");
    const done = notices.find((n) => n.text.includes("跑完了"))?.text ?? "";
    assert.match(done, /退出码 0/);

    // 🔴 **只查"输出："那一段**，不查整条通知。
    // 整条里还有「命令：echo 第一行 & echo 第二行」——拿整条去 match /第一行/
    // 会因为命令文本本身含这三个字而通过，**测不到输出到底抓没抓到**。
    // 第一版就是这么写的，在解码器用错的情况下照样"通过"了。
    const outputPart = done.slice(done.indexOf("输出："));
    assert.ok(outputPart.startsWith("输出："), `该有输出段，实际通知是：${done}`);
    assert.match(outputPart, /第一行/, "输出要真抓到");
    assert.match(outputPart, /第二行/);
  });

  test("空命令直接拒", () => {
    const { bg } = engine();
    assert.throws(() => bg.runInBackground(""), TideError);
  });
});

// ── 定时任务（第 87 项）──────────────────────────────────────────────

describe("第 87 项 · 定时任务", () => {
  test("建好了能列出来，撤掉就没了", () => {
    const { bg } = engine();
    const t = bg.schedule({ prompt: "查一下 CI", intervalMs: 60_000 });
    assert.equal(bg.listScheduled().length, 1);
    assert.equal(bg.listScheduled()[0]?.prompt, "查一下 CI");
    assert.equal(bg.cancelSchedule(t.id), true);
    assert.equal(bg.listScheduled().length, 0);
    assert.equal(bg.cancelSchedule(t.id), false);
  });

  test(`🔴 上限 ${MAX_SCHEDULED_TASKS} 个，超了明确报错并教怎么办`, () => {
    const { bg } = engine();
    for (let i = 0; i < MAX_SCHEDULED_TASKS; i += 1) {
      bg.schedule({ prompt: `任务 ${i}`, intervalMs: 60_000 });
    }
    assert.throws(
      () => bg.schedule({ prompt: "再来一个", intervalMs: 60_000 }),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, new RegExp(String(MAX_SCHEDULED_TASKS)));
        assert.match(err.guidance ?? "", /撤掉/);
        return true;
      },
    );
  });

  test("🔴 间隔太短直接拒，并指路去用 monitor", () => {
    const { bg } = engine();
    assert.throws(
      () => bg.schedule({ prompt: "疯狂查", intervalMs: 1000 }),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, /间隔太短/);
        assert.match(err.guidance ?? "", /monitor/, "该告诉它实时流是 monitor 的活");
        return true;
      },
    );
    // 刚好等于下限要放行。
    assert.doesNotThrow(() => bg.schedule({ prompt: "ok", intervalMs: MIN_SCHEDULE_INTERVAL_MS }));
  });

  test("空的提示词直接拒", () => {
    const { bg } = engine();
    assert.throws(() => bg.schedule({ prompt: "  ", intervalMs: 60_000 }), TideError);
  });

  test("到点真会发通知；一次性任务发完就自撤", async () => {
    // 把最短间隔压到 40ms（`minIntervalMs` 那个注入口就是为这条测试留的）——
    // 不压的话这条只能等 30 秒，实际结果就是没人写它。
    const notices: BackgroundNotice[] = [];
    const bg = new BackgroundTasks({
      workspaceRoot: work,
      onNotice: (n) => notices.push(n),
      minIntervalMs: 10,
    });
    engines.push(bg);

    const t = bg.schedule({ prompt: "查一下 CI", intervalMs: 40, once: true });
    await until(() => notices.length >= 1, "定时任务到点发通知");
    assert.match(notices[0]?.text ?? "", /查一下 CI/, "通知里要带上那句话");
    assert.match(notices[0]?.text ?? "", /到点了/);
    // 一次性任务发完就该没了。
    await until(() => bg.listScheduled().length === 0, "一次性任务自撤");
    void t;
  });

  test("周期任务会反复响（不是只响一次）", async () => {
    const notices: BackgroundNotice[] = [];
    const bg = new BackgroundTasks({
      workspaceRoot: work,
      onNotice: (n) => notices.push(n),
      minIntervalMs: 10,
    });
    engines.push(bg);
    const t = bg.schedule({ prompt: "反复查", intervalMs: 30 });
    await until(() => notices.length >= 3, "至少响三次");
    assert.ok(bg.listScheduled()[0]!.fired >= 3, "fired 计数要跟着涨");
    bg.cancelSchedule(t.id);
    const afterCancel = notices.length;
    // 撤了之后不该再涨。
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(notices.length, afterCancel, "撤掉之后不该再响");
  });

  test("🔴 7 天过期的判据（纯函数，边界要准）", async () => {
    const { isScheduleExpired, SCHEDULED_TASK_TTL_MS: ttl } = await import("./tasks.ts");
    assert.equal(isScheduleExpired(0, ttl - 1), false, "差一毫秒不算过期");
    assert.equal(isScheduleExpired(0, ttl), false, "正好 7 天不算过期");
    assert.equal(isScheduleExpired(0, ttl + 1), true, "超过 7 天算过期");
  });

  test("🔴 过期的任务到点时自撤**并说一声**（安静失效最难查）", async () => {
    // 时钟打桩：建的时候是 0，之后拨到 8 天后。
    let clock = 0;
    const notices: BackgroundNotice[] = [];
    const bg = new BackgroundTasks({
      workspaceRoot: work,
      onNotice: (n) => notices.push(n),
      now: () => clock,
      minIntervalMs: 10,
    });
    engines.push(bg);

    bg.schedule({ prompt: "老任务", intervalMs: 30 });
    assert.equal(bg.listScheduled().length, 1);

    // 拨到 8 天后：下一次定时器触发就该走过期分支。
    clock = SCHEDULED_TASK_TTL_MS + 1000;

    await until(
      () => notices.some((n) => n.text.includes("自动撤销")),
      "过期后自撤并通知",
    );
    assert.equal(bg.listScheduled().length, 0, "过期的该被撤掉");
    const notice = notices.find((n) => n.text.includes("自动撤销"))?.text ?? "";
    assert.match(notice, /7 天/, "要说清是因为 7 天规矩");
    assert.match(notice, /重新建/, "要告诉用户怎么继续");
    // 🔴 过期那次不该顺便把任务内容当成"到点了"发出去。
    assert.ok(
      !notices.some((n) => n.text.includes("到点了")),
      "过期的任务不该还响一次",
    );
  });
});

// ── watching 状态行（第 87 项）────────────────────────────────────────

describe("第 87 项 · watching 状态行", () => {
  test("没后台活时不出现（别占那一行）", () => {
    const { bg } = engine();
    assert.equal(bg.watchingLine(), undefined);
    assert.equal(bg.active, false);
  });

  test("有后台活时说清有几件、什么类型", () => {
    const { bg } = engine();
    bg.schedule({ prompt: "a", intervalMs: 60_000 });
    bg.schedule({ prompt: "b", intervalMs: 60_000 });
    const line = bg.watchingLine();
    assert.match(line ?? "", /2 个定时任务/);
    assert.equal(bg.active, true);
  });
});

// ── 第 165 项②：后台来源撞过载不重试 ────────────────────────────────

describe("🔴 第 165 项② · 后台来源撞过载直接放弃", () => {
  test("普通回合：过载照常给重试额度", () => {
    const budget = new RetryBudget();
    budget.beginTurn();
    const verdict = budget.request(0, true);
    assert.equal(verdict.granted, true, "有人在等结果，该重试");
  });

  test("🔴 后台来源的回合：过载一次都不重试，且说清为什么", () => {
    const budget = new RetryBudget();
    budget.beginTurn({ backgroundSourced: true });
    const verdict = budget.request(0, true);
    assert.equal(verdict.granted, false);
    if (verdict.granted === false) {
      assert.match(verdict.reason, /后台/);
      assert.match(verdict.reason, /过载/);
      assert.match(verdict.reason, /加压/, "要说清防的是容量雪崩");
    }
  });

  test("后台来源但**不是过载**的错误，仍然按正常预算走", () => {
    // 这条很要紧：第 165 项②的例外只针对过载，不是"后台任务一概不重试"。
    // 网络抖一下这类错误照样该重试，否则后台任务变得毫无韧性。
    const budget = new RetryBudget();
    budget.beginTurn({ backgroundSourced: true });
    assert.equal(budget.request(0, false).granted, true);
  });

  test("beginTurn 不传参数时不该残留上一轮的后台标记", () => {
    const budget = new RetryBudget();
    budget.beginTurn({ backgroundSourced: true });
    assert.equal(budget.request(0, true).granted, false);
    // 下一轮是用户发起的。
    budget.beginTurn();
    assert.equal(budget.request(0, true).granted, true, "标记必须被清掉");
  });
});

// ── 第 163 项：批量等待 ──────────────────────────────────────────────

/**
 * 🔴 **这两个工具决策定过（第 163 项原文：「做 `wait_any`／`wait_all` 批量等待
 * （上限 20 个）」），但 2026-07-31 之前全项目零实现**——施工顺序里也从没排过，
 * 遗留标记表里也没有。是漏排，不是缓做。
 */
describe("第 163 项 · wait_any / wait_all", () => {
  const QUICK = `node -e "console.log('好了')"`;
  const SLOW = `node -e "setTimeout(()=>console.log('慢的好了'),700)"`;

  test("wait_all 要等到全部做完", async () => {
    const { bg } = engine();
    const a = bg.runInBackground(QUICK);
    const b = bg.runInBackground(SLOW);

    const result = await bg.waitFor([a.id, b.id], "all", 15_000);
    assert.equal(result.timedOut, false);
    assert.equal(result.done.length, 2, "两个都该等到");
    assert.deepEqual(result.stillRunning, [], "全等完了就不该还有在跑的");
    assert.ok(
      result.done.some((o) => o.text.includes("慢的好了")),
      "结果正文要带上任务的输出，不然等了个寂寞",
    );
  });

  test("🔴 wait_any 等到第一个就回来，剩下的照样报出来还在跑", async () => {
    const { bg } = engine();
    const quick = bg.runInBackground(QUICK);
    const slow = bg.runInBackground(SLOW);

    const result = await bg.waitFor([quick.id, slow.id], "any", 15_000);
    assert.equal(result.timedOut, false);
    assert.equal(result.done.length, 1, "只等一个");
    assert.equal(result.done[0]?.taskId, quick.id, "先做完的那个才对");
    assert.deepEqual(result.stillRunning, [slow.id], "🔴 没等的必须报出来，不许假装都好了");
  });

  test("已经做完的任务，之后再等它要立刻返回（不是挂到超时）", async () => {
    const { bg, notices } = engine();
    const one = bg.runInBackground(QUICK);
    await until(() => notices.some((n) => n.taskId === one.id), "任务先自己跑完");

    const result = await bg.waitFor([one.id], "all", 15_000);
    assert.equal(result.timedOut, false);
    assert.equal(result.done.length, 1);
  });

  test("🔴 超时要如实报 timedOut，不许把「没等到」说成「都做完了」", async () => {
    const { bg } = engine();
    const slow = bg.runInBackground(SLOW);

    // 预算给得比任务短，必然超时。
    const result = await bg.waitFor([slow.id], "all", 80);
    assert.equal(result.timedOut, true, "🔴 这一位是给上层判「到底做完没」的，丢了就等于撒谎");
    assert.equal(result.done.length, 0);
    assert.deepEqual(result.stillRunning, [slow.id]);
  });

  test("超时不杀任何东西——任务照常跑完、照常通知", async () => {
    const { bg, notices } = engine();
    const slow = bg.runInBackground(SLOW);

    const result = await bg.waitFor([slow.id], "all", 80);
    assert.equal(result.timedOut, true);
    // 等超时之后它自己还得跑完。
    await until(() => notices.some((n) => n.taskId === slow.id), "超时后任务照样跑完并通知");
  });

  test("🔴 手动停掉的 monitor 也要叫醒等它的人（不然要挂到预算烧完）", async () => {
    const { bg } = engine();
    const handle = bg.startMonitor(`node -e "setInterval(()=>{},1000)"`);

    const waiting = bg.waitFor([handle.id], "all", 15_000);
    bg.stopMonitor(handle.id);
    const result = await waiting;
    assert.equal(result.timedOut, false, "🔴 停了却没记账 = 等待方一直挂着");
    assert.equal(result.done.length, 1);
  });

  test("手动停掉不额外发通知（刚下的令，再报一遍是噪音）", async () => {
    const { bg, notices } = engine();
    const handle = bg.startMonitor(`node -e "setInterval(()=>{},1000)"`);
    const before = notices.length;
    bg.stopMonitor(handle.id);
    assert.equal(notices.length, before, "停一个 monitor 不该多出一条通知");
  });

  /**
   * 🔴 第 111 项 · 停掉之后**孙进程真的死了**
   *
   * 这条性质原来**一条测试都没有**（2026-08-03 查出来的）：
   * 把 `stopMonitor` 里那句整树杀整条删掉，本文件 38 条**照样全绿**。
   * `killProcessTree` 自己也是全项目零测试——第 111 项只有一条结构性测试盯着
   * "不许有第二份实现"，却没有任何东西验它**真的杀得掉**。
   * 「洞不存在」和「没人锁着它」是两件事（方法论②之二），这里补的是后者。
   *
   * ⚠️ 必须验**孙进程**（`cmd.exe` 底下那个 node），不是壳自己——
   * 决策原文那句"只杀 shell 的话，管道里的 tail 会变孤儿继续跑"说的就是它。
   * 拿 pid 走现成的通道：monitor 的每行输出都会变成一条通知。
   */
  test("🔴 第 111 项 · 停掉之后孙进程真的死透（不是只杀了壳）", async () => {
    const { bg, notices } = engine();
    const handle = bg.startMonitor(
      `node -e "console.log('GRANDCHILD=' + process.pid);setInterval(()=>{},1000)"`,
    );

    const said = (): string => notices.map((n) => n.text).join("\n");
    await until(() => /GRANDCHILD=\d+/.test(said()), "孙进程报出自己的 pid");
    const pid = Number(/GRANDCHILD=(\d+)/.exec(said())?.[1]);

    // 🔴 先断言"样本真的取到了"——这两句不在，下面那条可能一直在空转还全绿。
    assert.ok(Number.isInteger(pid) && pid > 0, "样本前提：真拿到了孙进程 pid");
    assert.equal(alive(pid), true, "样本前提：杀之前它是活的");

    bg.stopMonitor(handle.id);
    await bg.settleKills();
    await until(() => !alive(pid), "🔴 停掉 monitor 之后孙进程该死透，不许留孤儿");
  });

  test("🔴 等一个不存在的 id 要当场拒，不许一直等下去", async () => {
    const { bg } = engine();
    await assert.rejects(
      () => bg.waitFor(["bg-999"], "all", 15_000),
      /没有这些后台任务/,
      "🔴 拼错 id 若不报错，表现就是「等了很久什么都没等到」，永远查不到根因",
    );
  });

  test("🔴 定时任务永远不会「做完」，要明说等不了", async () => {
    const { bg } = engine();
    const task = bg.schedule({ prompt: "查一下 CI", intervalMs: 60_000 });
    await assert.rejects(() => bg.waitFor([task.id], "all", 15_000), /周期性/);
  });

  test("上限 20 个（第 163 项写死的数）", async () => {
    const { bg } = engine();
    const ids = Array.from({ length: MAX_WAIT_TARGETS + 1 }, (_, i) => `bg-${i}`);
    await assert.rejects(() => bg.waitFor(ids, "all", 15_000), /最多等 20 个/);
    await assert.rejects(() => bg.waitFor([], "all", 15_000), /至少要给一个/);
  });
});

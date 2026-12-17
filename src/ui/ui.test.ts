/**
 * 界面的测试 —— 第 0.2 项（方案 B）、第 80 项（状态条防抖动）、第 150 项（配色三档）
 *
 * 界面测试只验**能验的性质**：渲染不崩、关键信息在、定宽不抖、降级正确。
 * 视觉效果本身要靠人看，那部分交给 项目主人 验收。
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { describe, test } from "node:test";
import React from "react";
import { render } from "ink";
import { App, formatTokens, type AppHandle } from "./app.ts";
import { INK_RENDER_OPTIONS } from "./run.ts";
import { PasteStore, PASTE_CHIP_THRESHOLD } from "../input/paste.ts";
import { buildTheme, ColorDepth, detectColorDepth, levelPrefix } from "./theme.ts";
import { TurnState, type UsageReport } from "../core/port.ts";
import { CONTEXT_WARN_THRESHOLD, DEFAULT_COMPACTION_THRESHOLD } from "../model/tokens.ts";

/** 一个能收集输出的假 stdout，供 Ink 渲染用。 */
class FakeStdout extends EventEmitter {
  readonly frames: string[] = [];
  columns = 100;
  rows = 30;
  readonly isTTY = true;

  write(data: string): boolean {
    this.frames.push(data);
    return true;
  }

  get allText(): string {
    return this.frames.join("");
  }

  /**
   * 最后一个**有可见内容**的帧（剥掉 ANSI 之后非空）。
   *
   * ⚠️ 不能直接取 `frames.at(-1)`：Ink 收尾时会单独发一帧只含控制序列
   * （显示光标之类），那一帧剥完是空的。调试时在这上面栽过。
   */
  get lastFrame(): string {
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const frame = this.frames[i] ?? "";
      if (stripAnsi(frame).trim() !== "") return stripAnsi(frame);
    }
    return "";
  }
}

const ESC_CHAR = String.fromCharCode(27);

/**
 * 剥掉 ANSI 转义序列。
 * ⚠️ 必须连 ESC 字符本身一起剥——只写 `/\[[0-9;]*m/` 会把 ESC 留下，
 * 后续的字符串匹配就全不准了。这也是调试出来的。
 */
function stripAnsi(text: string): string {
  return text
    .split(ESC_CHAR)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;?]*[a-zA-Z]/, "")))
    .join("");
}

/**
 * 假 stdin。**必须提供**——Ink 的 `useInput` 要挂在 stdin 上，
 * 不给的话它会去抓真实的 stdin，在 `node --test` 环境里组件根本挂载不起来
 * （表现是 registerHandle 永远不被调用）。这一条是调试出来的。
 *
 * 🔴 **按键必须走 `push()`，不能 `emit("data", …)`。**
 * Ink v7 读输入的方式是挂 `readable` 事件、然后反复调 `stdin.read()` 取块
 * （`node_modules/ink/build/components/App.js` 的 handleReadable）。
 * 早先这里的 `read()` 恒返回 null，于是 `emit("data", …)` 一个按键都送不进去——
 * **而依赖它的测试会全部"通过"**，因为什么都没发生时断言恰好也成立。
 * 这是最坏的一类假绿，专门记在这里免得以后再踩。
 */
class FakeStdin extends EventEmitter {
  readonly isTTY = true;
  private readonly chunks: string[] = [];

  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}

  read(): string | null {
    return this.chunks.shift() ?? null;
  }

  /** 塞一个按键进去，并通知 Ink 来读。 */
  push(data: string): void {
    this.chunks.push(data);
    this.emit("readable");
  }
}

/**
 * 内存版输入历史（第 153 项）。
 *
 * 界面那侧只认 `add` / `at` 两个方法，磁盘那一套（哈希外置、100 条上限、
 * 跨会话召回）在 `input/history.test.ts` 里单独测——这里只测交互。
 */
class FakeHistory {
  readonly added: string[] = [];
  private readonly seed: string[];
  // ⚠️ 不能用参数属性（`constructor(private seed)`）——tsconfig 开了
  // `erasableSyntaxOnly`，那是第 121 项「不打包、Node 直接跑 .ts」的要求。
  constructor(seed: string[] = []) {
    this.seed = seed;
  }
  add(text: string): void {
    this.added.push(text);
    this.seed.push(text);
  }
  at(indexFromEnd: number): string | undefined {
    return this.seed[this.seed.length - 1 - indexFromEnd];
  }
}

function renderApp(overrides: Partial<Parameters<typeof App>[0]> = {}) {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  let handle: AppHandle | undefined;

  const instance = render(
    React.createElement(App, {
      contextWindow: 128_000,
      // 第 215 项：状态栏那三格。
      model: "测试模型",
      project: "测试项目",
      permissionMode: "每次确认",
      onInput: () => ({ kind: "sent" as const }),
      onCancel: () => {},
      onExit: () => {},
      // 第 35 项：每次渲染一个新的，测试之间不共享芯片编号。
      pasteStore: new PasteStore(),
      // 第 153 项：界面只认这两个方法，所以测试里给个内存版就够。
      history: new FakeHistory(),
      registerHandle: (h) => {
        handle = h;
      },
      ...overrides,
    }),
    // 用假流，测试不污染真实终端、也不抢真实 stdin。
    // 🔴 P0-10：其余选项**从生产那份常量摊开**，不许在这儿另写一套。
    // 这个 bug 当初活下来就是因为测试里写着 `exitOnCtrlC: false` 而生产没写。
    {
      ...INK_RENDER_OPTIONS,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  );

  return { stdout, instance, stdin, getHandle: () => handle };
}

/**
 * 🔴 T-11：**等界面画完，不用固定 sleep。**
 *
 * 这个文件原来全篇是 `await new Promise((r) => setTimeout(r, 40~60))`——33 处。
 * 固定值有两个毛病，方向相反：
 *   · 机器一忙就**太短**，界面还没画完就去断言 → 偶发失败，而且看起来像功能坏了；
 *   · 机器闲的时候纯粹**白等**，33 处加起来就是一两秒的空耗。
 * 同仓库其它测试早就改成条件等待了（`background.test.ts` 的 `until()`），只有这里没跟上。
 *
 * 这里等的条件是「**连续两轮帧内容不再变化**」＝ 渲染稳定了。
 * 选这个而不是「等某段文字出现」，是因为本文件里有相当一部分断言是**验消失的**
 * （撤回之后那半句不该还在），"等它出现"对那些用例根本没法写。
 * 等稳定对两类都成立。
 *
 * 🔴 等不到就抛（坑 6）：静默返回的话，后面的断言会在一个半成品界面上跑。
 */
async function settled(stdout: FakeStdout, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  let last = stdout.allText;
  let stable = 0;
  while (stable < 2) {
    // ⚠️ 这一处是**轮询间隔**，不是"等界面画完"——不能换成 `settled()`，那是无限递归。
    await new Promise((r) => setTimeout(r, 10));
    const now = stdout.allText;
    if (now === last) {
      stable += 1;
    } else {
      stable = 0;
      last = now;
    }
    if (Date.now() > deadline) throw new Error("界面一直在重画，等不到稳定");
  }
}

describe("第 0.2 项 · 方案 B 的界面能渲染出来", () => {
  test("🔴 启动就能画出活动区：状态条 + 输入框", async () => {
    const { stdout, instance } = renderApp();
    await settled(stdout);

    const text = stdout.allText;
    assert.match(text, /就绪/, "状态条要显示当前状态");
    assert.match(text, /说点什么/, "输入框的提示要在");
    // 🔴 第 157 项：`!` 直通得让人知道有这个敲法，不然做了等于没做。
    assert.match(text, /!\s*直接跑/, "输入框提示里要提到 `!` 直通");

    instance.unmount();
  });

  test("已完成的内容进滚动区（Static），流式内容留在活动区", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);

    const handle = getHandle();
    assert.ok(handle, "句柄应当已经注册");

    handle.pushHistory("user", "这是我说的话");
    handle.pushEvent({ kind: "assistant_delta", text: "这是正在流的回答" });
    await settled(stdout);

    const text = stdout.allText;
    assert.match(text, /这是我说的话/);
    assert.match(text, /这是正在流的回答/);

    instance.unmount();
  });

  test("🔴 第 31 项：模型说的话要冻在工具输出**前面**（渐进冻结）", async () => {
    /**
     * 决策原文：「稳定部分**渐进**冻结、只重渲尾巴」。
     *
     * 而冻结原来只发生在**回合末尾**：`tool_finished` 立刻把工具输出
     * `pushHistory` 进滚动区，模型那段话却还攒在活动区里，
     * 要等回合结束才冻——于是滚动区里的顺序是【工具输出】在前、【模型的话】在后，
     * **和真实发生顺序正好相反**。
     *
     * 模型说的是"我先读一下那个文件"，用户看到的却是文件内容在前、这句话在后。
     */
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({ kind: "assistant_delta", text: "我先读一下那个文件" });
    await settled(stdout);

    handle.pushEvent({ kind: "tool_started", callId: "c1", toolName: "read_file", summary: "读文件" });
    handle.pushEvent({
      kind: "tool_finished",
      callId: "c1",
      result: {
        id: "m1",
        turn: 1,
        ts: new Date(0).toISOString(),
        kind: "tool_result",
        callId: "c1",
        toolName: "read_file",
        text: "文件里的内容在这里",
        isError: false,
      },
    });
    await settled(stdout);
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    /**
     * ⚠️ **量的必须是「冻结位置」，不是「第一次出现在哪」。**
     *
     * `allText` 是所有写出去的字节，**活动区每重绘一帧就写一遍**。
     * 模型那句话在流的时候就在活动区里反复出现，所以 `indexOf` 拿到的是
     * 一个很早的位置——第一版就是这么写的，**对着没修的代码照样通过**。
     *
     * 靠得住的判据：**最后一次出现**。滚动区（Static）的内容只写一次，
     * 而活动区在那句话被冻走之后就不再包含它了，
     * 所以"最后一次出现"就是它被冻进滚动区的那一刻。
     */
    const text = stdout.allText;
    const frozenAt = text.lastIndexOf("我先读一下那个文件");
    const toolAt = text.indexOf("文件里的内容在这里");

    assert.ok(frozenAt >= 0, "模型那句话要在");
    assert.ok(toolAt >= 0, "工具输出要在");
    assert.ok(
      frozenAt < toolAt,
      "🔴 模型的话被冻到工具输出后面了——用户看到的因果顺序是反的",
    );

    instance.unmount();
  });

  test("🔴 第 31 项：在工具边界冻过之后就别再冒出来（回合末尾不许再冻一遍）", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({ kind: "assistant_delta", text: "只该冻一次的这句话" });
    await settled(stdout);
    handle.pushEvent({ kind: "tool_started", callId: "c1", toolName: "read_file", summary: "读文件" });
    handle.pushEvent({
      kind: "tool_finished",
      callId: "c1",
      result: {
        id: "m2",
        turn: 1,
        ts: new Date(0).toISOString(),
        kind: "tool_result",
        callId: "c1",
        toolName: "read_file",
        text: "工具这边的输出",
        isError: false,
      },
    });
    await settled(stdout);
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    // 冻结点之后（＝工具输出之后）就不该再出现了：活动区已经清空、也不该二次冻结。
    const text = stdout.allText;
    const afterTool = text.slice(text.indexOf("工具这边的输出"));

    assert.ok(
      !afterTool.includes("只该冻一次的这句话"),
      "🔴 那句话在工具输出之后又冒出来了——要么没在工具边界冻，要么被冻了两遍",
    );

    instance.unmount();
  });

  test("🔴 第 8 项：收到 RolledBack 要把已显示的半截清掉", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({ kind: "assistant_delta", text: "这半句要被撤回" });
    await settled(stdout);
    assert.match(stdout.allText, /这半句要被撤回/, "先要显示出来");

    handle.pushEvent({ kind: "turn_state", state: TurnState.RolledBack, detail: "断了" });
    await settled(stdout);

    // 撤回之后最新一帧里不该再有那半句。
    assert.ok(
      !stdout.lastFrame.includes("这半句要被撤回"),
      "撤回之后活动区不该还留着作废的内容",
    );

    instance.unmount();
  });

  test("第 30 项：权限弹窗画得出来，且免疫层有醒目提示", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    void handle.askPermission({
      toolName: "edit_file",
      summary: "改文件：.git/config",
      reason: "碰到了关键路径",
      forbidAlways: true,
      immune: true,
    });
    await settled(stdout);

    const frame = stdout.lastFrame;
    assert.match(frame, /关键路径/, "免疫层要有醒目提示");
    assert.match(frame, /这次允许/);
    assert.match(frame, /拒绝/);

    // forbidAlways 时选项里不该有「一直允许」这一档（第 28 项）。
    // ⚠️ 只能查**选项那一行**——说明文字里本来就会写「（这一类不提供「一直允许」）」。
    const optionLine = frame.split("\n").find((l) => l.includes("这次允许")) ?? "";
    assert.ok(
      !optionLine.includes("一直允许"),
      `选项行不该有「一直允许」，实际：${optionLine}`,
    );

    instance.unmount();
  });
});

describe("macOS 终端 · 多行输入不误提交", () => {
  test("Shift+Enter 与 Option+Enter 插入换行，普通 Enter 才提交", async () => {
    const sent: string[] = [];
    const { stdout, instance, stdin } = renderApp({
      onInput: (text) => {
        sent.push(text);
        return { kind: "sent" as const };
      },
    });
    await settled(stdout);

    // Shift+Enter（CSI-u）与 Option+Enter（iTerm2/Terminal.app 常见的 ESC+CR）。
    await press(
      stdin,
      stdout,
      "第一行",
      `${ESC_CHAR}[13;2u`,
      "第二行",
      `${ESC_CHAR}\r`,
      "第三行",
      "\r",
    );

    assert.deepEqual(sent, ["第一行\n第二行\n第三行"], "两个换行键都该插入换行，最后一次 Enter 才发送");
    instance.unmount();
  });
});

describe("🔴 第 80 项 · 用量条总宽度严格不变（防布局抖动）", () => {
  test("🔴 token 数从个位跳到百万位，格式化出来的宽度必须恒定", () => {
    // 定宽是在 formatTokens 里保证的，直接测它——
    // 界面级去量渲染结果容易被 padding、对齐这些噪声干扰，测不准也难查。
    const widths = new Set(
      [0, 7, 999, 1_000, 8_500, 128_000, 999_999, 1_000_000, 12_345_678].map(
        (n) => formatTokens(n).length,
      ),
    );

    assert.equal(
      widths.size,
      1,
      "宽度必须恒定，实际出现了 " + widths.size + " 种：" + [...widths].join("、"),
    );
    // 抽查几个具体值，防止「恒定但全错」。
    assert.equal(formatTokens(0).trim(), "0");
    assert.equal(formatTokens(8_500).trim(), "8.5K");
    assert.equal(formatTokens(1_000_000).trim(), "1.0M");
  });

  test("界面上那一行用量条渲染得出来", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({
      kind: "usage",
      usage: {
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 8_500,
        incomplete: true,
        modelAlias: "测试",
      },
    });
    await settled(stdout);

    assert.match(stdout.lastFrame, /8\.5K \/ 128\.0K/);

    instance.unmount();
  });

  test("🔴 第 115 项：用量标脏时显示「费用未计入」，不许显示成 0", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({
      kind: "usage",
      usage: {
        inputTokens: 100,
        cacheReadTokens: 0,
        outputTokens: 50,
        totalTokens: 150,
        incomplete: true, // 归不上账
        modelAlias: "测试",
      },
    });
    await settled(stdout);

    assert.match(stdout.lastFrame, /费用未计入/);
    assert.ok(!/¥0\.0000/.test(stdout.lastFrame), "不许把归不上的账显示成 0 元");

    instance.unmount();
  });
});

/**
 * 🔴 第 80 项后半：**每回合结束打一行用量与花费 + 快满提前警告**。
 *
 * 这两件事此前是 P1「决策没落地」里的一条：看板标 ✅，代码里只有状态条变色。
 *
 * 🔴 **测试一律从 `pushEvent` 这个真实入口打进去，不单测格式化函数**——
 * 这一轮 P1 里最常见的形状就是「函数写好了，就是没人调」，
 * 而那种情况下函数自己的单测**永远是绿的**。要照出来只能走真实入口。
 */
describe("🔴 第 80 项 · 回合末用量行 + 快满提前警告", () => {
  /**
   * 断言用的规范化：**去掉全部空白**再匹配。
   *
   * 终端只有 100 列而这些句子里大量是全角字（一个字占两列），Ink 一定会折行。
   * 直接拿原文去 `match` 会因为折行位置飘移而偶发失败——
   * 那种失败看起来像功能坏了，其实只是换了台机器。
   */
  const condensed = (text: string): string => text.replace(/\s+/gu, "");

  /** 造一笔用量。默认是一笔算得出钱的正常账。 */
  function usage(over: Partial<UsageReport> = {}): UsageReport {
    return {
      inputTokens: 1_000,
      cacheReadTokens: 0,
      outputTokens: 100,
      totalTokens: 5_000,
      costCny: 0.01,
      incomplete: false,
      modelAlias: "测试",
      ...over,
    };
  }

  test("🔴 回合结束打一行：次数、上下行 token、缓存率、花费，数字是整回合累加的", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    // 两次调用。总输入 = (4000+6000) + (2000+8000) = 20.0K，输出 = 1.5K，
    // 缓存 = 14000/20000 = 70%，花费 = 0.01 + 0.02 = ¥0.0300。
    handle.pushEvent({
      kind: "usage",
      usage: usage({ inputTokens: 4_000, cacheReadTokens: 6_000, outputTokens: 500, totalTokens: 20_000, costCny: 0.01 }),
    });
    handle.pushEvent({
      kind: "usage",
      usage: usage({ inputTokens: 2_000, cacheReadTokens: 8_000, outputTokens: 1_000, totalTokens: 30_000, costCny: 0.02 }),
    });
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    /**
     * 🔴 **整行一起匹配，不是分段各匹配一次**。
     * 分开断言的话，"2 次调用"和"¥0.0300"各自出现在界面别处也算过——
     * 而这一条要证的恰恰是**它们凑成了那一行**。
     */
    assert.match(
      condensed(stdout.allText),
      /本回合2次调用·20\.0K↑1\.5K↓·缓存70%·¥0\.0300/u,
      `回合末那一行不对，实际渲染：\n${stdout.allText.slice(-800)}`,
    );

    instance.unmount();
  });

  test("🔴 归不上账时整行写「费用未计入」，不许算成 ¥0.0000", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({
      kind: "usage",
      // 第 115 项：算不出钱的那种。`costCny` 缺席，`incomplete` 置真。
      usage: usage({ inputTokens: 5_000, cacheReadTokens: 5_000, outputTokens: 1_000, totalTokens: 11_000, incomplete: true, costCny: undefined }),
    });
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    assert.match(condensed(stdout.allText), /本回合1次调用·10\.0K↑1\.0K↓·缓存50%·费用未计入/u);
    // 报一个偏低的确切数字比报"我算不准"更糟——一个 ¥ 都不该出现。
    assert.ok(!stdout.allText.includes("¥"), "标脏的回合不许显示任何金额");

    instance.unmount();
  });

  test("🔴 回合是账本的边界：下一回合不许把上一回合的数字带上", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({ kind: "usage", usage: usage({ costCny: 0.01 }) });
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    handle.pushEvent({ kind: "usage", usage: usage({ costCny: 0.02 }) });
    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    const text = condensed(stdout.allText);
    assert.match(text, /本回合1次调用·[^\n]*¥0\.0100/u, "第一回合那行");
    assert.match(text, /本回合1次调用·[^\n]*¥0\.0200/u, "第二回合只报自己那笔");
    // 🔴 不清零的话第二行会是「2 次调用 … ¥0.0300」——数字只会偏大，
    //    形状完全正常，所以必须显式把错误的那个形态钉死。
    assert.ok(!text.includes("本回合2次调用"), "账本没在回合边界清零");
    assert.ok(!text.includes("¥0.0300"), "第二回合把第一回合的钱又算了一遍");

    instance.unmount();
  });

  test("🔴 取消和失败一样花了钱，照样要结算", async () => {
    for (const state of [TurnState.Cancelled, TurnState.Failed, TurnState.HitTurnLimit]) {
      const { stdout, instance, getHandle } = renderApp();
      await settled(stdout);
      const handle = getHandle();
      assert.ok(handle);

      handle.pushEvent({ kind: "usage", usage: usage({ costCny: 0.05 }) });
      handle.pushEvent({ kind: "turn_state", state });
      await settled(stdout);

      assert.match(
        condensed(stdout.allText),
        /本回合1次调用·[^\n]*¥0\.0500/u,
        `${state} 收场也该结算——只在成功时打，等于告诉用户这次没花钱`,
      );

      instance.unmount();
    }
  });

  test("一次模型都没调的回合不打这一行（纯斜杠命令那种）", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({ kind: "turn_state", state: TurnState.Done });
    await settled(stdout);

    assert.ok(!condensed(stdout.allText).includes("本回合"), "0 次调用的结算行是纯噪音");

    instance.unmount();
  });

  test("🔴 快满时提前警告：越过预警线就在滚动区留一条，说清楚现在能干什么", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    // 🔴 触发点**从常量算出来**，不写死 96000——写死的话有人调了压缩线，
    //    这条测试照样绿，而预警会悄悄跑到压缩线后面去。
    const overLine = Math.ceil(128_000 * CONTEXT_WARN_THRESHOLD);
    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: overLine }) });
    await settled(stdout);

    const text = condensed(stdout.allText);
    assert.match(text, /上下文用到75%了/u, "要说清楚现在到了多少");
    assert.match(text, /到85%会自动压缩/u, "要说清楚什么时候会自动压缩");
    assert.match(text, /\/compact/u, "警告必须给出下一步能干什么，否则用户只能干着急");

    instance.unmount();
  });

  test("🔴 预警必须**早于**压缩：线在压缩线前面，且线下一个 token 都不警告", async () => {
    // 「提前警告」这四个字的可执行含义就这一条：预警线严格小于压缩线。
    assert.ok(
      CONTEXT_WARN_THRESHOLD < DEFAULT_COMPACTION_THRESHOLD,
      "预警线跑到压缩线后面了——那叫事后通知，不叫提前警告",
    );

    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    const belowLine = Math.floor(128_000 * CONTEXT_WARN_THRESHOLD) - 1;
    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: belowLine }) });
    await settled(stdout);

    assert.ok(!condensed(stdout.allText).includes("会自动压缩"), "没到线就不该警告");

    instance.unmount();
  });

  test("🔴 一次越线只警告一次——否则一个跑二十次工具的回合能刷二十条", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    const overLine = Math.ceil(128_000 * CONTEXT_WARN_THRESHOLD);
    for (let i = 0; i < 4; i += 1) {
      handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: overLine + i * 100 }) });
    }
    await settled(stdout);

    const hits = condensed(stdout.allText).match(/会自动压缩/gu)?.length ?? 0;
    assert.equal(hits, 1, `越线四次只该警告一次，实际 ${hits} 次`);

    instance.unmount();
  });

  test("🔴 收工那句话和用量行是同一批推的，两条都得在", async () => {
    /**
     * 🔴 这条是写第 80 项时**被 React 的「两个 key 都是 2」警告逼出来的**。
     *
     * `pushHistory` 把 `nextId.current` 读在**状态更新函数里面**，
     * 而那个函数是 React flush 的时候才跑的——同一批次推两条，
     * 两个更新函数都在两次自增**之后**才读，于是**拿到同一个 id**。
     * 重复 key 在 `<Static>` 上的后果是内容可能被丢掉或画两遍。
     *
     * 回合收尾正是这个批次：先推 `detail`（"这次收工没经过验收"那类），
     * 紧接着推用量行。**第 80 项把这条从"理论上可能"变成了每回合都走。**
     */
    /**
     * 🔴 断言必须**盯着 key 本身**，不能只看两行在不在。
     *
     * React 现在还容忍重复 key（两行照样画出来了），所以"两行都在"这种断言
     * **在 bug 还在的时候一样通过**——那正是给 bug 背书的经典形状。
     * 真正的判据是 React 自己喊的那句 `same key`，它走 `console.error`。
     */
    const complaints: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      complaints.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const { stdout, instance, getHandle } = renderApp();
      await settled(stdout);
      const handle = getHandle();
      assert.ok(handle);

      handle.pushEvent({ kind: "usage", usage: usage({ costCny: 0.07 }) });
      handle.pushEvent({ kind: "turn_state", state: TurnState.Done, detail: "这次收工没经过验收" });
      await settled(stdout);

      const text = condensed(stdout.allText);
      assert.match(text, /这次收工没经过验收/u, "收工那句话被挤掉了");
      assert.match(text, /本回合1次调用·[^\n]*¥0\.0700/u, "用量行被挤掉了");

      const dup = complaints.filter((c) => c.includes("same key"));
      assert.deepEqual(dup, [], `同一批次推的两条拿到了同一个 key：\n${dup.join("\n")}`);

      instance.unmount();
    } finally {
      console.error = realError;
    }
  });

  test("压缩把用量打下去之后，再涨上来要重新警告", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    const overLine = Math.ceil(128_000 * CONTEXT_WARN_THRESHOLD);
    const belowLine = Math.floor(128_000 * CONTEXT_WARN_THRESHOLD) - 1;

    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: overLine }) });
    // 压缩之后服务端报回来的用量会掉到线下——警告要在这时重新武装。
    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: belowLine }) });
    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: overLine }) });
    await settled(stdout);

    const hits = condensed(stdout.allText).match(/会自动压缩/gu)?.length ?? 0;
    assert.equal(hits, 2, `掉回线下再涨上来该再警告一次，实际 ${hits} 次`);

    instance.unmount();
  });

  /**
   * 🔴 **第 230 项那次只修到状态栏，第 80 项那条警告漏了**（2026-08-01 全量 review）。
   *
   * 状态栏走 render 路径，state 一变就重画，所以上面那条测试是绿的；
   * 而「快满提前警告」写在**注册句柄那个 `useEffect` 里**，依赖是
   * `[props, pushHistory, stdout]`——三个都恒等，于是 effect 一辈子只跑一次，
   * 闭包捕获的是**首帧**的窗口值。1M 换到 128K 之后：
   *
   * ```
   * 实际 94%  →  它按 1M 算成 12%  →  这条警告永远不响
   * ```
   *
   * 这正是第 230 项决策原文点名的那个数字，只是换了一层皮。
   * **只断言状态栏是照不出来的**，必须打到警告这一条上。
   */
  test("🔴 第 230 项之二：换模型之后，第 80 项那条「快满警告」也要按新窗口算", async () => {
    const { stdout, instance, getHandle } = renderApp({ contextWindow: 1_000_000 });
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    // 换到 128K 的模型。
    handle.setContextWindow(128_000);
    await settled(stdout);

    // 这个用量在 128K 下已经越线，在 1M 下连零头都不到。
    const overLine = Math.ceil(128_000 * CONTEXT_WARN_THRESHOLD);
    assert.ok(
      overLine < 1_000_000 * CONTEXT_WARN_THRESHOLD,
      "前提：这个数在旧窗口下必须**不**越线，否则测不出分母有没有换",
    );
    handle.pushEvent({ kind: "usage", usage: usage({ totalTokens: overLine }) });
    await settled(stdout);

    assert.match(
      condensed(stdout.allText),
      /上下文用到75%了/u,
      "🔴 警告的分母还是装配时那个——用户会毫无预警地撞穿窗口，而进度条上明明写着 9x%",
    );
    instance.unmount();
  });
});

describe("第 150 项 · 配色三档与降级", () => {
  test("NO_COLOR 时降到无色", () => {
    const saved = process.env["NO_COLOR"];
    process.env["NO_COLOR"] = "1";
    try {
      assert.equal(detectColorDepth(), ColorDepth.None);
    } finally {
      if (saved === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = saved;
    }
  });

  test("🔴 16 色档下四档蓝塌成一档，靠字重和前缀维持层级", () => {
    const truecolor = buildTheme(ColorDepth.TrueColor);
    const ansi16 = buildTheme(ColorDepth.Ansi16);

    // 真彩色档：frame / accent 是不同的蓝，拉开层级。
    assert.notEqual(truecolor.frame, truecolor.accent);
    // 16 色档：它们塌成同一个。
    assert.equal(ansi16.frame, ansi16.accent);
    // 层级改由前缀承担。
    assert.notEqual(levelPrefix(ansi16, "info"), levelPrefix(ansi16, "warn"));
  });

  test("无色档下所有颜色都是 undefined（交给终端默认）", () => {
    const none = buildTheme(ColorDepth.None);
    assert.equal(none.accent, undefined);
    assert.equal(none.danger, undefined);
  });
});

// ── 第 30 项：长列表临时进全屏 ──────────────────────────────────────

const KEY = {
  up: `${ESC_CHAR}[A`,
  down: `${ESC_CHAR}[B`,
  enter: "\r",
  esc: ESC_CHAR,
} as const;

/**
 * 逐个按键喂进去，**每个之间等一帧**。
 *
 * ⚠️ 不能在同一个 tick 里连发：`useInput` 的回调读的是闭包里的 state，
 * 同一 tick 内 React 还没重渲染，第二个按键看到的仍是上一帧的 state
 * （表现是"敲了字再回车，回车却以为输入框是空的"）。调试出来的。
 */
async function press(stdin: FakeStdin, stdout: FakeStdout, ...keys: string[]): Promise<void> {
  for (const key of keys) {
    stdin.push(key);
    await settled(stdout);
  }
}

function makePicker(count: number, onChoose: (v: string) => unknown) {
  return {
    title: "回到哪一次发话之前？",
    subtitle: "选中的那句话，以及它之后的一切，都会被撤回",
    options: Array.from({ length: count }, (_, i) => ({
      value: String(i),
      label: `第 ${i} 句话`,
      hint: `改了 ${i} 个文件`,
    })),
    onChoose: (v: string) => {
      onChoose(v);
      return { kind: "none" as const };
    },
  };
}

describe("第 30 项 · 长列表临时进全屏", () => {
  test("🔴 选择器打开时接管整个活动区：状态条和输入框都不画", async () => {
    const picker = makePicker(3, () => {});
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);

    await press(stdin, stdout, "x", KEY.enter);

    const frame = stdout.lastFrame;
    assert.match(frame, /回到哪一次发话之前/, "选择器标题要在");
    assert.match(frame, /第 0 句话/);
    assert.doesNotMatch(frame, /说点什么/, "输入框不该再画");
    assert.doesNotMatch(frame, /就绪/, "状态条不该再画");

    instance.unmount();
  });

  test("↑↓ 选，回车把选中的值交出去", async () => {
    const chosen: string[] = [];
    const picker = makePicker(3, (v) => chosen.push(v));
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);

    await press(stdin, stdout, "x", KEY.enter);
    await press(stdin, stdout, KEY.down, KEY.down, KEY.up, KEY.enter);

    assert.deepEqual(chosen, ["1"]);
    instance.unmount();
  });

  test("Esc 取消，退回普通界面（用完退回）", async () => {
    const chosen: string[] = [];
    const picker = makePicker(3, (v) => chosen.push(v));
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);

    await press(stdin, stdout, "x", KEY.enter);
    await press(stdin, stdout, KEY.esc);

    assert.deepEqual(chosen, [], "取消不该选中任何东西");
    assert.match(stdout.lastFrame, /说点什么/, "输入框该回来了");
    instance.unmount();
  });

  test("列表长过屏幕时开滚动窗口，选中项始终可见", async () => {
    const picker = makePicker(60, () => {});
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);

    await press(stdin, stdout, "x", KEY.enter);
    // 往上翻一格 = 绕到最后一项。
    await press(stdin, stdout, KEY.up);

    const frame = stdout.lastFrame;
    assert.match(frame, /第 59 句话/, "绕到最后一项时它必须在窗口里");
    assert.match(frame, /60\/60|（60\/60）/, "要显示当前是第几项");
    instance.unmount();
  });
});

// ── 多选选择器（第 18 项「问用户」的 multiSelect 要用）────────────────

function makeMultiPicker(onMany: (v: string[]) => unknown) {
  return {
    title: "要开哪些功能？",
    subtitle: "空格勾选，回车提交",
    multiSelect: true,
    options: [
      { value: "a", label: "甲功能" },
      { value: "b", label: "乙功能" },
      { value: "c", label: "丙功能" },
    ],
    onChoose: () => ({ kind: "none" as const }),
    onChooseMany: (values: string[]) => {
      onMany(values);
      return { kind: "none" as const };
    },
  };
}

describe("多选选择器 · 第 18 项「问用户」要用", () => {
  test("空格勾选，勾选框跟着变", async () => {
    const picker = makeMultiPicker(() => {});
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);
    await press(stdin, stdout, "x", KEY.enter);

    // 一开始三项全未勾。
    assert.match(stdout.lastFrame, /\[ \] 甲功能/);
    assert.match(stdout.lastFrame, /已选 0 项/, "提示行要显示已选几项");

    await press(stdin, stdout, " ");
    assert.match(stdout.lastFrame, /\[x\] 甲功能/, "空格该把当前项勾上");
    assert.match(stdout.lastFrame, /\[ \] 乙功能/, "只勾当前项，别的不动");
    assert.match(stdout.lastFrame, /已选 1 项/);

    // 再按一次空格取消勾选。
    await press(stdin, stdout, " ");
    assert.match(stdout.lastFrame, /\[ \] 甲功能/, "空格是切换，不是只能勾上");
    assert.match(stdout.lastFrame, /已选 0 项/);

    instance.unmount();
  });

  test("🔴 回车交出所有勾中的项，且顺序跟列表一致（不是勾选顺序）", async () => {
    const got: string[][] = [];
    const picker = makeMultiPicker((v) => got.push(v));
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);
    await press(stdin, stdout, "x", KEY.enter);

    // 故意**倒着勾**：先勾丙（第 3 项），再勾甲（第 1 项）。
    await press(stdin, stdout, KEY.down, KEY.down, " ");
    await press(stdin, stdout, KEY.up, KEY.up, " ");
    await press(stdin, stdout, KEY.enter);

    assert.deepEqual(got, [["a", "c"]], "要按列表顺序交，用户看到的顺序才对得上");
    instance.unmount();
  });

  test("🔴 一项都没勾就回车：提示而不是交个空数组过去", async () => {
    const got: string[][] = [];
    const picker = makeMultiPicker((v) => got.push(v));
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);
    await press(stdin, stdout, "x", KEY.enter);
    await press(stdin, stdout, KEY.enter);

    assert.deepEqual(got, [], "空提交不该调回调");
    assert.match(stdout.lastFrame, /还没勾选/, "要告诉用户为什么没反应");
    instance.unmount();
  });

  test("🔴 开了多选却没接 onChooseMany：当场报错，不静默退回单选", async () => {
    // 静默退回单选的后果是"勾了一堆再回车，只交出一个"，用户看不出丢了东西。
    const picker = {
      title: "少接了回调的面板",
      multiSelect: true,
      options: [
        { value: "a", label: "甲" },
        { value: "b", label: "乙" },
      ],
      onChoose: () => ({ kind: "none" as const }),
    };
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);
    await press(stdin, stdout, "x", KEY.enter);
    await press(stdin, stdout, " ", KEY.enter);

    // 这一条会把面板收起来（它已经没用了），错误进滚动区——
    // 所以查 allText 而不是 lastFrame（lastFrame 只有活动区那一帧）。
    assert.match(stripAnsi(stdout.allText), /没接多选回调/, "要把装配漏接明说出来");
    instance.unmount();
  });

  test("单选选择器不画勾选框（别把两种模式混了）", async () => {
    const picker = makePicker(3, () => {});
    const { stdout, instance, stdin } = renderApp({
      onInput: () => ({ kind: "picker" as const, picker }),
    });
    await settled(stdout);
    await press(stdin, stdout, "x", KEY.enter);

    assert.doesNotMatch(stdout.lastFrame, /\[ \]|\[x\]/, "单选不该有勾选框");
    assert.match(stdout.lastFrame, /回车确认/, "单选的提示行是「回车确认」");
    instance.unmount();
  });
});

// ── 第 39.2 项：空输入时双击 Esc 进回滚 ─────────────────────────────

describe("第 39.2 项 · 空输入时双击 Esc 进回滚选择", () => {
  test("🔴 连按两次 Esc 触发回滚入口", async () => {
    let called = 0;
    const { stdout, instance, stdin } = renderApp({
      onRewindShortcut: () => {
        called += 1;
        return { kind: "none" as const };
      },
    });
    await settled(stdout);

    await press(stdin, stdout, KEY.esc, KEY.esc);

    assert.equal(called, 1);
    instance.unmount();
  });

  test("只按一次不触发", async () => {
    let called = 0;
    const { stdout, instance, stdin } = renderApp({
      onRewindShortcut: () => {
        called += 1;
        return { kind: "none" as const };
      },
    });
    await settled(stdout);

    await press(stdin, stdout, KEY.esc);

    assert.equal(called, 0);
    instance.unmount();
  });

  test("🔴 输入框里有字时，Esc 是清空而不是进回滚", async () => {
    let called = 0;
    const { stdout, instance, stdin } = renderApp({
      onRewindShortcut: () => {
        called += 1;
        return { kind: "none" as const };
      },
    });
    await settled(stdout);

    await press(stdin, stdout, "写了一半", KEY.esc, KEY.esc);

    assert.equal(called, 0, "有字的时候双击 Esc 不该进回滚");
    assert.match(stdout.lastFrame, /说点什么/, "第一次 Esc 该把字清掉");
    instance.unmount();
  });
});

describe("第 35 + 152 项 · 大段粘贴真替换成占位符", () => {
  /** 括号粘贴的包裹序列。Ink v7 认的就是这一对（`\x1b[?2004h` 开启后终端发的）。 */
  const pasteWrap = (text: string): string => `${ESC_CHAR}[200~${text}${ESC_CHAR}[201~`;

  test("🔴 超阈值的粘贴：输入框里只剩芯片，原文一个字都不显示", async () => {
    const store = new PasteStore();
    const { stdout, instance, stdin } = renderApp({ pasteStore: store });
    await settled(stdout);

    // 一段以 /exit 开头的长文本——"只折叠显示"的实现会让它原样躺在输入框里。
    const pasted = `/exit 立刻退出\n${"某段很长的内容".repeat(200)}`;
    assert.ok(pasted.length > PASTE_CHIP_THRESHOLD, "这段得真的超阈值，不然测了个寂寞");
    await press(stdin, stdout, pasteWrap(pasted));

    const frame = stdout.lastFrame;
    assert.match(frame, /\[粘贴内容 #1 ＋2 行\]/, "输入框里该是芯片");
    assert.doesNotMatch(frame, /立刻退出/, "🔴 原文绝不能出现在输入框里");
    assert.equal(store.size, 1, "内容该进了 store");

    instance.unmount();
  });

  test("🔴 芯片交给 onInput 的是展开前的形态——粘贴内容伪装不成斜杠命令", async () => {
    const store = new PasteStore();
    const seen: string[] = [];
    const { stdout, instance, stdin } = renderApp({
      pasteStore: store,
      onInput: (text) => {
        seen.push(text);
        return { kind: "sent" as const };
      },
    });
    await settled(stdout);

    await press(stdin, stdout, pasteWrap(`/exit\n${"内容".repeat(600)}`), KEY.enter);

    assert.equal(seen.length, 1, "该提交了一次");
    assert.ok(!seen[0]!.startsWith("/"), "🔴 提交给路由的文本不能以斜杠开头");
    assert.match(seen[0]!, /^\[粘贴内容 #1 ＋2 行\]$/, "提交的就是芯片本身");
    // 展开是路由之后的事，展开出来才是真内容。
    assert.ok(store.expand(seen[0]!).startsWith("/exit"));

    instance.unmount();
  });

  test("没超阈值的粘贴原样进输入框，不折叠", async () => {
    const store = new PasteStore();
    const { stdout, instance, stdin } = renderApp({ pasteStore: store });
    await settled(stdout);

    await press(stdin, stdout, pasteWrap("短短一段粘贴"));

    assert.match(stdout.lastFrame, /短短一段粘贴/);
    assert.equal(store.size, 0, "没超阈值就不该进 store");

    instance.unmount();
  });
});

describe("第 153 项 · 上下箭头翻输入历史", () => {
  test("上箭头依次翻出最近几条，翻到头就停住不绕回去", async () => {
    const history = new FakeHistory(["最老的一句", "中间那句", "最近一句"]);
    const { stdout, instance, stdin } = renderApp({ history });
    await settled(stdout);

    await press(stdin, stdout, KEY.up);
    assert.match(stdout.lastFrame, /最近一句/);

    await press(stdin, stdout, KEY.up, KEY.up);
    assert.match(stdout.lastFrame, /最老的一句/);

    // 到头了：再按还是它，不绕回最近一句。
    await press(stdin, stdout, KEY.up);
    assert.match(stdout.lastFrame, /最老的一句/, "翻到头该停住");

    instance.unmount();
  });

  test("🔴 下箭头翻回来，没发出去的草稿要原样还回来", async () => {
    const history = new FakeHistory(["历史里的老话"]);
    const { stdout, instance, stdin } = renderApp({ history });
    await settled(stdout);

    await press(stdin, stdout, "写了一半的草稿");
    await press(stdin, stdout, KEY.up);
    assert.match(stdout.lastFrame, /历史里的老话/);
    assert.doesNotMatch(stdout.lastFrame, /写了一半的草稿/);

    await press(stdin, stdout, KEY.down);
    assert.match(stdout.lastFrame, /写了一半的草稿/, "🔴 草稿必须原样还回来");

    instance.unmount();
  });

  test("没在翻历史时按下箭头，什么也不发生", async () => {
    const history = new FakeHistory(["老话"]);
    const { stdout, instance, stdin } = renderApp({ history });
    await settled(stdout);

    await press(stdin, stdout, "手打的字", KEY.down);
    assert.match(stdout.lastFrame, /手打的字/, "下箭头不该把手打的字弄没");

    instance.unmount();
  });

  test("敲回车会记一条进历史，记的是展开前的形态", async () => {
    const history = new FakeHistory();
    const store = new PasteStore();
    const { stdout, instance, stdin } = renderApp({ history, pasteStore: store });
    await settled(stdout);

    const pasteWrap = (t: string): string => `${ESC_CHAR}[200~${t}${ESC_CHAR}[201~`;
    await press(stdin, stdout, "看看 ", pasteWrap("长内容".repeat(400)), KEY.enter);

    assert.equal(history.added.length, 1);
    assert.match(history.added[0]!, /^看看 \[粘贴内容 #1 ＋1 行\]$/, "记的该是芯片不是全文");
    assert.ok(history.added[0]!.length < 100, "🔴 历史里绝不能是展开后的全文");

    instance.unmount();
  });

  test("🔴 第 72 项等用户打字时不翻历史——那会儿问的是别的事", async () => {
    const history = new FakeHistory(["不该被翻出来的历史"]);
    const { stdout, instance, stdin } = renderApp({
      history,
      // 敲一次回车就进"等用户打字"状态（第 72 项审批评论走的就是这条）。
      onInput: () => ({
        kind: "input" as const,
        input: {
          label: "对这个计划有什么意见？",
          placeholder: "说说看",
          onSubmit: () => ({ kind: "none" as const }),
        },
      }),
    });
    await settled(stdout);

    await press(stdin, stdout, "x", KEY.enter);
    assert.match(stdout.lastFrame, /什么意见/, "该进了等打字状态");

    await press(stdin, stdout, KEY.up);
    assert.doesNotMatch(stdout.lastFrame, /不该被翻出来的历史/);

    instance.unmount();
  });
});

// ── 🔴 第 83 项：Ctrl+V 粘贴图片 ──────────────────────────────────

describe("🔴 第 83 项 · 粘贴图片的两个入口", () => {
  /** 括号粘贴序列。和上面第 35 项那块用的是同一套，只是作用域够不着。 */
  const pasteWrap = (text: string): string => `${ESC_CHAR}[200~${text}${ESC_CHAR}[201~`;

  test("🔴 按 Ctrl+V 会去跑粘贴链，收到芯片就插进输入框", async () => {
    let called = 0;
    const { stdout, stdin, instance } = renderApp({
      onPasteClipboard: async () => {
        called += 1;
        return { kind: "chip" as const, text: "[图片 #1 ＋42KB]" };
      },
    });
    await settled(stdout);

    // Ctrl+V = 0x16
    stdin.push(String.fromCharCode(22));
    await settled(stdout);

    assert.equal(called, 1, "🔴 拍板：粘贴必须是 Ctrl+V");
    assert.match(stdout.allText, /\[图片 #1 ＋42KB\]/, "读到的图要变成输入框里的芯片");

    instance.unmount();
  });

  test("剪贴板里什么都没有时不插（读不到不是错误）", async () => {
    const { stdout, stdin, instance } = renderApp({
      onPasteClipboard: async () => undefined,
    });
    await settled(stdout);

    stdin.push(String.fromCharCode(22));
    await settled(stdout);

    assert.ok(!stdout.allText.includes("[图片"), "没读到就不该凭空插一个芯片");

    instance.unmount();
  });

  /**
   * 🔴 **第 244 项：Ctrl+V 收到「纯文本」那一档，必须走和终端粘贴同一段处理。**
   *
   * 起因：解绑 WT 的 `ctrl+v` 之后，**括号粘贴那条通道在 Ctrl+V 上不再触发**。
   * 要是 Ctrl+V 拿到文本就裸插进输入框，表现会是
   * 「Ctrl+Shift+V 粘的大段会折叠成芯片、Ctrl+V 粘的糊满整屏」——
   * 而两条路用户看来是同一件事。
   */
  test("🔴 第 244 项 · Ctrl+V 粘到的纯文本要过第 152 项的折叠", async () => {
    const store = new PasteStore();
    /**
     * ⚠️ **阈值是 800 个字符，不是行数**（`PASTE_CHIP_THRESHOLD`）。
     * 第一版这里写了 60 行短句、只有 400 来个字符——**没到阈值，本来就不该折叠**，
     * 于是测试红了而代码是对的。**先去看判据本身，别照名字推理。**
     */
    const big = Array.from({ length: 60 }, (_, i) => `第 ${i} 行，这一行要够长才能把总长堆过阈值`).join("\n");
    assert.ok(big.length > PASTE_CHIP_THRESHOLD, "🔴 样本没超过阈值，下面两条断言全是空转");

    const { stdout, stdin, instance } = renderApp({
      pasteStore: store,
      onPasteClipboard: async () => ({ kind: "text" as const, text: big }),
    });
    await settled(stdout);

    stdin.push(String.fromCharCode(22));
    await settled(stdout);

    assert.match(
      stdout.allText,
      /\[粘贴内容 #1/,
      "🔴 大段文本没折叠——Ctrl+V 那条路绕过了 insertPastedText",
    );
    assert.ok(
      !stdout.allText.includes("第 59 行"),
      "🔴 折叠了就不该把原文也画出来",
    );

    instance.unmount();
  });

  /**
   * 🔴 同上，另一半：Ctrl+V 拿到的文本**是个图片文件路径**时，
   * 也要命中第 83 项那条链的第一支，而不是当普通文字插进去。
   */
  test("🔴 第 244 项 · Ctrl+V 粘到的文本是图片路径 → 仍然按图片走", async () => {
    const seen: string[] = [];
    const { stdout, stdin, instance } = renderApp({
      onPasteClipboard: async () => ({ kind: "text" as const, text: "C:/tmp/shot.png" }),
      onPasteImagePath: (pasted) => {
        seen.push(pasted);
        return "[图片 #7 ＋12KB]";
      },
    });
    await settled(stdout);

    stdin.push(String.fromCharCode(22));
    await settled(stdout);

    assert.deepEqual(seen, ["C:/tmp/shot.png"], "🔴 文件路径那一支没被问到");
    assert.match(stdout.allText, /\[图片 #7 ＋12KB\]/);

    instance.unmount();
  });

  test("🔴 粘进来的是图片文件路径 → 按图片走，不当普通粘贴", async () => {
    /**
     * 决策原文那条链的**第一支**：「文本里有文件路径就按拖拽文件走」。
     * ⚠️ 在 Windows Terminal 上这是 Ctrl+V **唯一走得通的一支**——
     * 那个键被终端绑成了它自己的「粘贴」，剪贴板里是纯位图时按键到不了 Tide。
     */
    const seen: string[] = [];
    const store = new PasteStore();
    const { stdout, instance, stdin } = renderApp({
      pasteStore: store,
      onPasteImagePath: (pasted: string) => {
        seen.push(pasted);
        return pasted.trim().endsWith(".png") ? "[图片 #1 ＋7KB]" : undefined;
      },
    });
    await settled(stdout);

    // 🔴 走**真实的粘贴通道**（Ink 的 usePaste，括号粘贴序列），不是打桩。
    await press(stdin, stdout, pasteWrap("C:\\Users\\我\\截图.png"));

    assert.deepEqual(seen, ["C:\\Users\\我\\截图.png"], "粘进来的原文要原样递过去问一句");
    assert.match(stdout.lastFrame, /\[图片 #1 ＋7KB\]/, "认成图片就该插芯片");
    assert.equal(store.size, 0, "🔴 认成图片之后不该再走普通粘贴那条路");

    instance.unmount();
  });

  test("🔴 粘进来的不是图片路径 → 照常走普通粘贴，一个字不丢", async () => {
    /**
     * 反过来的一半：判据放太宽就把**所有粘贴**都吞成图片了。
     */
    const store = new PasteStore();
    const { stdout, instance, stdin } = renderApp({
      pasteStore: store,
      onPasteImagePath: (pasted: string) => (pasted.endsWith(".png") ? "[图片 #1 ＋7KB]" : undefined),
    });
    await settled(stdout);

    await press(stdin, stdout, pasteWrap("这是一段普通的话"));

    assert.match(stdout.lastFrame, /这是一段普通的话/, "🔴 普通粘贴被图片那支吞掉了");

    instance.unmount();
  });
});

// ── 第 215/216 项：状态栏三段 + 启动横幅 ─────────────────────────────

describe("🔴 第 215 项 · 状态栏常驻信息条", () => {
  test("🔴 模型、权限模式、项目都要显示出来", async () => {
    const { stdout, instance } = renderApp({
      model: "deepseek-v4-pro",
      project: "tide",
      permissionMode: "接受编辑",
    });
    await settled(stdout);

    const text = stdout.allText;
    assert.match(text, /deepseek-v4-pro/, "看不见用的哪个模型");
    assert.match(text, /接受编辑/, "🔴 权限模式看不见是真会出事的——这正是做它的理由");
    assert.match(text, /tide/, "看不见在哪个项目");

    instance.unmount();
  });

  /**
   * 🔴 第 230 项 · 换模型之后，状态栏那两格**都**要跟着变
   *
   * ## 为什么这一条非有不可
   *
   * `/model` 能在会话中途换模型。状态栏上有两样东西跟着模型走：
   *   · 第一格的**模型名**——显示着 pro 而实际在用 flash，界面在说谎；
   *   · 第二行 `上下文 ━━━ %` 的**分母**——这一格更要命：
   *     从 1M 的模型换到 128K，分母还按 1M 算，
   *     **显示 12% 而实际已经 95%**，你会在毫无预警的情况下撞穿窗口。
   *
   * ⚠️ **第二格是差点漏掉的那个**：第 230 项改造时只想到了模型名，
   * 是结构性测试（`start.test.ts`）扫出来才补的 `setContextWindow`。
   * 而补完之后**一直没有测试真的走过这条链**——
   * 「补了」这句话在这条测试写出来之前，是一个没验证过的断言。
   */
  test("🔴 第 230 项：换模型 → 状态栏的模型名跟着变", async () => {
    const { stdout, instance, getHandle } = renderApp({ model: "deepseek-v4-pro" });
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.setModel("deepseek-v4-flash");
    await settled(stdout);

    assert.match(stdout.lastFrame, /deepseek-v4-flash/, "🔴 推了不变 = 界面说着 pro 而实际在用 flash");
    assert.doesNotMatch(stdout.lastFrame, /deepseek-v4-pro/, "旧的不许还挂着");
    instance.unmount();
  });

  test("🔴 第 230 项：换模型 → 上下文那一格的**分母**也要跟着变", async () => {
    const { stdout, instance, getHandle } = renderApp({ contextWindow: 1_000_000 });
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    // 先让它有个用量，进度条才画得出百分比。
    handle.pushEvent({
      kind: "usage",
      usage: { inputTokens: 120_000, outputTokens: 0, totalTokens: 120_000 },
    } as never);
    await settled(stdout);
    assert.match(stdout.lastFrame, /12%/, "前提：1M 窗口下 12 万 token 是 12%");

    // 换到一个 128K 的模型：同样的用量，实际已经 94%。
    handle.setContextWindow(128_000);
    await settled(stdout);

    assert.match(
      stdout.lastFrame,
      /9[0-9]%/,
      "🔴 分母没跟着换 —— 显示 12% 而实际已经 94%，会毫无预警地撞穿窗口",
    );
    assert.doesNotMatch(stdout.lastFrame, /\b12%/, "旧分母算出来的百分比不许还留着");
    instance.unmount();
  });

  test("🔴 权限模式变了要跟着变（进计划模式还写着「接受编辑」比不显示更坏）", async () => {
    const { stdout, instance, getHandle } = renderApp({ permissionMode: "接受编辑" });
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.setPermissionMode("计划模式");
    await settled(stdout);

    assert.match(stdout.lastFrame, /计划模式/, "🔴 推了不变 = 状态栏在说过期的话");
    instance.unmount();
  });

  test("上下文进度条画得出来，且带百分比", async () => {
    const { stdout, instance, getHandle } = renderApp({ contextWindow: 100_000 });
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({
      kind: "usage",
      usage: {
        inputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 20_000,
        incomplete: false,
        costCny: 0.1,
        modelAlias: "甲",
      },
    });
    await settled(stdout);

    assert.match(stdout.lastFrame, /上下文/);
    assert.match(stdout.lastFrame, /━/, "进度条本体要在");
    assert.match(stdout.lastFrame, /\b20%/, "20K/100K = 20%");
    instance.unmount();
  });

  test("🔴 进度条定宽——防布局抖动（那条不变式）", async () => {
    const widths: number[] = [];
    for (const used of [0, 12_345, 99_999]) {
      const { stdout, instance, getHandle } = renderApp({ contextWindow: 100_000 });
      await settled(stdout);
      getHandle()?.pushEvent({
        kind: "usage",
        usage: {
          inputTokens: used,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: used,
          incomplete: false,
          costCny: 0,
          modelAlias: "甲",
        },
      });
      await settled(stdout);
      const line = stdout.lastFrame.split("\n").find((l) => l.includes("上下文")) ?? "";
      widths.push((line.match(/━/g) ?? []).length);
      instance.unmount();
    }
    assert.deepEqual(
      new Set(widths).size,
      1,
      `🔴 进度条字符数随用量变了（${widths.join("/")}）——整行会跟着跳`,
    );
  });

  test("快捷键提示要在（做了不说等于没做）", async () => {
    const { stdout, instance } = renderApp();
    await settled(stdout);
    assert.match(stdout.allText, /发送/);
    assert.match(stdout.allText, /命令/);
    instance.unmount();
  });
});

describe("🔴 第 216 项 · 启动横幅", () => {
  test("🔴 横幅不带 ⚠ 前缀——那是 notice 那一档的（「就绪」顶个警告号完全不对）", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushHistory("banner", "Tide v2.0.0\ndeepseek-v4-pro · 1.0M 窗口 · 每次确认\nC:\项目");
    await settled(stdout);

    const text = stdout.allText;
    assert.match(text, /Tide v2\.0\.0/);
    assert.match(text, /deepseek-v4-pro/);
    const bannerLine = text.split("\n").find((l) => l.includes("Tide v2.0.0")) ?? "";
    assert.doesNotMatch(
      bannerLine,
      new RegExp(levelPrefix(buildTheme(ColorDepth.None), "warn").trim() || "⚠"),
      "🔴 横幅顶着 ⚠ 就说明走错档了（复用了 notice）",
    );
    instance.unmount();
  });

  test("水母点阵画得出来，且和信息并排", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    getHandle()?.pushHistory("banner", "Tide v2.0.0\n模型 · 窗口\nC:\项目");
    await settled(stdout);

    // 伞盖那一行的特征字符。
    assert.match(stdout.allText, /⣠⡴⠶⠶⢦⣄/, "水母没画出来");
    instance.unmount();
  });
});

/**
 * 🔴 第 220 项 · 权限弹窗和选择器同时开着时，弹窗必须看得见
 *
 * 这两处的优先级曾经是**反的**：
 *   · 渲染（`picker ? PickerView : …`）——选择器接管整个活动区
 *   · 键盘（`useInput` 里 `if (permission)` 排在 `if (picker)` 前面）——归弹窗
 *
 * 于是两个同时开着的时候：**屏幕上只有选择器，而回车打到了看不见的弹窗上**，
 * `permissionChoice` 默认 0 就是「这次允许」。
 * 你以为在选面板里的东西，实际批准了一条从没看见过的命令。
 */
describe("🔴 第 220 项 · 权限弹窗不许被选择器盖住", () => {
  test("🔴 两个同时开着时，屏幕上要看得见那条命令", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    // ① 先开一个选择器（模拟回合中敲了 /memory 之类）
    handle.openPicker({
      title: "记忆面板",
      options: [
        { value: "a", label: "选项甲" },
        { value: "b", label: "选项乙" },
      ],
      onChoose: () => ({ kind: "notice", text: "选了" }),
    });
    await settled(stdout);
    assert.match(stdout.lastFrame, /记忆面板/, "前提：选择器确实画出来了");

    // ② 权限请求随后到达
    void handle.askPermission({
      toolName: "run_command",
      summary: "跑命令：rm -rf C:/重要目录",
      reason: "没有匹配的规则",
      forbidAlways: false,
      immune: false,
    });
    await settled(stdout);

    const frame = stdout.lastFrame;
    assert.match(
      frame,
      /重要目录/,
      "🔴 弹窗被选择器盖住了——回车会批准一条你从没看见过的命令",
    );
    assert.match(frame, /这次允许/, "选项也要看得见，不然不知道回车是什么意思");

    instance.unmount();
  });

  test("🔴 回车批的是弹窗，而弹窗此刻确实在屏幕上（键盘和渲染同向）", async () => {
    const { stdout, instance, stdin, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    let pickerChosen = false;
    handle.openPicker({
      title: "记忆面板",
      options: [{ value: "a", label: "选项甲" }],
      onChoose: () => {
        pickerChosen = true;
        return { kind: "notice", text: "选了" };
      },
    });
    await settled(stdout);

    const answer = handle.askPermission({
      toolName: "run_command",
      summary: "跑命令：rm -rf C:/重要目录",
      reason: "没有匹配的规则",
      forbidAlways: false,
      immune: false,
    });
    await settled(stdout);

    // 敲回车——按键归谁，屏幕上就该是谁。
    await press(stdin, stdout, KEY.enter);
    const decided = await answer;

    assert.equal(decided, "allow_once", "键盘归弹窗（这一半本来就是对的）");
    assert.equal(pickerChosen, false, "选择器不该同时也被选中");

    instance.unmount();
  });

  test("只有选择器、没有权限请求时，选择器照常接管活动区（回归）", async () => {
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.openPicker({
      title: "记忆面板",
      options: [{ value: "a", label: "选项甲" }],
      onChoose: () => ({ kind: "notice", text: "选了" }),
    });
    await settled(stdout);
    assert.match(stdout.lastFrame, /记忆面板/);

    instance.unmount();
  });

  test("🔴 只有权限请求时，状态条不许跟着消失", async () => {
    /**
     * 修这条 bug 的第一版是给弹窗另画一层浮层把整个活动区替掉——
     * 而活动区里除了弹窗还装着流式正文、待办和**状态条**。
     * 那样改法弹窗一出来状态条就没了，等于用一个 bug 换另一个。
     */
    const { stdout, instance, getHandle } = renderApp();
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    void handle.askPermission({
      toolName: "run_command",
      summary: "跑命令：ls",
      reason: "没有匹配的规则",
      forbidAlways: false,
      immune: false,
    });
    await settled(stdout);

    assert.match(stdout.lastFrame, /这次允许/, "前提：弹窗在");
    assert.match(stdout.lastFrame, /测试模型/, "🔴 状态条被弹窗顶掉了");

    instance.unmount();
  });
});

/**
 * 🔴 第 220 项 · 状态条在窄终端上不许丢字
 *
 * 第二行的注释早就写着「两段加起来在 100 列就溢出，Ink 会把内容压没」，
 * 而**第一行没照着拆**——它挂着一段最长 60 字的 `detail`，
 * 80 列下左方括号被挤掉、末字被替换成空格静默消失。
 *
 * 🔴 现有的状态条测试固定 100 列 + 短模型名 + 无 detail，
 * **正好避开了出事的那一档**——绿灯但没测到。
 */
describe("🔴 第 220 项 · 状态条在 80 列不许丢字", () => {
  /** 生产里真会出现的几种 detail（重试、压缩、跑工具）。 */
  const DETAILS = [
    "第 1 次重试（等 2 秒）：请求超时",
    "回合末·闲了一阵，提前清一轮",
    "npm run build -- --watch --verbose 正在跑第三步",
  ];

  for (const columns of [80, 100]) {
    for (const detail of DETAILS) {
      test(`🔴 ${columns} 列 + detail「${detail.slice(0, 12)}…」：模型名和项目名要完整`, async () => {
        const { stdout, instance, getHandle } = renderApp({
          model: "deepseek-v4-pro",
          project: "tide本体",
          permissionMode: "每次确认",
        });
        stdout.columns = columns;
        await settled(stdout);
        const handle = getHandle();
        assert.ok(handle);

        handle.pushEvent({ kind: "turn_state", state: TurnState.Thinking, detail });
        await settled(stdout);

        const frame = stdout.lastFrame;
        assert.match(frame, /\[deepseek-v4-pro/, "🔴 左方括号或模型名被挤没了");
        assert.match(frame, /每次确认\]/, "🔴 右方括号被挤没了");
        assert.match(frame, /tide本体/, "🔴 项目名被挤没了");

        instance.unmount();
      });
    }
  }

  test("🔴 80 列下上下文那一行也要完整（第二行早就拆过，别回退）", async () => {
    const { stdout, instance, getHandle } = renderApp({
      model: "deepseek-v4-pro",
      project: "tide本体",
    });
    stdout.columns = 80;
    await settled(stdout);
    const handle = getHandle();
    assert.ok(handle);

    handle.pushEvent({
      kind: "usage",
      usage: { inputTokens: 8500, outputTokens: 0, totalTokens: 8500 } as UsageReport,
    });
    await settled(stdout);

    assert.match(stdout.lastFrame, /8\.5K \/ 128\.0K/, "🔴 用量整段消失了");

    instance.unmount();
  });
});

/**
 * 🔴 **notice / error 是纯文本渲染——文案里不许出现 markdown 粗体。**
 *
 * `ui/app.ts` 里只有**模型输出**那一档过 `Markdown` 组件，`notice` / `error`
 * 是裸的 `<Text>`。所以文案里写 `**重点**`，用户在终端上看到的就是**两个星号**。
 *
 * 2026-08-01 全量 review 查出 5 处，违反《交接文档》「写文档和说话的要求」里那条
 * 「不堆代码符号和工具代号」（项目主人 没有计算机基础）。
 *
 * 🔴 **只能靠扫源码**：渲染成功、测试全绿，星号照样在屏幕上。
 * 扫的是**产出用户可见文案的那几个文件**，不扫发给模型的提示词——
 * 那些该用 markdown，模型读得懂。
 */
describe("🔴 用户可见文案里不许有 markdown 粗体（notice/error 是纯文本）", () => {
  /**
   * 🔴 **2026-08-04（第 254 项）判据从「清单」改成「整个目录」。**
   *
   * 原来这里硬编码着四个文件名。那意味着**新加一条命令就会漏掉**——
   * 而新命令恰恰是最可能写 `**` 的地方（刚写完文案、还没被这条规矩教育过）。
   * 第 254 项加 `/provider`、`/addmodel`、`/reset` 时就当场漏了三个文件，
   * 全量测试照样绿。
   *
   * 扫整个 `src/commands/`：那一层的职责就是产出用户可见文案。
   * **不扫提示词模板**（`src/prompt/`）——那些该用 markdown，模型读得懂。
   */
  const FILES = [
    ...readdirSync("src/commands")
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => `src/commands/${f}`),
    "src/app/onboarding.ts",
  ];

  for (const file of FILES) {
    test(`${file} 的字符串字面量里没有 **`, () => {
      const lines = readFileSync(file, "utf8").split("\n");
      const bad: string[] = [];
      for (const [i, line] of lines.entries()) {
        const trimmed = line.trimStart();
        // 注释里可以随便写——那是给人读的源码，不是给终端渲染的文案。
        if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
          continue;
        }
        for (const m of line.matchAll(/"([^"]*)"|`([^`]*)`/g)) {
          const text = m[1] ?? m[2] ?? "";
          if (text.includes("**")) bad.push(`${i + 1}: ${line.trim().slice(0, 90)}`);
        }
      }
      assert.deepEqual(bad, [], "🔴 这些文案会在终端上显示成两个星号");
    });
  }
});

/**
 * 🔴 **源码里不许直接放不可见字符**（坑 11）——2026-08-04 第四轮补的这条闸。
 *
 * `core/untrusted.ts` 开头早就立了这条规矩、还给了 `ZWSP` 常量：
 * 「写成转义，别在源码里直接放这个字符（源码里的不可见字符会让 grep、diff、
 * 代码审查全部失灵，改的人根本看不见它在那）」。
 *
 * 🔴 **而立规矩的那个文件自己就破了一次**（`untrusted.ts` 的 `replaceAll("］", "]<零宽>")`），
 * `ui/markdown-fuzz.test.ts` 里还有一条注释写着"同样用转义写法"、正文却是裸字符。
 * 三处全是一个形状：**规矩写在注释里，没有任何东西在验它**。这条就是来验它的。
 *
 * ⚠️ 只扫**行内**的不可见字符，不管文件开头的 BOM——那是文件编码，不是代码。
 */
describe("🔴 源码里不许直接放不可见字符（坑 11：grep 和 diff 会瞎）", () => {
  const INVISIBLE: Array<{ cp: number; name: string }> = [
    { cp: 0x200b, name: "零宽空格 U+200B" },
    { cp: 0x200c, name: "零宽非连接符 U+200C" },
    { cp: 0x200d, name: "零宽连接符 U+200D" },
    { cp: 0x2060, name: "词连接符 U+2060" },
  ];

  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? walk(`${dir}/${e.name}`)
        : e.name.endsWith(".ts")
          ? [`${dir}/${e.name}`]
          : [],
    );
  }

  test("🔴 全库 .ts 一个裸的零宽字符都不许有", () => {
    const bad: string[] = [];
    for (const file of walk("src")) {
      const lines = readFileSync(file, "utf8").split("\n");
      for (const [i, line] of lines.entries()) {
        // 文件开头的 BOM 不算——那是编码标记，不是有人在代码里放了个隐形字符。
        const subject = i === 0 ? line.replace(/^﻿/, "") : line;
        for (const { cp, name } of INVISIBLE) {
          if (subject.includes(String.fromCharCode(cp))) {
            bad.push(`${file}:${i + 1} 有${name}——改成转义写法（\\u${cp.toString(16)}）`);
          }
        }
      }
    }
    assert.deepEqual(bad, [], "🔴 源码里有看不见的字符，改的人根本不知道它在那");
  });
});

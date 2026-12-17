/**
 * 终端能力探测的测试 —— 第 171 项
 *
 * 决策原文要的诊断出口：**终端类型／色深／剪贴板可用性／Shift+Enter 是否可区分**，
 * 并入第 97 项首启向导第二步。
 *
 * 🔴 这里最要紧的两条：
 *   ① **探测不许起进程、不许往终端写字节**——`doctor` 会跑在管道里
 *   ② **探不出来就说"说不准"**，不许猜成"能区分"（用户会照着它排除掉真正的原因）
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-probe-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { probeTerminal, formatTerminalProbe, hasShiftEnterBinding } = await import("./terminal-probe.ts");
const { detectClipboard, ClipboardPath } = await import("../input/clipboard.ts");

const temps: string[] = [dataRoot];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

/** 改一段环境变量跑一次，跑完原样还回去。 */
function withEnv<T>(patch: Record<string, string | undefined>, run: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return run();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("🔴 第 171 项 · 剪贴板三路径", () => {
  test("三条路都要报出来，不管走不走得通", () => {
    const cap = detectClipboard();
    assert.deepEqual(
      cap.paths.map((p) => p.path),
      [ClipboardPath.Native, ClipboardPath.Tmux, ClipboardPath.Osc52],
      "🔴 顺序就是决策原文那个优先级：系统原生 → 复用器缓冲 → 转义序列",
    );
    // 每条都要带原因——只给一个布尔值的话，用户不知道该装什么才能让它可用。
    for (const p of cap.paths) assert.notEqual(p.why.trim(), "", `${p.path} 没给原因`);
  });

  test("🔴 系统原生可用时就走它，哪怕人在 tmux 里（优先级是定死的，不是谁先探到谁赢）", () => {
    /**
     * ⚠️ **第一版这条是恒真的**：拿 `paths.find(p => p.available)` 去比 `chosen`——
     * 那是同一个计算比它自己，把 `nativeReader()` 整个改坏它也照样绿。
     * 反向验证当场戳穿。现在断言的是**具体哪条**。
     */
    const inTmux = withEnv({ TMUX: "/tmp/tmux-1000/default,123,0" }, () => detectClipboard());
    const native = inTmux.paths.find((p) => p.path === ClipboardPath.Native);
    assert.ok(native);

    if (native.available) {
      assert.equal(
        inTmux.chosen,
        ClipboardPath.Native,
        "🔴 决策原文的顺序是「系统原生 → 复用器缓冲 → 转义序列」，原生可用就轮不到 tmux",
      );
    } else {
      // Linux 上没装 xclip/wl-paste 时原生这条真不可用——那才该轮到 tmux。
      assert.equal(inTmux.chosen, ClipboardPath.Tmux, "原生不可用时才该退到复用器缓冲");
    }
  });

  test("在 tmux 里时复用器那条算可用", () => {
    const inTmux = withEnv({ TMUX: "/tmp/tmux-1000/default,123,0" }, () => detectClipboard());
    const tmuxPath = inTmux.paths.find((p) => p.path === ClipboardPath.Tmux);
    assert.equal(tmuxPath?.available, true);

    const outside = withEnv({ TMUX: undefined }, () => detectClipboard());
    assert.equal(
      outside.paths.find((p) => p.path === ClipboardPath.Tmux)?.available,
      false,
    );
  });

  test("🔴 OSC 52 这条不许说死「可用」——很多终端只许写不许读", () => {
    /**
     * ⚠️ **第一版这条整段没执行过**：断言罩在 `if (osc.available)` 里，
     * 而测试环境的 stdout 是管道、`isTTY` 是假的，那一支永远进不去。
     * 反向验证当场戳穿（把措辞改成硬邦邦的"可用"，它照样绿）。
     *
     * 现在**把 isTTY 顶成真**，逼它走进那一支。
     */
    const stdout = process.stdout as unknown as { isTTY?: boolean };
    const saved = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const osc = withEnv({ TERM: "xterm-256color" }, () =>
        detectClipboard().paths.find((p) => p.path === ClipboardPath.Osc52),
      );
      assert.ok(osc);
      assert.equal(osc.available, true, "前提：顶成 TTY 之后这条该算「可以试」");
      assert.match(
        osc.why,
        /试/,
        "🔴 探不出来就得说清要试过才算数——不少终端只许写不许读，给个假的确定会让人白排查",
      );
    } finally {
      if (saved !== undefined) Object.defineProperty(process.stdout, "isTTY", saved);
      else delete stdout.isTTY;
    }
  });
});

describe("🔴 第 171 项 · 终端能力探测", () => {
  test("四样都在（决策原文点名的那四样）", () => {
    const p = probeTerminal();
    assert.notEqual(p.terminal.trim(), "", "终端类型");
    assert.ok(typeof p.colorDepth === "string", "色深");
    assert.ok(Array.isArray(p.clipboard.paths), "剪贴板可用性");
    assert.ok("distinguishable" in p.shiftEnter, "Shift+Enter 是否可区分");
  });

  test("认得出 Windows Terminal；认不出来时如实说认不出", () => {
    assert.match(
      withEnv({ WT_SESSION: "abc" }, () => probeTerminal()).terminal,
      /Windows Terminal/,
    );
    const unknown = withEnv(
      { WT_SESSION: undefined, TERM_PROGRAM: undefined, TERM: undefined, KITTY_WINDOW_ID: undefined },
      () => probeTerminal(),
    );
    assert.match(unknown.terminal, /认不出/, "🔴 认不出就说认不出，别硬编一个名字");
  });

  test("🔴 不是 Windows Terminal 时是「说不准」，不是「能区分」", () => {
    /**
     * 报一个乐观的假结论最坑：用户配不上多行输入时，
     * 会**照着这份诊断把真正的原因排除掉**。
     */
    const p = withEnv({ WT_SESSION: undefined }, () => probeTerminal());
    assert.equal(p.shiftEnter.distinguishable, undefined, "🔴 探不出来就是 undefined");
    assert.ok(p.shiftEnter.fix !== undefined, "说不准的时候要给下一步怎么办");
  });

  test("Windows Terminal 设置里绑了 shift+enter → 认得出来", () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-wt-"));
    temps.push(dir);
    const file = join(dir, "settings.json");

    writeFileSync(file, JSON.stringify({ actions: [] }), "utf8");
    assert.equal(hasShiftEnterBinding(file), false, "没绑");

    writeFileSync(
      file,
      JSON.stringify({ actions: [{ command: { action: "sendInput", input: "\n" }, keys: "shift+enter" }] }),
      "utf8",
    );
    assert.equal(hasShiftEnterBinding(file), true, "绑了");
  });

  test("🔴 设置文件解析不了 = 说不准，不是「没绑」", () => {
    /**
     * Windows Terminal 的设置允许块注释，我们只去行注释。
     * 解析失败当成"没绑"的话，`tide setup` 会去写一个**已经绑过**的绑定，
     * 或者告诉用户"你没配"——两种都是错的。
     */
    const dir = mkdtempSync(join(tmpdir(), "tide-wt-bad-"));
    temps.push(dir);
    const file = join(dir, "settings.json");
    writeFileSync(file, "{ /* 块注释 */ \"actions\": [] }", "utf8");

    assert.equal(hasShiftEnterBinding(file), undefined);
  });

  test("文件不存在时是「说不准」，不炸", () => {
    assert.equal(hasShiftEnterBinding(join(tmpdir(), "根本没有这个文件-第171项.json")), undefined);
  });
});

describe("🔴 第 171 项 · 诊断的渲染只有一份", () => {
  test("四样都渲染得出来，且三条剪贴板路径逐条列出", () => {
    const text = formatTerminalProbe(probeTerminal()).join("\n");
    assert.match(text, /终端/);
    assert.match(text, /色深/);
    assert.match(text, /剪贴板/);
    assert.match(text, /Shift\+Enter/);
    // 🔴 只说"选中了哪条"的话，用户没法判断该装什么才能让别的路可用。
    assert.match(text, /系统原生/);
    assert.match(text, /复用器缓冲/);
    assert.match(text, /OSC 52/);
  });

  test("说不准的时候要显示 `?`，不是 ✓ 也不是 ✗", () => {
    const text = withEnv({ WT_SESSION: undefined }, () =>
      formatTerminalProbe(probeTerminal()).join("\n"),
    );
    assert.match(text, /Shift\+Enter\s+\?/);
  });
});

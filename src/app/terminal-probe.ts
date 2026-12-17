/**
 * 终端能力探测 —— 第 171 项
 *
 * 决策原文：**做一个终端能力探测的诊断出口**，输出
 * **终端类型／色深／剪贴板可用性／Shift+Enter 是否可区分**，
 * 并入第 97 项首启向导第二步。
 *
 * 形态是一张状态表：终端／复用器／色深／主题可用性／剪贴板，
 * **外加修复建议**。「修复建议」那半不能省——
 * 只报状态不给办法，用户看完还是不知道该干什么。
 *
 * ## 🔴 为什么它和第 97 项绑在一起
 *
 * 决策原文：「**诊断出口与第 97 项直接相关**：帮你配 Shift+Enter 之前，
 * 得先知道终端是什么、当前能不能区分——第 38 项那条
 * "自动配置失败必须明确报出来"正需要它来判断」。
 *
 * 所以渲染只有**这一份**，`doctor` 和向导第二步共用。
 * 两处各写一遍的下场是它们慢慢说不一样的话，而用户看的是同一件事。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ColorDepth, detectColorDepth } from "../ui/theme.ts";
import { detectClipboard, ClipboardPath, type ClipboardCapability } from "../input/clipboard.ts";

export interface ShiftEnterStatus {
  /**
   * 能不能区分 Shift+Enter 和 Enter。
   * `undefined` = **说不准**（探不出来的终端）——不许猜成 true 或 false。
   */
  distinguishable: boolean | undefined;
  why: string;
  /** 说不准或者不行时，下一步该干什么。 */
  fix?: string;
}

export interface TerminalProbe {
  terminal: string;
  /** 终端复用器（tmux／screen）。没有就是 undefined。 */
  multiplexer: string | undefined;
  colorDepth: ColorDepth;
  clipboard: ClipboardCapability;
  shiftEnter: ShiftEnterStatus;
}

/** 认一下这是什么终端。认不出就如实说"认不出"，别硬编一个名字。 */
function detectTerminal(): string {
  const env = process.env;
  if (env["WT_SESSION"] !== undefined) return "Windows Terminal";
  if (env["TERM_PROGRAM"] !== undefined && env["TERM_PROGRAM"] !== "") {
    const version = env["TERM_PROGRAM_VERSION"];
    return version === undefined ? env["TERM_PROGRAM"] : `${env["TERM_PROGRAM"]} ${version}`;
  }
  if (env["KITTY_WINDOW_ID"] !== undefined) return "kitty";
  if (env["ALACRITTY_WINDOW_ID"] !== undefined) return "Alacritty";
  if (env["ConEmuPID"] !== undefined) return "ConEmu";
  if (env["VSCODE_INJECTION"] !== undefined) return "VS Code 内置终端";
  const term = env["TERM"];
  if (term !== undefined && term !== "") return `TERM=${term}`;
  return "认不出（TERM 和 TERM_PROGRAM 都没设）";
}

function detectMultiplexer(): string | undefined {
  if (process.env["TMUX"] !== undefined && process.env["TMUX"] !== "") return "tmux";
  if (process.env["STY"] !== undefined && process.env["STY"] !== "") return "GNU screen";
  return undefined;
}

/**
 * Windows Terminal 的设置文件在哪。
 *
 * 🔴 **这一份是唯一的**：`onboarding.ts` 的 `configureShiftEnter` 写它、这里读它。
 * 两处各写一遍候选路径，会出现"探测说没配、配置器写到另一个文件"这种对不上的情况。
 */
export function windowsTerminalSettingsFile(): string | undefined {
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData === undefined || localAppData === "") return undefined;
  const candidates = [
    join(localAppData, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"),
    join(localAppData, "Microsoft", "Windows Terminal", "settings.json"),
  ];
  return candidates.find((f) => existsSync(f));
}

/**
 * 🔴 **把 Windows Terminal 的设置文本解析成对象，只此一份**（2026-08-04 第四轮）。
 *
 * WT 的设置是 JSONC——**允许 `//` 行注释**，而 `JSON.parse` 不认。所以要先剥注释。
 *
 * ## 为什么这一条也得收进来
 *
 * 第 248 项收掉了「路径」和「判据」两份，**独独漏了解析这一份**：
 * `onboarding.ts` 的配置器和这里的探测器各写了一遍
 * `JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""))`。只改一处的后果很具体——
 * 比如哪天加上块注释（斜杠星号那种）的支持：探测器说「已经配好了」，
 * 配置器却报「设置文件不是合法 JSON」，**用户看到的是"配了没生效"**，
 * 没人会想到是两份解析分叉了。
 *
 * @returns 解析不了返回 `undefined`——那是**说不准**，不是"没配"。
 */
export function parseWindowsTerminalSettings(
  raw: string,
): { actions?: unknown[]; keybindings?: unknown[] } | undefined {
  try {
    return JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as {
      actions?: unknown[];
      keybindings?: unknown[];
    };
  } catch {
    return undefined;
  }
}

/**
 * 🔴 **「配没配 shift+enter」的判据，只此一份** —— 第 248 项。
 *
 * ## 为什么要单独抽出来
 *
 * 2026-08-04 第三轮 review 的「重复实现专项」查出：这个判据有两份。
 * 这里扫 `actions` **和** `keybindings` 两个数组，而 `onboarding.ts` 的配置器
 * **只扫 `actions`**。后果很具体，且在新版 Windows Terminal 上**必然发生**——
 * 新版把两件事拆开写：`actions` 里只有动作定义（没有 `keys` 字段），
 * 按键绑在 `keybindings` 里。于是：
 *
 * · `doctor` / 向导扫两个数组 → 找得到 → 说「已经配好了」
 * · 配置器只扫 `actions` → 找不到 → **再往 `actions` 追加一条重复绑定**
 *
 * ⚠️ **这是同一个坑高了一层地复发**：`onboarding.ts` 那边的注释已经起誓
 * 「候选**路径**只有一份」——路径确实统一了，**判据没有**。
 * 所以这次连判据一起收：两边都调这个函数，谁都不许再自己写一遍 `.keys === "shift+enter"`。
 */
export function shiftEnterBoundIn(settings: {
  actions?: unknown[];
  keybindings?: unknown[];
}): boolean {
  const lists = [settings.actions, settings.keybindings].filter(Array.isArray) as unknown[][];
  return lists.some((list) =>
    list.some(
      (a) => typeof a === "object" && a !== null && (a as { keys?: string }).keys === "shift+enter",
    ),
  );
}

/** Windows Terminal 的设置里有没有那条 shift+enter 绑定。 */
export function hasShiftEnterBinding(file: string): boolean | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  // 解析走公共那一份（见 `parseWindowsTerminalSettings`）；
  // 解析不了就是**说不准**，不是"没配"。
  const settings = parseWindowsTerminalSettings(raw);
  if (settings === undefined) return undefined;
  return shiftEnterBoundIn(settings);
}

function probeShiftEnter(): ShiftEnterStatus {
  if (process.env["WT_SESSION"] === undefined) {
    /**
     * 🔴 不是 Windows Terminal 就**说不准**，不许报"能区分"。
     *
     * 终端太多，能不能区分 Shift+Enter 取决于它发不发 CSI-u／modifyOtherKeys。
     * 报一个乐观的假结论，用户配不上多行输入时会**照着这份诊断排除掉真正的原因**。
     */
    const isMac = process.platform === "darwin";
    return {
      distinguishable: undefined,
      why: isMac
        ? "macOS 终端对 Shift+Enter 的发送方式不统一，这里探不出来"
        : "不是 Windows Terminal，这里探不出来",
      fix: isMac
        ? "在输入框里试 Shift+Enter（也可试 Option+Enter）：能换行就是可用；Tide 两种都接受"
        : "在输入框里按一次 Shift+Enter：能换行就是可区分的",
    };
  }

  const file = windowsTerminalSettingsFile();
  if (file === undefined) {
    return {
      distinguishable: false,
      why: "在 Windows Terminal 里，但找不到它的设置文件",
      fix: "跑 `tide setup` 走一遍第二步，它会给手动配置的办法",
    };
  }

  const bound = hasShiftEnterBinding(file);
  if (bound === undefined) {
    return {
      distinguishable: undefined,
      why: `读不了或解析不了 ${file}（可能有块注释）`,
      fix: "手动看一眼设置里有没有 shift+enter 的绑定",
    };
  }
  return bound
    ? { distinguishable: true, why: "Windows Terminal 里已经绑了 shift+enter" }
    : {
        distinguishable: false,
        why: "Windows Terminal 默认不区分 Shift+Enter 和 Enter，且还没绑",
        fix: "跑 `tide setup`，第二步能帮你写进去",
      };
}

export function probeTerminal(): TerminalProbe {
  return {
    terminal: detectTerminal(),
    multiplexer: detectMultiplexer(),
    colorDepth: detectColorDepth(),
    clipboard: detectClipboard(),
    shiftEnter: probeShiftEnter(),
  };
}

const DEPTH_TEXT: Record<ColorDepth, string> = {
  [ColorDepth.TrueColor]: "真彩色（24 位）",
  [ColorDepth.Ansi256]: "256 色",
  [ColorDepth.Ansi16]: "16 色",
  [ColorDepth.None]: "无色",
};

const PATH_TEXT: Record<ClipboardPath, string> = {
  [ClipboardPath.Native]: "系统原生",
  [ClipboardPath.Tmux]: "复用器缓冲",
  [ClipboardPath.Osc52]: "转义序列 OSC 52",
};

/**
 * 渲染成给人看的几行。**`doctor` 和首启向导共用这一份。**
 *
 * @param indent 前缀空格。`doctor` 用两格，向导用两格，留个口子省得以后各改各的。
 */
export function formatTerminalProbe(probe: TerminalProbe, indent = "  "): string[] {
  const lines: string[] = [];
  lines.push(`${indent}终端          ${probe.terminal}`);
  lines.push(`${indent}复用器        ${probe.multiplexer ?? "没有"}`);
  lines.push(`${indent}色深          ${DEPTH_TEXT[probe.colorDepth]}`);

  const chosen = probe.clipboard.chosen;
  lines.push(
    `${indent}剪贴板        ${chosen === undefined ? "✗ 三条路都走不通" : `✓ 走「${PATH_TEXT[chosen]}」`}`,
  );
  /**
   * 三条逐条列出来——只说"哪条被选中"的话，用户没法判断该装什么。
   *
   * ⚠️ 用分隔符不用列对齐：这些标签**中英混排**，全角字占两列，
   * 按字符数 `padEnd` 出来是歪的，而按显示宽度对齐要另造一个宽度函数——
   * 为了对齐三行字造那个不值当。
   */
  for (const p of probe.clipboard.paths) {
    lines.push(`${indent}    ${p.available ? "✓" : "·"} ${PATH_TEXT[p.path]} —— ${p.why}`);
  }

  const se = probe.shiftEnter;
  const mark = se.distinguishable === true ? "✓" : se.distinguishable === false ? "✗" : "?";
  lines.push(`${indent}Shift+Enter   ${mark} ${se.why}`);
  if (se.fix !== undefined) lines.push(`${indent}    → ${se.fix}`);

  return lines;
}

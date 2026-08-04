/**
 * 活动区配色 —— 第 92 项 + 第 150 项
 *
 * 第 92 项：**只有底部自绘的活动区需要自带配色**——已完成的内容写进终端原生滚动区、
 * 沿用终端自己的配色。不做可切换主题系统。
 *
 * 第 150 项：启动时把终端颜色能力量化成**三档**（真彩色／256 色／16 色），
 * 并认 `NO_COLOR` 环境变量；**16 色档下那套四档蓝塌成一档**，靠字重和前缀维持层级。
 * 🔴 这是第 92 项的前置：不提前定好退法，到了 16 色终端上四档深蓝会糊成一片。
 *
 * ⚠️ 具体色值**是提案不是决策**——《交接文档》第五节写明原型图里的配色、
 * 水母 logo、启动首页三样要另行拍板落账。这里先给一套克制的默认值，等 项目主人 拍。
 */

export const ColorDepth = {
  TrueColor: "truecolor",
  Ansi256: "ansi256",
  Ansi16: "ansi16",
  None: "none",
} as const;

export type ColorDepth = (typeof ColorDepth)[keyof typeof ColorDepth];

/** 第 150 项：启动时量化终端的颜色能力。 */
export function detectColorDepth(): ColorDepth {
  // NO_COLOR 是跨工具的通行约定，优先级最高。
  if (process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "") {
    return ColorDepth.None;
  }
  /**
   * `FORCE_COLOR` 是和 `NO_COLOR` 配套的通行约定，**两个方向都要认**。
   *
   * 🔴 **这里曾经只认 `"0"`（关），不认开**（2026-07-31 审出来的）。
   * 非对称的后果是：管道／子进程里没有 TTY，一律掉进下面那句 `None`，
   * 设了 `FORCE_COLOR=1` 也没用——而 `highlight.test.ts` 整个文件的前提
   * 就叫「子进程**强制开色**，结论与跑法无关」。那个前提当时是假的：
   * 它拿到的其实是 `None`，只不过 `highlightCode` 当时漏判了 `None`，
   * **两个 bug 恰好互相抵消**，测试就一直是绿的。
   *
   * 档位按业界惯例：1＝16 色，2＝256 色，3＝真彩色。
   */
  const force = process.env["FORCE_COLOR"];
  if (force === "0") return ColorDepth.None;
  if (force === "1") return ColorDepth.Ansi16;
  if (force === "2") return ColorDepth.Ansi256;
  if (force === "3") return ColorDepth.TrueColor;

  if (!process.stdout.isTTY) return ColorDepth.None;

  const colorterm = process.env["COLORTERM"]?.toLowerCase() ?? "";
  if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return ColorDepth.TrueColor;

  // Windows Terminal 支持真彩色（第 38 项已实测本机跑在 WT 上）。
  if (process.env["WT_SESSION"]) return ColorDepth.TrueColor;

  const term = process.env["TERM"]?.toLowerCase() ?? "";
  if (term.includes("256color")) return ColorDepth.Ansi256;
  if (term === "dumb") return ColorDepth.None;
  return ColorDepth.Ansi16;
}

export interface Theme {
  depth: ColorDepth;
  /** 状态条、边框这类结构性元素。 */
  frame: string | undefined;
  /** 次要信息（路径、计数、耗时）。 */
  muted: string | undefined;
  /** 强调（当前在跑的工具名、模型名）。 */
  accent: string | undefined;
  /** 成功。 */
  ok: string | undefined;
  /** 警告。 */
  warn: string | undefined;
  /** 错误、危险操作。 */
  danger: string | undefined;
  /** 用户自己说的话。 */
  user: string | undefined;
}

/**
 * 🔴 第 150 项的核心：**16 色档下四档蓝塌成一档**。
 *
 * 真彩色档用四档蓝拉开层级（frame/muted/accent 各不同）；
 * 16 色档下它们**全部变成同一个 `blue`**，层级改由字重（bold）和前缀符号维持——
 * 这就是「靠字重和前缀维持层级」的落地。
 */
export function buildTheme(depth: ColorDepth = detectColorDepth()): Theme {
  switch (depth) {
    case ColorDepth.None:
      return {
        depth,
        frame: undefined,
        muted: undefined,
        accent: undefined,
        ok: undefined,
        warn: undefined,
        danger: undefined,
        user: undefined,
      };

    case ColorDepth.Ansi16:
      // 四档蓝在这里塌成一档。
      return {
        depth,
        frame: "blue",
        muted: "gray",
        accent: "blue",
        ok: "green",
        warn: "yellow",
        danger: "red",
        user: "cyan",
      };

    case ColorDepth.Ansi256:
      return {
        depth,
        frame: "#5f87af",
        muted: "#8a8a8a",
        accent: "#5fafd7",
        ok: "#5faf5f",
        warn: "#d7af5f",
        danger: "#d75f5f",
        user: "#87d7d7",
      };

    case ColorDepth.TrueColor:
    default:
      // 四档蓝：frame 最沉、accent 最亮，中间由 muted 承接。
      return {
        depth,
        frame: "#3b5b7a",
        muted: "#7d8794",
        accent: "#6cb6e8",
        ok: "#63c088",
        warn: "#e0b055",
        danger: "#e06c6c",
        user: "#8fd4d4",
      };
  }
}

/**
 * 第 150 项：16 色及以下档位靠**前缀符号**维持层级。
 * 真彩色档色差够用，就不加前缀免得噪。
 */
export function levelPrefix(theme: Theme, level: "info" | "ok" | "warn" | "danger"): string {
  if (theme.depth === ColorDepth.TrueColor || theme.depth === ColorDepth.Ansi256) {
    return level === "info" ? "" : level === "ok" ? "✓ " : level === "warn" ? "⚠ " : "✗ ";
  }
  return level === "info" ? "· " : level === "ok" ? "✓ " : level === "warn" ? "! " : "✗ ";
}

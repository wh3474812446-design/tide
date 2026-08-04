/**
 * 启动横幅 —— 第 216 项
 *
 * 每次启动都落在这一屏：**水母 logo 在左、信息在右并排**，
 * 写进**终端滚动区**（第 0.2 项）——往上翻永远看得到，和别的输出一样归终端管。
 *
 * ## ⚠️ 这个形态是自创的
 *
 * 常见做法是把带 logo 的欢迎屏归在**首启引导**那一栏——跑完一次向导就再也不出现，
 * **不是每次启动**都来一遍。「每次启动都落一屏横幅」没有现成的样子可抄，
 * 是第 216 项自己定的。
 *
 * **排法**（第 216 项原文）：logo 在左、信息在右并排，
 * 第一行名字 + 版本，往下依次模型、目录，再空一行放待办提醒。
 *
 * ## 🔴 不违背 B.6
 *
 * B.6 砍的是**渲染模型输出**的图表和像素图；启动横幅是我们自己写死的一段字符，
 * 两回事。braille 点阵是纯文本，Ink 直接渲染，不挑终端、不需要图形协议（第 98 项）。
 */

import { ColorDepth, type Theme } from "./theme.ts";

/**
 * 水母的色档 —— 项目主人 在《Tide v2 终端界面原型》里定的四档蓝。
 *
 * 触须由 `#3A6490` 往下渐深，所以拆成三档而不是一档。
 */
export const JellyTone = {
  /** 伞盖 */
  Cap: "cap",
  /** 高光 */
  Gloss: "gloss",
  /** 表情 */
  Face: "face",
  /** 裙边 */
  Skirt: "skirt",
  /** 触须（上） */
  Tentacle1: "t1",
  /** 触须（中） */
  Tentacle2: "t2",
  /** 触须（下，最深） */
  Tentacle3: "t3",
} as const;

export type JellyTone = (typeof JellyTone)[keyof typeof JellyTone];

/** 真彩色档的色值。原型里的四档蓝，触须那三档是从 `#3A6490` 往下渐深。 */
const TRUECOLOR: Record<JellyTone, string> = {
  [JellyTone.Cap]: "#5387BA",
  [JellyTone.Gloss]: "#8CB8E8",
  [JellyTone.Face]: "#254A6E",
  [JellyTone.Skirt]: "#4A79A8",
  [JellyTone.Tentacle1]: "#3A6490",
  [JellyTone.Tentacle2]: "#305478",
  [JellyTone.Tentacle3]: "#254A6E",
};

/**
 * 色档降级。
 *
 * 🔴 **16 色档下七档全塌成一个 `blue`**——这不是偷懒，是第 150 项定的：
 * 「四档蓝在 16 色档下塌成一档，层级改由字重和前缀符号维持」。
 * 硬凑近似色的结果是水母变成一坨花的，比单色难看得多。
 */
export function jellyColor(tone: JellyTone, theme: Theme): string | undefined {
  if (theme.depth === ColorDepth.None) return undefined;
  if (theme.depth === ColorDepth.Ansi16) return "blue";
  return TRUECOLOR[tone];
}

export interface JellySegment {
  text: string;
  tone: JellyTone;
}

/**
 * 水母点阵，逐行逐段。**逐字取自原型 HTML**，没有重画。
 *
 * 每行宽 16 个 braille 字符（含 U+2800 空白），所以整块是定宽的——
 * 右边那栏信息不会因为哪一行长短不一而参差。
 */
export const JELLY: ReadonlyArray<readonly JellySegment[]> = [
  [{ text: "⠀⠀⠀⠀⠀⣠⡴⠶⠶⢦⣄⠀⠀⠀⠀⠀", tone: JellyTone.Cap }],
  [{ text: "⠀⠀⠀⣠⠞⠁⠀⠀⠀⠀⠈⠳⣄⠀⠀⠀", tone: JellyTone.Cap }],
  [
    { text: "⠀⠀⣰⠏", tone: JellyTone.Cap },
    { text: "⡄⠞", tone: JellyTone.Gloss },
    { text: "⠀⠀⠀⠀⠀⠀⠹⣆⠀⠀", tone: JellyTone.Cap },
  ],
  [
    { text: "⠀⢠⡟⠀", tone: JellyTone.Cap },
    { text: "⣤⡄⠀⢠⡄⠀⢠⣤", tone: JellyTone.Face },
    { text: "⠀⢻⡄⠀", tone: JellyTone.Cap },
  ],
  [{ text: "⠀⢸⡇⢀⣀⣀⠀⠀⠀⠀⣀⣀⡀⢸⡇⠀", tone: JellyTone.Skirt }],
  [{ text: "⠀⠀⠎⠁⡀⠀⢹⡶⡶⣯⠀⠀⡈⠱⠀⠀", tone: JellyTone.Tentacle1 }],
  [{ text: "⠀⠀⠀⠀⡇⠀⠈⡷⣷⠏⠀⠀⢱⠀⠀⠀", tone: JellyTone.Tentacle1 }],
  [{ text: "⠀⠀⠀⠀⡇⠀⠀⡟⠘⠀⠀⠀⡜⠀⠀⠀", tone: JellyTone.Tentacle2 }],
  [{ text: "⠀⠀⠀⠎⠀⠀⢰⠁⠀⠀⠀⠸⠀⠀⠀⠀", tone: JellyTone.Tentacle2 }],
  [{ text: "⠀⠀⠀⠀⠀⠀⠈⠂⠀⠀⠀⠀⠀⠀⠀⠀", tone: JellyTone.Tentacle3 }],
];

export interface BannerInfo {
  version: string;
  /** 模型别名对应的真实模型名（发给服务端的那个 id）。 */
  model: string;
  /** 上下文窗口，用来写「· 1.0M 窗口」。 */
  contextWindow: number;
  /** 当前权限模式的中文名。 */
  permissionMode: string;
  workspaceRoot: string;
  /**
   * 启动时要提醒的事（信任闸挡下的、钩子问题…）。
   * 🔴 **这些照旧各自单独 notice 一条**，横幅里只放一句摘要——
   * 摘要不许代替原本那几条，否则细节就没了。
   */
  warnings: readonly string[];
}

/**
 * 横幅右栏的文字，逐行。
 *
 * 排法（第 216 项）：第一行名字 + 版本，往下依次模型、目录，
 * 再**空一行**放提醒。
 */
export function bannerLines(info: BannerInfo): string[] {
  const lines = [
    `Tide v${info.version}`,
    `${info.model} · ${formatWindow(info.contextWindow)} 窗口 · ${info.permissionMode}`,
    info.workspaceRoot,
  ];
  if (info.warnings.length > 0) {
    lines.push("");
    lines.push(
      info.warnings.length === 1
        ? (info.warnings[0] as string)
        : `${info.warnings.length} 件事要看一下（见下面几行）`,
    );
  }
  return lines;
}

/** `1000000` → `1.0M`；`128000` → `128K`。窗口写在横幅上得短。 */
export function formatWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

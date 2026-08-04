/**
 * 拉起 MCP 服务器进程的准备工作 —— 第 102 项
 *
 * ## 🔴 Windows 上的裸 `npx`：本项目那条老坑的正解
 *
 * 决策原文点名：**「Windows 下自动把裸 `npx` 解析成 `.cmd` 真身再拉起」**，
 * 并说明「**这正是本项目那条老坑『外部工具走标准输入输出时 npx／npm 必须用
 * `cmd.exe /c` 包一层』的正解**，自动解析比每次手写包装更稳」。
 *
 * 为什么会坑：Windows 上 `npx` 不是可执行文件，是 `npx.cmd`（一个批处理 shim）。
 * `spawn("npx", …)` 不带 shell 会直接 ENOENT；带 `shell: true` 又会引入
 * 命令行注入面和引号地狱。**正解是先把它解析成真身的绝对路径**，
 * 然后照常 spawn——既不用 shell，也不会找不到。
 *
 * 同一个坑对 `npm`、`pnpm`、`yarn`、`node` 这些都成立（前三个都是 `.cmd`）。
 */

import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { log } from "../log/logger.ts";

/** Windows 上可执行文件的后缀，按 `PATHEXT` 的惯例排序。 */
const WINDOWS_EXTS = [".cmd", ".exe", ".bat", ".com", ".ps1"];

/**
 * 在 `PATH` 里找一个命令的真身。找不到返回 undefined（让 spawn 去报它的错）。
 *
 * 只在 Windows 上做这件事——POSIX 上 `npx` 本来就是个真文件，spawn 直接能找到。
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | undefined {
  if (platform !== "win32") return undefined;
  // 已经写了绝对路径或带后缀的，不动它。
  if (isAbsolute(command)) return undefined;
  if (WINDOWS_EXTS.some((ext) => command.toLowerCase().endsWith(ext))) return undefined;
  if (command.includes("/") || command.includes("\\")) return undefined;

  const pathValue = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (dir.trim() === "") continue;
    for (const ext of WINDOWS_EXTS) {
      const candidate = join(dir, `${command}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface LaunchPlan {
  command: string;
  args: string[];
  /** 🔴 解析发生了没有。要留痕——排查"为什么起不来"时这一行很关键。 */
  resolvedFrom?: string;
}

/**
 * 把配置里的 `command` + `args` 变成真正能 spawn 的东西。
 */
export function planLaunch(
  command: string,
  args: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): LaunchPlan {
  const resolved = resolveExecutable(command, env, platform);
  if (resolved === undefined) return { command, args: [...args] };

  log.info("mcp.command_resolved", { from: command, to: resolved });
  return { command: resolved, args: [...args], resolvedFrom: command };
}

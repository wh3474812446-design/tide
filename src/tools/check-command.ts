/**
 * 改完文件同步跑检查命令 —— 第 40 项
 *
 * ## 形状是「跨工具的提醒机制」，来源换成用户自配的命令
 *
 * 常见的做法是在工具层做一个跨工具的「提醒」机制：编辑类工具落盘后**同步等最多 500ms**
 * 排 LSP 诊断，有就把 `<lsp-diagnostics>` 块拼在**同一条 tool_result** 后面。
 * 效果是**模型在收到「已更新」的同一条结果里就看到「第 12 行未声明的变量」**，
 * 不用等下一轮——决策原文的判语：反馈延迟低一整轮。
 *
 * 🔴 我们**不接语言服务器**（那是个独立的大工程，得单独做一整套），
 * 改跑**用户自配的检查命令**拿同样的效果，成本低一个量级。
 * 决策原文明说这条路是**本项目自定的方案**。
 *
 * ## 🔴 一处**有意的**不同：等到跑完，不是等 500 毫秒
 *
 * 500ms 对 LSP 是够的——服务器一直开着，那一下只是"排水"。
 * 而我们这条要**起一个新进程**跑 `npm run typecheck` 之类，500ms 内必然跑不完，
 * 照搬 500ms 的结果是**这个功能永远拿不到任何输出**。
 * 决策原文写的也是「**跑完**把输出拼在后面」，并明说「代价是每次编辑多一条命令的耗时」。
 * 超时只是**吊死保险**，不是节奏控制。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { sealTags } from "../core/untrusted.ts";
import { runCommand } from "./shell.ts";

/** 第 40 项的配置。 */
export interface CheckConfig {
  /** 改完文件要跑的命令。 */
  command: string;
  /** 吊死保险，默认 60 秒。 */
  timeoutMs?: number;
}

/** 默认超时。比 shell 工具那个 120 秒短——它卡在每一次编辑的路上。 */
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;

/** 拼进 tool_result 的输出上限。超了截断并**说出来**。 */
export const MAX_CHECK_OUTPUT_CHARS = 4_000;

/** 从配置里读第 40 项那条命令。写错了当场报错，不静默忽略。 */
export function parseCheckConfig(raw: unknown, source: string): CheckConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TideError(ErrorKind.Configuration, `${source}里的 check 要是一个对象`, {
      guidance: `写成 "check": { "command": "npm run typecheck" }`,
    });
  }
  const obj = raw as Record<string, unknown>;
  const command = obj["command"];
  if (typeof command !== "string" || command.trim() === "") {
    throw new TideError(
      ErrorKind.Configuration,
      `${source}里的 check.command 要是一条非空命令`,
    );
  }
  const timeoutRaw = obj["timeoutMs"];
  if (timeoutRaw !== undefined && (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw))) {
    throw new TideError(ErrorKind.Configuration, `${source}里的 check.timeoutMs 要是一个数字`);
  }
  return {
    command: command.trim(),
    ...(typeof timeoutRaw === "number" ? { timeoutMs: timeoutRaw } : {}),
  };
}

export interface RunCheckOptions {
  config: CheckConfig;
  cwd: string;
  signal: AbortSignal;
}

/**
 * 跑一次检查命令，把要拼进 tool_result 的那段文字给出来。
 *
 * 🔴 **判据是退出码**，这是确定性规则不是模型判断：
 *   - **退出码 0** → 干净，**一个字都不拼**。每次编辑都回一句"检查通过"是纯噪音，
 *     而且那是要花窗口的。
 *   - **非 0** → 有问题，把输出拼上。linter／编译器用非零表示"发现问题"是通行约定。
 *   - **压根没跑起来 / 超时** → **必须说出来**。静默的话用户会以为检查一直在跑，
 *     而实际上一次都没跑成——那比没这个功能更坏。
 *
 * ⚠️ 这条契约要写进文档：**用一条"有问题就返回非零"的命令**。
 * 一条永远返回 0、只把警告打在 stdout 上的命令，在这套判据下等于没配。
 */
export async function runCheckCommand(options: RunCheckOptions): Promise<string | undefined> {
  const { config, cwd, signal } = options;
  const timeoutMs = config.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  let result;
  try {
    result = await runCommand({
      command: config.command,
      cwd,
      shell: "default",
      timeoutMs,
      signal,
    });
  } catch (err) {
    // 跑不起来本身就是要说的事——别把它变成"这次没检查"。
    log.warn("check.run_failed", { error: err instanceof Error ? err.message : String(err) });
    return block(`检查命令没能执行：${err instanceof Error ? err.message : String(err)}`);
  }

  if (result.spawnError !== undefined) {
    /**
     * 🔴 `spawnError` 意味着**一个字节都没执行**（`cwd` 不存在、被杀软拦下、命令名错了）。
     * `shell.ts` 上写着「上层必须当失败处理，不许当'没输出'」——
     * 当成"没输出"的后果是：用户配错了一个字母，此后**每次编辑都以为检查通过了**。
     */
    log.warn("check.spawn_failed", { command: config.command, error: result.spawnError });
    return block(`检查命令没能启动：${result.spawnError}`, config.command);
  }

  if (result.timedOut) {
    log.warn("check.timed_out", { command: config.command, timeoutMs });
    return block(`检查命令跑了 ${Math.round(timeoutMs / 1000)} 秒还没结束，已经掐掉。`, config.command);
  }

  // 干净 → 什么都不拼。
  if (result.exitCode === 0) return undefined;

  const merged = [result.stdout, result.stderr].map((s) => s.trim()).filter((s) => s !== "").join("\n");
  const body =
    merged === ""
      ? `退出码 ${result.exitCode}，但没有任何输出。`
      : truncate(merged);
  return block(body, config.command);
}

/** 超长就截断，**并说明截掉了多少**（不说的话模型会以为问题就这些）。 */
function truncate(text: string): string {
  if (text.length <= MAX_CHECK_OUTPUT_CHARS) return text;
  const cut = text.length - MAX_CHECK_OUTPUT_CHARS;
  return `${text.slice(0, MAX_CHECK_OUTPUT_CHARS)}\n…（还有 ${cut} 个字符没显示，命令行里自己跑一遍看全）`;
}

/**
 * 包成一个带标签的块。
 *
 * 🔴 正文过 `sealTags`：按第 195 项那张「容器三档」表，这一段属于
 * **「拼进带标签的文本」**那一档——检查命令的输出里可能带着我们自己的框架标签
 * （比如它打印了一个含 `<tide-…>` 的文件），不破掉就能伪造框。
 * 只破自己的标签、不动正文里其它尖括号：里面装的是代码和行号，
 * 全换掉会让模型抄出来的 `old_text` 带上替身字符，改文件工具就永远匹配不上。
 */
function block(body: string, command?: string): string {
  const head = command === undefined ? "检查命令" : `检查命令 \`${command}\``;
  return [`<tide-检查结果>`, `${head}：`, sealTags(body), `</tide-检查结果>`].join("\n");
}

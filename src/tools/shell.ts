/**
 * 命令执行 —— 第 22 / 22.1 / 23 / 110 / 111 / 129 / 151 项
 *
 * 第 22 项：命令之间的环境**不延续**（每条命令新开）。这是被平台决定的——
 * 那类"伪持久 shell"的做法只在 Unix 上成立，Windows 上根本没有可持久的状态。
 *
 * 第 22.1 项：Windows 上**加一个独立的 PowerShell 工具**，
 * 两个工具各带地道的语法提示，模型不容易写错。
 *
 * ⭐ 第 110 项：流式输出**按 UTF-8 边界切帧**——约 100ms 一帧、单帧封顶 16KB、
 *    **切剩的半个字符留到下一帧补发，不丢字节**。
 *    🔴 这条不做就是满屏乱码：按字节硬切会把中文字符劈成两半，而 项目主人 全程用中文。
 *
 * ⭐ 第 111 项：Windows 上杀进程要**整树终止**，否则杀掉的只是父进程、
 *    **孙进程变孤儿继续跑**——表现是后台任务越积越多、端口不释放、文件被占用。
 *
 *    ⚠️ 实现手段的偏离（已记进《施工顺序.md》）：决策原文写的是 **Job Object**，
 *    但 Node 没有 Job Object 的原生绑定，要么引 native 附加模块、要么自己写 C++。
 *    这里用 **`taskkill /F /T /PID`** 达成同一目标（/T 就是整棵进程树）——
 *    Windows 自带、零依赖。**目标（整树杀干净）没有打折，只是手段换了。**
 */

import { spawn, type ChildProcess } from "node:child_process";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";

/** 第 23 项：命令超时默认 120 秒（A 类已定）。 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
/** ⭐ 第 110 项：单帧封顶 16KB。 */
export const MAX_FRAME_BYTES = 16 * 1024;
/** ⭐ 第 110 项：约 100 毫秒推一帧。 */
export const FRAME_INTERVAL_MS = 100;
/** 第 129 项：后台任务最长 10 小时。 */
export const MAX_BACKGROUND_MS = 10 * 60 * 60 * 1000;
/** 第 129 项：输出文件超 5GB 杀进程（防 `yes` 这类无限写盘的命令）。 */
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024;
/** 第 129 项：纯等待类命令拦截后允许的最长延时 2 秒。 */
export const MAX_SLEEP_SECONDS = 2;

/**
 * ⭐ 第 110 项的核心：**按 UTF-8 边界切帧的解码器**。
 *
 * `TextDecoder` 的 stream 模式天然处理跨 chunk 的多字节字符——
 * 半个字符会被它留在内部缓冲里，等下一块数据到了再拼完整。
 * 这正是「切剩的半个字符留到下一帧补发，不丢字节」的落地。
 *
 * 在此之上再做一层**按字节数封顶**：解码出来的字符串按 16KB 字节预算切，
 * 切点落在**字符**边界上（JS 字符串按码元切，配合下面的字节计量不会劈开多字节字符）。
 */
export class Utf8FrameSplitter {
  private readonly decoder = new TextDecoder("utf-8");
  private pending = "";

  /** 喂一块原始字节，取回可以安全显示的文本（可能为空——半个字符会被留住）。 */
  push(chunk: Uint8Array): string {
    this.pending += this.decoder.decode(chunk, { stream: true });
    return this.takeFrames();
  }

  /** 流结束时调用，把解码器里剩的东西吐出来。 */
  flush(): string {
    this.pending += this.decoder.decode();
    const out = this.pending;
    this.pending = "";
    return out;
  }

  /** 取出满一帧的部分；不足一帧就先攒着。 */
  private takeFrames(): string {
    if (byteLength(this.pending) <= MAX_FRAME_BYTES) return "";
    // 从头切出不超过 16KB 的一段，切点保证不劈开字符。
    let cut = 0;
    let bytes = 0;
    for (const ch of this.pending) {
      const chBytes = byteLength(ch);
      if (bytes + chBytes > MAX_FRAME_BYTES) break;
      bytes += chBytes;
      cut += ch.length; // 代理对占 2 个码元，用 ch.length 才准
    }
    const frame = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return frame;
  }

  /** 还没凑够一帧、但已经攒着的内容。定时器到点时用它凑帧。 */
  drainPending(): string {
    const out = this.pending;
    this.pending = "";
    return out;
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 🔴 Windows 中文的最后一道保险：**收尾时按真实编码重新解一遍**。
 *
 * 实测（2026-07-27）背景：
 *   命令行参数传给 cmd.exe 时会被转成系统 ANSI（本机是 936/GBK），
 *   `echo 中文` 于是原样吐出 GBK 字节——`chcp 65001` 改的是控制台代码页，
 *   管不到这些已经成型的字节。而 **GBK 字节在宽松 UTF-8 解码下不会产生替换符**，
 *   会静默解成一串错字（`直接中文` → `ֱ������`），所以靠 U+FFFD 检测是检测不出来的。
 *
 * 办法：用**严格模式**试解 UTF-8，抛错就说明不是 UTF-8，改用 GBK。
 * 流式那一路仍走 UTF-8（多数程序确实输出 UTF-8，实时显示要紧），
 * 但**返回给模型的最终结果以这里的探测为准**——模型看到的必须是对的。
 */
export function decodeWithFallback(bytes: Buffer): string {
  if (bytes.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 不是合法 UTF-8。Windows 上几乎必然是系统 ANSI（简中环境 = GBK）。
    try {
      return new TextDecoder("gbk").decode(bytes);
    } catch {
      // 两种都不成就宽松解一遍，至少别丢内容。
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

/**
 * ⭐ 第 111 项：**整树杀进程**。
 *
 * Windows 走 `taskkill /F /T`（/T = 连同子孙进程一起杀）。
 * 非 Windows 走进程组：**SIGTERM → 等 1 秒 → SIGKILL**（决策原文的梯队）。
 */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("close", () => resolve());
      killer.on("error", (err) => {
        log.warn("shell.taskkill_failed", { pid, error: String(err) });
        resolve();
      });
    });
    return;
  }

  try {
    // 负 PID = 整个进程组。
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  await new Promise((r) => setTimeout(r, 1000));
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/**
 * 第 23 项 + 第 129 项：**纯等待类命令直接拦截**，教模型改用后台运行。
 * 允许的最长延时 2 秒（第 129 项）。
 */
export function checkSleepCommand(command: string): void {
  const match = /^\s*(?:timeout\s+\/t\s+(\d+)|sleep\s+(\d+(?:\.\d+)?)|Start-Sleep\s+(?:-Seconds\s+)?(\d+))/i.exec(
    command,
  );
  if (!match) return;
  const seconds = Number.parseFloat(match[1] ?? match[2] ?? match[3] ?? "0");
  if (seconds <= MAX_SLEEP_SECONDS) return;

  throw new TideError(ErrorKind.InvalidArgument, `别用命令干等 ${seconds} 秒`, {
    guidance:
      "要等一个长时间的任务，就把它扔到后台跑（background: true），然后去干别的；" +
      "需要盯着输出就用 monitor。干等会白白占着一个回合。",
  });
}

export interface RunCommandOptions {
  command: string;
  cwd: string;
  /** 用 PowerShell 还是默认 shell（第 22.1 项：Windows 上是两个工具）。 */
  shell: "powershell" | "default";
  timeoutMs?: number;
  signal: AbortSignal;
  /** 每凑够一帧就回调一次（第 110 项）。 */
  onFrame?: (text: string, stream: "stdout" | "stderr") => void;
  /**
   * 额外的环境变量，会并进 `process.env`。
   * 钩子用它传事件数据和第 170 项那四个保留变量。
   */
  env?: Record<string, string>;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  killed: boolean;
  /**
   * 🔴 **命令压根没跑起来**（`spawn` 自己失败）时的原因。
   *
   * `cwd` 不存在、可执行文件被杀软拦下、权限不够——这些走的是 `error` 事件，
   * 不是 `close`。曾经这里 `resolve(null)` 把错误整个吞掉，于是
   * `exitCode: null` + 空输出，上层拼成一句「命令跑完了，没有任何输出」，
   * **模型据此认为命令成功了**。
   *
   * 有值就意味着：这条命令**一个字节都没执行**。上层必须当失败处理，不许当"没输出"。
   */
  spawnError?: string;
}

/**
 * 把用户/模型给的 `timeout_ms` 换算成真正要用的毫秒数。
 *
 * 🔴 **第 129 项原文：「超时设成 0 表示不设时限」。**
 * 「不设时限」不等于没有上限——同一条决策还定了「单个任务最长 10 小时」，
 * 所以 0 落到那条硬顶（`MAX_BACKGROUND_MS`）上。
 *
 * ## 曾经这里错得方向正好相反
 *
 * 原来两处都写的是 `raw ?? DEFAULT_COMMAND_TIMEOUT_MS`。
 * 而 `0` 是一个**合法的有限数字**，`??` 只在 `null`／`undefined` 时兜底——
 * 于是 `timeoutMs` 就是 `0`，一路传到 `setTimeout(kill, Math.min(0, …))`，
 * **定时器当场触发，进程刚起来就被杀掉**。
 * 决策说的"不限时"在实现里变成了"立刻杀"。
 *
 * 🔴 **这就是为什么这个换算要收在一个函数里**：两处各写一遍 `?? 默认值`，
 * 就是两处各错一遍。
 */
export function resolveTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  // 0（以及任何非正数）＝ 不设时限，只留 10 小时那条硬顶。
  return raw <= 0 ? MAX_BACKGROUND_MS : raw;
}

/**
 * 🔴 **起一个 shell 要用哪个 exe、哪些参数、开不开 verbatim —— 只此一份**（第 249 项）。
 *
 * ## 为什么抽出来
 *
 * 2026-08-04 第三轮 review 的「重复实现专项」查出这套装配有第二份：
 * `background/tasks.ts` 的 `spawnShell`。那边的注释还写着「和 `tools/shell.ts` 的
 * `runCommand` **保持一致**」——**靠人记得保持一致，正是这里出过事的原因**。
 * （同一个文件里的整树杀已经因为同样的理由收成一份了，见 `tasks.ts` 的
 * `killProcessTree` 注释。这次轮到起 shell。）
 *
 * 🔴 那边的 `windowsVerbatimArguments` 写的正是**这里记录过的旧 bug 写法**
 * （`process.platform === "win32"`）。它当前**恰好是对的**——因为后台任务只走 cmd 分支；
 * 但只要哪天给后台任务加上 PowerShell，下面那条实测记录会**原样重演一次**。
 *
 * ## Windows 编码：不做这一步，所有中文输出都是乱码
 *
 * 实测（2026-07-27）：cmd.exe 默认代码页是 936（GBK），`echo 中文` 出来的字节
 * 按 UTF-8 解码就是 `ֱ������`；PowerShell 5.1 的默认输出编码同样不是 UTF-8。
 * 第 110 项那套按 UTF-8 边界切帧的前提是**输出本来就是 UTF-8**，
 * 所以得在这里先把两种 shell 都掰到 UTF-8。
 *
 * - cmd：`chcp 65001` 切代码页，输出重定向到 nul 免得污染结果
 * - PowerShell：同时设 `[Console]::OutputEncoding` 和 `$OutputEncoding`
 *
 * ## 🔴 `windowsVerbatimArguments` 只对 cmd 分支开，对 PowerShell 必须关
 *
 * 它是为 cmd.exe 加的（见 `runCommand` 里 `spawn` 那段注释：cmd 不认 `\"`，
 * 所以我们自己加外层引号并要求 Node 原样传）。可它曾经写成
 * `process.platform === "win32"`，**PowerShell 分支跟着一起生效**——
 * 于是 Node 不再给 `-Command` 那个参数加引号，命令串被空格拆散，
 * PowerShell 把碎片重新拼起来时引号已经没了。
 *
 * 实测（2026-07-28）：`Write-Output "hi there"` 输出的是 `hi` 和 `there` **两行**，
 * 而且退出码 0——错得悄无声息。关掉 verbatim 后输出才是 `hi there`。
 * （也试过 `-EncodedCommand`：输出对，但 stderr 会喷 CLIXML 进度噪声，不用。）
 */
export function shellSpawnPlan(
  command: string,
  shell: "powershell" | "default",
): { file: string; args: string[]; verbatim: boolean } {
  if (shell === "powershell") {
    return {
      file: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; ${command}`,
      ],
      // 🔴 对 PowerShell 必须关，理由见上面那段实测。
      verbatim: false,
    };
  }
  if (process.platform === "win32") {
    return {
      file: "cmd.exe",
      args: ["/d", "/s", "/c", `"chcp 65001>nul & ${command}"`],
      verbatim: true,
    };
  }
  return { file: "/bin/sh", args: ["-c", command], verbatim: false };
}

export async function runCommand(options: RunCommandOptions): Promise<CommandResult> {
  checkSleepCommand(options.command);

  const timeoutMs = resolveTimeoutMs(options.timeoutMs);

  const { file, args, verbatim } = shellSpawnPlan(options.command, options.shell);

  const child = spawn(file, [...args], {
    cwd: options.cwd,
    // 第 151 项：**派生的子进程与控制终端断开**——
    // 孙进程（npm、git、凭据提示）直接往终端喷转义码会把自绘的活动区冲烂。
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    /**
     * 🔴 **`windowsVerbatimArguments` 不能省，外层引号要我们自己加。**
     *
     * 不加的话 Node 会按 MSVCRT 规则把命令串里的 `"` 转义成 `\"`，而 **cmd.exe 不认这套**。
     * 后果极其阴险：`node -e "console.log(1)"`、`git commit -m "改了点东西"` 这类
     * **带双引号的命令会静默什么都不做，而且退出码仍然是 0**——
     * 模型看到"成功、无输出"，于是当成做完了继续往下走。
     *
     * 实测（2026-07-28）：`cmd.exe /d /s /c` 收到被转义的串时 out 和 err 全空、code=0。
     * 开 verbatim 并自己把整条命令用一对引号包起来（`/s` 会剥掉这对外层引号、
     * 里面原样保留），才是 `cmd /s /c "..."` 那个文档写明的形状。
     *
     * ⚠️ **只对 cmd 成立**。PowerShell 要 Node 正常加引号——理由见上面 `verbatim` 那段。
     */
    windowsVerbatimArguments: verbatim,
    // 非 Windows 上开新进程组，第 111 项的整树杀要靠它。
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      // 让子进程尽量输出 UTF-8，配合第 110 项的切帧。
      PYTHONIOENCODING: "utf-8",
      // 钩子要往子进程塞事件数据和保留变量（第 170 项）。放最后，
      // 保证调用方给的值能盖过上面这些默认——但**盖不过保留名**，
      // 那道剥离在 `hooks/env.ts` 里做完才传进来。
      ...options.env,
    },
  });

  const outSplitter = new Utf8FrameSplitter();
  const errSplitter = new Utf8FrameSplitter();
  let stdout = "";
  let stderr = "";
  // 同时留一份原始字节，收尾时做编码探测（见 decodeWithFallback）。
  const stdoutRaw: Buffer[] = [];
  const stderrRaw: Buffer[] = [];
  let outBytes = 0;
  let timedOut = false;
  let killed = false;

  // ⭐ 第 110 项：约 100ms 推一帧（不足 16KB 也推，免得输出卡着不显示）。
  //
  // ⚠️ 这里**必须同时累加进 stdout/stderr**。
  // 曾经漏了这一步：定时器把攒着的内容抽走推给界面，却没记进最终结果，
  // 于是凡是跑够 100ms 的命令（PowerShell 启动就要 400ms）返回的都是空字符串。
  // 单测「中文输出不乱码」把它逮住了。
  const ticker = setInterval(() => {
    const o = outSplitter.drainPending();
    if (o) {
      stdout += o;
      options.onFrame?.(o, "stdout");
    }
    const e = errSplitter.drainPending();
    if (e) {
      stderr += e;
      options.onFrame?.(e, "stderr");
    }
  }, FRAME_INTERVAL_MS);

  const onData = (
    chunk: Buffer,
    splitter: Utf8FrameSplitter,
    stream: "stdout" | "stderr",
  ): void => {
    outBytes += chunk.byteLength;
    if (stream === "stdout") stdoutRaw.push(chunk);
    else stderrRaw.push(chunk);
    // 第 129 项：输出超 5GB 直接杀（防 `yes` 这类无限写盘）。
    if (outBytes > MAX_OUTPUT_BYTES) {
      killed = true;
      void killProcessTree(child);
      return;
    }
    const frame = splitter.push(chunk);
    if (frame) {
      if (stream === "stdout") stdout += frame;
      else stderr += frame;
      options.onFrame?.(frame, stream);
    }
  };

  child.stdout?.on("data", (c: Buffer) => onData(c, outSplitter, "stdout"));
  child.stderr?.on("data", (c: Buffer) => onData(c, errSplitter, "stderr"));

  const timer = setTimeout(() => {
    timedOut = true;
    void killProcessTree(child);
  }, Math.min(timeoutMs, MAX_BACKGROUND_MS));

  const onAbort = (): void => {
    killed = true;
    void killProcessTree(child);
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  /**
   * 🔴 **`spawn` 失败不许吞。**
   *
   * 曾经这里是 `child.on("error", () => resolve(null))`——错误对象直接丢掉，
   * 只剩一个和"被信号杀掉"无法区分的 `null`。`cwd` 打错一个字母、
   * 可执行文件被杀软拦下，模型收到的都是「命令跑完了，没有任何输出」。
   */
  let spawnError: string | undefined;
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
    child.on("error", (err: Error) => {
      spawnError = err.message;
      resolve(null);
    });
  });

  clearTimeout(timer);
  clearInterval(ticker);
  options.signal.removeEventListener("abort", onAbort);

  // 收尾：把解码器里剩的半个字符补上（第 110 项：不丢字节）。
  const restOut = outSplitter.flush();
  if (restOut) {
    stdout += restOut;
    options.onFrame?.(restOut, "stdout");
  }
  const restErr = errSplitter.flush();
  if (restErr) {
    stderr += restErr;
    options.onFrame?.(restErr, "stderr");
  }

  // 🔴 收尾：按真实编码重新解一遍，覆盖流式那一路的结果。
  // 流式解码用的是宽松 UTF-8（为了实时显示），GBK 输出在那条路上会被静默解错。
  // 返回给模型的必须是对的，所以以这里的探测为准。
  const finalStdout = decodeWithFallback(Buffer.concat(stdoutRaw));
  const finalStderr = decodeWithFallback(Buffer.concat(stderrRaw));

  const result: CommandResult = {
    stdout: finalStdout === "" ? stdout : finalStdout,
    stderr: finalStderr === "" ? stderr : finalStderr,
    exitCode,
    timedOut,
    killed,
  };
  if (spawnError !== undefined) result.spawnError = spawnError;
  return result;
}

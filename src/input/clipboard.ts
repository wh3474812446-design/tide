/**
 * 剪贴板：三路径自动选择 —— 第 171 项
 *
 * 决策原文：**剪贴板走三路径自动选择**（系统原生 → 终端复用器缓冲 → 终端转义序列），
 * 也就是 **native / tmux buffer / OSC 52** 这三条。
 *
 * 🔴 **明确不做**的那一样：本地起伪终端拦截 OSC 52、
 * 让远程会话里的复制直达本机剪贴板。决策原文的理由：
 * **它服务的是 SSH 远程场景，我们只在本机用**。
 *
 * ## 为什么要这一层
 *
 * 决策原文：「第 83 项的粘贴处理链要读剪贴板位图，**没有这层在不同终端下行为不一致**」。
 * 括号里那句是关键——终端不一样，能走通的路就不一样，
 * 不做自动选择就得让用户自己知道自己在什么终端里。
 *
 * ## ⚠️ 探测与真读分开，这是有意的
 *
 * `detectClipboard()` **不起任何进程、不往终端写一个字节**——`doctor` 要用它，
 * 而 `doctor` 可能跑在管道里。真去问剪贴板要内容是 `readClipboardText()` 的事。
 * 合在一起的后果很具体：`tide doctor > out.txt` 会往管道里吐 OSC 查询序列。
 */

import { delimiter, join } from "node:path";
import { existsSync } from "node:fs";
import { log } from "../log/logger.ts";
import { runCommand } from "../tools/shell.ts";

export const ClipboardPath = {
  /** 系统原生：Windows 走 PowerShell，macOS 走 pbpaste，Linux 走 wl-paste／xclip／xsel。 */
  Native: "native",
  /** 终端复用器的缓冲区：tmux。 */
  Tmux: "tmux",
  /** 终端转义序列：OSC 52。 */
  Osc52: "osc52",
} as const;
export type ClipboardPath = (typeof ClipboardPath)[keyof typeof ClipboardPath];

export interface PathStatus {
  path: ClipboardPath;
  /** 这条路在这台机器上走不走得通。 */
  available: boolean;
  /** 走得通/走不通的原因，要能直接显示给用户看。 */
  why: string;
}

export interface ClipboardCapability {
  /** 按 native → tmux → osc52 的顺序，第一条可用的。都不可用就是 undefined。 */
  chosen: ClipboardPath | undefined;
  /** 三条各自的结论，诊断出口要逐条显示。 */
  paths: PathStatus[];
}

/** 在 PATH 里找一个可执行文件。**不起进程**——`which`／`where` 都要 spawn。 */
function onPath(name: string): boolean {
  const raw = process.env["PATH"];
  if (raw === undefined || raw === "") return false;
  // Windows 上要连后缀一起试。
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of raw.split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      try {
        if (existsSync(join(dir, name + ext))) return true;
      } catch {
        // 某一段 PATH 坏了（权限、盘符没了）不该让整次探测失败。
        continue;
      }
    }
  }
  return false;
}

/** 系统原生那条路在这个平台上是什么命令。找不到就说清缺什么。 */
function nativeReader(): { command: string; why: string } | { command: undefined; why: string } {
  if (process.platform === "win32") {
    // PowerShell 是 Windows 自带的，不用在 PATH 里找。
    return { command: "powershell -NoProfile -Command Get-Clipboard", why: "PowerShell Get-Clipboard" };
  }
  if (process.platform === "darwin") {
    return { command: "pbpaste", why: "pbpaste" };
  }
  // Linux：Wayland 优先，其次 X11 那两个。
  if (onPath("wl-paste")) return { command: "wl-paste --no-newline", why: "wl-paste（Wayland）" };
  if (onPath("xclip")) return { command: "xclip -selection clipboard -o", why: "xclip" };
  if (onPath("xsel")) return { command: "xsel --clipboard --output", why: "xsel" };
  return {
    command: undefined,
    why: "PATH 里没有 wl-paste／xclip／xsel，装一个才能读系统剪贴板",
  };
}

/**
 * 探测三条路。**不起进程、不往终端写字节。**
 *
 * ⚠️ OSC 52 这条只能说"看起来可能行"——真行不行要终端回话才知道，
 * 而那是一次往返。**如实说，不假装探过了。**
 */
export function detectClipboard(): ClipboardCapability {
  const paths: PathStatus[] = [];

  const native = nativeReader();
  paths.push({
    path: ClipboardPath.Native,
    available: native.command !== undefined,
    why: native.why,
  });

  const tmux = process.env["TMUX"] !== undefined && process.env["TMUX"] !== "";
  paths.push({
    path: ClipboardPath.Tmux,
    available: tmux,
    why: tmux ? "在 tmux 里，能读它的缓冲区" : "没在 tmux 里",
  });

  const term = process.env["TERM"]?.toLowerCase() ?? "";
  const osc52 = process.stdout.isTTY === true && term !== "dumb";
  paths.push({
    path: ClipboardPath.Osc52,
    available: osc52,
    // 🔴 不说死。很多终端出于安全**只允许写不允许读** OSC 52，
    //    这里探不出来，真读的时候才知道——说死了就是骗人。
    why: osc52 ? "终端在，可以试（不少终端只许写不许读，要试过才算数）" : "不是交互终端",
  });

  return {
    chosen: paths.find((p) => p.available)?.path,
    paths,
  };
}

export interface ReadClipboardOptions {
  signal: AbortSignal;
  cwd: string;
  /** 每条路各自的时限。剪贴板卡住不该拖住粘贴。 */
  timeoutMs?: number;
  /**
   * 🔴 允不允许走 OSC 52 那次**终端往返**。**默认不允许。**
   *
   * 那一步要抢 stdin 进原始模式——Ink 界面开着的时候干这件事会吞掉用户按键。
   * 所以它必须由调用方**显式打开**：调用方得先想清楚"这会儿 stdin 归谁"。
   * 默认关掉是因为**误用的代价（按键被吞）远大于收益**（前两条路覆盖了绝大多数终端）。
   */
  allowTerminalQuery?: boolean;
}

/** 单条路的时限。读剪贴板是交互路径上的一步，不能让人等。 */
export const CLIPBOARD_TIMEOUT_MS = 3_000;

/**
 * 按 native → tmux → osc52 的顺序读剪贴板文本，**第一条读出东西的赢**。
 *
 * 🔴 **2026-08-01 全量 review：生产零调用点，测试也零。**
 * 生产只用 `readClipboardImage`（第 83 项要的是**位图**，第 171 项那句
 * 「粘贴处理链要读剪贴板位图」说的就是它）。这条读**文本**的路一次都没被调用过，
 * 而 `commandFor` / `readViaOsc52` 只有它在用——删它等于删掉第 171 项三路径的大半。
 *
 * ✅ **2026-08-02 拍板：保留。** 同批查出的另外四个零调用符号都删了，
 * 独独这个留着——删它等于把第 171 项那条决策的实现砍掉大半，
 * 而那条决策没有被推翻。**别再当死代码清理掉。**
 *
 * @returns 三条都没读到就返回 undefined。**不抛**——读不到剪贴板是常态
 *          （里面本来就可能是空的），不是错误。
 */
export async function readClipboardText(options: ReadClipboardOptions): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? CLIPBOARD_TIMEOUT_MS;
  const capability = detectClipboard();

  for (const status of capability.paths) {
    if (!status.available) continue;

    // OSC 52 走终端往返，不是子进程——单独一条路。
    if (status.path === ClipboardPath.Osc52) {
      if (options.allowTerminalQuery !== true) continue;
      const viaOsc = await readViaOsc52(OSC52_REPLY_TIMEOUT_MS);
      if (viaOsc !== undefined && viaOsc.trim() !== "") {
        log.debug("clipboard.read", { path: status.path, chars: viaOsc.length });
        return viaOsc;
      }
      continue;
    }

    const command = commandFor(status.path);
    if (command === undefined) continue;

    try {
      const result = await runCommand({
        command,
        cwd: options.cwd,
        shell: "default",
        timeoutMs,
        signal: options.signal,
      });
      if (result.spawnError !== undefined || result.exitCode !== 0) {
        log.debug("clipboard.path_failed", { path: status.path, exitCode: result.exitCode });
        continue;
      }
      // 🔴 空字符串不算读到了：剪贴板里可能真的是空的，
      //    但也可能是这条路"跑通了却拿不到东西"。往下试一条，都没有再放弃。
      const text = result.stdout.replace(/\r\n/g, "\n");
      if (text.trim() === "") continue;
      log.debug("clipboard.read", { path: status.path, chars: text.length });
      return text;
    } catch (err) {
      log.debug("clipboard.path_threw", {
        path: status.path,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
  }
  return undefined;
}

function commandFor(path: ClipboardPath): string | undefined {
  switch (path) {
    case ClipboardPath.Native:
      return nativeReader().command;
    case ClipboardPath.Tmux:
      // `-` 是标准输出。取当前缓冲区。
      return "tmux save-buffer -";
    case ClipboardPath.Osc52:
      // OSC 52 不走子进程（见 `readViaOsc52`），这里不给命令。
      return undefined;
  }
}

/**
 * 🔴 第 83 项：把剪贴板里的**位图**取出来存成 PNG。
 *
 * 决策原文：图片输入「粘贴即**存盘并给模型路径**」，另配一条粘贴处理链——
 * 文本里有文件路径就按拖拽文件走；否则**异步探测剪贴板位图**（图片优先于文字）；
 * 都没有才当纯文本。
 *
 * ⚠️ **位图只有「系统原生」这一条路能取**，三路径在这儿退化成一条：
 *   · **tmux 缓冲区**存的是文本，没有位图这个概念
 *   · **OSC 52** 传的是 base64 **文本**，协议里没有图片
 * 这不是偷懒——是那两条协议本身就没有位图。
 * `detectClipboard()` 报的三条是**文本**那条链，别把两件事混起来看。
 *
 * @param destination 存到哪（调用方决定，通常是会话目录下的一个文件）
 * @returns 存成了就返回真；剪贴板里没有图片返回假。**读不到不是错误**。
 */
export async function readClipboardImage(options: {
  destination: string;
  cwd: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<boolean> {
  const command = imageCommandFor(options.destination);
  if (command === undefined) {
    log.debug("clipboard.image_unsupported", { platform: process.platform });
    return false;
  }

  try {
    const result = await runCommand({
      command,
      cwd: options.cwd,
      shell: process.platform === "win32" ? "powershell" : "default",
      timeoutMs: options.timeoutMs ?? CLIPBOARD_TIMEOUT_MS,
      signal: options.signal,
    });
    if (result.spawnError !== undefined) {
      log.warn("clipboard.image_spawn_failed", { error: result.spawnError });
      return false;
    }
    // 🔴 判据是**文件真的落盘了**，不是退出码。
    //    有些路径下命令自己成功、但剪贴板里根本不是图片，那时候什么都不该产生。
    return existsSync(options.destination);
  } catch (err) {
    log.warn("clipboard.image_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** 各平台取位图的命令。取不到就是这个平台我们没做。 */
function imageCommandFor(destination: string): string | undefined {
  const target = destination.replace(/'/g, "''");
  if (process.platform === "win32") {
    /**
     * `Get-Clipboard -Format Image` 在 PowerShell 5.1 上返回的是 `System.Drawing.Image`，
     * 直接 `.Save()` 成 PNG。剪贴板里不是图片时它返回 `$null`——**那时候一个文件都不建**。
     */
    return [
      "Add-Type -AssemblyName System.Drawing;",
      "$img = Get-Clipboard -Format Image;",
      `if ($img -ne $null) { $img.Save('${target}', [System.Drawing.Imaging.ImageFormat]::Png) }`,
    ].join(" ");
  }
  if (process.platform === "darwin") {
    // AppleScript 取 PNG 数据再写盘。剪贴板里没图时 osascript 自己会失败。
    // 路径通过 argv 传给 on run，不塞进 AppleScript 字符串或 shell 引号里——
    // 否则路径带单引号、双引号或空格时，真正要用的那个路径会被拆坏。
    const script = [
      "on run argv",
      "  set p to (the clipboard as «class PNGf»)",
      "  set f to open for access POSIX file (item 1 of argv) with write permission",
      "  write p to f",
      "  close access f",
      "end run",
    ].join("\n");
    const shQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
    return `osascript -e ${shQuote(script)} ${shQuote(destination)}`;
  }
  if (onPath("wl-paste")) return `wl-paste --type image/png > '${target}'`;
  if (onPath("xclip")) return `xclip -selection clipboard -t image/png -o > '${target}'`;
  return undefined;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** 问剪贴板要内容：`ESC ] 52 ; c ; ? BEL`。`c` = clipboard（相对 `p` = primary）。 */
const OSC52_QUERY = `${ESC}]52;c;?${BEL}`;
/** 回话等多久。这是交互路径上的一步，宁可放弃也不能让人等。 */
export const OSC52_REPLY_TIMEOUT_MS = 300;

/**
 * 🔴 OSC 52 那条路：**往终端写查询、从同一个终端收回话**。
 *
 * 它和另外两条根本不同——**走不了子进程**：子进程既没有那个 tty，
 * 也收不到终端发回来的回话。只能在主进程里，进原始模式、发查询、限时等。
 *
 * ⚠️ **不许在 Ink 界面开着的时候调**：那会儿 stdin 归 Ink，
 * 在它下面抢着 `on("data")` 会把用户的按键吞掉。
 * 调用方要么在界面起来之前调（`doctor`、向导），要么自己先把界面的输入让出来。
 * 探测那一侧（`detectClipboard`）**从不**做这次往返，就是为了 `doctor` 能安全地跑在管道里。
 *
 * ⚠️ 很多终端出于安全**只允许写不允许读**——那种情况下它什么都不回，
 * 我们等到时限就放弃。**这是正常结果，不是错误。**
 */
async function readViaOsc52(timeoutMs: number): Promise<string | undefined> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (stdin.isTTY !== true || stdout.isTTY !== true) return undefined;

  const wasRaw = stdin.isRaw === true;
  let onData: ((chunk: Buffer) => void) | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    return await new Promise<string | undefined>((resolve) => {
      let buffer = "";
      const finish = (value: string | undefined): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (onData !== undefined) stdin.off("data", onData);
        resolve(value);
      };

      onData = (chunk: Buffer): void => {
        buffer += chunk.toString("binary");
        // 回话形如 `ESC ] 52 ; c ; <base64> BEL`（也可能用 ST = ESC \ 收尾）。
        const match = /\x1b]52;[^;]*;([A-Za-z0-9+/=]*)(?:\x07|\x1b\\)/.exec(buffer);
        if (match === null) return;
        const payload = match[1] ?? "";
        if (payload === "") {
          finish(undefined);
          return;
        }
        try {
          finish(Buffer.from(payload, "base64").toString("utf8"));
        } catch {
          // 回话不是合法 base64——当没读到，别把乱码当剪贴板内容塞给模型。
          finish(undefined);
        }
      };

      stdin.on("data", onData);
      if (!wasRaw) stdin.setRawMode(true);
      stdin.resume();
      stdout.write(OSC52_QUERY);

      timer = setTimeout(() => finish(undefined), timeoutMs);
    });
  } finally {
    // 🔴 原始模式一定要还回去。不还的话终端此后**一个字符都不回显**，
    //    而那种坏法看起来像"终端挂了"，没人会联想到剪贴板。
    if (!wasRaw && stdin.isTTY === true) {
      try {
        stdin.setRawMode(false);
      } catch {
        // 还不回去也别把读剪贴板这件事变成异常。
      }
    }
  }
}

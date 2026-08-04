/**
 * 命令工具 —— 第 18 / 22 / 22.1 / 23 / 78a / 78b / 129 项
 *
 * 第 22.1 项：Windows 上**跑命令**和 **PowerShell** 是两个独立工具，
 * 各带地道的语法提示，模型不容易写错。
 * 代价（已接受）：模型要学两套语法、可能选错工具。
 *
 * 第 78a 项：**命令行工具的描述要写得厚**（一份约 1600 词的防坑清单）——
 * 命令行是坏习惯重灾区（乱 cd、瞎重试、用 shell 绕开专用工具和权限），
 * 值得当第二系统提示词写。其余工具（读/改/搜）精瘦 4–8 行。
 *
 * 第 78b 项：工具描述**按平台自适应渲染**——
 * 我们就在 Windows 上，直接减少模型写出跑不了的命令、省掉「报错→重试」的回合。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { optionalBoolean, optionalNumber, requireString, type ToolDefinition } from "./define.ts";
import { resolveTimeoutMs, runCommand } from "./shell.ts";
import { spillIfTooLarge } from "./output-spill.ts";
// 第 78a 项那份「防坑清单」+ 第 164 项②的提交教学，正文在 prompt/templates/shell.md。
// 搬出去的两个理由和主提示词一样：模板定界符 `${{ }}` 与 TS 字符串插值语法打架；
// 这份东西长到该当正文读、当正文改，不该埋在代码里。
// 平台差异（第 78b 项）现在由模板里的 `${% if env.is_windows %}` 管，
// 不再在这里用 if/else 拼字符串——那正是第 51 项要换掉的写法。
import { SHELL_TEMPLATE } from "../prompt/templates.ts";

const isWindows = process.platform === "win32";

const POWERSHELL_DESCRIPTION = [
  "用 PowerShell 跑一段脚本（Windows 专用）。",
  "",
  "什么时候用它而不是 ${{ tools.by_kind.shell }}：需要管道处理对象、结构化数据、复杂条件、或更好的错误处理时。",
  "",
  "## 这台机器上的 PowerShell 是 5.1，注意这些",
  "- **没有 `&&` 和 `||`**——它们会直接语法报错。要顺序执行用 `;`；",
  "  要「成功才继续」用 `A; if ($?) { B }`。",
  "- **没有三元运算符 `? :`、没有 `??`**。用 if/else。",
  "- 不要对原生 exe 用 `2>&1`——5.1 会把 stderr 每行包成错误对象，即使命令成功也会显得失败。",
  "- `Set-Content`/`Add-Content` 默认写系统 ANSI 编码；写给别的程序读的文件请加 `-Encoding utf8`。",
  "- 🔴 **`Get-Content` 默认也按 ANSI 读**，读 UTF-8 的中文文件会出乱码（实测过）。",
  "  要读文件内容请用 ${{ tools.by_kind.read }} 工具，别用 Get-Content；非用不可就加 `-Encoding utf8`。",
  "- 多行字符串用单引号 here-string（`@'...'@`），**结束的 `'@` 必须顶格**，缩进会语法报错。",
  "- 环境变量读 `$env:NAME`，设 `$env:NAME = 'x'`。",
  "",
  "## 绝对不要用的",
  "- `Read-Host`、`Get-Credential`、`Out-GridView`、`pause` —— 没有交互终端，会直接卡死或报错。",
  "- 破坏性 cmdlet 记得加 `-Confirm:$false`，否则会等一个永远不会来的确认。",
].join("\n");

async function executeShell(
  args: Record<string, unknown>,
  ctx: ToolContext,
  shell: "default" | "powershell",
  toolLabel: string,
  /** 第 129 项：后台总台。没接就是这个会话不支持后台运行。 */
  backgroundTasks: BackgroundRunner | undefined,
): Promise<string> {
  const command = requireString(args, "command", toolLabel);
  const cwd = typeof args["cwd"] === "string" ? args["cwd"] : ctx.workspaceRoot;
  // 🔴 第 129 项：`timeout_ms: 0` 是"不设时限"。换算收在 `resolveTimeoutMs` 一处，
  // 这里**不许再写一遍 `?? 默认值`**——那正是这个 bug 当初的形状。
  const timeoutMs = resolveTimeoutMs(optionalNumber(args, "timeout_ms"));
  const background = optionalBoolean(args, "background") ?? false;

  if (background) {
    // 第 129 项：扔后台跑，跑完通知。总台在 `background/tasks.ts`。
    if (backgroundTasks === undefined) {
      // 装配没接后台总台：如实说，不假装支持（Fail loud）。
      throw new TideError(ErrorKind.InvalidArgument, "这个会话没接后台运行能力", {
        guidance: "先用前台跑，或者把任务拆小一点。",
      });
    }
    const { id } = backgroundTasks.runInBackground(command);
    return [
      `已经扔后台跑了（id：${id}）。`,
      `命令：${command}`,
      "",
      "**别守着它、别轮询、别睡等**——跑完会通知你。现在去干别的。",
    ].join("\n");
  }

  const result = await runCommand({
    command,
    cwd,
    shell,
    timeoutMs,
    signal: ctx.signal,
  });

  /**
   * 🔴 **命令没跑起来 ≠ 命令跑完没输出。**
   *
   * `spawn` 失败（`cwd` 不存在、可执行文件被杀软拦下、权限不够）时，
   * 这条命令**一个字节都没执行**。曾经它落进下面那句"（命令跑完了，没有任何输出）"，
   * 模型据此认为做完了、继续往下走——这是最坏的一类失败。
   *
   * Fail loud：直接抛，让它成为一条工具错误。
   */
  if (result.spawnError !== undefined) {
    throw new TideError(
      ErrorKind.ExecutionFailed,
      `命令没能启动（一个字节都没执行）：${result.spawnError}`,
      {
        guidance:
          `命令：${command}\n工作目录：${cwd}\n` +
          "先确认工作目录存在、可执行文件在 PATH 里、没被杀毒软件拦下。",
      },
    );
  }

  const parts: string[] = [];
  if (result.stdout) parts.push(result.stdout.trimEnd());
  if (result.stderr) parts.push(`【stderr】\n${result.stderr.trimEnd()}`);
  if (result.timedOut) parts.push(`⏱ 超时了（${timeoutMs / 1000} 秒），进程树已经杀干净。`);
  if (result.killed) parts.push("⛔ 进程被中止了。");
  if (result.exitCode !== 0 && result.exitCode !== null) {
    parts.push(`退出码：${result.exitCode}`);
  }
  // 退出码是 null 又没被超时／中止解释——说不清就说不清，别伪装成正常结束。
  if (result.exitCode === null && !result.timedOut && !result.killed) {
    parts.push("⚠️ 进程没有正常退出码（可能被外部信号杀掉了），这次执行结果不可信。");
  }
  if (parts.length === 0) parts.push("（命令跑完了，没有任何输出）");

  // 第 24 项：输出太大就落盘换预览。
  const combined = parts.join("\n");
  const spilled = await spillIfTooLarge(String(ctx.turn), toolLabel, combined);
  return spilled.text;
}

/**
 * 第 129 项后台运行需要的那一点点能力。
 *
 * 只要一个方法而不是整个 `BackgroundTasks`：工具层不该知道 monitor、
 * 定时任务这些东西的存在（依赖最小化，也让测试好打桩）。
 */
export interface BackgroundRunner {
  runInBackground(command: string): { id: string };
}

export function makeRunCommandTool(background?: BackgroundRunner): ToolDefinition {
  return {
    kind: ToolKind.Shell,
    name: "run_command",
    displayName: "跑命令",
    description: SHELL_TEMPLATE,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要跑的命令" },
        cwd: { type: "string", description: "在哪个目录跑，默认工作区根。**不要用 cd**" },
        timeout_ms: { type: "number", description: "超时毫秒数" },
        background: { type: "boolean", description: "扔后台跑（长任务用）" },
      },
      required: ["command"],
    },
    // 命令能干任何事，能力位必须保守（第 128 项）。
    execute: (args, ctx) => executeShell(args, ctx, "default", "跑命令", background),
  };
}

export function makePowerShellTool(background?: BackgroundRunner): ToolDefinition {
  return {
    kind: ToolKind.PowerShell,
    name: "powershell",
    displayName: "PowerShell",
    description: POWERSHELL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要跑的 PowerShell 脚本" },
        cwd: { type: "string" },
        timeout_ms: { type: "number" },
      },
      required: ["command"],
    },
    // 第 22.1 项：这个工具只在 Windows 上出现（第 25 项：不该出现的就摘掉）。
    availableIn: () => isWindows,
    execute: (args, ctx) =>
      executeShell(args, ctx, "powershell", "PowerShell", background),
  };
}

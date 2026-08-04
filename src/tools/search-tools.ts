/**
 * 搜索工具 —— 第 122 项 + A 类（内置快速搜索替掉系统自带的慢命令）
 *
 * 第 122 项：搜索底座用 **ripgrep**，平台二进制**随包放在 `vendor/`**，
 * 启动时确认可执行；按内容搜直接调它，不走系统自带的慢命令。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ErrorKind, TideError } from "../errors.ts";
import { paths } from "../paths.ts";
import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { optionalNumber, optionalString, requireString, type ToolDefinition } from "./define.ts";
import { spillIfTooLarge } from "./output-spill.ts";

const execFileAsync = promisify(execFile);

const RG_NAME = process.platform === "win32" ? "rg.exe" : "rg";

/** 第 122 项：**启动时确认可执行**。找不到就 Fail loud，不静默退回慢命令。 */
export function ripgrepPath(): string {
  const bundled = join(paths.vendorDir, "ripgrep", RG_NAME);
  if (existsSync(bundled)) return bundled;
  throw new TideError(ErrorKind.Configuration, `找不到随包的 ripgrep：${bundled}`, {
    guidance: "在安装目录跑一次 `npm run sync-vendor` 把它同步进 vendor/。",
  });
}

const MAX_MATCHES = 200;

async function runRipgrep(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(ripgrepPath(), args, {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    return stdout;
  } catch (err) {
    // ripgrep 没找到任何匹配时退出码是 1，那不是错误。
    const e = err as { code?: number; stdout?: string };
    if (e.code === 1) return e.stdout ?? "";
    throw new TideError(ErrorKind.ExecutionFailed, "搜索失败", { cause: err });
  }
}

export function makeGlobTool(): ToolDefinition {
  return {
    kind: ToolKind.Glob,
    name: "glob_files",
    displayName: "按名找文件",
    description: [
      "按文件名模式找文件，返回路径列表（自动跳过 .git、node_modules 这类目录）。",
      "模式例子：`**/*.ts`、`src/**/test_*.py`、`*.json`。",
      "只想按内容搜代码请用 ${{ tools.by_kind.search }}。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 模式，如 **/*.ts" },
        path: { type: "string", description: "在哪个目录下找，默认工作区根" },
      },
      required: ["pattern"],
    },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, ctx: ToolContext) {
      const pattern = requireString(args, "pattern", "按名找文件");
      const root = optionalString(args, "path") ?? ctx.workspaceRoot;
      // rg --files 列出所有文件，再用 glob 过滤——比 dir /s 快一个量级。
      const stdout = await runRipgrep(["--files", "--glob", pattern, "--hidden", "--glob", "!.git/**"], root);
      const files = stdout.split("\n").filter((l) => l.trim() !== "");
      if (files.length === 0) return `没有匹配 ${pattern} 的文件。`;
      const shown = files.slice(0, MAX_MATCHES);
      const more = files.length > shown.length ? `\n\n（共 ${files.length} 个，只列了前 ${shown.length} 个）` : "";
      return shown.join("\n") + more;
    },
  };
}

export function makeSearchTool(): ToolDefinition {
  return {
    kind: ToolKind.Search,
    name: "search_code",
    displayName: "按内容搜",
    description: [
      "在文件内容里搜正则，返回命中的文件、行号和该行内容。",
      "这是 ripgrep，比 findstr/grep 快得多，且自动跳过 .git 和 .gitignore 里的东西。",
      "想限定文件类型用 ${{ params.search.glob }} 参数（如 `*.ts`）。",
      // 这是一条踩过的坑：按导入路径猜文件类型会漏（.js vs .ts）。
      "⚠️ 别按 import 路径猜文件后缀来过滤——导入写 `.js` 的源文件可能是 `.ts`，那样会漏。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "正则表达式" },
        path: { type: "string", description: "搜哪个目录，默认工作区根" },
        glob: { type: "string", description: "只搜匹配这个模式的文件，如 *.ts" },
        ignore_case: { type: "boolean" },
        context_lines: { type: "number", description: "命中行前后各显示几行" },
      },
      required: ["pattern"],
    },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, ctx: ToolContext) {
      const pattern = requireString(args, "pattern", "按内容搜");
      const root = optionalString(args, "path") ?? ctx.workspaceRoot;
      const rgArgs = ["--line-number", "--with-filename", "--max-count", "50"];
      if (args["ignore_case"] === true) rgArgs.push("--ignore-case");
      const glob = optionalString(args, "glob");
      if (glob) rgArgs.push("--glob", glob);
      const context = optionalNumber(args, "context_lines");
      if (context !== undefined && context > 0) rgArgs.push("--context", String(Math.min(context, 10)));
      /**
       * 🔴 **搜索路径 `.` 必须显式给，少了它这个工具会永远挂住。**
       *
       * ripgrep 的规则是：**没有路径参数、且 stdin 不是终端时，它去读 stdin**。
       * 我们走的是 `execFile`——子进程的 stdin 是一根**永远不会关闭的管道**，
       * 于是 rg 一直等输入，`search_code` 就此卡死，连超时都没有。
       *
       * 这不是理论风险：T-10 补行为测试时**第一次真跑这个工具就撞上了**
       * （在此之前它"加载过但从没被执行过"）。`--files` 那条路不受影响，
       * 因为列文件本来就不读 stdin——所以 `glob_files` 一直是好的，只有这里坏。
       *
       * `runRipgrep` 把 `cwd` 设成 `root`，所以 `.` 就是用户要搜的那个目录。
       */
      rgArgs.push("--", pattern, ".");

      const stdout = await runRipgrep(rgArgs, root);
      if (stdout.trim() === "") return `没搜到 ${pattern}。`;

      const lines = stdout.split("\n").filter((l) => l !== "");
      const shown = lines.slice(0, MAX_MATCHES);
      const more =
        lines.length > shown.length ? `\n\n（共 ${lines.length} 行命中，只显示前 ${shown.length} 行）` : "";
      const spilled = await spillIfTooLarge(String(ctx.turn), "搜索结果", shown.join("\n") + more);
      return spilled.text;
    },
  };
}

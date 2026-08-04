/**
 * `tide memory clear` —— 第 142 项的命令行清库
 *
 * 面板上只能删会话日志（手滑删掉攒了很久的记忆是不可逆的）。
 * 真要清库走这条路：**必须显式打作用域参数**，不打就什么都不做并把用法摆出来。
 * 这道"必须显式指定"就是防手滑的全部设计——它没有交互确认，
 * 因为敲命令行本身就已经是一次明确的动作了。
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { findWorkspaceRoot } from "../paths.ts";
import { memoryPaths } from "../memory/store.ts";

const USAGE = [
  "用法：tide memory clear <范围>",
  "",
  "范围（必须显式指定一个）：",
  "  --sessions   只清会话日志（整理的原料，清掉不影响已经沉淀的记忆）",
  "  --project    清这个项目的记忆卡片和目录页",
  "  --global     清全局记忆卡片和目录页",
  "  --all        以上全清",
  "",
  "🔴 清掉就没了，没有回收站。平时看记忆用 /memory 面板。",
  "",
].join("\n");

export function runMemoryCommand(args: readonly string[], cwd: string): number {
  const sub = args[0];
  if (sub !== "clear") {
    process.stderr.write(`不认识的记忆子命令：${sub ?? "（空）"}\n\n${USAGE}`);
    return 64;
  }

  const flags = new Set(args.slice(1));
  const all = flags.has("--all");
  const wantSessions = all || flags.has("--sessions");
  const wantProject = all || flags.has("--project");
  const wantGlobal = all || flags.has("--global");

  if (!wantSessions && !wantProject && !wantGlobal) {
    // 🔴 不指定范围就什么都不做。这是防手滑的那道门。
    process.stderr.write(`没指定要清哪个范围，什么都没做。\n\n${USAGE}`);
    return 64;
  }

  const workspaceRoot = findWorkspaceRoot(cwd);
  const dirs = memoryPaths(workspaceRoot);
  const lines: string[] = [];

  /**
   * 🔴 **每一行都要报「看的是哪个目录」。**
   * 光说"0 个文件"看着像成功，实际可能是**目录根本不在那儿**
   * （工作区根判断和你以为的不一样，就会清错地方）。
   * 这一条是调试时踩出来的：当时看到"清完了：0 个文件"，
   * 而文件好端端躺在另一个目录里。
   */
  /** 🔴 P1-z：删不掉的也要有一行，且**要写清是哪几个、为什么**。 */
  let anyFailed = false;
  const report = (label: string, dir: string, result: ClearResult): void => {
    const missing = existsSync(dir) ? "" : "（这个目录不存在）";
    lines.push(`${label}：${result.removed} 个文件  ${dir}${missing}`);
    if (result.failed.length > 0) {
      anyFailed = true;
      lines.push(`  ⚠️ 有 ${result.failed.length} 个**没删掉**（还在盘上）：`);
      for (const f of result.failed) lines.push(`    - ${f.path} —— ${f.reason}`);
    }
  };

  if (wantSessions) {
    report("会话日志", dirs.sessionsDir, clearDir(dirs.sessionsDir, () => true));
  }
  if (wantProject) {
    // 只清卡片和目录页，不动 sessions 子目录（它归上面那条管）。
    report("项目记忆", dirs.projectDir, clearDir(dirs.projectDir, isMarkdown));
  }
  if (wantGlobal) {
    report("全局记忆", dirs.globalDir, clearDir(dirs.globalDir, isMarkdown));
  }

  // 🔴 有删不掉的就**不许说"清完了"**，退出码也要非零——
  // 这是破坏性命令，"我以为清干净了其实没有"是最坏的收场（P1-z）。
  const head = anyFailed ? "没清干净" : "清完了";
  process.stdout.write(
    `${head}（工作区根：${workspaceRoot}）。\n${lines.map((l) => `  ${l}`).join("\n")}\n`,
  );
  return anyFailed ? 1 : 0;
}

function isMarkdown(name: string): boolean {
  return name.endsWith(".md");
}

/**
 * 一次清理的结果。**删掉几个**和**没删掉哪些**都要有，缺一个就会撒谎。 */
interface ClearResult {
  removed: number;
  /** 🔴 删不掉的。破坏性命令里，"没删掉"必须和"删掉了"一样显眼。 */
  failed: Array<{ path: string; reason: string }>;
}

/**
 * 删一个目录下符合条件的文件，返回删掉的数量和删不掉的清单。
 *
 * 🔴 **只删文件不删目录**，也不递归——递归删除在这种"清库"命令里太容易出事，
 * 而我们的记忆布局本来就是平铺的（子目录只有 sessions 那一个，它单独一条）。
 */
function clearDir(dir: string, accept: (name: string) => boolean): ClearResult {
  if (!existsSync(dir)) return { removed: 0, failed: [] };
  let removed = 0;
  /**
   * 🔴 P1-z：**删不掉的要报出来，不能只数删掉的。**
   *
   * 曾经这里只 `return removed`，失败的那些被 catch 吞掉——
   * 用户看到"清掉了 3 个"，完全不知道还有 5 个**没删掉、还在盘上**。
   * 这是破坏性命令，"我以为清干净了其实没有"是最坏的收场。
   */
  const failed: Array<{ path: string; reason: string }> = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    return {
      removed: 0,
      failed: [{ path: dir, reason: `目录读不了：${err instanceof Error ? err.message : String(err)}` }],
    };
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (!statSync(path).isFile() || !accept(name)) continue;
      rmSync(path);
      removed += 1;
    } catch (err) {
      // 单个删不掉不该中断整场清理，但**必须记下来报出去**（P1-z）。
      failed.push({ path, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { removed, failed };
}

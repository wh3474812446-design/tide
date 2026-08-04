/**
 * 子助手的 git 隔离副本 —— 第 61 项
 *
 * ## 为什么现在才做
 *
 * 第 61 项 2026-07-26 就定了「做**普通** git 隔离副本，不做加速优化
 * （预建池、写时复制、快照复活）」，但当时明确记着「**当前实际需求很低**：
 * 组队已砍，第 43 项的怀疑者子助手是只读的，只读根本不会打架」，
 * 并留了一句「真要让子助手干实活（改文件）时用得上」。
 *
 * 2026-07-28 做第 86 项的 `--best-of-n` 时那一天到了：
 * N 个候选要**各自独立地改同一批文件**，不隔离就是互相覆盖。
 *
 * ## 隔离靠什么
 *
 * `git worktree`——同一个仓库多个工作目录，各有各的文件、共用一份对象库。
 * 建一个是 `git worktree add`，删一个是 `git worktree remove`。
 * 子助手拿到的 `workspaceRoot` 换成那个目录，它的读写就全落在副本里。
 *
 * 🔴 **用 `--detach`**：不建分支。建分支会在用户仓库里留下一堆
 * `tide/candidate-1` 之类的垃圾引用，而且撞名要另想办法。
 * 分离头指针（detached HEAD）正合用——我们只要一个隔离的工作目录，不要一条历史。
 *
 * ## 权限边界要跟着一起搬（否则副本里什么都写不了）
 *
 * 权限引擎按 `workspaceRoot` 判可写范围（第 135 项）。子助手的 `workspaceRoot`
 * 换成副本目录之后，**引擎也得知道那个目录可写**，不然第 188 项那道新装的闸
 * 会把副本里的每一次写都拦掉。调用方负责把副本路径喂给 `extraWritableDirs`。
 */

import { execFile } from "node:child_process";
// `writeFileSync` 随第 225 项删掉 `applyDiff` 之后就没人用了。
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";

const execFileAsync = promisify(execFile);

/** git 操作的超时。建副本要拷一份工作目录，比读状态慢，给宽一点。 */
const GIT_TIMEOUT_MS = 120_000;

/**
 * 第 61 项：副本放**用户数据目录**下，不放工作区里——不然会被自己扫到、被 git 看见。
 *
 * 导出是因为权限引擎要把它加进可写目录（第 135 项）：
 * 副本在工作区之外，不显式放行的话第 188 项那道闸会把副本里的写全拦掉。
 */
export function worktreesDir(): string {
  return join(paths.dataRoot, "worktrees");
}

/** 内部别名，少改几处调用。 */
const worktreeRoot = worktreesDir;

export interface Worktree {
  /** 副本的绝对路径。子助手的 `workspaceRoot` 用它。 */
  path: string;
  /** 建副本时源仓库的 HEAD。收工时拿它算差异。 */
  baseCommit: string;
  /** 源仓库根目录。 */
  repoRoot: string;
}

/**
 * 调一次 git。
 *
 * 🔴 **走 `execFile` 传参数数组，不经过 shell。**
 *
 * 第一版用的是 `tools/shell.ts` 的 `runCommand`（拼一条命令字符串），
 * 结果被真测试当场逮住：路径要加引号，而那条命令串本身又被 `cmd.exe /c "..."`
 * 包了一层，**内层引号漏进了参数**——git 收到的目录名末尾多一个 `"`，
 * 报 `could not create directory of '.git/worktrees/临时"'`。
 *
 * 参数数组从根上没有这个问题：路径里有空格、引号、中文都不用转义。
 * 这也和 `tools/search-tools.ts` 调 ripgrep 的做法一致（惯例大于新颖）。
 * 仍然满足第 123 项「git 状态调命令行读，不用进程内库」——
 * 那条要的是"别引 nodegit 这类库"，不是"必须经过 shell"。
 */
async function git(
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // `-c core.quotePath=false`：非 ASCII 文件名默认会被输出成八进制转义。
  // 不关掉它，中文名文件在 diff 和清单里都是乱码路径（见 goal/patch.ts 那条同源的坑）。
  const full = ["-c", "core.quotePath=false", ...args];
  try {
    const { stdout, stderr } = await execFileAsync("git", full, {
      cwd,
      signal,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      encoding: "utf8",
      // diff 可能很大，默认 1MB 不够。
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      // git 失败时的原话在 stderr；拿不到就退到 message，别给个空字符串让人没法查。
      stderr: e.stderr ?? e.message ?? "",
    };
  }
}

/** 这个目录是不是一个 git 仓库的工作区。 */
export async function isGitRepo(dir: string, signal: AbortSignal): Promise<boolean> {
  const r = await git(["rev-parse", "--is-inside-work-tree"], dir, signal);
  return r.ok && r.stdout.trim() === "true";
}

/**
 * 建一个隔离副本。
 *
 * 🔴 **不是 git 仓库就明确报错**，不静默退回"就在原地干"——
 * 那会让 `--best-of-n` 的 N 个候选悄悄写同一个工作区、互相覆盖，
 * 而调用方以为它们是隔离的。这正是 Fail loud 那条规矩针对的情况。
 */
export async function createWorktree(options: {
  repoRoot: string;
  /** 副本目录名的可读部分（候选编号之类）。会被清成文件名安全的形式。 */
  label: string;
  signal: AbortSignal;
}): Promise<Worktree> {
  const { repoRoot, label, signal } = options;

  if (!(await isGitRepo(repoRoot, signal))) {
    throw new TideError(
      ErrorKind.Configuration,
      `${repoRoot} 不是 git 仓库，建不了隔离副本`,
      {
        guidance:
          "隔离副本靠 git worktree。要么先 `git init`，要么别用需要隔离的功能（比如 --best-of-n）。",
      },
    );
  }

  const head = await git(["rev-parse", "HEAD"], repoRoot, signal);
  if (!head.ok) {
    // 空仓库（一次提交都没有）没有 HEAD，`git worktree add` 也会失败。
    throw new TideError(
      ErrorKind.Configuration,
      "这个仓库还没有任何提交，建不了隔离副本",
      { guidance: "先提交一次（哪怕是空提交），再用需要隔离的功能。" },
    );
  }
  const baseCommit = head.stdout.trim();

  const root = worktreeRoot();
  mkdirSync(root, { recursive: true });

  // 目录名：可读部分 + 一个够短又不会撞的后缀。
  // ⚠️ 不用时间戳做唯一性——同一批候选是同时建的，毫秒级也可能撞。
  const safe = label.replace(/[^\w一-龥-]/g, "_").slice(0, 40);
  let path = join(root, safe);
  let n = 2;
  while (existsSync(path)) {
    path = join(root, `${safe}-${n}`);
    n += 1;
  }

  const add = await git(["worktree", "add", "--detach", path, baseCommit], repoRoot, signal);
  if (!add.ok) {
    throw new TideError(ErrorKind.ExecutionFailed, "建 git 隔离副本失败", {
      guidance: "看一下 git worktree 是不是可用（git 版本要 2.5 以上）。",
      context: { stderr: add.stderr.slice(0, 400), path },
    });
  }

  log.info("worktree.created", { path, baseCommit });
  return { path, baseCommit, repoRoot };
}

/**
 * 把副本里的改动抓成一个补丁。
 *
 * 🔴 和 `goal/patch.ts` 同一个坑：**`git diff` 看不到未跟踪的新文件**。
 * 候选很可能是"新建几个文件把活干在里面"，那样 diff 是空的。
 * 所以先 `add -A`（**副本自己的暂存区，动不到用户仓库**）再 `diff --cached`。
 */
export async function collectWorktreeDiff(
  tree: Worktree,
  signal: AbortSignal,
): Promise<{ diff: string; empty: boolean; files: string[] }> {
  // 在副本里 add 是安全的：副本有自己的索引文件，和源仓库的暂存区互不相干。
  const staged = await git(["add", "-A"], tree.path, signal);
  if (!staged.ok) {
    log.warn("worktree.add_failed", { path: tree.path, stderr: staged.stderr.slice(0, 300) });
  }

  const diff = await git(["diff", "--cached", tree.baseCommit], tree.path, signal);
  if (!diff.ok) {
    throw new TideError(ErrorKind.ExecutionFailed, "抓不到隔离副本里的改动", {
      context: { stderr: diff.stderr.slice(0, 400) },
    });
  }

  const names = await git(["diff", "--cached", "--name-only", tree.baseCommit], tree.path, signal);
  const files = names.ok
    ? names.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l !== "")
    : [];

  return { diff: diff.stdout, empty: diff.stdout.trim() === "", files };
}

/**
 * ⚠️ **这里原来有一个 `applyDiff()`，已删**（2026-08-01）。
 *
 * 它把补丁应用回源仓库，自带两条护栏：先 `git apply --check` 试一遍
 * （"直接应用失败会留下一个改了一半的工作区"）、失败时把 git 原话带出来。
 * **写好了、有测试、生产零调用**——真正走的路是让**模型自己**跑 git，
 * 那是有意的设计：模型跑才过权限闸，Tide 代劳会绕过整道闸
 * （论证在 `app/start.ts` 采纳补丁那段指令的注释里）。
 *
 * 删掉的理由：护栏写在一段不走的代码里，**改的时候必然漏**——
 * 2026-07-31 就漏过一次（`app/start.ts` 的指令补了 `--check`，
 * `app/headless.ts` 的姊妹指令漏了，隔一天才补上）。
 * 按第 199 项的先例，撤掉实现、**改为补一组测试锁住真正兜底的性质**：
 * 见 `worktree.test.ts` 里「两条采纳补丁的指令都必须带 `--check`」。
 */

/**
 * 撤掉副本。
 *
 * ⚠️ **删不掉不抛错**，只记日志：清理失败不该把一次成功的调用变成失败。
 * 但**必须记**——副本留在磁盘上会越积越多，不记就没人知道。
 */
export async function removeWorktree(tree: Worktree, signal: AbortSignal): Promise<void> {
  // `--force`：副本里有未提交改动时普通 remove 会拒绝，而我们已经把要留的
  // 改动抓成补丁了，剩下的就该丢掉。
  const removed = await git(["worktree", "remove", "--force", tree.path], tree.repoRoot, signal);
  if (removed.ok) {
    log.info("worktree.removed", { path: tree.path });
    return;
  }
  log.warn("worktree.remove_failed", {
    path: tree.path,
    stderr: removed.stderr.slice(0, 300),
  });
  // git 那条路走不通就直接删目录，再让 git 清掉登记信息。
  try {
    rmSync(tree.path, { recursive: true, force: true });
    await git(["worktree", "prune"], tree.repoRoot, signal);
    log.info("worktree.removed_by_force", { path: tree.path });
  } catch (err) {
    log.warn("worktree.orphaned", {
      path: tree.path,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

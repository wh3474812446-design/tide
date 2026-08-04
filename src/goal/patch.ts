/**
 * 证据补丁文件 —— 第 162 项
 *
 * ## 这一步在干什么
 *
 * 怀疑者不能听模型自称"我改完了"，得看**真实的代码改动**。
 * 所以收工前先把 `git diff` 抓下来、截到 256KB、写成一个补丁文件，
 * 怀疑者用读文件工具自己去读（第 162 项原文的做法）。
 *
 * ## 🔴 为什么要单独处理"新建的文件"
 *
 * `git diff` **看不到未跟踪的新文件**。模型新建一个文件、把活全干在里面，
 * 补丁文件里会是一片空白——怀疑者看到"什么都没改"反而可能judge成没干活，
 * 更糟的是另一种：diff 里只有零星改动，怀疑者以为那就是全部，直接放行。
 *
 * 不能用 `git add -A --intent-to-add` 把新文件塞进 diff——那会**改用户的暂存区**，
 * 一个验收动作不该有这种副作用。所以另跑一次 `git ls-files --others`，
 * 把新建文件的清单附在补丁末尾，明确告诉怀疑者「这些是新建的，自己去读」。
 *
 * ## 截断要 fail loud
 *
 * 截了多少、还剩多少没截进来，都要写进补丁文件本身，让怀疑者看得见。
 * 悄悄截断会让怀疑者拿着半份证据下"通过"的判断。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { log } from "../log/logger.ts";
import { runCommand } from "../tools/shell.ts";

/** 第 162 项：diff 截 256KB。 */
export const PATCH_BYTE_LIMIT = 256 * 1024;

/** 抓 git 证据的超时。抓证据不该拖长收工，超了就按"抓不到"处理。 */
const GIT_TIMEOUT_MS = 20_000;

export interface PatchResult {
  /** 补丁文件落在哪。怀疑者拿这个路径去读。 */
  path: string;
  /** 写进去的字节数。 */
  bytes: number;
  /** 第 162 项：被截掉了没有。 */
  truncated: boolean;
  /** 一个改动都没有——这是个强信号，怀疑者该直接否决。 */
  empty: boolean;
  /** 新建（未跟踪）文件的路径清单。 */
  untracked: string[];
}

export function patchFilePath(sessionDir: string): string {
  return join(sessionDir, "verification-diff.patch");
}

/** 按 UTF-8 字节截断，且**不截出半个字**——截在字符边界上。 */
function truncateToBytes(text: string, limit: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return { text, truncated: false };
  // Buffer 上直接切会切坏多字节字符，`toString` 会把残缺字节变成 U+FFFD。
  // 退到最近一个完整字符边界：UTF-8 续字节是 10xxxxxx（0x80–0xBF）。
  let end = limit;
  while (end > 0) {
    const byte = buf[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/**
 * 抓一次证据，写成补丁文件。
 *
 * 抓不到（不是 git 仓库、git 没装、超时）**不抛错**，返回 undefined——
 * 由调用方决定怎么办。这里抛错会让"没在 git 仓库里干活"变成收不了工。
 * 但**一定记日志**，不静默。
 */
export async function writeEvidencePatch(options: {
  workspaceRoot: string;
  sessionDir: string;
  signal: AbortSignal;
}): Promise<PatchResult | undefined> {
  const { workspaceRoot, sessionDir, signal } = options;

  const diff = await runCommand({
    // `HEAD` 而不是裸 `git diff`：裸的只看未暂存的改动，模型要是 `git add` 过就全丢了。
    //
    // 🔴 `-c core.quotePath=false` 和下面那条 `ls-files` **必须一致**（坑 8）。
    // 这条曾经漏了：git 默认把非 ASCII 文件名输出成八进制转义
    // （`"\346\226\260\346\226\207\344\273\266.ts"`），于是**模型改过的中文名文件，
    // 怀疑者在 diff 里看到的是一串乱码路径**，读不了就等于没看到那部分改动。
    // 一个通篇中文的项目，这条漏掉等于验收对大半改动睁眼瞎。
    command: "git -c core.quotePath=false diff HEAD",
    cwd: workspaceRoot,
    shell: "default",
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
  });

  if (diff.exitCode !== 0) {
    /**
     * 🔴 **`spawnError` 不许丢**（2026-08-04 第四轮审出来的）。
     *
     * `shell.ts:420` 那边专门写过「spawn 失败不许吞」，而这里记日志时只记了
     * `exitCode / timedOut / stderr`——**恰恰漏掉了区分"git 跑了但失败"和
     * "git 压根没起来"的那个字段**。spawn 失败的表现是 `exitCode: null` +
     * `spawnError` 有值，光看前三个字段只能看到一个光秃秃的 `null`。
     *
     * 这条不是理论问题：`goal.test.ts` 那条「证据补丁」测试在并发压力下偶发红，
     * 而**它红的时候查不出原因，就是因为这一行把唯一有用的字段丢了**。
     */
    log.warn("goal.patch_unavailable", {
      exitCode: diff.exitCode,
      timedOut: diff.timedOut,
      stderr: diff.stderr.slice(0, 400),
      ...(diff.spawnError === undefined ? {} : { spawnError: String(diff.spawnError) }),
    });
    return undefined;
  }

  // 🔴 `-c core.quotePath=false` 不能省：git 默认把非 ASCII 文件名输出成
  // 八进制转义并加引号（`"\346\226\260\346\226\207\344\273\266.ts"`）。
  // 不关掉它，**模型新建的中文名文件，怀疑者拿到的是一串乱码路径、读不了**，
  // 于是看不到那部分改动就放行了——这是最坏的一类静默放水。已有回归测试锁住。
  const listing = await runCommand({
    command: "git -c core.quotePath=false ls-files --others --exclude-standard",
    cwd: workspaceRoot,
    shell: "default",
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
  });
  const patchPath = patchFilePath(sessionDir);
  const untracked =
    listing.exitCode === 0
      ? listing.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line !== "")
          // 补丁文件自己不算「模型新建的文件」。生产环境下会话目录在用户数据区、
          // 撞不上，但会话目录是可以配到工作区里的，撞上就会把空改动伪装成有改动。
          .filter((rel) => resolve(workspaceRoot, rel) !== resolve(patchPath))
      : [];

  const { text: body, truncated } = truncateToBytes(diff.stdout, PATCH_BYTE_LIMIT);
  const empty = body.trim() === "" && untracked.length === 0;

  const header: string[] = [
    `# 证据补丁 —— 这是模型这一轮改动的真实内容`,
    `# 工作区：${workspaceRoot}`,
    `# 来源：git diff HEAD`,
  ];
  if (truncated) {
    // 🔴 截断必须写在补丁里让怀疑者看见，否则它会拿半份证据下判断。
    const total = Buffer.byteLength(diff.stdout, "utf8");
    header.push(
      `# ⚠️ 改动太大，这份补丁只截了前 ${PATCH_BYTE_LIMIT} 字节（完整 diff 共 ${total} 字节）。`,
      `#    后面的改动不在这份文件里。要看被截掉的部分，自己去读对应的文件。`,
    );
  }
  if (untracked.length > 0) {
    header.push(
      `# ⚠️ 下面这些是**新建的文件**，git diff 看不到它们的内容，需要你自己去读：`,
      ...untracked.map((p) => `#   ${p}`),
    );
  }
  if (empty) {
    header.push(`# ⚠️ 一个改动都没有：git diff 是空的，也没有新建文件。`);
  }

  const content = `${header.join("\n")}\n\n${body}`;
  mkdirSync(dirname(patchPath), { recursive: true });
  writeFileSync(patchPath, content, "utf8");

  const bytes = Buffer.byteLength(content, "utf8");
  log.info("goal.patch_written", { bytes, truncated, empty, untracked: untracked.length });
  return { path: patchPath, bytes, truncated, empty, untracked };
}

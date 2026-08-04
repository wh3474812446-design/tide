/**
 * git 隔离副本的测试 —— 第 61 项
 *
 * 🔴 **真建 git 仓库、真开 worktree、真应用补丁**，不打桩。
 * 理由：这一块的价值全在"git 到底怎么表现"上——
 * 打了桩就只是在验我自己对 git 的想象，而这一版的
 * `--best-of-n` 会拿它去改真文件。
 *
 * 没装 git（或者 git 太老不支持 worktree）时整组 `t.skip` 并写明原因，
 * 不假装通过（参照现有那条符号链接测试的做法）。
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-wt-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { createWorktree, collectWorktreeDiff, removeWorktree, isGitRepo } = await import(
  "./worktree.ts"
);
const { runCommand } = await import("../tools/shell.ts");

const signal = new AbortController().signal;
const repos: string[] = [];

/** git 可用吗（且支持 worktree）。 */
let gitOk = false;
let skipReason = "";

before(async () => {
  const version = await runCommand({
    command: "git --version",
    cwd: tmpdir(),
    shell: "default",
    timeoutMs: 20_000,
    signal,
  });
  if (version.exitCode !== 0) {
    skipReason = "本机没装 git";
    return;
  }
  const m = /git version (\d+)\.(\d+)/.exec(version.stdout);
  const major = Number(m?.[1] ?? 0);
  const minor = Number(m?.[2] ?? 0);
  // `git worktree` 是 2.5 引入的。
  if (major < 2 || (major === 2 && minor < 5)) {
    skipReason = `git 太老（${version.stdout.trim()}），worktree 要 2.5 以上`;
    return;
  }
  gitOk = true;
});

after(() => {
  for (const dir of [...repos, dataRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

/** 建一个有一次提交的真仓库。 */
async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "tide-wt-repo-"));
  repos.push(dir);
  const run = async (command: string) => {
    const r = await runCommand({ command, cwd: dir, shell: "default", timeoutMs: 30_000, signal });
    if (r.exitCode !== 0) throw new Error(`${command} 失败：${r.stderr}`);
  };
  await run("git init");
  // 本机可能没配 user.name/email，提交会失败——按仓库级配上，不动全局配置。
  await run('git config user.email "test@tide.local"');
  await run('git config user.name "Tide Test"');
  await run("git config commit.gpgsign false");
  // 🔴 关掉换行转换。Git for Windows 默认 `core.autocrlf=true`，checkout 时把
  // LF 换成 CRLF——那是 git 的正常行为（不是我们的缺陷），但会让下面
  // 「应用回源仓库」的断言随机器的全局 git 配置变来变去。
  // 这个测试要验的是"补丁到底应用上了没有"，不是 git 的换行策略，所以按仓库级关掉。
  await run("git config core.autocrlf false");
  await run("git config core.eol lf");
  writeFileSync(join(dir, "a.txt"), "原始内容\n", "utf8");
  writeFileSync(join(dir, "keep.txt"), "别动我\n", "utf8");
  await run("git add -A");
  await run('git commit -m "初始"');
  return dir;
}

describe("第 61 项 · git 隔离副本", () => {
  test("认得出是不是 git 仓库", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    assert.equal(await isGitRepo(repo, signal), true);
    const plain = mkdtempSync(join(tmpdir(), "tide-wt-plain-"));
    repos.push(plain);
    assert.equal(await isGitRepo(plain, signal), false);
  });

  test("🔴 不是 git 仓库时明确报错，不静默退回原地干", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const plain = mkdtempSync(join(tmpdir(), "tide-wt-plain2-"));
    repos.push(plain);
    await assert.rejects(
      () => createWorktree({ repoRoot: plain, label: "候选1", signal }),
      (err: unknown) => {
        assert.match(String(err), /不是 git 仓库/);
        // 静默退回的后果：N 个候选写同一个工作区互相覆盖，而调用方以为隔离了。
        return true;
      },
    );
  });

  test("建出来的副本是独立目录，有源仓库的文件", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "候选1", signal });
    try {
      assert.notEqual(tree.path, repo, "副本必须是另一个目录");
      assert.equal(existsSync(join(tree.path, "a.txt")), true, "源仓库的文件要在");
      assert.equal(readFileSync(join(tree.path, "a.txt"), "utf8"), "原始内容\n");
      assert.match(tree.baseCommit, /^[0-9a-f]{7,40}$/, "要记下基线提交");
    } finally {
      await removeWorktree(tree, signal);
    }
  });

  test("🔴 两个副本互不影响——这就是 best-of-n 要的隔离", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    const a = await createWorktree({ repoRoot: repo, label: "候选1", signal });
    const b = await createWorktree({ repoRoot: repo, label: "候选1", signal });
    try {
      assert.notEqual(a.path, b.path, "同名 label 也要各得一个目录");

      writeFileSync(join(a.path, "a.txt"), "甲改的\n", "utf8");
      writeFileSync(join(b.path, "a.txt"), "乙改的\n", "utf8");

      assert.equal(readFileSync(join(a.path, "a.txt"), "utf8"), "甲改的\n");
      assert.equal(readFileSync(join(b.path, "a.txt"), "utf8"), "乙改的\n", "互相不该覆盖");
      // 🔴 源仓库一个字都不该动。
      assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "原始内容\n", "源仓库必须保持原样");
    } finally {
      await removeWorktree(a, signal);
      await removeWorktree(b, signal);
    }
  });

  test("抓改动：改过的文件进 diff", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "候选", signal });
    try {
      writeFileSync(join(tree.path, "a.txt"), "改过了\n", "utf8");
      const result = await collectWorktreeDiff(tree, signal);
      assert.equal(result.empty, false);
      assert.match(result.diff, /改过了/);
      assert.ok(result.files.includes("a.txt"), `文件清单里该有 a.txt，实际：${result.files}`);
    } finally {
      await removeWorktree(tree, signal);
    }
  });

  test("🔴 新建的文件也要进 diff（git diff 默认看不到未跟踪文件）", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    // 这是 goal/patch.ts 同源的坑：候选很可能"新建几个文件把活干在里面"，
    // 漏掉未跟踪文件的话，diff 是空的，评审看到"什么都没改"。
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "候选", signal });
    try {
      writeFileSync(join(tree.path, "新文件.ts"), "export const x = 1;\n", "utf8");
      const result = await collectWorktreeDiff(tree, signal);
      assert.equal(result.empty, false, "新建文件必须算改动");
      assert.match(result.diff, /新文件\.ts/, "🔴 中文名也要正常出现，不能是八进制转义");
      assert.match(result.diff, /export const x = 1/);
    } finally {
      await removeWorktree(tree, signal);
    }
  });

  test("什么都没改时 empty 为真", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "候选", signal });
    try {
      const result = await collectWorktreeDiff(tree, signal);
      assert.equal(result.empty, true);
    } finally {
      await removeWorktree(tree, signal);
    }
  });

  test("撤副本：目录删掉，源仓库不受影响", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "临时", signal });
    writeFileSync(join(tree.path, "a.txt"), "改了但不要\n", "utf8");
    await removeWorktree(tree, signal);
    assert.equal(existsSync(tree.path), false, "副本目录该没了");
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "原始内容\n", "源仓库保持原样");
  });

  test("🔴 副本放在用户数据目录下，不在工作区里", async (t) => {
    if (!gitOk) return t.skip(skipReason);
    // 放工作区里会被自己的搜索工具扫到、也会被 git 看见（一堆未跟踪文件）。
    const repo = await makeRepo();
    const tree = await createWorktree({ repoRoot: repo, label: "候选", signal });
    try {
      assert.ok(
        tree.path.startsWith(dataRoot),
        `副本该在用户数据目录下，实际在 ${tree.path}`,
      );
      assert.ok(!tree.path.startsWith(repo), "绝不能建在工作区里面");
    } finally {
      await removeWorktree(tree, signal);
    }
  });
});

/**
 * 🔴 `applyDiff` 撤掉之后，护栏靠这一条钉着（2026-08-01）
 *
 * `worktree.ts` 里原来有个 `applyDiff()`，自带两条护栏（先 `git apply --check`
 * 试一遍、失败带出 git 原话），**写好了、有测试、生产零调用**——
 * 真正走的路是让**模型自己**跑 git（那样才过权限闸，Tide 代劳会绕过整道闸）。
 *
 * 护栏写在一段不走的代码里，**改的时候必然漏**：2026-07-31 就漏过一次——
 * `app/start.ts` 的指令补了 `--check`，`app/headless.ts` 的姊妹指令漏了，
 * 隔一天才补上。按第 199 项的先例撤掉实现，改为在这里锁住真正兜底的性质。
 *
 * ⚠️ **用文本扫描而不是运行时断言**：这两处是**给模型看的指令文本**，
 * 运行时根本不执行，只能这么测。同 `start.test.ts` 那条「只许有一处装配点」。
 */
describe("🔴 采纳补丁的指令必须先 --check（两处都要有）", () => {
  const SITES = [
    { file: "../app/start.ts", what: "子助手交回补丁时给模型的指令" },
    { file: "../app/headless.ts", what: "-p --best-of-n 的评比指令" },
  ];

  for (const site of SITES) {
    test(`${site.what}（${site.file}）`, () => {
      const text = readFileSync(new URL(site.file, import.meta.url), "utf8");
      const applies = [...text.matchAll(/git apply[^\n`"]*/g)].map((m) => m[0]);

      assert.ok(applies.length >= 2, `${site.file} 里应该有 --check 和真应用两句，实际：${applies.length}`);
      assert.ok(
        applies.some((a) => a.includes("--check")),
        `🔴 ${site.file} 的指令没有 --check —— 应用失败会留下一个改了一半的工作区`,
      );
      assert.ok(
        applies.some((a) => a.includes("--3way") && !a.includes("--check")),
        `${site.file} 还要有真正应用那一句`,
      );
    });
  }
});

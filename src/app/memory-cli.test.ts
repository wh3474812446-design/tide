/**
 * `tide memory clear` 的测试 —— 第 142 项 + P1-z
 *
 * 🔴 **T-9：`app/memory-cli.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * 这是**破坏性命令**，三条性质一条都不能丢：
 *   ① **不显式指定范围就什么都不做**——这是防手滑的全部设计
 *   ② **报告里必须带上目录路径**：光说"0 个文件"看着像成功，
 *      实际可能是工作区根判断错了、目录压根不在那儿
 *   ③ **P1-z：有删不掉的就不许说"清完了"，退出码还要非零**——
 *      "我以为清干净了其实没有"是破坏性命令最坏的收场
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-memcli-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { runMemoryCommand } = await import("./memory-cli.ts");
const { memoryPaths } = await import("../memory/store.ts");

const workspaces: string[] = [];
after(() => {
  for (const dir of [...workspaces, dataRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

/** 跑一次命令，把 stdout / stderr 都收回来。 */
function run(args: readonly string[], cwd: string): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => {
    out += s;
    return true;
  }) as never;
  process.stderr.write = ((s: string) => {
    err += s;
    return true;
  }) as never;
  try {
    return { code: runMemoryCommand(args, cwd), out, err };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

let ws: string;
let dirs: ReturnType<typeof memoryPaths>;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "tide-memcli-ws-"));
  workspaces.push(ws);
  // 有 `.git` 才会被认成工作区根。
  mkdirSync(join(ws, ".git"), { recursive: true });

  dirs = memoryPaths(ws);
  /**
   * 🔴 全局记忆目录是**所有工作区共用的一个路径**（`paths.memoryDir`），
   * 而下面有一条测试会故意把它换成一个同名文件来制造"读不了"。
   * 不在这里复原的话，那条测试会**污染它之后的每一条**——
   * 表现为 `ENOTDIR`，看起来像别的地方坏了。
   */
  if (existsSync(dirs.globalDir) && !statSync(dirs.globalDir).isDirectory()) {
    rmSync(dirs.globalDir, { force: true });
  }
  mkdirSync(dirs.sessionsDir, { recursive: true });
  writeFileSync(join(dirs.globalDir, "全局卡片.md"), "全局", "utf8");
  writeFileSync(join(dirs.projectDir, "项目卡片.md"), "项目", "utf8");
  writeFileSync(join(dirs.sessionsDir, "会话.jsonl"), "{}", "utf8");
});

describe("🔴 第 142 项 · 不显式指定范围就什么都不做（防手滑那道门）", () => {
  test("光敲 `memory clear` → 一个文件都不删，退出码 64，并把用法摆出来", () => {
    const r = run(["clear"], ws);

    assert.equal(r.code, 64, "参数用法错要用 64（EX_USAGE），不能当成功");
    assert.match(r.err, /没指定要清哪个范围，什么都没做/);
    assert.match(r.err, /--sessions/, "要把可选范围列出来");
    assert.match(r.err, /没有回收站/, "🔴 要提醒这是不可逆的");
    // 真的一个都没删。
    assert.deepEqual(readdirSync(dirs.projectDir).sort(), ["sessions", "项目卡片.md"]);
    assert.deepEqual(readdirSync(dirs.sessionsDir), ["会话.jsonl"]);
  });

  test("不认识的子命令也是 64 + 用法，不当无事发生", () => {
    const r = run(["清空"], ws);
    assert.equal(r.code, 64);
    assert.match(r.err, /不认识的记忆子命令：清空/);
  });

  test("连子命令都没有时，报错里要看得出「空」而不是 undefined", () => {
    const r = run([], ws);
    assert.equal(r.code, 64);
    assert.match(r.err, /（空）/);
    assert.doesNotMatch(r.err, /undefined/, "报错里不该漏出 undefined");
  });
});

describe("第 142 项 · 各个范围只清自己那一份", () => {
  test("`--sessions` 只清会话日志，记忆卡片一个不动", () => {
    const r = run(["clear", "--sessions"], ws);

    assert.equal(r.code, 0);
    assert.deepEqual(readdirSync(dirs.sessionsDir), [], "会话日志该清空");
    assert.ok(readdirSync(dirs.projectDir).includes("项目卡片.md"), "🔴 项目记忆不该被连累");
    assert.ok(readdirSync(dirs.globalDir).includes("全局卡片.md"), "🔴 全局记忆不该被连累");
  });

  test("🔴 `--project` 只清卡片，不许把 sessions 子目录一起端了", () => {
    // 只删文件不递归——这条是有意的，递归删除在"清库"命令里太容易出事。
    const r = run(["clear", "--project"], ws);

    assert.equal(r.code, 0);
    assert.ok(!readdirSync(dirs.projectDir).includes("项目卡片.md"), "卡片该清掉");
    assert.deepEqual(readdirSync(dirs.sessionsDir), ["会话.jsonl"], "🔴 会话日志归 --sessions 管");
  });

  test("`--global` 只清全局，项目的不动", () => {
    const r = run(["clear", "--global"], ws);

    assert.equal(r.code, 0);
    assert.ok(!readdirSync(dirs.globalDir).includes("全局卡片.md"));
    assert.ok(readdirSync(dirs.projectDir).includes("项目卡片.md"));
  });

  test("`--all` 三样全清", () => {
    const r = run(["clear", "--all"], ws);

    assert.equal(r.code, 0);
    assert.ok(!readdirSync(dirs.globalDir).includes("全局卡片.md"));
    assert.ok(!readdirSync(dirs.projectDir).includes("项目卡片.md"));
    assert.deepEqual(readdirSync(dirs.sessionsDir), []);
  });
});

describe("🔴 报告必须能自证「清的是哪儿」", () => {
  test("每一行都带上目录路径，还要报出工作区根", () => {
    // 光说"0 个文件"看着像成功，实际可能是工作区根判断错了、清错了地方。
    // 这条是真踩出来的：当时看到"清完了：0 个文件"，文件好端端在另一个目录。
    const r = run(["clear", "--all"], ws);

    assert.match(r.out, /工作区根：/, "🔴 要能看出它认的根是哪个");
    assert.ok(r.out.includes(dirs.globalDir), "🔴 全局记忆那一行要带目录");
    assert.ok(r.out.includes(dirs.projectDir), "🔴 项目记忆那一行要带目录");
    assert.ok(r.out.includes(dirs.sessionsDir), "🔴 会话日志那一行要带目录");
  });

  test("目录压根不存在时要明说，不能显示成「0 个文件」蒙混过去", () => {
    rmSync(dirs.globalDir, { recursive: true, force: true });
    const r = run(["clear", "--global"], ws);

    assert.equal(r.code, 0);
    assert.match(r.out, /这个目录不存在/, "🔴 「不存在」和「空的」是两回事");
  });
});

describe("🔴 P1-z · 有删不掉的就不许说「清完了」", () => {
  test("目录读不了时：报「没清干净」、列出原因、退出码非零", () => {
    // 造一个读不了的场景：把目录换成一个同名文件，readdirSync 会抛。
    rmSync(dirs.globalDir, { recursive: true, force: true });
    writeFileSync(dirs.globalDir, "我不是目录", "utf8");

    const r = run(["clear", "--global"], ws);

    assert.notEqual(r.code, 0, "🔴 没清干净就不能给 0——脚本会当成功");
    assert.match(r.out, /没清干净/, "🔴 绝不能说「清完了」");
    assert.doesNotMatch(r.out, /^清完了/m);
    assert.match(r.out, /没删掉/, "要点明还在盘上");
    assert.ok(r.out.includes(dirs.globalDir), "要说清是哪个路径出的问题");
  });

  test("全都删干净时才说「清完了」，退出码 0", () => {
    const r = run(["clear", "--all"], ws);
    assert.equal(r.code, 0);
    assert.match(r.out, /清完了/);
    assert.doesNotMatch(r.out, /没删掉/);
  });
});

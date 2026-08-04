/**
 * 按名找文件 / 按内容搜 的行为测试 —— 第 19–25 项 + 第 122 项
 *
 * 🔴 **T-10：这两个工具"加载了但行为零测试"**——审查原文点名
 * 「`search-tools.ts`（glob + ripgrep 全部）」。
 *
 * 它们是模型**最常用**的两个只读工具：找不到文件、搜不到内容的时候，
 * 模型会以为"这个项目里没有"，然后基于一个错误前提往下做。
 * 搜索坏掉不会报错，只会让它安静地做错事。
 *
 * 这里跑的是**真的 ripgrep**（第 122 项随包分发的那个），不打桩——
 * 打桩就只验了我们自己拼参数的那几行，验不到"拼出来的参数 rg 认不认"。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { makeGlobTool, makeSearchTool, ripgrepPath } from "./search-tools.ts";
import { PermissionMode } from "../core/port.ts";
import type { ToolContext } from "../core/tool-registry.ts";

let work: string;
const temps: string[] = [];

before(() => {
  work = mkdtempSync(join(tmpdir(), "tide-search-"));
  temps.push(work);

  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, ".git"), { recursive: true });
  mkdirSync(join(work, "node_modules", "pkg"), { recursive: true });

  writeFileSync(join(work, "src", "甲.ts"), "const 找我 = 1;\nexport default 找我;\n", "utf8");
  writeFileSync(join(work, "src", "乙.ts"), "// 这里也有 找我\nconst x = 2;\n", "utf8");
  writeFileSync(join(work, "src", "丙.js"), "const 找我 = 3;\n", "utf8");
  writeFileSync(join(work, "readme.md"), "标题\n\nFINDME 大写的\n", "utf8");
  // 这两处**不该**被搜到／列到。
  writeFileSync(join(work, ".git", "config"), "找我 = 不该出现\n", "utf8");
  writeFileSync(join(work, "node_modules", "pkg", "index.js"), "const 找我 = 4;\n", "utf8");
  /**
   * 🔴 `node_modules` 被跳过**靠的是 `.gitignore`，不是硬编码**。
   * 工具描述里写的就是「自动跳过 .git 和 .gitignore 里的东西」。
   * 不写这个文件的话，rg 会老老实实搜进 node_modules——
   * 我第一版测试就是漏了它，断言了一条工具从没承诺过的行为。
   * （另外 rg 只在 git 仓库里才应用 .gitignore，所以上面那个 `.git` 目录也是必需的。）
   */
  writeFileSync(join(work, ".gitignore"), "node_modules/\n", "utf8");
});

after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

function ctx(): ToolContext {
  return {
    workspaceRoot: work,
    permissionMode: PermissionMode.Default,
    signal: new AbortController().signal,
    turn: 1,
  };
}

const glob = makeGlobTool();
const search = makeSearchTool();

describe("第 122 项 · 随包的 ripgrep", () => {
  test("路径解析得出来（解析不出来这两个工具全废）", () => {
    assert.match(ripgrepPath(), /rg(\.exe)?$/);
  });
});

describe("🔴 T-10 · 按名找文件（glob_files）", () => {
  test("按模式列出文件，路径都列出来了", async () => {
    const out = await glob.execute({ pattern: "src/**/*.ts" }, ctx());

    assert.match(out, /甲\.ts/);
    assert.match(out, /乙\.ts/);
    assert.doesNotMatch(out, /丙\.js/, "模式限定了 .ts，不该带上 .js");
  });

  test("🔴 一个都没匹配上时要明说，不能返回空字符串", async () => {
    // 空字符串会被模型当成"工具没说话"，它多半会重试一遍或者瞎猜。
    const out = await glob.execute({ pattern: "**/*.没有这种后缀" }, ctx());

    assert.match(out, /没有匹配/);
    assert.match(out, /没有这种后缀/, "要把它找的是什么回显出来");
  });

  test("🔴 `.git` 里的东西不许列出来", async () => {
    const out = await glob.execute({ pattern: "**/config" }, ctx());
    assert.doesNotMatch(out, /\.git/, "🔴 `.git` 内部文件列给模型没有意义，还可能带出敏感内容");
  });

  test("能指定在哪个子目录下找", async () => {
    const out = await glob.execute({ pattern: "*.ts", path: join(work, "src") }, ctx());
    assert.match(out, /甲\.ts/);
    assert.doesNotMatch(out, /readme\.md/);
  });

  test("🔴 没给 pattern 要报错，不能当成「列出所有文件」", async () => {
    await assert.rejects(() => glob.execute({}, ctx()), /pattern|按名找文件/);
  });
});

describe("🔴 T-10 · 按内容搜（search_code）", () => {
  test("搜到了要给出文件、行号和该行内容", async () => {
    const out = await search.execute({ pattern: "找我" }, ctx());

    assert.match(out, /甲\.ts/);
    assert.match(out, /乙\.ts/);
    assert.match(out, /:\d+:/, "🔴 要带行号——没有行号模型没法定位");
    assert.match(out, /找我/, "命中的那一行内容要带上");
  });

  test("🔴 一个都没搜到时要明说（ripgrep 这时退出码是 1，那不是错误）", async () => {
    // 这条守的是 `runRipgrep` 里那个 `if (e.code === 1) return ""` 分支：
    // 把"没搜到"当成执行失败抛出去，模型会以为搜索坏了而不是"确实没有"。
    const out = await search.execute({ pattern: "这段文字在项目里绝对不存在xyzzy" }, ctx());

    assert.match(out, /没搜到/);
    assert.doesNotMatch(out, /失败/, "🔴 「没搜到」不是「搜索失败」");
  });

  test("`glob` 参数能把范围限定到某类文件", async () => {
    const out = await search.execute({ pattern: "找我", glob: "*.js" }, ctx());

    assert.match(out, /丙\.js/);
    assert.doesNotMatch(out, /甲\.ts/, "限定了 *.js 就不该出现 .ts");
  });

  test("`ignore_case` 生效——不开时区分大小写", async () => {
    const sensitive = await search.execute({ pattern: "findme" }, ctx());
    assert.match(sensitive, /没搜到/, "不开忽略大小写时，小写搜不到大写的 FINDME");

    const insensitive = await search.execute({ pattern: "findme", ignore_case: true }, ctx());
    assert.match(insensitive, /readme\.md/, "🔴 开了忽略大小写就该搜得到");
  });

  test("`context_lines` 能带出上下文行", async () => {
    const none = await search.execute({ pattern: "FINDME" }, ctx());
    const withCtx = await search.execute({ pattern: "FINDME", context_lines: 2 }, ctx());

    assert.ok(
      withCtx.split("\n").length > none.split("\n").length,
      "🔴 要了上下文就该比不要的时候行数多",
    );
    assert.match(withCtx, /标题/, "前面那行该被带出来");
  });

  test("🔴 `.gitignore` 里的东西不该被搜进去（这里是 node_modules）", async () => {
    // 搜出一堆依赖里的命中，等于把模型的窗口烧掉，还会把它引到不该改的文件上。
    const out = await search.execute({ pattern: "找我" }, ctx());
    assert.doesNotMatch(out, /node_modules/, "🔴 .gitignore 里的目录必须被跳过");
    assert.match(out, /甲\.ts/, "正向锚点：该搜到的还得搜到，否则这条否定断言是空转的");
  });

  test("🔴 没给 pattern 要报错", async () => {
    await assert.rejects(() => search.execute({}, ctx()), /pattern|按内容搜/);
  });

  test("两个工具都声明成只读且可并发（第 128 项：能力位决定能不能并行）", () => {
    assert.deepEqual(glob.capabilities, { readOnly: true, concurrencySafe: true });
    assert.deepEqual(search.capabilities, { readOnly: true, concurrencySafe: true });
  });
});

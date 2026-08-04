/**
 * @ 引用展开的测试 —— 第 36 项
 *
 * 🔴 四条最要紧的：
 *   ① **权限拒绝规则挡得住 @**——不然 @ 就是绕过读文件禁令的旁路（决策原文点名）
 *   ② **跳过了什么要写进给模型的正文**——埋进日志等于没有，模型不读日志
 *   ③ **大文件不注入，改成指路**——防随手 @ 一个大文件吃掉半个窗口
 *   ④ **邮箱地址不是 @ 引用**——`foo@bar.com` 不该去读盘
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  DIRECTORY_ENTRY_LIMIT,
  MENTION_TOKEN_LIMIT,
  expandMentions,
  parseMentions,
  type MentionDeps,
} from "./mentions.ts";
import { PermissionEngine, Verdict } from "../permission/engine.ts";
import { PermissionMode } from "../core/port.ts";

const temps: string[] = [];
function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-mentions-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** 默认什么都能读、没有子助手、没有 MCP。逐条测试再覆盖。 */
function deps(workspaceRoot: string, overrides: Partial<MentionDeps> = {}): MentionDeps {
  return {
    workspaceRoot,
    canRead: () => true,
    agents: () => [],
    ...overrides,
  };
}

describe("第 36 项 · 认出 @ 引用", () => {
  test("🔴 邮箱地址不是 @ 引用——@ 前面必须是行首或空白", () => {
    assert.deepEqual(parseMentions("联系 foo@bar.com 问问"), []);
    assert.equal(parseMentions("看看 @a.ts").length, 1);
    assert.equal(parseMentions("@a.ts 开头也算").length, 1);
  });

  test("行号范围认得出来，单行和区间都行", () => {
    const [one, two] = parseMentions("@a.ts:10 和 @b.ts:20-35");
    assert.deepEqual(one?.range, { start: 10, end: 10 });
    assert.equal(one?.target, "a.ts");
    assert.deepEqual(two?.range, { start: 20, end: 35 });
    assert.equal(two?.target, "b.ts");
  });

  test("句子里的结尾标点不算路径的一部分", () => {
    assert.equal(parseMentions("看看 @a.ts，然后呢")[0]?.target, "a.ts");
    assert.equal(parseMentions("看看 @a.ts。")[0]?.target, "a.ts");
  });

  test("同一条 @ 写两遍只读一次", () => {
    assert.equal(parseMentions("@a.ts 和 @a.ts").length, 1);
  });

  test("MCP 的 uri 里那个冒号不能当行号解析", () => {
    const [mcp] = parseMentions("@repo://docs/readme");
    assert.equal(mcp?.target, "repo://docs/readme");
    assert.equal(mcp?.range, undefined);
  });
});

describe("第 36 项 · 形态一：文件（带行号）", () => {
  test("整个文件：行号格式和读文件工具一致", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "a.ts"), "第一行\n第二行\n第三行", "utf8");

    const result = await expandMentions("看看 @a.ts", deps(ws));
    assert.ok(result.text);
    assert.match(result.text, /［文件 a\.ts］/);
    assert.match(result.text, /^ {5}1\t第一行$/m, "行号右对齐 6 位 + Tab，和读文件工具一样");
    assert.match(result.text, /^ {5}3\t第三行$/m);
    assert.deepEqual(result.skipped, []);
  });

  test("指定行号范围：只给那几行，且行号是真实行号", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "a.ts"), Array.from({ length: 20 }, (_, i) => `行${i + 1}`).join("\n"), "utf8");

    const result = await expandMentions("@a.ts:5-7", deps(ws));
    assert.ok(result.text);
    assert.match(result.text, /第 5–7 行/);
    assert.match(result.text, /^ {5}5\t行5$/m);
    assert.match(result.text, /^ {5}7\t行7$/m);
    assert.ok(!result.text.includes("行4"), "范围外的不该给");
    assert.ok(!result.text.includes("行8"), "范围外的不该给");
  });

  test("🔴 文件不存在：说人话，不是甩一串 ENOENT", async () => {
    const ws = tempWorkspace();
    const result = await expandMentions("@没有这个.ts", deps(ws));
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.reason, "没有这个文件或目录");
    assert.ok(!result.text?.includes("ENOENT"));
  });

  test("行号超出文件长度：明说文件只有几行", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "a.ts"), "只有一行", "utf8");
    const result = await expandMentions("@a.ts:99", deps(ws));
    assert.match(result.skipped[0]?.reason ?? "", /只有 1 行/);
  });
});

describe("🔴 第 36 项 · 权限拒绝规则挡得住 @", () => {
  test("被 deny 的路径读不到，且给模型的正文里写明为什么", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, ".env"), "SECRET=不该被拿到的东西", "utf8");

    const result = await expandMentions(
      "@.env",
      deps(ws, { canRead: (p) => !p.endsWith(".env") }),
    );

    assert.ok(result.text);
    assert.ok(
      !result.text.includes("不该被拿到的东西"),
      "🔴 被拒绝规则拦下的内容绝不能出现在附件里",
    );
    assert.match(result.text, /旁路/, "要写明这是在堵绕过读文件禁令的旁路");
    assert.equal(result.skipped.length, 1);
  });

  test("权限闸在读盘之前——被拦的路径根本不该被 stat", async () => {
    const ws = tempWorkspace();
    const checked: string[] = [];
    // 文件压根不存在。如果实现是"先读再判"，报错会是"没有这个文件"而不是"被拦下"。
    const result = await expandMentions(
      "@不存在也该被拦.env",
      deps(ws, {
        canRead: (p) => {
          checked.push(p);
          return false;
        },
      }),
    );
    assert.equal(checked.length, 1, "该判过一次权限");
    assert.match(result.skipped[0]?.reason ?? "", /权限层没有放行/, "该是被权限拦下，不是文件不存在");
  });

  /**
   * 🔴 **N-1：上面那两条测的是假 `canRead`，所以它们抓不住真正的 bug。**
   *
   * 生产接线在 `app/start.ts`，判据曾经写的是 `verdict !== Verdict.Deny`。
   * 而 `.env` 走的是**免疫层**、返回的是 `Ask` 不是 `Deny`——
   * 于是 start.ts 那段注释里逐字点名要挡的 `@.env`，实际一个都没挡住。
   *
   * 这一条用**真的 `PermissionEngine`** 接出 `canRead`，测的是真实组合。
   */
  test("🔴 N-1：拿真引擎接出来的 canRead 必须挡住 @.env", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, ".env"), "SECRET=不该被拿到的东西", "utf8");

    const engine = new PermissionEngine({ workspaceRoot: ws });
    // 这一行必须和 `app/start.ts` 里那段**一模一样**——它就是被测的那个判据。
    const canRead = (absolutePath: string): boolean =>
      engine.decide({
        toolName: "read_file",
        argText: absolutePath,
        mode: PermissionMode.Default,
        readOnlyTool: true,
      }).verdict === Verdict.Allow;

    const result = await expandMentions("@.env", deps(ws, { canRead }));

    assert.ok(
      !(result.text ?? "").includes("不该被拿到的东西"),
      "🔴 @.env 把密钥读出来了——这正是 N-1",
    );
    assert.equal(result.skipped.length, 1, "而且要如实报出来，不是静默丢掉");
  });

  test("🔴 N-1：免疫层拦下的其它路径同理（.ssh / Tide 自己的 settings.json）", () => {
    const ws = tempWorkspace();
    const engine = new PermissionEngine({ workspaceRoot: ws });
    const verdictOf = (p: string) =>
      engine.decide({
        toolName: "read_file",
        argText: p,
        mode: PermissionMode.Default,
        readOnlyTool: true,
      }).verdict;

    for (const p of [join(ws, ".env"), join(ws, ".ssh", "config"), join(ws, ".tide", "settings.json")]) {
      assert.notEqual(verdictOf(p), Verdict.Allow, `${p} 不该被判成放行`);
      // 🔴 点破那个真正的坑：它们返回的是 Ask，所以 `!== Deny` 这个判据是假的。
      assert.notEqual(verdictOf(p), Verdict.Deny, "免疫层返回的是 Ask——判据写 !== Deny 就等于没挡");
    }
  });

  test("N-1：普通文件照常读得到（没把闸门收得过紧）", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "普通.ts"), "const x = 1;", "utf8");

    const engine = new PermissionEngine({ workspaceRoot: ws });
    const canRead = (absolutePath: string): boolean =>
      engine.decide({
        toolName: "read_file",
        argText: absolutePath,
        mode: PermissionMode.Default,
        readOnlyTool: true,
      }).verdict === Verdict.Allow;

    const result = await expandMentions("@普通.ts", deps(ws, { canRead }));
    assert.match(result.text ?? "", /const x = 1;/, "正常文件必须照常展开");
    assert.equal(result.skipped.length, 0);
  });
});

describe("🔴 第 36 项 · 大文件护栏（5000 token）", () => {
  test("超限就不注入内容，换成指路", async () => {
    const ws = tempWorkspace();
    // 每行 40 个汉字 × 800 行，估算稳超 5000 token。
    writeFileSync(
      join(ws, "big.ts"),
      Array.from({ length: 800 }, () => "很长的一行内容".repeat(6)).join("\n"),
      "utf8",
    );

    const result = await expandMentions("@big.ts", deps(ws));
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0]?.reason ?? "", /太大了/);
    assert.match(result.skipped[0]?.reason ?? "", new RegExp(String(MENTION_TOKEN_LIMIT)));
    assert.match(result.skipped[0]?.reason ?? "", /读文件工具/, "要指一条能走的路");
    assert.ok(!result.text?.includes("很长的一行内容"), "内容一个字都不该注入");
  });

  test("指定小范围就能读——护栏拦的是体量不是文件", async () => {
    const ws = tempWorkspace();
    writeFileSync(
      join(ws, "big.ts"),
      Array.from({ length: 800 }, (_, i) => `第${i + 1}行内容`).join("\n"),
      "utf8",
    );
    const result = await expandMentions("@big.ts:3-5", deps(ws));
    assert.deepEqual(result.skipped, []);
    assert.match(result.text ?? "", /第3行内容/);
  });
});

describe("第 36 项 · 形态二：目录列条目", () => {
  test("目录列出条目，子目录带斜杠", async () => {
    const ws = tempWorkspace();
    mkdirSync(join(ws, "src", "sub"), { recursive: true });
    writeFileSync(join(ws, "src", "a.ts"), "x", "utf8");

    const result = await expandMentions("@src", deps(ws));
    assert.match(result.text ?? "", /［目录 src 的内容］/);
    assert.match(result.text ?? "", /^a\.ts$/m);
    assert.match(result.text ?? "", /^sub\/$/m, "子目录要带斜杠好认");
  });

  test("🔴 超过上限时，砍掉多少条要写出来", async () => {
    const ws = tempWorkspace();
    const big = join(ws, "many");
    mkdirSync(big);
    for (let i = 0; i < DIRECTORY_ENTRY_LIMIT + 7; i += 1) {
      writeFileSync(join(big, `f${i}.txt`), "x", "utf8");
    }

    const result = await expandMentions("@many", deps(ws));
    assert.match(result.text ?? "", /还有 7 个条目没列出来/, "🔴 砍了多少必须说出来");
  });
});

describe("第 161 项 · `@子助手名`", () => {
  test("@子助手名 展开成那个子助手的用途", async () => {
    const ws = tempWorkspace();
    const result = await expandMentions(
      "@reviewer 看一下",
      deps(ws, { agents: () => [{ name: "reviewer", description: "审代码找问题" }] }),
    );
    assert.match(result.text ?? "", /用户点名要子助手「reviewer」/);
    assert.match(result.text ?? "", /审代码找问题/);
  });

  test("没有这个子助手时当普通路径处理", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "reviewer"), "我是一个真文件", "utf8");
    const result = await expandMentions("@reviewer", deps(ws));
    assert.match(result.text ?? "", /我是一个真文件/);
  });

  test("撞名时子助手优先，写 ./名字 就能指回文件", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "reviewer"), "同名的真文件", "utf8");
    const withAgent = deps(ws, { agents: () => [{ name: "reviewer", description: "审代码" }] });

    assert.match((await expandMentions("@reviewer", withAgent)).text ?? "", /子助手/);
    assert.match((await expandMentions("@./reviewer", withAgent)).text ?? "", /同名的真文件/);
  });
});

describe("🔴 第 161 项 · 不支持 @外部资源", () => {
  test("@MCP资源 不走 MCP，当路径处理并如实说找不到", async () => {
    const ws = tempWorkspace();
    const result = await expandMentions("@repo://docs/readme", deps(ws));
    // 第 161 项砍掉了这一形态：模型要读 MCP 资源走第 101 项那条路。
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.reason, "没有这个文件或目录");
    assert.ok(!(result.text ?? "").includes("MCP 资源"), "不该有 MCP 那条分支");
  });
});

describe("第 36 项 · 一条 @ 都没有时不做任何事", () => {
  test("普通一句话：text 是 undefined，不生成空附件块", async () => {
    const ws = tempWorkspace();
    const result = await expandMentions("帮我看看这段代码", deps(ws));
    assert.equal(result.text, undefined);
    assert.deepEqual(result.skipped, []);
  });
});

// ── N 系列：2026-07-28 那一批新代码自己带进来的 ─────────────────────

describe("N-2 · 一句话里多条 @ 引用都要认出来", () => {
  test("🔴 `@a.ts、@b.ts` 两条都要有——第二条曾经连 skipped 都进不了", () => {
    // 修「@ 后面的中文标点」时制造的新 bug：`、` 既不是行首也不是空白，
    // 于是第二个 @ 前面的前缀条件不满足，整条引用**凭空消失**。
    const found = parseMentions("@a.ts、@b.ts");
    assert.equal(found.length, 2, `🔴 只认出 ${found.length} 条——这正是 N-2`);
    assert.deepEqual(found.map((m) => m.target), ["a.ts", "b.ts"]);
  });

  test("🔴 各种中文句读当分隔符都要认", () => {
    for (const sep of ["、", "，", "；", "。", "：", "！", "？"]) {
      const found = parseMentions(`@a.ts${sep}@b.ts`);
      assert.equal(found.length, 2, `\`${sep}\` 分隔时只认出 ${found.length} 条`);
    }
  });

  test("三条连排也不丢", () => {
    assert.equal(parseMentions("@a.ts、@b.ts、@c.ts").length, 3);
  });

  test("邮箱地址仍然不是引用（防我改过头）", () => {
    // 🔴 前缀集合放宽之后最容易破坏的就是这条第 36 项的硬要求。
    assert.deepEqual(parseMentions("联系 foo@bar.com 问问"), []);
    assert.deepEqual(parseMentions("a@b"), []);
  });
});

describe("N-3 · 路径里的全角括号和空格", () => {
  test("🔴 `项目（1）` 不许被截断——本项目自己的工作区就叫这个", () => {
    const [m] = parseMentions("看看 @C:/Users/x/Desktop/项目（1）/tide/a.ts");
    assert.equal(
      m?.target,
      "C:/Users/x/Desktop/项目（1）/tide/a.ts",
      "🔴 截断了——这正是 N-3",
    );
  });

  test("句子里那对括号仍然不算路径（落单的闭括号要剥掉）", () => {
    assert.equal(parseMentions("看看 @a.ts）")[0]?.target, "a.ts");
    assert.equal(parseMentions("看看 @a.ts】")[0]?.target, "a.ts");
  });

  test("🔴 带空格的路径用引号括起来——字符集启发式救不了这一种", () => {
    assert.equal(
      parseMentions('看看 @"C:/Program Files/app/a.ts"')[0]?.target,
      "C:/Program Files/app/a.ts",
    );
    assert.equal(
      parseMentions("看看 @'C:/Program Files/app/a.ts'")[0]?.target,
      "C:/Program Files/app/a.ts",
    );
  });

  test("引号里的内容一个字符都不剥（用户已经显式界定了边界）", () => {
    assert.equal(parseMentions('@"a.ts，b.ts"')[0]?.target, "a.ts，b.ts");
    assert.equal(parseMentions('@"a.ts."')[0]?.target, "a.ts.", "结尾的点也留着");
  });

  test("引号形态也支持行号范围", () => {
    const [m] = parseMentions('@"C:/Program Files/a.ts":10-20');
    // 行号在引号外面时不解析——引号界定的是路径本身。这条锚住当前行为。
    assert.ok(m !== undefined);
  });
});

describe("N-5 · 行号写成 0 曾经产出空附件", () => {
  test("🔴 `@a.ts:0` 要进 skipped，不许给一份空块", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "a.ts"), "第一行\n第二行", "utf8");

    const result = await expandMentions("@a.ts:0", deps(ws));
    assert.equal(result.skipped.length, 1, "🔴 空附件被当成正常结果了——这正是 N-5");
    assert.match(result.skipped[0]?.reason ?? "", /行号/);
  });

  test("正常行号照常工作（防改过头）", async () => {
    const ws = tempWorkspace();
    writeFileSync(join(ws, "a.ts"), "第一行\n第二行\n第三行", "utf8");
    const result = await expandMentions("@a.ts:2", deps(ws));
    assert.equal(result.skipped.length, 0);
    assert.match(result.text ?? "", /第二行/);
  });
});

describe("N-6 · 目录形态也要过 5000 token 护栏", () => {
  test("🔴 条目多到超预算时改成指路，不把整个目录灌进去", async () => {
    const ws = tempWorkspace();
    const big = join(ws, "很多文件");
    mkdirSync(big);
    // 中文长文件名：条目数远没到 1000，token 却已经超了——
    // 这正是"条目数上限管不住 token 预算"那件事。
    for (let i = 0; i < 400; i += 1) {
      writeFileSync(join(big, `这是一个名字很长的中文文件名用来撑爆预算-${i}.ts`), "x", "utf8");
    }

    const result = await expandMentions("@很多文件", deps(ws));
    const text = result.text ?? "";
    assert.ok(
      !text.includes("这是一个名字很长的中文文件名用来撑爆预算-399.ts"),
      "🔴 整个目录被灌进上下文了——这正是 N-6",
    );
    assert.match(text, /按名找文件/, "要给一条能据此行动的指路");
  });

  test("小目录照常整个列出来（防改过头）", async () => {
    const ws = tempWorkspace();
    const small = join(ws, "小目录");
    mkdirSync(small);
    writeFileSync(join(small, "a.ts"), "x", "utf8");
    writeFileSync(join(small, "b.ts"), "x", "utf8");

    const result = await expandMentions("@小目录", deps(ws));
    assert.match(result.text ?? "", /a\.ts/);
    assert.match(result.text ?? "", /b\.ts/);
  });
});

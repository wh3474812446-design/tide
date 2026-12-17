/**
 * 命令行入口的测试 —— 第 120 项 + 第 122 项 + 第 55／83 项 + 第 142 项
 *
 * 🔴 **T-9：`cli.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * ## 🔴 为什么全部走子进程，一条都不在本进程里跑
 *
 * `cli.ts` 的**文件底部直接执行 `main(process.argv.slice(2))`**。
 * 也就是说：**任何 `import` 它的行为都会当场跑一遍命令行**，
 * 而在 `node --test` 里 `process.argv` 是测试运行器的参数——后果不可预测。
 * 一度想着"把几个纯解析函数 export 出来在本进程测"，正是撞在这上面：
 * 导出了也用不了，因为 import 那一刻就已经跑起来了。
 *
 * 走子进程反而更好：验的是**用户真敲那一行时会发生什么**，
 * 连退出码都是真的（脚本要靠退出码判断成败）。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

interface Run {
  code: number;
  out: string;
  err: string;
  /** 屏幕上的一切，断言措辞时用它，省得纠结哪句去了 stdout 哪句去了 stderr。 */
  screen: string;
}

/**
 * 真敲一次 `tide <args>`，用干净的数据目录和工作区。
 *
 * `options.env` 覆盖掉继承来的环境变量。目前只有【入口】那两条用它固定 PATH——
 * 不固定的话，断言结果取决于**跑测试的这台机器装没装过 Tide**，
 * 而那种测试今天绿明天红，比没有更坏。
 */
function runCli(
  args: readonly string[],
  options: { settings?: unknown; credentials?: unknown; env?: Record<string, string> } = {},
): Run {
  const dataRoot = tempDir("tide-cli-data-");
  const ws = tempDir("tide-cli-ws-");
  mkdirSync(join(ws, ".git"), { recursive: true });

  if (options.settings !== undefined) {
    writeFileSync(join(dataRoot, "settings.json"), JSON.stringify(options.settings), "utf8");
  }
  if (options.credentials !== undefined) {
    writeFileSync(join(dataRoot, "credentials.json"), JSON.stringify(options.credentials), "utf8");
  }

  const env: NodeJS.ProcessEnv = { ...process.env, TIDE_DATA_DIR: dataRoot, ...options.env };
  const r = spawnSync(process.execPath, ["src/cli.ts", ...args, "--cwd", ws], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    windowsHide: true,
    // 🔴 别让它等输入：交互会话那条路会读 stdin，不关掉的话测试会挂住。
    input: "",
  });

  const out = r.stdout ?? "";
  const err = r.stderr ?? "";
  return { code: r.status ?? -1, out, err, screen: out + err };
}

/** 一份能跑通自检的最小配置。 */
const GOOD_SETTINGS = {
  models: { 甲: { model: "m", baseUrl: "https://example.com/v1", contextWindow: 128_000 } },
  defaultModel: "甲",
};

// ── doctor ─────────────────────────────────────────────────────────

describe("🔴 `tide doctor` · 退出码要能给脚本用", () => {
  test("一个模型都没配 → 明说跑不起来，退出码非零", () => {
    const r = runCli(["doctor"]);

    assert.notEqual(r.code, 0, "🔴 有问题却回 0，脚本会当成一切正常");
    assert.match(r.screen, /一个模型都没配/);
    assert.match(r.screen, /发现 \d+ 个问题/);
  });

  test("配好模型和密钥 → 自检通过，退出码 0", () => {
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 0, `应当通过，实际输出：\n${r.screen}`);
    assert.match(r.screen, /自检通过/);
  });

  test("🔴 有模型但没密钥 → 标出来并计入问题（这是最常见的「为什么用不了」）", () => {
    const r = runCli(["doctor"], { settings: GOOD_SETTINGS });

    assert.notEqual(r.code, 0);
    assert.match(r.screen, /没有密钥/);
  });

  /**
   * 🔴 **第 229 项：doctor 必须走 `resolveModel`，不许自己读配置表。**
   *
   * 决策原文：「`resolveModel()` 是这条规则的**唯一一份实现**……下游只认它、
   * 不再各自判一遍——判两遍就会有两种口径，而分歧表现为**用错了密钥或发错了地址**」。
   *
   * 2026-08-01 全量 review 实跑复现：doctor 是唯一没照办的下游。
   * 账号写法下它印 `@ undefined`、报「没有密钥」、退出码 1，
   * **而同一份配置走生产路径完全正常**。自检工具报假警比不自检更坏——
   * 它会让人去改一份本来没问题的配置。
   *
   * 用**两个模型挂同一个账号**，因为那正是第 229 项存在的理由
   *（原来密钥按模型别名存，配两个就要把同一把 key 写两遍）。
   */
  const ACCOUNT_SETTINGS = {
    providers: { 深度求索: { baseUrl: "https://api.deepseek.com" } },
    models: {
      pro: { provider: "深度求索", model: "deepseek-v4-pro", contextWindow: 1_000_000 },
      flash: { provider: "深度求索", model: "deepseek-v4-flash", contextWindow: 1_000_000 },
    },
    defaultModel: "pro",
    smallModel: "flash",
  };

  test("🔴 第 229 项：账号写法（一把密钥挂两个模型）要自检通过，不许报假警", () => {
    const r = runCli(["doctor"], {
      settings: ACCOUNT_SETTINGS,
      // 🔴 按**账号名**存，这就是第 229 项的全部意义。
      credentials: { apiKeys: { 深度求索: "sk-x" } },
    });

    assert.equal(r.code, 0, `账号写法配好了却报问题，实际输出：\n${r.screen}`);
    assert.doesNotMatch(r.screen, /没有密钥/, "🔴 密钥按账号名存着，别再拿别名去查");
    assert.doesNotMatch(r.screen, /@ undefined/, "🔴 地址在账号上，别直接读模型自己的 baseUrl");
    assert.match(r.screen, /https:\/\/api\.deepseek\.com/, "要把真正会用的地址显示出来");
    assert.match(r.screen, /账号「深度求索」/, "密钥找的是谁，要说出来");
  });

  test("🔴 指着一个不存在的账号 → doctor 要说清楚，而不是崩掉", () => {
    const r = runCli(["doctor"], {
      settings: {
        ...ACCOUNT_SETTINGS,
        models: { ...ACCOUNT_SETTINGS.models, 坏的: { provider: "没这个", model: "x", contextWindow: 1000 } },
      },
      credentials: { apiKeys: { 深度求索: "sk-x" } },
    });

    assert.notEqual(r.code, 0, "配置真坏了就该非零");
    assert.match(r.screen, /没有这个账号/, "要说是哪儿错了");
    assert.match(r.screen, /已有的账号：深度求索/, "要说怎么改——doctor 的全部价值在这一句");
    // 崩掉的话后面这两行根本不会出现。
    assert.match(r.screen, /deepseek-v4-pro/, "🔴 一条坏配置不许把整份自检带崩");
  });

  test("🔴 第 171 项：终端能力探测真接进了 doctor（决策原文点名那四样）", () => {
    /**
     * 这是**真敲一次 `tide doctor`**。探测函数自己的单测在
     * `app/terminal-probe.test.ts`，但那些**证明不了 doctor 里有人调它**——
     * 这一轮 P1 反复咬人的就是这个形状。
     */
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.match(r.screen, /【终端】/, "🔴 没有这一节 = 诊断出口没接");
    assert.match(r.screen, /色深/);
    assert.match(r.screen, /剪贴板/);
    assert.match(r.screen, /Shift\+Enter/);
    // 三条路要逐条列出来，只报"选中了哪条"用户没法判断该装什么。
    assert.match(r.screen, /系统原生/);
    assert.match(r.screen, /OSC 52/);
  });

  test("🔴 探测不许把 doctor 的退出码带偏", () => {
    /**
     * Shift+Enter 没配、剪贴板某条路不可用——这些是**信息**，不是故障。
     * 计进 `problems` 的话，脚本里 `tide doctor` 会在一台好好的机器上报失败。
     */
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 0, `终端那几项不该计入问题，实际输出：\n${r.screen}`);
    assert.match(r.screen, /自检通过/);
  });

  test("🔴 doctor 跑在管道里不许往终端吐转义序列", () => {
    /**
     * 🔴 探测和真读是**分开的**，就是为了这个：
     * OSC 52 那条要往终端写查询序列 `ESC ] 52 ; c ; ?`，
     * 合在一起的话 `tide doctor > out.txt` 会把它写进文件。
     * （测试本身就是管道，`r.screen` 收的就是那份输出。）
     */
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.ok(!r.screen.includes("]52;"), "🔴 诊断把 OSC 52 查询序列吐进管道了");
  });

  test("🔴 没配 smallModel 只是提醒，不该拖累退出码", () => {
    // 这个位置（第 55 项）是"以后想配再说"的，
    // 把它算成问题会让 `doctor` 永远回非零，退出码就失去意义了。
    // ⚠️ 第 214 项撤销了「解说员位」，`visionModel` 那半句连带删掉了——
    // 能不能看图现在是每个模型自己的 `vision` 标记，没有独立的模型位要配。
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 0);
    assert.match(r.screen, /没配 smallModel/);
    assert.doesNotMatch(r.screen, /visionModel/, "🔴 撤掉的配置项不许还在提示里出现");
  });

  test("🔴 入口不在 PATH 里只是提醒，不该拖累退出码", () => {
    /**
     * 同上面「探测不许把 doctor 的退出码带偏」那条的道理：
     * **不是故障的东西不许带偏退出码**。
     *
     * 这一条尤其不能算故障——你正在用 Tide 跑这次自检，它显然是好的。
     * 而 PATH 里没有入口目录的合法情形至少有两种（开发时直接跑源码、
     * 刚装完还没重开终端），算成故障的话这两种情况下都会在好机器上报失败。
     */
    const withoutTide = (process.env.PATH ?? "")
      .split(delimiter)
      .filter((p) => {
        if (p.toLowerCase().includes("tide")) return false;
        try {
          // 安装后的 ~/.local/bin/tide 是软链，目录名本身不含 tide，也要摘掉。
          return !existsSync(join(p, "tide"));
        } catch {
          return true;
        }
      })
      .join(delimiter);

    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
      env: { PATH: withoutTide },
    });

    assert.equal(r.code, 0, `入口不在 PATH 里不该算故障，实际输出：\n${r.screen}`);
    assert.match(r.screen, /入口目录不在这个终端的 PATH 里/, "该提醒的还是要提醒");
    assert.doesNotMatch(r.screen, /✗ 入口目录/, "🔴 不许用 ✗——✗ 是故障，而 Tide 此刻跑得好好的");
    assert.match(r.screen, /自检通过/, "只有这一条 ⚠ 的话，整体结论仍然是通过");
  });

  test("🔴 入口在 PATH 里就要认出来（不许永远报 ⚠ 蒙混过关）", () => {
    /**
     * 只测「不在 PATH 里」那条的话，一个永远返回 ⚠ 的实现也能通过。
     * 这一条把另一半钉住：真在 PATH 里就必须报 ✓。
     *
     * `runCli` 的 cwd 就是安装目录（`package.json` 在那儿），所以
     * `<cwd>\bin` 正是 doctor 要找的那个目录。
     */
    const binDir = join(process.cwd(), "bin");
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
      env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
    });

    assert.equal(r.code, 0);
    assert.match(r.screen, /✓ 入口目录在 PATH 里/, "🔴 认不出来的话，这个检查等于没做");
  });

  test("macOS 安装器的 tide 软链也要认出来", (t) => {
    if (process.platform === "win32") {
      t.skip("~/.local/bin 的软链入口是 macOS/POSIX 的安装方式");
      return;
    }
    const linkDir = mkdtempSync(join(tmpdir(), "tide-cli-path-link-"));
    temps.push(linkDir);
    symlinkSync(join(process.cwd(), "bin", "tide.mjs"), join(linkDir, "tide"));
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
      env: { PATH: `${linkDir}${delimiter}${process.env.PATH ?? ""}` },
    });

    assert.equal(r.code, 0, `应当通过，实际输出：\n${r.screen}`);
    assert.match(r.screen, /✓ 入口目录在 PATH 里/, "通过 PATH 里的 tide 软链执行也算入口可用");
  });

  test("要打出路径和运行环境——查问题时第一件事就是确认它认的是哪个目录", () => {
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.match(r.screen, /安装目录/);
    assert.match(r.screen, /用户数据/);
    assert.match(r.screen, /工作区根/);
    assert.match(r.screen, /Node\s+v/, "要报 Node 版本");
  });

  test("第 122 项：随包的 ripgrep 要被检查到", () => {
    const r = runCli(["doctor"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });
    assert.match(r.screen, /ripgrep/);
  });
});

// ── memory 子命令的分流 ────────────────────────────────────────────

describe("🔴 `memory` 子命令必须在参数解析之前分流", () => {
  test("`memory clear --sessions` 不该被当成未知参数拒掉", () => {
    // `--sessions` 没在 parseArgs 的 options 里声明，而它开着 strict。
    // 不提前分流的话，这条命令会死在"未知参数"上——而它是第 142 项的正经用法。
    const r = runCli(["memory", "clear", "--sessions"]);

    assert.equal(r.code, 0, `不该被参数解析拒掉，实际输出：\n${r.screen}`);
    assert.doesNotMatch(r.screen, /未知|Unknown|unknown option/i);
  });

  test("`memory clear` 不给范围 → 退出码 64 并摆出用法（防手滑那道门）", () => {
    const r = runCli(["memory", "clear"]);

    assert.equal(r.code, 64);
    assert.match(r.screen, /没指定要清哪个范围/);
  });
});

// ── 参数错误要 Fail loud ───────────────────────────────────────────

describe("🔴 参数写错必须当场说清，不许静默吞掉", () => {
  /**
   * 🔴 **退出码要断言确切值，不能只写 `notEqual(code, 0)`**（2026-08-04 第四轮）。
   *
   * 这三条原来断言的就是 `notEqual(r.code, 0)`——而实际退出码是 **1**，
   * HELP 和 `ExitCode.Usage` 却都写着「64 参数不对」（`--max-turns 0` 实测也是 64）。
   * **弱断言把错的退出码锁住了**：脚本按退出码分流时会把"用法不对"当成"程序崩了"。
   */
  test("`--output-schema` 不是合法 JSON → 报错并指路，退出码 64", () => {
    const r = runCli(["-p", "随便问问", "--output-schema", "{这不是JSON}"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 64, "参数不对是 64（用法错），不是 1");
    assert.match(r.screen, /output-schema/);
    assert.match(r.screen, /不是合法 JSON/);
  });

  test("`--output-schema @文件` 指了个不存在的文件 → 说清是哪个文件，退出码 64", () => {
    const r = runCli(["-p", "随便问问", "--output-schema", "@这个文件不存在.json"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 64);
    assert.match(r.screen, /这个文件不存在\.json/, "要把路径原样回显，否则没法查");
  });

  test("🔴 `--output-schema` 给了个数组 → 也要拒（它必须是对象），退出码 64", () => {
    const r = runCli(["-p", "随便问问", "--output-schema", "[1,2,3]"], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 64);
    assert.match(r.screen, /要是一个 JSON 对象/);
  });

  test("`-p` 给了空字符串 → 明确拒绝，不拿空提示去发请求", () => {
    const r = runCli(["-p", "   "], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.notEqual(r.code, 0, "🔴 空提示发出去就是白花钱");
  });
});

// ── 非交互终端 ─────────────────────────────────────────────────────

describe("🔴 非 TTY 下要明确报错，不能静默黑屏", () => {
  test("直接起交互会话 → 退出码 65（EX_DATAERR）并指路", () => {
    const r = runCli([], {
      settings: GOOD_SETTINGS,
      credentials: { apiKeys: { 甲: "sk-x" } },
    });

    assert.equal(r.code, 65, "🔴 65 是约定的「输入数据不对」，脚本靠它区分失败种类");
    assert.match(r.screen, /不是交互终端/);
    assert.match(r.screen, /doctor|-p/, "要告诉他能干什么");
  });
});

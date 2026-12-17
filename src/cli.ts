/**
 * 命令行入口 —— 第 100 项（PowerShell 唤出）+ 第 121 项（Node 包 + 入口脚本）
 *
 * 阶段 0 只做地基能跑起来的最小形态：参数解析、配置装载、自检出口。
 * 交互界面在阶段 6（第 98 项 Ink），程序化调用在阶段 13（第 86 项）。
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { configureHardFail, toTideError, TideError, ErrorKind } from "./errors.ts";
import { parseRule, type PermissionRule } from "./permission/rules.ts";
import { parseOutputFormat, clampBestOfN, ExitCode, type HeadlessRequest } from "./app/headless.ts";
import { configureLogger, log, LogLevel } from "./log/logger.ts";
import { loadSettings, resolveModel } from "./config/settings.ts";
import { hasApiKey } from "./config/credentials.ts";
import { findWorkspaceRoot, paths, projectSlug, VERSION } from "./paths.ts";
import { startInteractive, type SessionStartup } from "./app/start.ts";
import { runOnboarding } from "./app/onboarding.ts";
import { formatTerminalProbe, probeTerminal } from "./app/terminal-probe.ts";
import { runMemoryCommand } from "./app/memory-cli.ts";
import { ripgrepPath } from "./tools/search-tools.ts";


const HELP = `Tide v${VERSION} —— 自用终端编程 Agent

用法：
  tide                 启动交互会话（阶段 6 起可用）
  tide web             启动本地网页控制台（默认随机端口，只绑定本机）
  tide web --port 4317 --open  指定端口并打开默认浏览器
  tide doctor          自检：路径、配置、密钥、随包二进制、入口在不在 PATH 里
  tide setup           重跑首次配置向导（换模型、补密钥、配 Shift+Enter）
  tide memory clear    清记忆（要显式指定 --sessions|--project|--global|--all）
  tide --version       版本号
  tide --help          这份说明

程序化调用（第 86 项，给脚本／定时任务／别的 agent 用）：
  tide -p "问题"                       跑一次就退，不开界面
  --output-format <格式>               plain（默认）｜json｜streaming-json
  --output-schema <JSON 或 @文件>      第 124 项：输出按这份结构说明成型并校验
  --allowed-tools <名单>               逗号分隔的工具白名单
  --disallowed-tools <名单>            逗号分隔的工具黑名单
  --allow <规则>                       追加一条允许规则，可重复（如 "跑命令(npm run *)"）
  --deny <规则>                        追加一条拒绝规则，可重复。**拒绝优先于允许**
  --check                              跑完追加一轮验收（复用第 43 项的怀疑者面板）
  --best-of-n <N>                      同一件活让 N 个候选各写一版，评比后采纳最好的（2–10）
  --max-turns <N>                      这一次最多让模型调多少次

  退出码：0 成功 · 1 失败 · 64 参数不对 · 65 环境不对 · 66 输出不符合结构说明
          70 撞回合上限 · 130 被 Ctrl+C 打断 · 143 被 SIGTERM 终止

会话恢复（第 163 项，三个旗标语义各不相同）：
  --resume <会话 id>   **精确恢复**：接着指定 id 的那个会话聊
  -c, --continue       **继续最近的**：接着当前目录最近聊过的那个会话
  --session-id <id>    **只用于新建**：新开一个会话并指定它的 id
                       （id 已存在会当场报错，不会悄悄变成"接着写"）

  恢复的是**对话本身**。权限模式**不跟着恢复**，回到默认——
  上次批过的"一直允许"不该隔一天还静默生效。

开关：
  --hard-fail          开发期：任何被记录的错误立刻终止进程并打印现场（第 120 项）
  --cwd <路径>         指定工作目录（默认当前目录）
`;

/** `--allow` / `--deny` 传进来的规则。逗号在规则里有意义（参数模式），所以只按次数收。 */
function parseCliRules(
  allow: readonly string[] | undefined,
  deny: readonly string[] | undefined,
): PermissionRule[] {
  const rules: PermissionRule[] = [];
  // 顺序：先 allow 再 deny 只是收集顺序。真正的优先级是第 26 项那套
  // 「拒绝 > 询问 > 允许」按档位判，与这里的先后无关。
  for (const raw of allow ?? []) rules.push(parseRule(raw, "allow", "命令行 --allow"));
  for (const raw of deny ?? []) rules.push(parseRule(raw, "deny", "命令行 --deny"));
  return rules;
}

/** `--output-schema` 支持直接给 JSON，也支持 `@路径` 从文件读。 */
function readOutputSchema(raw: string): Record<string, unknown> {
  let text = raw;
  if (raw.startsWith("@")) {
    const file = raw.slice(1);
    if (!existsSync(file)) {
      throw new TideError(ErrorKind.NotFound, `--output-schema 指的文件不存在：${file}`);
    }
    text = readFileSync(file, "utf8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new TideError(ErrorKind.InvalidArgument, "--output-schema 不是合法 JSON", {
      cause: err,
      guidance: "直接传一段 JSON，或者用 @路径 从文件读。",
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TideError(ErrorKind.InvalidArgument, "--output-schema 要是一个 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/** 逗号分隔的工具名单。空串当没给。 */
function parseToolList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return names.length > 0 ? names : undefined;
}

/**
 * 入口目录在 PATH 里，或者 PATH 里有一个指向本安装的 `tide` 软链。
 *
 * macOS 安装器把 `~/.local/bin/tide` 软链到 `bin/tide.mjs`，不会把整段
 * bin 目录塞进 PATH。只看目录字符串相等会报假警，把已经装好的 Mac 说成没装好。
 */
function entryIsInPath(binDir: string): boolean {
  const isWin = process.platform === "win32";
  const normalize = (p: string): string =>
    isWin ? p.trim().replace(/\\+$/, "").toLowerCase() : p.trim().replace(/\/+$/, "");
  const entries = (process.env.PATH ?? "").split(delimiter);
  const target = normalize(binDir);
  if (entries.some((entry) => entry.trim() !== "" && normalize(entry) === target)) return true;
  if (isWin) return false;

  let expected: string;
  try {
    expected = realpathSync(join(binDir, "tide.mjs"));
  } catch {
    return false;
  }
  return entries.some((entry) => {
    if (entry.trim() === "") return false;
    try {
      return realpathSync(join(entry.trim(), "tide")) === expected;
    } catch {
      return false;
    }
  });
}

function runDoctor(cwd: string): number {
  const workspaceRoot = findWorkspaceRoot(cwd);
  const lines: string[] = [];
  let problems = 0;

  lines.push(`Tide v${VERSION}`);
  lines.push("");
  lines.push("【路径】");
  lines.push(`  安装目录      ${paths.installRoot}`);
  lines.push(`  用户数据      ${paths.dataRoot}`);
  lines.push(`  工作区根      ${workspaceRoot}`);
  lines.push(`  项目标识      ${projectSlug(workspaceRoot)}`);
  lines.push(`  日志          ${paths.unifiedLogFile}`);

  lines.push("");
  lines.push("【配置】");
  let settingsOk = true;
  let loaded;
  try {
    loaded = loadSettings({ cwd });
  } catch (err) {
    settingsOk = false;
    problems += 1;
    const tideErr = toTideError(err);
    lines.push(`  ✗ 装载失败：${tideErr.message}`);
    if (tideErr.guidance) lines.push(`    → ${tideErr.guidance}`);
  }

  if (settingsOk && loaded) {
    if (loaded.layers.length === 0) {
      lines.push("  （还没有任何配置文件，全部走默认值）");
      lines.push(`  建一个：${paths.userSettingsFile}`);
    } else {
      for (const layer of loaded.layers) {
        lines.push(`  ✓ ${layer.name.padEnd(6, "　")} ${layer.file}`);
      }
    }

    const modelAliases = Object.keys(loaded.settings.models);
    lines.push("");
    lines.push("【模型】");
    if (modelAliases.length === 0) {
      problems += 1;
      lines.push("  ✗ 一个模型都没配。Tide 跑不起来。");
      lines.push(`    在 ${paths.userSettingsFile} 里配 models 和 defaultModel。`);
    } else {
      for (const alias of modelAliases) {
        const roles: string[] = [];
        if (alias === loaded.settings.defaultModel) roles.push("主");
        if (alias === loaded.settings.fallbackModel) roles.push("备用");
        if (alias === loaded.settings.smallModel) roles.push("小模型");
        const roleText = roles.length > 0 ? `［${roles.join("／")}］` : "";

        /**
         * 🔴 **必须走 `resolveModel`，不许自己读 `settings.models[alias]`。**
         *
         * 第 229 项原文：「`resolveModel()` 是这条规则的**唯一一份实现**……
         * **下游只认它、不再各自判一遍**——判两遍就会有两种口径，
         * 而分歧表现为**用错了密钥或发错了地址**」。
         *
         * doctor 曾经是唯一没照办的下游，2026-08-01 全量 review 实跑复现：
         * 账号写法（一把密钥挂多个模型）下，`raw.baseUrl` 是 `undefined`、
         * 密钥按**账号名**存而它拿**别名**去查，于是——
         *
         * ```
         * ✗ pro［主］  deepseek-v4-pro @ undefined  窗口 1000000  ← 没有密钥
         * doctor 退出码 1
         * ```
         *
         * 而同一份配置走生产路径完全正常。**自检工具报假警比不自检更坏**：
         * 它会让人去改一份本来没问题的配置。
         */
        let resolved;
        try {
          resolved = resolveModel(alias, loaded.settings);
        } catch (err) {
          // 配置真的坏了——那正是 doctor 该说的话，连同怎么修一起报出来。
          problems += 1;
          const tide = toTideError(err);
          lines.push(`  ✗ ${alias}${roleText}  ${tide.message}`);
          if (tide.guidance) lines.push(`    ${tide.guidance}`);
          continue;
        }

        const keyed = hasApiKey(resolved.keyOwner, resolved.raw);
        if (!keyed) problems += 1;
        // 挂了账号就把账号名说出来——「密钥找的是谁」是这一层唯一会让人困惑的事。
        const owner = resolved.provider === undefined ? "" : `  账号「${resolved.provider}」`;
        lines.push(
          `  ${keyed ? "✓" : "✗"} ${alias}${roleText}  ${resolved.model} @ ${resolved.baseUrl}` +
            `  窗口 ${resolved.contextWindow}${owner}${keyed ? "" : "  ← 没有密钥"}`,
        );
      }
      if (loaded.settings.defaultModel === undefined) {
        problems += 1;
        lines.push("  ✗ 没指定 defaultModel。");
      }
      // 第 55 项遗留标记：小模型位必须有。
      if (loaded.settings.smallModel === undefined) {
        lines.push("  ⚠ 没配 smallModel（第 55 项：钩子判卷、记忆召回选择器要用它）。");
      }
    }
  }

  lines.push("");
  lines.push("【随包二进制】");
  /**
   * 第 122 项：ripgrep 随包放 vendor/，启动时确认可执行。
   *
   * 🔴 **路径走 `tools/search-tools.ts` 那一份**（2026-08-04 第四轮收的）。
   * 这里原来自己拼了一遍 `join(paths.vendorDir, "ripgrep", rgName)`——
   * 只改一处的后果很具体：给 `ripgrepPath()` 加个 PATH 回退之后，
   * **搜索能用了、而 `doctor` 还报 ✗**，
   * 而 `doctor` 是外人判断"这东西装好了没有"的唯一出口。
   */
  try {
    lines.push(`  ✓ ripgrep      ${ripgrepPath()}`);
  } catch (err) {
    problems += 1;
    lines.push(`  ✗ ${err instanceof Error ? err.message : String(err)}（第 122 项要求随包分发）`);
  }

  /**
   * 🔴 **`tide` 这个命令还能不能被找到**（2026-08-10 实机踩到的）。
   *
   * 那次的形状：安装目录被改了个名（半角括号改成了全角），PATH 里那一条就指向
   * 一个不存在的目录，`tide` 命令**静默消失**。而同一份 PATH 里另外 22 条都好好的，
   * 所以看起来完全不像 PATH 的问题——像是 Tide 自己坏了。
   *
   * 查的是 `process.env.PATH`，也就是**这个终端此刻真正在用的**那份，
   * 不是注册表里那份：用户体验到的「敲 tide 有没有反应」取决于前者。
   * （注册表那份由安装器写完当场读回验证，见 `scripts/install.ps1` 第 ④ 步。）
   *
   * 分隔符和大小写规则按平台分别处理：Windows 用 `;` 且忽略大小写，
   * macOS/Linux 用 `:` 且区分大小写。以前只在 Windows 上查，结果在 macOS 上
   * 即使入口目录已经在 PATH 里也不会报 ✓，等于把这条诊断整段跳过了。
   */
  lines.push("");
  lines.push("【入口】");
  const binDir = join(paths.installRoot, "bin");
  const isWin = process.platform === "win32";
  const inPath = entryIsInPath(binDir);

  if (inPath) {
    lines.push(`  ✓ 入口目录在 PATH 里  ${binDir}`);
  } else {
    /**
     * 🔴 **⚠ 而不是 ✗，不计入 `problems`**——照「探测不许把 doctor 的退出码带偏」
     * 那条测试（`cli.test.ts`）定的规矩：不是故障的东西不许带偏退出码，
     * 否则好好的机器上 `tide doctor` 会报失败。
     *
     * 这一条尤其不能算故障：你**正在用 Tide 跑这次自检**，它显然是好的。
     * 而合法地走到这里的路至少有三条，其中两条完全正常：
     *   · 开发时直接 `node src/cli.ts doctor` 跑的——根本没打算进 PATH
     *   · 刚装完还没重开终端——PATH 写好了，这个窗口的快照还是旧的
     *   · PATH 里那条真的坏了（改过目录名／挪过位置）——只有这条要修
     * 分不清是哪条，就不能替他判定成故障。
     */
    lines.push(`  ⚠ 入口目录不在这个终端的 PATH 里：${binDir}`);
    lines.push("    敲 tide 会说找不到命令（这次跑得起来，是因为绕开了 PATH）。");
    lines.push("    刚装完还没重开终端 / 开发时直接跑源码的话，这条是正常的。");
    lines.push("    真要修：重跑一次安装器，它会顺手清掉 PATH 里指向空气的旧条目。");
    lines.push(
      isWin
        ? `      powershell -ExecutionPolicy Bypass -File "${join(paths.installRoot, "scripts", "install.ps1")}"`
        : `      bash "${join(paths.installRoot, "scripts", "install.sh")}"`,
    );
  }

  lines.push("");
  lines.push("【运行环境】");
  lines.push(`  Node          ${process.version}`);
  lines.push(`  平台          ${process.platform} ${process.arch}`);

  /**
   * 🔴 第 171 项：**终端能力探测的诊断出口**。
   *
   * 决策原文要的四样：终端类型／色深／剪贴板可用性／Shift+Enter 是否可区分。
   * 渲染和首启向导第二步**共用同一份**（`formatTerminalProbe`）——
   * 两处各写一遍的下场是它们慢慢说不一样的话，而用户看的是同一件事。
   *
   * ⚠️ `probeTerminal()` **不起进程、不往终端写字节**，所以
   * `tide doctor > out.txt` 这种管道用法是安全的。
   */
  lines.push("");
  lines.push("【终端】");
  lines.push(...formatTerminalProbe(probeTerminal()));

  lines.push("");
  lines.push(problems === 0 ? "自检通过。" : `发现 ${problems} 个问题（见上面的 ✗）。`);

  process.stdout.write(`${lines.join("\n")}\n`);
  return problems === 0 ? 0 : 1;
}

/**
 * 从原始 argv 里读 `--cwd`，两种写法都认：`--cwd 值` 和 `--cwd=值`。
 *
 * 只给 `memory` 子命令用——它在 `parseArgs` 之前分流，享受不到那边的解析。
 * 提成函数是为了让「两种写法都认」这件事只有一份实现，
 * 以后再多一条绕过 `parseArgs` 的路也直接用它。
 *
 * 认不出返回 `undefined`，由调用方决定兜底成什么，**不在这里替它选**。
 */
export function readCwdFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--cwd") {
      const next = argv[i + 1];
      // `--cwd` 后面没跟值、或者跟的是下一个旗标：当没给。
      if (next === undefined || next.startsWith("-")) return undefined;
      return next;
    }
    if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      return value === "" ? undefined : value;
    }
  }
  return undefined;
}

async function main(argv: string[]): Promise<number> {
  // 🔴 `memory` 子命令要在 parseArgs **之前**分流：
  // 它的 `--sessions`／`--project` 这些旗标没在下面的 options 里声明，
  // 而 parseArgs 开着 strict，走到那儿会直接被当成"未知参数"拒掉。
  if (argv[0] === "memory") {
    configureLogger({ minLevel: LogLevel.Info });
    /**
     * 🔴 `--cwd=值` 这种写法曾经不认（2026-07-31 审出来的）。
     *
     * 原来只有 `argv.indexOf("--cwd")`，只匹配**空格分隔**那一种；
     * 主路径走 `parseArgs`，两种写法都认——于是同一个旗标在两条路上行为不同，
     * 而这条路上不认的后果是**静默回落到当前目录**：
     * `tide memory clear --all --cwd=D:/别的项目` 清掉的是**当前**项目的记忆。
     * 破坏性操作走错目录、还一声不吭，是最坏的那种。
     */
    const wantedCwd = readCwdFlag(argv);
    /**
     * 🔴 **给了目录就要检查它在不在**——和 `startInteractive` 同一条理由。
     *
     * `readCwdFlag` 的整个动机是「破坏性操作走错目录、还一声不吭，是最坏的那种」，
     * 而 `tide memory clear --all --cwd=D:/打错的路径` 原来仍然会静默按
     * 一个不存在的目录算 slug 往下走。同一条理由**只落了一半**
     * （2026-07-31 牵连复查揪出的）。
     */
    if (wantedCwd !== undefined && !existsSync(wantedCwd)) {
      process.stderr.write(
        `✗ --cwd 指的目录不存在：${wantedCwd}\n` +
          `  记忆命令会按目录算存放位置，路径打错就会操作到别的地方去。\n`,
      );
      // 65＝输入／环境不对。**不要写 66**——那是 `ExitCode.SchemaViolation`（第 124 项）。
      return ExitCode.DataError;
    }
    return runMemoryCommand(argv.slice(1), wantedCwd ?? process.cwd());
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        "hard-fail": { type: "boolean" },
        cwd: { type: "string" },
        // 本地网页控制台
        port: { type: "string" },
        open: { type: "boolean" },
        // ── 第 86 项：程序化调用 ──
        prompt: { type: "string", short: "p" },
        "output-format": { type: "string" },
        "output-schema": { type: "string" },
        "allowed-tools": { type: "string" },
        "disallowed-tools": { type: "string" },
        // 可重复传（`multiple: true`），因为一次调用常要放行好几类操作。
        allow: { type: "string", multiple: true },
        deny: { type: "string", multiple: true },
        check: { type: "boolean" },
        "best-of-n": { type: "string" },
        "max-turns": { type: "string" },
        // ── 第 163 项：会话恢复三个旗标，语义各不相同 ──
        /** 精确恢复：接着**指定 id** 的那个会话聊。 */
        resume: { type: "string" },
        /** 继续当前目录**最近聊过**的那个会话。 */
        continue: { type: "boolean", short: "c" },
        /** 🔴 **只用于新建**指定 id 的会话——不是"没有就建、有就续"。 */
        "session-id": { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`参数不对：${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 64; // EX_USAGE
  }

  // 第 120 项：尽早生效，这样装载配置时出的错也会被硬崩抓住。
  configureHardFail(parsed.values["hard-fail"] === true);

  if (parsed.values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (parsed.values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const cwd = parsed.values.cwd ?? process.cwd();
  const command = parsed.positionals[0];

  // 日志先按默认级别起来，读到配置后再调整。
  configureLogger({ minLevel: LogLevel.Info });

  if (command === "doctor") {
    return runDoctor(cwd);
  }

  if (command === "setup") {
    // 第 97 项：重跑首启向导（改模型、补密钥、配 Shift+Enter 都走它）。
    const result = await runOnboarding(findWorkspaceRoot(cwd));
    return result.completed ? 0 : 1;
  }

  if (command === "web") {
    if (!existsSync(cwd)) {
      process.stderr.write(`✗ --cwd 指的目录不存在：${cwd}\n`);
      return 65;
    }
    let port: number | undefined;
    const rawPort = parsed.values.port;
    if (rawPort !== undefined) {
      const n = Number(rawPort);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        process.stderr.write(`✗ --port 要是一个 0–65535 的整数，你给的是「${rawPort}」\n`);
        return 64;
      }
      port = n;
    }
    const { runWebCommand } = await import("./web/server.ts");
    return await runWebCommand({
      cwd,
      ...(port === undefined ? {} : { port }),
      open: parsed.values.open === true,
    });
  }

  if (command !== undefined) {
    process.stderr.write(`不认识的命令：${command}\n\n${HELP}`);
    return 64;
  }

  // ── 第 86 项：给了 -p 就走程序化调用 ──
  const promptText = parsed.values.prompt;
  let headless: HeadlessRequest | undefined;
  let cliPermissionRules: PermissionRule[] | undefined;
  let toolFilter: { allow?: string[]; deny?: string[] } | undefined;

  const headlessOnlyFlags = [
    "output-format",
    "output-schema",
    "allowed-tools",
    "disallowed-tools",
    "check",
    "best-of-n",
    "max-turns",
  ] as const;

  if (promptText === undefined) {
    // 🔴 只给了 headless 专用旗标却没给 -p：**明确报错**。
    // 静默忽略的话，用户会以为 `--output-format json` 生效了，
    // 然后对着一个交互界面纳闷 JSON 去哪了。
    const stray = headlessOnlyFlags.filter((f) => parsed.values[f] !== undefined);
    if (stray.length > 0) {
      process.stderr.write(
        `这些开关只在程序化调用（带 -p）时有意义：${stray.map((f) => `--${f}`).join("、")}\n\n${HELP}`,
      );
      return ExitCode.Usage;
    }
  } else {
    if (promptText.trim() === "") {
      process.stderr.write("-p 后面要跟一句话（空的没法跑）。\n");
      return ExitCode.Usage;
    }

    let format;
    try {
      format = parseOutputFormat(parsed.values["output-format"]);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return ExitCode.Usage;
    }

    const schemaRaw = parsed.values["output-schema"];
    const maxTurnsRaw = parsed.values["max-turns"];
    let maxTurns: number | undefined;
    if (maxTurnsRaw !== undefined) {
      maxTurns = Number(maxTurnsRaw);
      if (!Number.isInteger(maxTurns) || maxTurns < 1) {
        process.stderr.write(`--max-turns 要是个不小于 1 的整数，你给的是「${maxTurnsRaw}」\n`);
        return ExitCode.Usage;
      }
    }

    // 第 86 项：候选数量。钳在 2–10；写了个不是数字的当场报错，
    // 不静默取默认值——那样用户以为跑了 5 路，其实跑了 3 路。
    const bestOfNRaw = parsed.values["best-of-n"];
    let bestOfN: number | undefined;
    if (bestOfNRaw !== undefined) {
      const n = Number(bestOfNRaw);
      if (!Number.isInteger(n) || n < 1) {
        process.stderr.write(`--best-of-n 要是个正整数，你给的是「${bestOfNRaw}」
`);
        return ExitCode.Usage;
      }
      bestOfN = clampBestOfN(n);
      if (bestOfN !== n) {
        process.stderr.write(`（--best-of-n 只支持 2–10，已按 ${bestOfN} 跑）
`);
      }
    }

    /**
     * 🔴 **`--output-schema` 写错是"用法不对"，退出码得是 64**（2026-08-04 第四轮）。
     *
     * 这里原来是直接 `readOutputSchema(schemaRaw)`，它抛的三种错
     * （不是合法 JSON／`@` 文件不存在／不是对象）**一路掉到文件底部那个 catch，
     * 退出码变成 1**——而 HELP 和 `ExitCode.Usage` 都写着「64 参数不对」，
     * `--max-turns 0`、`memory clear` 实测也都是 64。脚本按退出码分流时会走错分支。
     *
     * ⚠️ `cli.test.ts` 那三条只断言 `notEqual(code, 0)`——**弱断言把错的退出码锁住了**。
     */
    let outputSchema: Record<string, unknown> | undefined;
    if (schemaRaw !== undefined) {
      try {
        outputSchema = readOutputSchema(schemaRaw);
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        if (err instanceof TideError && err.guidance !== undefined) {
          process.stderr.write(`  → ${err.guidance}\n`);
        }
        return ExitCode.Usage;
      }
    }

    headless = {
      prompt: promptText,
      format,
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(parsed.values.check === true ? { check: true } : {}),
      ...(bestOfN === undefined ? {} : { bestOfN }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
    };

    const allowList = parseToolList(parsed.values["allowed-tools"]);
    const denyList = parseToolList(parsed.values["disallowed-tools"]);
    if (allowList !== undefined || denyList !== undefined) {
      toolFilter = {
        ...(allowList === undefined ? {} : { allow: allowList }),
        ...(denyList === undefined ? {} : { deny: denyList }),
      };
    }
  }

  // `--allow` / `--deny` 交互模式下也有用（临时放宽这一次会话），所以不限定在 headless 里。
  const rules = parseCliRules(parsed.values.allow, parsed.values.deny);
  if (rules.length > 0) cliPermissionRules = rules;

  /**
   * 第 163 项：三个旗标语义分清，**互斥组合当场拒**。
   *
   * 🔴 不许"自动挑一个"：`--resume X --continue` 到底听谁的，
   * 猜错的代价是接错会话往下聊，而用户要等看到不认识的历史才会发现。
   */
  const wantResume = parsed.values.resume;
  const wantContinue = parsed.values.continue === true;
  const wantNewId = parsed.values["session-id"];
  const chosen = [
    wantResume === undefined ? undefined : "--resume",
    wantContinue ? "--continue" : undefined,
    wantNewId === undefined ? undefined : "--session-id",
  ].filter((v): v is string => v !== undefined);
  if (chosen.length > 1) {
    process.stderr.write(
      `参数不对：${chosen.join(" 和 ")} 不能一起用——它们各自决定"接哪个会话"，只能选一个。\n`,
    );
    return 64;
  }
  const session: SessionStartup =
    wantResume !== undefined
      ? { mode: "resume", id: wantResume }
      : wantContinue
        ? { mode: "continue" }
        : wantNewId !== undefined
          ? { mode: "new", id: wantNewId }
          : { mode: "new" };

  log.info("cli.start", { cwd, headless: headless !== undefined, session: session.mode });
  return startInteractive({
    cwd,
    session,
    ...(headless === undefined ? {} : { headless }),
    ...(cliPermissionRules === undefined ? {} : { cliPermissionRules }),
    ...(toolFilter === undefined ? {} : { toolFilter }),
  });
}

/**
 * 🔴 **最后一道网：没人接的 Promise 异常不许直接终结进程。**
 *
 * Node 默认对 `unhandledRejection` 是 `throw`——进程当场死，只剩一段堆栈。
 * 对一个交互式 agent 来说这是最坏的失败方式：用户正在聊的会话、
 * 还没落盘的东西、MCP 子进程全都跟着走。
 *
 * ⚠️ 这不是"吞掉错误"，是**把它变成一条能看见的错误**：
 * 打到 stderr、记进统一日志、给进程一个非零退出码。真正的修复在各自的调用点
 * （`AgentLoop.startDraining` 就是其中一个）——这里只保证"没修到的地方也别静默崩"。
 *
 * `--hard-fail`（第 120 项）下仍然立刻硬崩，那是开发期要的现场。
 */
process.on("unhandledRejection", (reason: unknown) => {
  const tideErr = toTideError(reason);
  log.error("cli.unhandled_rejection", tideErr);
  process.stderr.write(`\n✗ 内部错误（没人接住的异常）：${tideErr.message}\n`);
  if (tideErr.guidance) process.stderr.write(`  → ${tideErr.guidance}\n`);
  process.stderr.write("  这是 Tide 自己的 bug，请把上面这行连同日志一起报告。\n");
  process.exitCode = 1;
});

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  const tideErr = err instanceof TideError ? err : toTideError(err);
  log.error("cli.fatal", tideErr);
  process.stderr.write(`\n✗ ${tideErr.message}\n`);
  if (tideErr.guidance) process.stderr.write(`  → ${tideErr.guidance}\n`);
  process.exitCode = 1;
}

/**
 * 唯一装配点的测试 —— 第 86 项 + 第 97 项 + 第 18 项
 *
 * 🔴 **T-9：`app/start.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * ## ⚠️ 这份测试**有意不追行覆盖**，请照这个前提读
 *
 * `start.ts` 是 1485 行、其中 `startInteractive` 一个函数就占 1342 行，
 * 而且它要 TTY、要起 Ink、要连 MCP、要建 provider。
 * 硬凑行覆盖只会得到一堆"跑过了但没验什么"的测试——那正是 T-2~T-7 那一类毛病。
 *
 * 所以这里只锁**它对外承诺的、坏掉会出大事的那几条**：
 *   ① **程序化调用不受"必须是交互终端"这条限制**（它本来就是给管道和脚本用的）
 *   ② 🔴 **程序化调用 + 没配模型 → 报错退出，绝不起首启向导**——
 *      向导要人一步步填，脚本里没人，起了就是**进程挂死**
 *   ③ 🔴 **装配点只能有一个**（第 18 项）。文档原话：
 *      「绝不要为了'拆短'而拆出第二个装配点，多一份装配就等于多一份会走样的真相」
 *
 * 交互那条路（要 TTY + Ink）由 `src/ui/ui.test.ts` 的假 TTY 覆盖界面层，
 * 端到端由 `scripts/smoke.mjs` 覆盖；这里不重复。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { projectSlug } from "../paths.ts";
import { stripSessionFlags } from "./start.ts";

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

interface Run {
  code: number;
  screen: string;
}

/**
 * 真敲一次 `tide <args>`，用干净的数据目录和工作区。
 *
 * `projectSettings` 是第 135 项测试要的：往**工作区里**写一份
 * `.tide/settings.json`，模拟"clone 来的仓库自带配置"。
 */
function runCli(args: readonly string[], settings?: unknown, projectSettings?: unknown): Run {
  const dataRoot = mkdtempSync(join(tmpdir(), "tide-start-data-"));
  const ws = mkdtempSync(join(tmpdir(), "tide-start-ws-"));
  temps.push(dataRoot, ws);
  mkdirSync(join(ws, ".git"), { recursive: true });

  if (settings !== undefined) {
    writeFileSync(join(dataRoot, "settings.json"), JSON.stringify(settings), "utf8");
    writeFileSync(join(dataRoot, "credentials.json"), JSON.stringify({ apiKeys: { 甲: "sk-x" } }), "utf8");
  }
  if (projectSettings !== undefined) {
    mkdirSync(join(ws, ".tide"), { recursive: true });
    writeFileSync(join(ws, ".tide", "settings.json"), JSON.stringify(projectSettings), "utf8");
  }

  const r = spawnSync(process.execPath, ["src/cli.ts", ...args, "--cwd", ws], {
    cwd: process.cwd(),
    env: { ...process.env, TIDE_DATA_DIR: dataRoot } as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
    // 🔴 关掉输入：万一它真去起向导，这条测试要**当场失败而不是挂住**。
    input: "",
    timeout: 60_000,
  });

  return { code: r.status ?? -1, screen: (r.stdout ?? "") + (r.stderr ?? "") };
}

const GOOD_SETTINGS = {
  models: { 甲: { model: "m", baseUrl: "https://example.com/v1", contextWindow: 128_000 } },
  defaultModel: "甲",
};

// ── 第 86 项：程序化调用和交互会话的分叉 ───────────────────────────

describe("🔴 第 86 项 · 程序化调用不受「必须是交互终端」这条限制", () => {
  test("`-p` 在非 TTY 下不该报「不是交互终端」——管道里跑本来就是它的用法", () => {
    // 它后面会因为连不上那个假地址而失败，那没关系；
    // 这里要的是**它没有死在 TTY 那道闸上**。
    const r = runCli(["-p", "你好"], GOOD_SETTINGS);

    assert.doesNotMatch(
      r.screen,
      /不是交互终端/,
      "🔴 程序化调用被 TTY 闸拦下的话，`tide -p` 在任何脚本里都没法用",
    );
  });

  test("不带 `-p` 直接起交互会话，非 TTY 下才该被拦，并且指了路", () => {
    const r = runCli([], GOOD_SETTINGS);

    assert.equal(r.code, 65, "🔴 65 = EX_DATAERR，脚本靠它区分失败种类");
    assert.match(r.screen, /不是交互终端/);
    assert.match(r.screen, /doctor/, "要告诉他还能干什么");
  });
});

describe("🔴 第 97 项 · 程序化调用 + 没配模型 → 报错退出，绝不起向导", () => {
  test("明确报错并指路，退出码 65", () => {
    // 🔴 这条是防挂死：向导要人一步步敲，脚本里没人，
    // 真起了向导就是**进程停在那儿等一个永远不来的输入**。
    const r = runCli(["-p", "你好"]); // 不给 settings = 没配模型

    assert.equal(r.code, 65);
    assert.match(r.screen, /程序化调用跑不起来/);
    assert.match(r.screen, /tide setup|配置向导/, "要告诉他去哪儿配");
  });

  test("🔴 屏幕上不许出现向导的界面——出现了就说明它真去等输入了", () => {
    const r = runCli(["-p", "你好"]);

    assert.doesNotMatch(
      r.screen,
      /第一次启动，先配三件事/,
      "🔴 向导的横幅一旦出现，就意味着脚本里的 Tide 会挂在这儿等人敲键盘",
    );
    assert.doesNotMatch(r.screen, /选一个（输数字/);
  });
});

// ── 第 135 项：配置里声明的扩展可写目录 ────────────────────────────

/**
 * 🔴 **这一组必须走真敲 CLI 这条路，不能只单测解析函数。**
 *
 * 第 135 项此前的状态是「设计写好了就是没人调」：`isWritablePath` 早就把
 * `extraWritableDirs` 算进可写范围，但**全项目唯一的生产者是隔离副本目录**，
 * 配置里根本没有入口。那种情况下解析函数的单测**永远是绿的**——函数本身没错。
 * 只有从真实入口打进去才照得出来。
 */
describe("🔴 第 135 项 · 配置里声明扩展可写目录", () => {
  test("🔴 用户级配置里声明的目录不存在时，屏幕上说它没生效（证明真有人调这个解析）", () => {
    const missing = join(tmpdir(), "tide-第135项-不存在的目录-勿建");
    const r = runCli(["-p", "你好"], {
      ...GOOD_SETTINGS,
      permissions: { additionalDirectories: [missing] },
    });

    assert.match(
      r.screen,
      /扩展可写目录没生效/,
      "🔴 配置里写了、解析却从没被调用的话，这句话一辈子不会出现——那正是第 135 项原来的状态",
    );
    assert.match(r.screen, /勿建/, "要指名道姓说是哪一个没生效");
  });

  test("🔴 仓库自带的 .tide/settings.json 撑不开可写边界（第 59 项那道门）", () => {
    /**
     * 🔴 这条守的是安全边界，不是功能。
     *
     * `permissions` 在第 59 项里是**项目可贡献的三类之一**，而 `settings.ts`
     * 里一个信任检查都没有——所以如果不单独把这个子项拦掉，
     * **clone 一个仓库 + 它自带一行 `additionalDirectories` = 那个仓库能往你家目录写**，
     * 且 `acceptEdits` 模式下连窗都不弹（越界写那道询问被绕过了）。
     */
    const r = runCli(
      ["-p", "你好"],
      GOOD_SETTINGS,
      { permissions: { additionalDirectories: ["C:/Users"], allow: ["read_file(*)"] } },
    );

    assert.match(r.screen, /被忽略了/, "被裁掉必须说出来，静默忽略等于让人以为生效了");
    assert.match(
      r.screen,
      /permissions\.additionalDirectories/,
      "🔴 要点名是这个子项被拦下的",
    );
    assert.doesNotMatch(
      r.screen,
      /被忽略了：[^\n]*permissions[、\n]/,
      "🔴 只该拦这一个子项，不许把整个 permissions 一起丢掉——那会连 allow/deny 规则一起废掉",
    );
  });

  test("🔴 解析出来的目录真的接进了权限引擎（不是算完就丢）", () => {
    /**
     * 🔴 **这条补的是上面三条的盲区。**
     *
     * 上面三条证明的是「解析函数**被调用了**」（警告打出来了）。
     * 但把 `extraWritableDirs: [worktreesDir(), ...additionalDirs.dirs]`
     * 改回 `[worktreesDir()]` 的话——**警告照打、那三条照样全绿**，
     * 而声明的目录一个都没进可写范围。这正是这一轮 P1 反复出现的形状：
     * 算出来了，就是没人用。
     *
     * 为什么用文本扫描：这是**结构性质**，运行时看不见。
     * 真要跑出来得起一个真模型、真触发一次越界写判定，
     * 而 `start.ts` 要 TTY 要 Ink（本文件开头说了它有意不追行覆盖）。
     * 第 18 项那条「装配点只能有一个」用的也是同一手，理由相同。
     */
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const line = source
      .split("\n")
      .find((l) => l.includes("extraWritableDirs:"));

    assert.ok(line, "🔴 `start.ts` 里找不到 extraWritableDirs 的装配点了");
    assert.match(
      line,
      /additionalDirs\.dirs/,
      "🔴 配置里声明的可写目录没接进权限引擎——解析了、警告也打了，就是没用上",
    );
    assert.match(
      line,
      /worktreesDir\(\)/,
      "隔离副本目录（第 61 项）不许在这次改动里被挤掉",
    );
  });

  test("相对路径当场报错，不带着半生效的可写边界启动", () => {
    const r = runCli(["-p", "你好"], {
      ...GOOD_SETTINGS,
      permissions: { additionalDirectories: ["../别的项目"] },
    });

    assert.match(r.screen, /只收绝对路径/);
    /**
     * 退出码是 **1**，不是 65。
     *
     * 抛出来的 `TideError` 统统落到 `cli.ts` 顶层那个兜底（`process.exitCode = 1`），
     * 而 65 是那几条**显式 `return ExitCode.DataError`** 的路走出来的。
     * 实测过：settings.json 写坏 JSON 也是 1。**这条断言钉的是既有契约，不是我挑的数字。**
     */
    assert.equal(r.code, 1, "配置写错了就该退出，不该带着半生效的可写边界继续跑");
  });
});

// ── 第 56 项：技能热加载真的接上了 ─────────────────────────────────

describe("🔴 第 56 项 · 热加载接在了处理输入的路上", () => {
  /**
   * 🔴 **这条是纯结构性质，运行时看不见，所以只能扫源码。**
   *
   * 第 56 项此前是「设计写好了就是没人调」的极端形态：
   * `load.ts` 文件头、`SkillRegistry.replaceAll` 的注释、`skill-command.ts` 的
   * `makeOne` 里——**三处注释都描述了热加载怎么工作，而 `reload` 一行代码都没有**。
   *
   * 现在函数写出来了，真正的风险就换成了「写了但没接」：
   * `reloadSkills` 自己的单测（`skills/skills.test.ts` 那 7 条）**全绿也证明不了
   * 会话里会发生热加载**——那正是这一轮 P1 反复咬人的形状。
   *
   * 而这个调用点在 `runInkUi` 的 `onInput` 里，要 TTY 要 Ink，跑不进单测
   * （本文件开头写了 `start.ts` 有意不追行覆盖）。第 18 项那条
   * 「装配点只能有一个」用的也是同一手，理由相同。
   */
  test("🔴 `refreshSkills()` 在 `commands.route()` 之前被调用", () => {
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");

    const refreshAt = source.indexOf("      refreshSkills();");
    const routeAt = source.indexOf("const route = commands.route(text);");

    assert.ok(refreshAt > 0, "🔴 `onInput` 里没有 refreshSkills() —— 热加载写了但没人调");
    assert.ok(routeAt > 0, "路由那行找不到了，这条测试的锚点要重定");
    assert.ok(
      refreshAt < routeAt,
      "🔴 刷新必须在路由**之前**：放后面的话用户这次敲的还是旧的那批技能",
    );
  });

  test("🔴 装技能命令只有一个地方（启动和热加载共用）", () => {
    /**
     * 两份装配就是两份会走样的真相（第 18 项的同义反复）。
     * 热加载那条路要是自己再写一遍注册循环，两边迟早在
     * 「撞名怎么办」「注册失败怎么办」上分叉，而那种分叉看不出来。
     */
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const callers = source
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"))
      .filter((l) => l.includes("buildSkillCommands("));

    assert.equal(
      callers.length,
      1,
      `🔴 buildSkillCommands 只该在 installSkillCommands 里调一次，实际 ${callers.length} 处`,
    );
  });
});

// ── 第 83 项：粘贴图片接进了装配 ───────────────────────────────────

describe("🔴 第 83 项 · 粘贴图片真接进了装配", () => {
  test("🔴 两个入口都接上了，且图片真的进了 submitUserMessage", () => {
    /**
     * `paste-image.ts` 和界面那侧各自的测试都绿，**证明不了会话里粘得进图**——
     * 中间这一段接线在 `startInteractive` 里，要 TTY 要 Ink，跑不进单测。
     * 断了的表现是：Ctrl+V 一点反应没有，或者芯片发出去了图没跟上。
     *
     * 在这之前 `Message.images` 就是这个状态：**一堆消费者、零生产者**。
     */
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const lines = source
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"));

    assert.ok(
      lines.some((l) => l.includes("onPasteClipboard:")),
      "🔴 Ctrl+V 那个入口没接——按了什么都不会发生",
    );
    assert.ok(
      lines.some((l) => l.includes("onPasteImagePath:")),
      "🔴 「粘进来的是图片路径」那一支没接（Windows Terminal 上 Ctrl+V 只有这一支走得通）",
    );
    assert.ok(
      lines.some((l) => l.includes("readClipboardImage(")),
      "🔴 读位图走的得是第 171 项那层剪贴板",
    );
    assert.ok(
      lines.some((l) => l.includes("imageStore.expand(")),
      "🔴 提交时不展开图片芯片的话，那串字面量会当普通文字发出去、图一张都不跟",
    );
    assert.ok(
      lines.some((l) => /images:\s*withImages\.images/.test(l)),
      "🔴 展开出来的图要真的挂到 submitUserMessage 上",
    );
  });

  /**
   * 🔴 **第 243 项：`/paste` 和 Ctrl+V 必须是同一个函数。**
   *
   * 起因是 2026-08-04 的实测：Windows Terminal 把 `ctrl+v` 绑成了自己的粘贴，
   * 按键根本到不了 Tide，于是加了 `/paste` 这条补救的路。
   *
   * 🔴 **这条测试锁的不是"`/paste` 存在"，是"它没有另起一套实现"。**
   * 另写一个闭包程序照跑、单测照绿，坏法是**两条入口行为分叉**——
   * 「Ctrl+V 收下了、`/paste` 没收下」这种从界面上看像"时灵时不灵"，最难查。
   * 而分叉一旦发生，运行时和类型系统都不会吭一声。
   */
  test("🔴 第 243 项 · /paste 接上了，且和 Ctrl+V 共用同一个函数", () => {
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const lines = source
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"));

    assert.ok(
      lines.some((l) => l.includes("makePasteCommand(")),
      "🔴 /paste 没注册——Windows Terminal 上就彻底没有粘截图的路了",
    );

    /**
     * 🔴 `/paste` 必须**指名** `pasteClipboardImage`。
     *
     * 判据故意收紧到「这一行里出现了这个标识符」而不是「文件里有这个词」——
     * 后者在另写一个 `async () => {…}` 时**照样成立**（只要注释里提到过它），
     * 那就等于没锁。⚠️ 这正是本文件历史上栽过的那类：判据宽到把要防的情况放过去。
     */
    const wiredToCommand = lines.some((l) =>
      /makePasteCommand\(\{\s*pasteImage:\s*pasteClipboardImage\s*\}\)/.test(l),
    );
    assert.ok(
      wiredToCommand,
      "🔴 /paste 没指向 pasteClipboardImage——开始各走各的了（第 18 项：两份装配 = 两份会走样的真相）",
    );

    /**
     * 🔴 **只许有一处定义。** 上面那条通过、却指着另一个同名函数，
     * 是唯一能骗过它的走法；定义只有一处，那种走法就不成立。
     */
    for (const name of ["pasteClipboardImage", "readBitmapChip", "captureImagePath", "pasteClipboard"]) {
      const definitions = lines.filter((l) =>
        new RegExp(`const\\s+${name}\\s*=`).test(l),
      );
      assert.equal(definitions.length, 1, `🔴 ${name} 该只有一处定义，实际 ${definitions.length} 处`);
    }

    /**
     * 🔴 **第 244 项：Ctrl+V 那条链的三段一段都不能少。**
     *
     * 起因：用户解绑了 WT 的 `ctrl+v`，那个键这才到得了 Tide——
     * **但同一次解绑也切断了 Ctrl+V 上的括号粘贴**（`usePaste` 不再触发）。
     * 于是「读文本 → 认文件路径 → 探位图 → 兜底当纯文本」这四步必须全在装配层跑完。
     *
     * 🔴 少哪一段都是**只在一种剪贴板内容上**出问题，平时完全看不出来：
     * 少了读文本 = 粘不了字；少了路径判据 = 复制图片文件粘进来一串路径字面量；
     * 少了位图 = 截图粘不进去；少了纯文本兜底 = 粘普通文字什么都不发生。
     */
    assert.ok(
      lines.some((l) => l.includes("readClipboardText(")),
      "🔴 Ctrl+V 不读剪贴板文本了——解绑 WT 之后这条路就是「能粘图、粘不了字」",
    );
    assert.ok(
      lines.some((l) => /onPasteClipboard:\s*pasteClipboard\b/.test(l)),
      "🔴 Ctrl+V 那一支没指向完整链 pasteClipboard",
    );
    /**
     * 🔴 **链本身必须走 `runPasteChain`，别在装配层重写一遍那四步。**
     *
     * 那四步的顺序（尤其「图片优先于文字」）是**决策级性质**，
     * `input/paste-chain.test.ts` 有 8 条锁着它。装配层要是自己再写一遍 if-else，
     * 那 8 条就管不到真正跑的那份代码了——绿着，但锁的是没人用的东西。
     */
    const chainBody = source.slice(
      source.indexOf("const pasteClipboard ="),
      source.indexOf("// 第 32/33/34 项"),
    );
    assert.ok(chainBody.length > 0, "🔴 样本没取到，下面几条断言会空转");
    assert.ok(
      chainBody.includes("runPasteChain("),
      "🔴 装配层没走 runPasteChain——那四步的测试就锁不到真正跑的代码了",
    );
    /**
     * 🔴 位图那一段要**通过 `readBitmapChip`**，不许直接再调一次 `readClipboardImage`。
     * 直接调的话 `/paste` 和 Ctrl+V 就各读各的，而两处的"读不到时说什么"已经不同了——
     * 那正是最容易长出分叉的地方。
     */
    assert.ok(
      /\breadBitmapChip\b/.test(chainBody),
      "🔴 完整链里没接 readBitmapChip——位图那一段和 /paste 分叉了",
    );
    assert.ok(
      !/readClipboardImage\s*\(/.test(chainBody),
      "🔴 完整链里直接调了 readClipboardImage，绕过了 readBitmapChip",
    );

    /**
     * 🔴 **注册顺序：`/paste` 必须排在技能命令之前。**
     *
     * 第 32 项那条保留字规则要靠 `commands.isReserved()` 判断，
     * 内置命令没注册齐的话，一个叫 `paste` 的技能会抢走裸名。
     * 断了的表现极隐蔽：平时一切正常，**只有装了同名技能的人踩得到**。
     */
    const registerAt = source.indexOf("makePasteCommand(");
    const skillsAt = source.indexOf("installSkillCommands()");
    assert.ok(registerAt >= 0 && skillsAt >= 0, "🔴 样本没取到，下面那条断言会空转");
    assert.ok(
      registerAt < skillsAt,
      "🔴 /paste 注册到技能之后去了——同名技能会抢走裸名 paste（第 32 项）",
    );
  });

  /**
   * 🔴 **2026-08-01 全量 review 挖出的一簇「写好了没人调」，逐条钉在装配点上。**
   *
   * 这四条的共同点：函数在、单测全绿、**生产零调用点**。
   * 它们各自的单测证明不了"有人调"，而运行时也看不出来——
   * 没人调的函数不会报错，只会安静地什么都不发生。
   */
  test("🔴 四条「写好了没人调」的必须真的接在装配点上", () => {
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const lines = source
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"));
    const has = (needle: string): boolean => lines.some((l) => l.includes(needle));

    /**
     * ⚠️ **字符串扫描只挡得住"整行删掉"，挡不住"接了个假的"**
     *（`onModeChange: () => {}` 照样能过）——2026-08-01 自审点出的。
     * 所以这里加一条：接过去的必须是那个**真的会推三处**的函数，不是空箭头。
     */
    assert.ok(
      has("onModeChange:"),
      "🔴 第 50 项：状态机不推权限模式的话，`/plan` 只是**嘴上说**进了计划模式——" +
        "界面写着「动不了代码」，而权限闸给的是 ask",
    );
    assert.ok(
      lines.some((l) => /onModeChange:\s*applyPermissionMode\b/.test(l)),
      "🔴 接的必须是 `applyPermissionMode`（它同时推影子变量、主循环、状态栏三处）。" +
        "接一个空函数或只推其中一处，扫字符串照样过，而闸/界面会各说各的",
    );
    /**
     * 🔴 **这一条和上一条是一对，缺任一条恢复路径就坏**（2026-08-02 自审查出）。
     *
     * `currentPermissionMode` 只是装配点的**影子**，状态栏和横幅读的是它；
     * 而权限闸真正读的是**主循环内部**那份（`AgentLoop` 的 `permissionMode`）。
     * 不把开场值交给主循环的话，它兜成 `Default`：
     * 接一个「还在计划模式里」的会话 → **界面写着「计划模式」、闸给的是 ask**。
     * 比不修更坏——不修时界面至少写的是「每次确认」，没撒谎。
     */
    assert.ok(
      lines.some((l) => /permissionMode:\s*currentPermissionMode\b/.test(l)),
      "🔴 主循环没收到开场的权限模式——接计划模式会话时界面和闸会各说各的",
    );
    assert.ok(
      has("planTracker.requiredMode"),
      "🔴 装配时不问状态机要哪个模式的话，**接上一个还在计划模式里的会话**会拿到 default" +
        "（Active 不是瞬态，第 143 项会原样恢复）",
    );
    assert.ok(
      has("conversation.repair()"),
      "🔴 第 10 项四层保险的第三层「恢复会话时配对修复」——不接的话，" +
        "上次退出时留下的半截回合会让会话直到 `/clear` 为止再也发不出请求",
    );
    assert.ok(
      has("events: () => planCoordinator"),
      "🔴 计划模式的事件出口不接协调器的话，第 74 项「批准后每 10 轮对照验证」" +
        "和第 75 项的重返提醒全链路空转",
    );
    assert.ok(
      has("buildProvider: buildRecordedProvider"),
      "🔴 第 125 项②：换模型要走**保住录制链**的那个 builder。" +
        "接裸的 `buildProvider` 的话 `TIDE_RECORD` 下换一次模型就静默停录——" +
        "而磁带是要花钱才录得出来的东西",
    );
  });

  /**
   * 🔴 **录制器只许造一个。**
   *
   * `RecordingProvider.flush()` 是 `writeFileSync` 整份覆盖，写的是自己内存里那份
   * `scripts`。造第二个的话它从空列表开始，第一次落盘就把之前录到的**整盘覆盖掉**——
   * 比"换完模型不录了"更坏。所以换模型走 `swapInner`（换里面那个），不重新包。
   */
  /**
   * 🔴 **2026-08-04（第 252 项）判据改准了一次，这里记下为什么。**
   *
   * 原来这条断言的是「`new RecordingProvider` 在源码里**只许出现一次**」。
   * 但上面那段注释写得清清楚楚，真正要防的是**两个录制器写同一个文件**——
   * 「只许一个」只是当时恰好等价的落法。
   *
   * 第 252 项要给**备用模型**单独录一盘（`<主磁带>.fallback.json`），
   * 那是**另一个文件**，不会覆盖任何东西，可原判据当场把它拦下了。
   * **判据比意图窄**，和这个项目反复栽的那个形状是同一类（只是方向相反：
   * 这次是误报，不是漏报）。
   *
   * 所以改成直接验意图：**录制器的目标路径互不相同**。
   */
  test("🔴 第 125 项②：两个录制器不许写同一个文件（会覆盖整盘磁带）", () => {
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const marker = "new RecordingProvider(";
    const targets = source
      .split("\n")
      .filter((l) => l.includes(marker))
      .map((l) => (l.slice(l.indexOf(marker) + marker.length).split(",")[1] ?? "").trim());

    assert.ok(targets.length >= 1, "🔴 一个录制器都没有 = TIDE_RECORD 整个没接");
    assert.ok(targets.length <= 2, `录制器造了 ${targets.length} 个，超出「主 + 备用」两盘`);
    assert.equal(
      new Set(targets).size,
      targets.length,
      "🔴 两个录制器写同一个目标 = 第一次 flush 就把之前花钱录到的磁带整盘覆盖掉",
    );
    if (targets.length === 2) {
      assert.ok(
        targets.some((t) => /fallback/i.test(t)),
        "🔴 第二个录制器只允许是**备用模型那盘**（第 252 项）——别的用途一律先拍决策",
      );
    }
  });
});

// ── 第 157 项：`!` 直通接进了装配 ──────────────────────────────────

describe("🔴 第 157 项 · `!` 直通接上了", () => {
  test("🔴 路由到 passthrough 时带着结构化字段提交，且不走文本展开那条路", () => {
    /**
     * 路由（`commands.ts`）和执行（`agent-loop.ts`）两头都有测试，
     * **中间这一段接线在 `onInput` 里，要 TTY 要 Ink，跑不进单测**。
     * 断了的表现是：敲 `!ls` 什么也不发生——两头的测试**照样全绿**。
     *
     * 🔴 顺带钉住"不走 `submitAsUserText`"：那条路会展开粘贴、展开 `@` 引用，
     * 而直通命令要的是**你敲的那一串原样交给 shell**。
     */
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const at = source.indexOf(`case "passthrough":`);
    assert.ok(at > 0, "🔴 `onInput` 里没有 passthrough 分支——敲 `!` 什么都不会发生");

    /**
     * ⚠️ 窗口必须**切到下一个 `case` 为止**。
     * 第一版取了固定 400 字符，越界读进了下一个 `case "prompt"`——
     * 那里本来就该有 `submitAsUserText`，于是"不许展开"那条断言假报警。
     */
    const rest = source.slice(at + 1);
    const nextCase = rest.indexOf(`        case "`);
    const body = nextCase === -1 ? rest : rest.slice(0, nextCase);

    assert.match(body, /submitUserMessage\(/, "要提交进主循环");
    assert.match(body, /passthrough:\s*true/, "🔴 第 157 项的全部内容：走结构化字段");
    assert.doesNotMatch(body, /submitAsUserText/, "🔴 展开会把用户敲的命令改掉");
  });
});

// ── 第 40 项：改完文件同步跑检查命令 ───────────────────────────────

describe("🔴 第 40 项 · 检查命令真接进了装配", () => {
  test("🔴 配置写错了当场报错（证明 start.ts 真在解析这个字段）", () => {
    /**
     * 和第 135 项那条同一个手法：`check` 只在**编辑发生时**才跑，
     * 而 `-p` 连不上假模型、根本编辑不了文件，所以正常路径观察不到。
     * 但**配置解析**是启动时就做的——拿它当"有没有人调"的探针。
     */
    const r = runCli(["-p", "你好"], {
      ...GOOD_SETTINGS,
      check: { command: 123 },
    });

    assert.match(r.screen, /check\.command/, "🔴 没人解析这个字段的话，写成数字也一声不吭");
    assert.equal(r.code, 1, "配置写错就该退出（和其它配置错误一个口径）");
  });

  test("配置合法时照常启动，不因为多了这个字段就崩", () => {
    const r = runCli(["-p", "你好"], {
      ...GOOD_SETTINGS,
      check: { command: "echo 检查通过" },
    });
    assert.doesNotMatch(r.screen, /check\.command/);
  });

  test("🔴 检查真挂上了注册表（不是解析完就丢）", () => {
    /**
     * 上面两条只证明"配置被解析了"。把 `registry.setAfterEdit(...)` 那一句删掉，
     * **它们照样全绿**，而改完文件永远看不到检查结果——
     * 和第 135 项那个「算完就丢」是同一个形状。
     *
     * 这是结构性质：要跑出来得有真模型真发起一次编辑。
     */
    const source = readFileSync(join("src", "app", "start.ts"), "utf8");
    const lines = source
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"));

    assert.ok(
      lines.some((l) => l.includes("registry.setAfterEdit(")),
      "🔴 解析了 check 却没挂上注册表——改完文件永远不会跑检查",
    );
    assert.ok(
      lines.some((l) => l.includes("runCheckCommand(")),
      "🔴 挂上去的得是真的那个跑法",
    );
  });
});

// ── 第 46 项：每一处派子助手都要记进会话文件 ───────────────────────

describe("🔴 第 46 项 · 没有一处 runSubagent 漏接", () => {
  /** 递归列出 `src/` 下的所有非测试 .ts。 */
  function sources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) sources(path, out);
      else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(path);
    }
    return out;
  }

  test("🔴 每一处 runSubagent 的 deps 都来自那三个认可的来源", () => {
    /**
     * 🔴 这条守的是**第 188 项那条教训的复用**。
     *
     * 它的原话写在 `start.ts` 上：「每一处 `runSubagent` 都要带上这些字段。
     * 抽成一个函数而不是各处手写，就是为了不漏接——漏一处的后果是那条路上的
     * 子助手完全不过权限闸，而且**不会报错、只会安静地放行**」。
     *
     * 第 46 项落在**同一个函数**上，漏接的症状也同构：
     * **那条路上的子助手在存档里查无此人**，一样不报错。
     *
     * 现实里这个坑是半开着的：全项目 5 处 `runSubagent`，**3 处是手写 deps 的**
     * （钩子验证器、技能带的子助手、`/init`），它们靠展开 `sharedSubagentDeps()` 拿字段。
     * 再加一处手写而忘了展开，谁都不会发现——所以用结构测试钉住。
     */
    const approved = ["sharedSubagentDeps()", "buildSubagentDeps(", "buildDeps("];
    const offenders: string[] = [];

    for (const file of sources("src")) {
      const text = readFileSync(file, "utf8");
      const parts = text.split("runSubagent(");
      // 第 0 段是第一次调用之前的内容，跳过。
      for (let i = 1; i < parts.length; i += 1) {
        // ⚠️ **函数定义处也长这样**（`export async function runSubagent(`），
        // 不排掉的话 `runner.ts` 自己会被报成漏接。判据看前面那截有没有 `function`。
        const before = (parts[i - 1] ?? "").slice(-40);
        if (/function\s+$/.test(before)) continue;

        // 只看这次调用往后、下一次调用之前的那一段。
        const window = parts[i]?.slice(0, 1500) ?? "";
        if (!approved.some((token) => window.includes(token))) {
          offenders.push(`${file.replace(/\\/g, "/")}（第 ${i} 处）`);
        }
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `🔴 这些 runSubagent 的 deps 是手写的、没走认可的来源：\n${offenders.join("\n")}\n` +
        `后果：那条路上的子助手不过权限闸（第 188 项）或不进会话存档（第 46 项），且都不报错。`,
    );
  });

  test("🔴 子助手记录只从一个地方写进会话文件", () => {
    /**
     * ⚠️ 判据盯的是**真正的写入动作**（`appendOpaque(RecordType.Subagent`），
     * 不是 `record:` 这个字面量——后者会连**类型标注**那一行
     * （`record: (rec: SubagentRecord) => void;`）一起数进去，把自己误判成两处。
     */
    const text = readFileSync(join("src", "app", "start.ts"), "utf8");
    const writers = text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"))
      .filter((l) => l.includes("appendOpaque(RecordType.Subagent"));

    assert.equal(
      writers.length,
      1,
      `🔴 只该在 sharedSubagentDeps 里写一次，实际 ${writers.length} 处：\n${writers.join("\n")}`,
    );
  });
});

// ── 第 18 项：装配点只能有一个 ─────────────────────────────────────

describe("🔴 第 18 项 · 装配点只能有一个", () => {
  /** 递归列出 `src/` 下的所有非测试 .ts。 */
  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        sourceFiles(path, out);
      } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
        out.push(path);
      }
    }
    return out;
  }

  test("全项目只有一处调用 `createRegistry(`，而且就在 `app/start.ts` 里", () => {
    /**
     * 🔴 这条守的是《交接文档》里那句话：
     * 「**绝不要为了"拆短"而拆出第二个装配点**——多一份装配就等于多一份会走样的真相。」
     *
     * 阶段 13 做程序化调用时特意验证过：`-p` 那条路**一行装配都没搬**，
     * 只在"起哪个前端"那一步分叉。这条测试就是把那个结论钉死。
     *
     * 用文本扫描而不是运行时断言，是因为"有没有第二个装配点"本来就是**结构性质**，
     * 运行时看不见——两份装配各跑各的，谁也不会报错，只会慢慢长歪。
     */
    const callers = sourceFiles("src")
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        // 只算真正的调用，不算定义处和注释里的提及。
        return /(?<!function\s)createRegistry\(/.test(
          text
            .split("\n")
            .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"))
            .join("\n"),
        );
      })
      .map((f) => f.replace(/\\/g, "/"));

    assert.deepEqual(
      callers.sort(),
      ["src/app/start.ts"],
      "🔴 只允许 `app/start.ts` 调它（`tools/index.ts` 是定义处，正则已排除）。多出来的就是第二个装配点",
    );
  });
});

/**
 * 🔴 第 221 项 · 接会话真的把待办和回滚点带回来了
 *
 * 这一组是**端到端**的：`TodoStore.restore` 和 `CheckpointStore.restoreFromRecords`
 * 各自早就有单测、也都是绿的——**缺的从来不是它们对不对，而是没人调**。
 * 所以只有从 `cli.ts` 真跑一趟才验得到这件事。
 */
describe("🔴 第 221 项 · 接会话恢复待办与回滚点（端到端）", () => {
  /** 手写一份会话存档，返回 { dataRoot, ws, id }。 */
  function seedSession(
    makeRecords: (ws: string) => readonly unknown[] = () => [],
  ): { dataRoot: string; ws: string; id: string } {
    const dataRoot = mkdtempSync(join(tmpdir(), "tide-resume-data-"));
    const ws = mkdtempSync(join(tmpdir(), "tide-resume-ws-"));
    temps.push(dataRoot, ws);
    mkdirSync(join(ws, ".git"), { recursive: true });
    writeFileSync(join(dataRoot, "settings.json"), JSON.stringify(GOOD_SETTINGS), "utf8");
    writeFileSync(
      join(dataRoot, "credentials.json"),
      JSON.stringify({ apiKeys: { 甲: "sk-x" } }),
      "utf8",
    );

    // 🔴 只能是 ASCII 字母数字下划线短横——`assertSafeSessionId` 就是这么定的
    // （那道闸挡的是 `--resume ../别的项目/x` 这类路径穿越）。
    const id = "test-session-1";
    const slug = projectSlug(ws);
    const dir = join(dataRoot, "sessions", slug);
    mkdirSync(dir, { recursive: true });

    const lines = [
      { type: "meta", version: 1, id, workspaceRoot: ws, createdAt: new Date(0).toISOString() },
      {
        type: "message",
        message: { kind: "user", id: "m1", ts: new Date(0).toISOString(), turn: 1, text: "上一次说的话" },
      },
      ...makeRecords(ws),
    ];
    writeFileSync(
      join(dir, `${id}.jsonl`),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );
    return { dataRoot, ws, id };
  }

  /** 用 `-p` 跑一趟。模型一定连不上，但接会话的提示在那之前就打出来了。 */
  function resume(dataRoot: string, ws: string, id: string): string {
    const r = spawnSync(
      process.execPath,
      ["src/cli.ts", "-p", "随便说点什么", "--resume", id, "--cwd", ws],
      {
        cwd: process.cwd(),
        env: { ...process.env, TIDE_DATA_DIR: dataRoot } as NodeJS.ProcessEnv,
        encoding: "utf8",
        windowsHide: true,
        input: "",
        timeout: 60_000,
      },
    );
    return (r.stdout ?? "") + (r.stderr ?? "");
  }

  test("🔴 存档里的待办要跟着回来，并在提示里报出条数", () => {
    const { dataRoot, ws, id } = seedSession(() => [
      {
        type: "todo",
        payload: {
          kind: "todos",
          items: [
            { id: "1", title: "接支付", status: "pending", activeForm: "正在接支付" },
            { id: "2", title: "写测试", status: "completed", activeForm: "正在写测试" },
          ],
        },
      },
    ]);

    const screen = resume(dataRoot, ws, id);
    assert.match(screen, /已接上会话/, "前提：真的走到接会话这一步了");
    assert.match(screen, /2 条待办/, "🔴 待办没恢复——第 45.2 项那条督促跟着失去依据");
    assert.ok(
      !/待办清单.*这一版没有恢复/.test(screen),
      "🔴 接上了却还在说「没有恢复」——文案和行为对不上",
    );
  });

  test("🔴 存档里的回滚点要跟着回来，并报出个数", () => {
    const { dataRoot, ws, id } = seedSession((root) => [
      {
        type: "checkpoint",
        payload: {
          kind: "checkpoint",
          checkpoint: {
            turn: 1,
            preview: "上一次说的话",
            permissionMode: "default",
            before: { [join(root, "新的.txt")]: null },
          },
        },
      },
    ]);

    const screen = resume(dataRoot, ws, id);
    assert.match(screen, /1 个回滚点/, "🔴 回滚点没恢复——/rewind 回不到接会话之前");
  });

  test("🔴 子助手记录**如实说不自动回上下文**，不许混进「恢复了…」里", () => {
    /**
     * 它和另外两样不一样：待办和检查点都有明确的去处，会自己回到该在的地方；
     * 子助手的结论没有——硬塞回上下文等于替用户决定"这些还有用"。
     * 所以这里唯一对的做法是**说实话 + 给去处**。
     *
     * 🔴 **2026-08-04（第 253 项）判据改了一次，记下为什么。**
     * 原来断言的是措辞里有「不恢复／没有恢复」。那是当时唯一的实话——
     * 因为**根本没有入口**。现在 `/subagent` 做出来了，再说"不恢复"就成了半句实话：
     * 它们确实不自动回上下文，但**能捞**，而光说不恢复不给去处，
     * 用户只能自己翻 JSONL。
     *
     * 所以判据从「有没有那两个词」改成**它要保护的那条性质**：
     * ① 提到它 ② 不许让人以为自动恢复了 ③ 给出去处。
     */
    const { dataRoot, ws, id } = seedSession(() => [
      { type: "subagent", payload: { agent: "甲", task: "干点活", ok: true, detail: "干完了" } },
    ]);

    const screen = resume(dataRoot, ws, id);
    assert.match(screen, /子助手记录/, "要提到它");
    assert.match(
      screen,
      /不会自动|不恢复|没有恢复/,
      "🔴 不许让人以为它们已经回到上下文里了",
    );
    assert.match(screen, /\/subagent/, "🔴 光说不恢复不给去处，用户只能自己翻 JSONL");
  });

  test("存档里什么都没有时，不许无中生有地报数", () => {
    const { dataRoot, ws, id } = seedSession();
    const screen = resume(dataRoot, ws, id);
    assert.match(screen, /已接上会话/);
    assert.ok(!/条待办/.test(screen), "没有待办就别提待办");
    assert.ok(!/个回滚点/.test(screen), "没有回滚点就别提回滚点");
  });
});

/**
 * 🔴 第 212 项 · 重起时重建命令行，旧的会话旗标必须剔干净
 *
 * `tide --resume A` 里再接 B，命令行如果变成 `--resume A --resume B`，
 * **谁赢取决于解析顺序**——那是一个「看起来接上了、实际接错」的失败，
 * 而且下一次再接又多一个，越滚越乱。
 *
 * ⚠️ **这段错了在真实重起里根本看不出来**：不会报错、不会崩，
 * 只表现为"接到了另一个会话"。所以抽成纯函数单独钉死。
 */
describe("🔴 第 212 项 · stripSessionFlags", () => {
  test("🔴 `--resume <id>` 分开写：旗标和它的值一起剔掉", () => {
    assert.deepEqual(stripSessionFlags(["--resume", "abc123"]), []);
    assert.deepEqual(
      stripSessionFlags(["--cwd", "C:\p", "--resume", "abc123", "--verbose"]),
      ["--cwd", "C:\p", "--verbose"],
      "🔴 只剔了旗标没剔值 = 那个 id 变成一个游离参数",
    );
  });

  test("`--resume=<id>` 等号写法：值就在里面，别多吃下一个", () => {
    assert.deepEqual(
      stripSessionFlags(["--resume=abc", "--cwd", "C:\p"]),
      ["--cwd", "C:\p"],
      "🔴 多吃一个 = 把 --cwd 吞了，工作区跟着变",
    );
  });

  test("🔴 `-c` / `--continue` 不带值：**不许**吃掉后面那个", () => {
    assert.deepEqual(
      stripSessionFlags(["-c", "--cwd", "C:\p"]),
      ["--cwd", "C:\p"],
      "🔴 把 --cwd 当成 -c 的值吃了 = 重起之后工作区错了",
    );
    assert.deepEqual(stripSessionFlags(["--continue", "--verbose"]), ["--verbose"]);
  });

  test("`--session-id` 也是会话旗标，一样要剔", () => {
    assert.deepEqual(stripSessionFlags(["--session-id", "x", "--verbose"]), ["--verbose"]);
  });

  test("别的参数一个都不许动（顺序也要保住）", () => {
    const argv = ["--cwd", "C:\p", "-p", "干活", "--verbose"];
    assert.deepEqual(stripSessionFlags(argv), argv);
  });

  test("🔴 接了又接：剔完只剩一个干净的底，不会累积", () => {
    // 第二次重起时拿到的 argv 就是上一次拼出来的那份。
    const first = [...stripSessionFlags(["--cwd", "C:\p"]), "--resume", "A"];
    const second = [...stripSessionFlags(first), "--resume", "B"];
    assert.deepEqual(second, ["--cwd", "C:\p", "--resume", "B"]);
    assert.equal(second.filter((a) => a === "--resume").length, 1, "🔴 累积了两个 --resume");
  });
});

/**
 * 🔴 第 230 项 · 模型相关的东西不许在装配时按值捕获
 *
 * ## 这条测试防的是什么
 *
 * `/model` 能在会话中途换模型。而窗口大小、能不能看图、状态栏上的模型名
 * 原来都是**装配时读一次存下来**的——换完模型它们还是老值，表现为：
 *   · 压缩线还按 1M 算而实际模型只有 128K → **毫无预警地撞穿窗口**
 *   · `read_file` 还以为能看图 → 把 `image_url` 发给没视觉的模型 → **整条请求被拒**
 *   · 状态栏写着 pro 而实际在用 flash → **界面在说谎**
 *
 * 拍板定的是「把按值捕获改成惰性取值」而不是「补齐那几处」——
 * 后者这次补齐了、下次加一处又漏，正是这个项目一直在修的中间态。
 *
 * ## 🔴 这两条查的到底是什么（说准，别当护身符）
 *
 * 它们查的是**「当前是哪个模型」只有一个持有处**——所有读取都走 `active.config.*`，
 * 且 `ActiveModel` 只 new 一次。两份状态的分歧表现为
 * "界面说在用 A、请求实际发给 B"，是最难查的一类。
 *
 * ⚠️ **它们分不出"读一次存下来"和"每次都读"**（文本扫描看不出位置）。
 * 那一半靠**类型**兜着：`contextWindow` / `modelCanSeeImages` 这些活绑定
 * 的类型就是函数，写成值当场编译不过；状态栏那两格靠 `AppHandle.setModel`
 * / `setContextWindow` 推，和第 215 项的 `setPermissionMode` 同一个形状。
 * 真正验行为的是「换完模型之后各处报什么」那几条。
 */
describe("🔴 第 230 项 · start.ts 里不许再有裸的 provider.config", () => {
  const SOURCE = readFileSync(new URL("./start.ts", import.meta.url), "utf8");

  test("🔴 一律走 ActiveModel（`active.config`），不许出现裸的 `provider.config`", () => {
    const hits = SOURCE.split("\n")
      .map((line, i) => ({ line: line.trim(), no: i + 1 }))
      .filter((l) => l.line.includes("provider.config") && !l.line.startsWith("*"));

    assert.deepEqual(
      hits.map((h) => `${h.no}: ${h.line}`),
      [],
      "🔴 这里读的是某个具体 provider 的配置 —— 换模型之后它不会变。改成 `active.config.*`",
    );
  });

  test("ActiveModel 是这份状态的唯一持有处：只许 new 一次", () => {
    const count = (SOURCE.match(/new ActiveModel\(/g) ?? []).length;
    assert.equal(count, 1, "🔴 两份「当前是哪个模型」= 界面说在用 A、请求实际发给 B");
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：`settleKills()` 生产零调用点。
 *
 * `background.shutdown()` 是**同步**的，它只**发起**整树杀（`killProcessTree` 是
 * async 而它不 await）。`settleKills()` 写好了、`background.test.ts` 在用，
 * **生产上一个调用点都没有**——又一次「设计写好了，就是没人调」。
 *
 * 最难受的那条路是 `/resume`：`reexecForResume` 里的 `spawnSync` **同步阻塞整个
 * 线程**，于是 `taskkill` 的回调 / SIGKILL 那一档永远轮不到，
 * 新 Tide 起来时旧 monitor 的孙进程还活着——而排序本来就是为了防两边抢终端。
 *
 * 这是**结构性**性质（运行时看不见），所以用文本扫描锁，和本文件其它几条一样。
 */
describe("🔴 第三轮 review · 收摊要等整树杀落地", () => {
  const source = readFileSync(join("src", "app", "start.ts"), "utf8");

  test("🔴 装配点必须 await settleKills()", () => {
    assert.match(
      source,
      /settleKills\(\)/,
      "🔴 生产上没人调 settleKills = shutdown 只发起、不等落地，孙进程留在系统里",
    );
  });

  test("🔴 顺序：settleKills 必须排在 shutdown 之后、re-exec 之前", () => {
    const shutdownAt = source.indexOf("background.shutdown()");
    const settleAt = source.indexOf("settleKills()");
    const reexecAt = source.indexOf("reexecForResume(");
    assert.ok(shutdownAt > 0 && settleAt > 0 && reexecAt > 0, "三个锚点都要在");
    assert.ok(settleAt > shutdownAt, "🔴 还没发起杀就等，等的是个空集合");
    assert.ok(
      settleAt < reexecAt,
      "🔴 排到 re-exec 后面 = spawnSync 已经把线程堵死了，永远等不到",
    );
  });
});

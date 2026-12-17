/**
 * 信任双门与插件的测试 —— 覆盖第 59、88 项
 *
 * 🔴 三条最要紧的：
 *   ① **默认不信任**——没问过就是不信任，这是唯一一个"猜错了后果不可逆"的默认值
 *   ② **信任文件读不了时当作没有任何信任**——绝不能解读成"都信任"
 *   ③ **enable ≠ trust 的分界**：技能（纯文本）照加载，钩子／MCP（会跑代码）要过门
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import type { CommandOutcome } from "../commands/commands.ts";
import { TrustStore } from "./trust.ts";
import { makeTrustCommand, trustHint } from "./trust-command.ts";
import {
  discoverPlugins,
  pluginCodeAllowed,
  PluginScope,
  readPluginHooks,
  type Plugin,
} from "../plugins/plugins.ts";
import { makePluginsCommand } from "../plugins/plugins-command.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-trust-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试红。
    }
  }
});

/** 用一个临时文件当信任记录，别碰真实机器上的那份。 */
function store(): TrustStore {
  return new TrustStore(join(tempDir(), "trusted-dirs.json"));
}

/** `run()` 的返回类型是同步／异步的联合；这几条命令都是同步的，断言一下再取。 */
function sync(outcome: CommandOutcome | Promise<CommandOutcome>): CommandOutcome {
  assert.ok(!(outcome instanceof Promise), "这条命令应当是同步的");
  return outcome;
}

function text(outcome: CommandOutcome | Promise<CommandOutcome>): string {
  const value = sync(outcome);
  return "text" in value ? value.text : "";
}

// ────────────────────────────────────────────────────────────────────
describe("第 59 项 · 信任记录", () => {
  test("🔴 默认不信任", () => {
    // 这条不许为了"少弹一次窗"放宽。
    assert.equal(store().isTrusted("C:\\某个目录"), false);
  });

  test("授了就信任，撤了就不信任", () => {
    const s = store();
    s.trust("C:\\ws");
    assert.equal(s.isTrusted("C:\\ws"), true);
    assert.equal(s.revoke("C:\\ws"), true);
    assert.equal(s.isTrusted("C:\\ws"), false);
  });

  test("路径归一：尾斜杠不影响判断，Windows 上大小写也不影响", () => {
    const s = store();
    if (process.platform === "win32") {
      s.trust("C:\\WS\\");
      assert.equal(s.isTrusted("c:/ws"), true);
    } else {
      s.trust("/tmp/tide-trust-case/");
      assert.equal(s.isTrusted("/tmp/tide-trust-case"), true);
      assert.equal(s.isTrusted("/tmp/Tide-trust-case"), false, "POSIX 路径不应强行忽略大小写");
    }
  });

  test("父目录的信任向下继承，反过来不成立", () => {
    const s = store();
    s.trust("C:\\projects\\myapp");
    // 同一个仓库，没道理进个子目录就再问一遍。
    assert.equal(s.isTrusted("C:\\projects\\myapp\\src\\web"), true);
    // 但信任子目录不等于信任整个仓库。
    const s2 = store();
    s2.trust("C:\\projects\\myapp\\src");
    assert.equal(s2.isTrusted("C:\\projects\\myapp"), false);
  });

  test("不会误把同前缀的兄弟目录当成子目录", () => {
    const s = store();
    s.trust("C:\\projects\\app");
    assert.equal(s.isTrusted("C:\\projects\\app-evil"), false);
  });

  test("存下来的能读回去", () => {
    const file = join(tempDir(), "trusted-dirs.json");
    new TrustStore(file).trust("C:\\ws");
    assert.equal(new TrustStore(file).isTrusted("C:\\ws"), true);
  });

  test("🔴 信任文件坏了 → 当作**没有任何信任**，不是「都信任」", () => {
    const file = join(tempDir(), "trusted-dirs.json");
    writeFileSync(file, "{ 这不是 JSON", "utf8");
    assert.equal(new TrustStore(file).isTrusted("C:\\ws"), false);
  });

  test("撤销一个没信任过的目录如实返回 false", () => {
    assert.equal(store().revoke("C:\\没信任过"), false);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 59 项 · /trust 命令", () => {
  test("没信任时授予，并说明下次启动生效", () => {
    const s = store();
    const cmd = makeTrustCommand({
      store: s,
      workspaceRoot: "C:\\ws",
      blocks: [{ what: "项目级钩子", count: 2 }],
    });
    const out = cmd.run("");
    assert.match(text(out), /信任了/);
    // 🔴 中途放行不安全：用户是看着被挡下的名单才决定信任的。
    assert.match(text(out), /下次启动生效/);
    assert.match(text(out), /项目级钩子/);
    assert.equal(s.isTrusted("C:\\ws"), true);
  });

  test("已经信任时如实说，并给撤销的办法", () => {
    const s = store();
    s.trust("C:\\ws");
    const out = makeTrustCommand({ store: s, workspaceRoot: "C:\\ws", blocks: [] }).run("");
    assert.match(text(out), /已经信任/);
    assert.match(text(out), /revoke/);
  });

  test("/trust revoke 撤销；对父目录信任的情况给出解释", () => {
    const s = store();
    s.trust("C:\\projects");
    const cmd = makeTrustCommand({ store: s, workspaceRoot: "C:\\projects\\app", blocks: [] });
    const out = cmd.run("revoke");
    // 精确匹配撤不掉——它是被父目录带信任的，要去父目录撤。
    assert.match(text(out), /父目录/);
  });

  test("/trust list 列出全部", () => {
    const s = store();
    s.trust("C:\\a");
    s.trust("C:\\b");
    const out = makeTrustCommand({ store: s, workspaceRoot: "C:\\a", blocks: [] }).run("list");
    assert.match(text(out), /c:\\a|c:\/a/i);
    assert.match(text(out), /c:\\b|c:\/b/i);
  });

  test("乱敲参数给 error", () => {
    const out = sync(
      makeTrustCommand({ store: store(), workspaceRoot: "C:\\ws", blocks: [] }).run("瞎写"),
    );
    assert.equal(out.kind, "error");
  });

  test("🔴 被挡下的东西要能说成人话", () => {
    const hint = trustHint([{ what: "项目级钩子", count: 2 }], "C:\\ws");
    assert.ok(hint);
    assert.match(hint, /没有加载/);
    assert.match(hint, /\/trust/);
    // 什么都没挡就别唠叨。
    assert.equal(trustHint([], "C:\\ws"), undefined);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 88 项 · 插件（最小形态）", () => {
  /** 造一个项目级插件。 */
  function putPlugin(
    root: string,
    name: string,
    parts: { manifest?: unknown; skill?: boolean; hooks?: unknown; mcp?: unknown },
  ): string {
    const dir = join(root, ".tide", "plugins", name);
    mkdirSync(dir, { recursive: true });
    if (parts.manifest !== undefined) {
      writeFileSync(join(dir, "plugin.json"), JSON.stringify(parts.manifest), "utf8");
    }
    if (parts.skill === true) {
      const skillDir = join(dir, "skills", "插件技能");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "---\ndescription: 插件带的技能\n---\n正文", "utf8");
    }
    if (parts.hooks !== undefined) {
      mkdirSync(join(dir, "hooks"), { recursive: true });
      writeFileSync(join(dir, "hooks", "hooks.json"), JSON.stringify(parts.hooks), "utf8");
    }
    if (parts.mcp !== undefined) {
      writeFileSync(join(dir, ".mcp.json"), JSON.stringify(parts.mcp), "utf8");
    }
    return dir;
  }

  test("按约定目录发现，**清单文件可选**", () => {
    const root = tempDir();
    putPlugin(root, "无清单的", { skill: true });
    const out = discoverPlugins({ workspaceRoot: root, includeUser: false });
    assert.equal(out.plugins.length, 1);
    // 没清单就用目录名。
    assert.equal(out.plugins[0]?.name, "无清单的");
    assert.ok(out.plugins[0]?.skillsDir);
  });

  test("有清单就用清单里的 name 和 description", () => {
    const root = tempDir();
    putPlugin(root, "目录名", {
      manifest: { name: "清单里的名字", description: "说明" },
      skill: true,
    });
    const out = discoverPlugins({ workspaceRoot: root, includeUser: false });
    assert.equal(out.plugins[0]?.name, "清单里的名字");
    assert.equal(out.plugins[0]?.description, "说明");
  });

  test("清单坏了不让整个插件废掉（清单本来就是可选的）", () => {
    const root = tempDir();
    const dir = putPlugin(root, "清单坏的", { skill: true });
    writeFileSync(join(dir, "plugin.json"), "{ 坏 JSON", "utf8");
    const out = discoverPlugins({ workspaceRoot: root, includeUser: false });
    assert.equal(out.plugins.length, 1);
    assert.equal(out.plugins[0]?.name, "清单坏的", "清单读不了就该退回目录名");
  });

  test("三类组件都认得出来", () => {
    const root = tempDir();
    putPlugin(root, "全套", {
      skill: true,
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] },
      mcp: { mcpServers: { db: { command: "x" } } },
    });
    const plugin = discoverPlugins({ workspaceRoot: root, includeUser: false }).plugins[0];
    assert.ok(plugin?.skillsDir);
    assert.ok(plugin?.hooksFile);
    assert.ok(plugin?.mcpFile);
  });

  test("🔴 空插件要报出来（多半是目录结构写错了）", () => {
    const root = tempDir();
    mkdirSync(join(root, ".tide", "plugins", "空的"), { recursive: true });
    const out = discoverPlugins({ workspaceRoot: root, includeUser: false });
    assert.equal(out.plugins.length, 0);
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0] ?? "", /什么都没有/);
  });

  test("钩子配置两种写法都认（外层包 hooks 键，或直接就是事件表）", () => {
    const root = tempDir();
    const inner = { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] };
    putPlugin(root, "包了一层", { hooks: { hooks: inner } });
    putPlugin(root, "没包", { hooks: inner });
    const plugins = discoverPlugins({ workspaceRoot: root, includeUser: false }).plugins;
    for (const plugin of plugins) {
      assert.deepEqual(readPluginHooks(plugin), inner, `${plugin.name} 的钩子没读对`);
    }
  });

  test("🔴 Fail loud：钩子文件不是合法 JSON 要抛，不许返回 undefined 装成「没有钩子」", () => {
    const root = tempDir();
    putPlugin(root, "坏 JSON", { hooks: { PreToolUse: [] } });
    // 把刚写好的 hooks.json 改成坏的。
    const plugin = discoverPlugins({ workspaceRoot: root, includeUser: false }).plugins[0];
    assert.ok(plugin?.hooksFile);
    writeFileSync(plugin.hooksFile, "{ 这不是 JSON", "utf8");

    assert.throws(
      () => readPluginHooks(plugin),
      /不是合法 JSON/,
      "🔴 返回 undefined 的话，调用方那行 `if (raw === undefined) return;` 会把它当成「这个插件没有钩子」——" +
        "钩子配错的症状就成了「安静地不触发」，正是最难排查的一类",
    );
  });

  test("真的没有钩子文件时才返回 undefined（别把两种情况混成一种）", () => {
    const root = tempDir();
    putPlugin(root, "只有技能", { skill: true });
    const plugin = discoverPlugins({ workspaceRoot: root, includeUser: false }).plugins[0];
    assert.ok(plugin);
    assert.equal(plugin.hooksFile, undefined);
    assert.equal(readPluginHooks(plugin), undefined);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("🔴 第 59 项 · enable ≠ trust 的分界", () => {
  const userPlugin: Plugin = {
    name: "我自己的",
    dir: "C:\\data\\plugins\\我自己的",
    scope: PluginScope.User,
    hooksFile: "x",
  };
  const projectPlugin: Plugin = {
    name: "仓库带的",
    dir: "C:\\ws\\.tide\\plugins\\仓库带的",
    scope: PluginScope.Project,
    hooksFile: "x",
  };

  test("用户级插件自动信任（是你自己放进去的）", () => {
    assert.equal(pluginCodeAllowed(userPlugin, false), true);
  });

  test("🔴 项目级插件没信任 → 会跑代码的部分不加载", () => {
    // 防的是"clone 一个仓库，它藏个钩子，你一启动就在你机器上执行了"。
    assert.equal(pluginCodeAllowed(projectPlugin, false), false);
    assert.equal(pluginCodeAllowed(projectPlugin, true), true);
  });

  test("/plugins 把被挡住的部分标出来", () => {
    const withCode: Plugin = { ...projectPlugin, skillsDir: "s", mcpFile: "m" };
    const blocked = makePluginsCommand({
      plugins: [withCode],
      problems: [],
      workspaceTrusted: false,
    }).run("");
    const body = text(blocked);
    assert.match(body, /钩子（被挡）/);
    assert.match(body, /外部工具（被挡）/);
    // 技能是纯文本，不受这道门管——这正是 enable ≠ trust 的分界。
    assert.match(body, /技能不受影响/);

    const allowed = makePluginsCommand({
      plugins: [withCode],
      problems: [],
      workspaceTrusted: true,
    }).run("");
    assert.doesNotMatch(text(allowed), /被挡/);
  });

  test("/plugins 没装插件时讲清楚放哪、什么结构", () => {
    const out = makePluginsCommand({ plugins: [], problems: [], workspaceTrusted: false }).run("");
    assert.match(text(out), /一个插件都没装/);
    assert.match(text(out), /清单文件可选/);
    assert.match(text(out), /trust/);
  });
});

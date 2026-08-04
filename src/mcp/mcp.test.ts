/**
 * MCP 的测试 —— 覆盖第 58、101–104、185 项
 *
 * 🔴 四条最要紧的：
 *   ① **同名服务器整体替换，不合并字段**（第 101 项）
 *   ② **`${VAR}` 取不到值时原样留着并报出来**（第 102 项）——换成空字符串会把
 *      "配置写错了"伪装成"认证失败"
 *   ③ **Windows 上裸 `npx` 解析成 `.cmd` 真身**（第 102 项，本项目那条老坑的正解）
 *   ④ **延迟加载：没取说明书前给的是占位**（第 103 项）
 *
 * 末尾那一节连的是**真的 MCP 服务器**（用 SDK 的 server 端现搭一个），
 * 验的是 stdio 传输、握手、列工具、调工具这条完整链路——纯函数测不出这些。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  expandVars,
  loadMcpConfig,
  mcpToolName,
  McpScope,
  McpTransport,
  splitMcpToolName,
} from "./config.ts";
import { planLaunch, resolveExecutable } from "./launch.ts";
import { McpManager, ServerState } from "./manager.ts";
import { makeMcpLookupTool, makeMcpTool, McpRevealState } from "./tools.ts";
import { mcpPromptCommandName } from "./prompt-commands.ts";
import { makeMcpCommand } from "./mcp-command.ts";
import { PermissionMode } from "../core/port.ts";
import type { ToolContext } from "../core/tool-registry.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-mcp-"));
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

function writeConfig(dir: string, servers: Record<string, unknown>): void {
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
}

const ctx: ToolContext = {
  workspaceRoot: process.cwd(),
  permissionMode: PermissionMode.Default,
  signal: new AbortController().signal,
  turn: 1,
};

// ────────────────────────────────────────────────────────────────────
describe("第 102 项 · 环境变量展开", () => {
  test("`${VAR}` 取得到就替换", () => {
    const out = expandVars("Bearer ${TOKEN}", { TOKEN: "abc123" });
    assert.equal(out.text, "Bearer abc123");
    assert.deepEqual(out.missing, []);
  });

  test("`${VAR:-默认值}` 取不到就用默认值", () => {
    assert.equal(expandVars("${NOPE:-兜底}", {}).text, "兜底");
    // 空字符串也算没取到——一个空 token 和没有 token 一样没用。
    assert.equal(expandVars("${T:-兜底}", { T: "" }).text, "兜底");
  });

  test("🔴 取不到又没默认值 → **原样留着**并报出来，不换成空", () => {
    const out = expandVars("Bearer ${MISSING}", {});
    // 换成空的话，一个拼错的变量名会让服务器拿着空 token 去连，
    // 报出来的错是"认证失败"，而真正的原因是配置里写错了一个字。
    assert.equal(out.text, "Bearer ${MISSING}");
    assert.deepEqual(out.missing, ["MISSING"]);
  });
});

describe("第 101 项 · 三级作用域", () => {
  test("读项目级 .mcp.json", () => {
    const root = tempDir();
    writeConfig(root, { db: { command: "npx", args: ["-y", "server-db"] } });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.servers.length, 1);
    assert.equal(out.servers[0]?.name, "db");
    assert.equal(out.servers[0]?.scope, McpScope.Project);
    assert.deepEqual(out.servers[0]?.args, ["-y", "server-db"]);
  });

  test("🔴 同名服务器**整体替换**，不合并字段", () => {
    const root = tempDir();
    const sub = join(root, "sub");
    mkdirSync(sub, { recursive: true });
    // 项目级带 env，目录级不带。
    writeConfig(root, { db: { command: "老命令", env: { SECRET: "旧密钥" } } });
    writeConfig(sub, { db: { command: "新命令" } });

    const out = loadMcpConfig({ workspaceRoot: root, currentDir: sub, includeUser: false });
    assert.equal(out.servers.length, 1);
    const db = out.servers[0];
    assert.equal(db?.command, "新命令");
    // 合并字段的话这里会继承到"旧密钥"——那是灾难：
    // 你盯着目录级配置看半天，那里根本没写 env。
    assert.equal(db?.env, undefined, "同名服务器合并了字段");
    assert.equal(db?.scope, McpScope.Directory);
  });

  test("目录级和仓库根是同一个时不读两遍", () => {
    const root = tempDir();
    writeConfig(root, { db: { command: "x" } });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.servers.length, 1);
  });
});

describe("第 101 项 · 传输与校验", () => {
  test("有 url 没写 type → 按 http 算；有 command → 按 stdio 算", () => {
    const root = tempDir();
    writeConfig(root, {
      remote: { url: "https://example.com/mcp" },
      local: { command: "node", args: ["x.js"] },
      sse: { url: "https://example.com/sse", type: "sse" },
    });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    const byName = new Map(out.servers.map((s) => [s.name, s]));
    assert.equal(byName.get("remote")?.transport, McpTransport.Http);
    assert.equal(byName.get("local")?.transport, McpTransport.Stdio);
    assert.equal(byName.get("sse")?.transport, McpTransport.Sse);
  });

  test("🔴 缺必要字段要报出来（配错了表现是「这个服务器就是不出现」）", () => {
    const root = tempDir();
    writeConfig(root, { 坏的: { args: ["x"] }, 也坏: { type: "http" } });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.servers.length, 0);
    assert.equal(out.problems.length, 2);
  });

  test("🔴 服务器名不合法要拒绝（它要拼进工具名里）", () => {
    const root = tempDir();
    writeConfig(root, { "有 空格": { command: "x" } });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.servers.length, 0);
    assert.match(out.problems[0]?.message ?? "", /不合法/);
  });

  test("JSON 坏了报出来，不静默当没有配置", () => {
    const root = tempDir();
    writeFileSync(join(root, ".mcp.json"), "{ 这不是 JSON", "utf8");
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0]?.message ?? "", /JSON 读不了/);
  });

  test("逐工具超时按秒配、收成毫秒", () => {
    const root = tempDir();
    writeConfig(root, { db: { command: "x", toolTimeouts: { slow_op: 120 } } });
    const out = loadMcpConfig({ workspaceRoot: root, currentDir: root, includeUser: false });
    assert.equal(out.servers[0]?.toolTimeouts?.["slow_op"], 120_000);
  });

  test("工具名拼法与拆解（第 170 项 matcher 认的就是这个格式）", () => {
    assert.equal(mcpToolName("db", "query"), "db__query");
    assert.deepEqual(splitMcpToolName("db__query"), { server: "db", tool: "query" });
    assert.equal(splitMcpToolName("没有分隔符"), undefined);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 102 项 · Windows 上的裸 npx（本项目那条老坑的正解）", () => {
  test("🔴 裸命令在 Windows 上解析成 PATH 里的 .cmd 真身", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "npx.cmd"), "@echo off", "utf8");
    const resolved = resolveExecutable("npx", { PATH: dir }, "win32");
    assert.equal(resolved, join(dir, "npx.cmd"));
    // 为什么必须做：spawn("npx") 不带 shell 会直接 ENOENT，
    // 带 shell:true 又引入命令行注入面和引号地狱。解析成真身两头都躲开。
  });

  test("POSIX 上不做这件事（那儿 npx 本来就是个真文件）", () => {
    assert.equal(resolveExecutable("npx", { PATH: "/usr/bin" }, "linux"), undefined);
  });

  test("已经写了绝对路径或带后缀的不动它", () => {
    assert.equal(resolveExecutable("C:\\tools\\npx.cmd", { PATH: "" }, "win32"), undefined);
    assert.equal(resolveExecutable("npx.cmd", { PATH: "" }, "win32"), undefined);
  });

  test("PATH 里找不到就交给 spawn 去报它的错", () => {
    assert.equal(resolveExecutable("不存在的命令", { PATH: tempDir() }, "win32"), undefined);
  });

  test("planLaunch 留痕：解析发生了要能看出来", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "npx.cmd"), "@echo off", "utf8");
    const plan = planLaunch("npx", ["-y", "pkg"], { PATH: dir }, "win32");
    assert.equal(plan.command, join(dir, "npx.cmd"));
    assert.deepEqual(plan.args, ["-y", "pkg"]);
    assert.equal(plan.resolvedFrom, "npx", "解析过要留痕，排查启动失败时这一行很关键");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 103 项 · 延迟加载", () => {
  const tool = { name: "query", description: "查数据库。参数很多很长的说明……", inputSchema: {} };

  function fakeManager(): McpManager {
    return new McpManager({ sessionDir: tempDir(), notice: () => {} });
  }

  test("🔴 没取说明书之前，描述是占位而不是全文", () => {
    const reveal = new McpRevealState();
    const def = makeMcpTool("db", tool, { manager: fakeManager(), reveal }, false);
    assert.match(def.description, /参数说明还没加载/);
    assert.match(def.description, /mcp_lookup/);
  });

  test("🔴 取过说明书之后给全文", () => {
    const reveal = new McpRevealState();
    const def = makeMcpTool("db", tool, { manager: fakeManager(), reveal }, false);
    reveal.reveal("db__query");
    assert.equal(def.description, tool.description);
  });

  test("alwaysLoad 的服务器开场就给全文（第 103 项那个豁免）", () => {
    const def = makeMcpTool("db", tool, { manager: fakeManager(), reveal: new McpRevealState() }, true);
    assert.equal(def.description, tool.description);
  });

  test("参数 schema 不延迟——缺了它模型只能瞎猜", () => {
    const withSchema = { ...tool, inputSchema: { type: "object", properties: { q: {} } } };
    const def = makeMcpTool("db", withSchema, { manager: fakeManager(), reveal: new McpRevealState() }, false);
    assert.deepEqual(def.parameters, withSchema.inputSchema);
  });

  test("工具名就是 服务器名__工具名", () => {
    const def = makeMcpTool("db", tool, { manager: fakeManager(), reveal: new McpRevealState() }, false);
    assert.equal(def.name, "db__query");
  });

  test("一个 MCP 服务器都没连上时，检索工具如实说", async () => {
    const lookup = makeMcpLookupTool({ manager: fakeManager(), reveal: new McpRevealState() });
    const out = await lookup.execute({}, ctx);
    assert.match(out, /没有可用的 MCP 工具/);
  });
});

describe("提示词模板的命令名", () => {
  test("服务器名和工具名的拼法", () => {
    assert.equal(mcpPromptCommandName("db", "review"), "mcp__db__review");
  });
});

describe("/mcp 命令", () => {
  test("没接服务器时讲清楚配在哪、什么格式", () => {
    const manager = new McpManager({ sessionDir: tempDir(), notice: () => {} });
    const out = makeMcpCommand({ manager, problems: [], skipped: () => [] }).run("");
    const text = "text" in out ? out.text : "";
    assert.match(text, /一个 MCP 服务器都没接/);
    assert.match(text, /mcpServers/);
    // 三级作用域和"同名整体替换"要写清楚——这是最容易配错的地方。
    assert.match(text, /整体替换/);
  });

  test("🔴 配置问题要列出来", () => {
    const manager = new McpManager({ sessionDir: tempDir(), notice: () => {} });
    const out = makeMcpCommand({
      manager,
      problems: [{ file: "C:\\ws\\.mcp.json", message: "服务器名不合法" }],
      skipped: () => [],
    }).run("");
    assert.match("text" in out ? out.text : "", /服务器名不合法/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 58 + 185 项 · 连一个真的 MCP 服务器（stdio 全链路）", () => {
  /**
   * 用 SDK 的 server 端现搭一个最小服务器写成脚本，让管理器真去连它。
   * 纯函数测不出握手、列工具、调工具这条链路——而这正是引 SDK 要验的部分。
   */
  function writeServerScript(dir: string): string {
    const file = join(dir, "server.mjs");
    // 🔴 脚本落在临时目录里，那儿没有 node_modules，裸名 import 会解析失败
    //（第一版就栽在这上面）。用 `import.meta.resolve` 拿到绝对 URL 写进去。
    const sdk = (spec: string): string => import.meta.resolve(spec);
    writeFileSync(
      file,
      `
import { Server } from ${JSON.stringify(sdk("@modelcontextprotocol/sdk/server/index.js"))};
import { StdioServerTransport } from ${JSON.stringify(sdk("@modelcontextprotocol/sdk/server/stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdk("@modelcontextprotocol/sdk/types.js"))};

const server = new Server({ name: "测试服务器", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "echo", description: "原样回声", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "big", description: "吐一大坨", inputSchema: { type: "object", properties: {} } },
    { name: "env", description: "把自己拿到的环境变量名报回去", inputSchema: { type: "object", properties: {} } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "big") {
    return { content: [{ type: "text", text: "很".repeat(30000) }] };
  }
  if (req.params.name === "env") {
    return { content: [{ type: "text", text: JSON.stringify(Object.keys(process.env).sort()) }] };
  }
  return { content: [{ type: "text", text: "回声：" + (req.params.arguments?.text ?? "") }] };
});

await server.connect(new StdioServerTransport());
`,
      "utf8",
    );
    return file;
  }

  test("🔴 连上、列出工具、调用拿到结果", async () => {
    const dir = tempDir();
    const script = writeServerScript(dir);
    const manager = new McpManager({ sessionDir: dir, notice: () => {} });

    await manager.connectAll([
      {
        name: "测试",
        transport: McpTransport.Stdio,
        scope: McpScope.Project,
        source: "测试",
        command: process.execPath,
        args: [script],
      },
    ]);

    const server = manager.get("测试");
    assert.equal(server?.state, ServerState.Ready, `没连上：${server?.error ?? "未知"}`);
    assert.equal(server?.tools.length, 3, "echo / big / env 三个（env 是环境变量那条测试用的）");

    const result = await manager.callTool("测试", "echo", { text: "你好" });
    assert.match(result.text, /回声：你好/);

    await manager.closeAll();
  });

  /**
   * 🔴 **MCP 服务器是第三方进程，不许把整份 `process.env` 交给它**
   *（2026-07-31 安全审出来的）
   *
   * 原来这里写的是 `{ ...process.env, ...config.env }`——**恰好把 SDK 自带的
   * 过滤白名单覆盖掉了**（`getDefaultEnvironment()` 只放 PATH／APPDATA 那十来个）。
   * 于是环境里的 `GITHUB_TOKEN`／`AWS_SECRET_ACCESS_KEY`／公司内网变量
   * 全都随手交给了每一个接进来的服务器。
   *
   * 口径和第 59 项对钩子／技能的一样：「它藏个钩子，你一启动就在你机器上执行了」。
   *
   * **这条走全链路真服务器**——让它把自己拿到的变量名报回来。
   * 不走 `buildTransport` 内部：那是内部方法，测它证明不了生产路径上是这样
   *（第八节「②之二」那个坑）。
   */
  test("🔴 环境里的密钥不许流进 MCP 服务器；PATH 之类照常给", async () => {
    const dir = tempDir();
    const script = writeServerScript(dir);
    const manager = new McpManager({ sessionDir: dir, notice: () => {} });

    // 往本进程环境里塞一个"密钥"，看它会不会跟着漏过去。
    const SECRET = "TIDE_TEST_伪装密钥_勿外泄";
    process.env[SECRET] = "sk-不该出现在子进程里";
    try {
      await manager.connectAll([
        {
          name: "测试",
          transport: McpTransport.Stdio,
          scope: McpScope.Project,
          source: "测试",
          command: process.execPath,
          args: [script],
          env: { TIDE_显式给的: "这个该给" },
        },
      ]);
      assert.equal(manager.get("测试")?.state, ServerState.Ready);

      const seen = JSON.parse((await manager.callTool("测试", "env", {})).text) as string[];

      assert.ok(
        !seen.includes(SECRET),
        `🔴 环境里的密钥漏进了第三方进程（子进程看到了 ${SECRET}）`,
      );
      assert.ok(
        seen.includes("PATH") || seen.includes("Path"),
        "PATH 还是要给的，不然服务器什么都跑不起来",
      );
      assert.ok(
        seen.includes("TIDE_显式给的"),
        "🔴 配置里显式写的 env 必须照给——那是收紧之后唯一的正门",
      );
      await manager.closeAll();
    } finally {
      delete process.env[SECRET];
    }
  });

  test("🔴 第 102 项：结果超 20KB 截断，全文溢写到会话目录", async () => {
    const dir = tempDir();
    const script = writeServerScript(dir);
    const manager = new McpManager({ sessionDir: dir, notice: () => {} });

    await manager.connectAll([
      {
        name: "测试",
        transport: McpTransport.Stdio,
        scope: McpScope.Project,
        source: "测试",
        command: process.execPath,
        args: [script],
      },
    ]);
    assert.equal(manager.get("测试")?.state, ServerState.Ready);

    const result = await manager.callTool("测试", "big", {});
    // 截断这件事要写在结果里让模型看见，并告诉它全文在哪。
    assert.match(result.text, /被截断/);
    assert.ok(result.spilloverPath, "全文该溢写到会话目录");
    assert.match(result.spilloverPath, /mcp/);

    await manager.closeAll();
  });

  test("连不上的服务器：状态是 failed、错误能报出来、不抛", async () => {
    const dir = tempDir();
    const notices: string[] = [];
    const manager = new McpManager({ sessionDir: dir, notice: (t) => notices.push(t) });

    await manager.connectAll([
      {
        name: "坏的",
        transport: McpTransport.Stdio,
        scope: McpScope.Project,
        source: "测试",
        command: process.execPath,
        args: [join(dir, "根本不存在.mjs")],
      },
    ]);

    const server = manager.get("坏的");
    assert.equal(server?.state, ServerState.Failed);
    assert.ok(server?.error, "连不上要留下原因");
    // 一个 MCP 服务器坏了不该让整个 Tide 起不来，但必须说出来。
    assert.ok(notices.some((n) => n.includes("坏的")), "连不上要通知用户");

    await manager.closeAll();
  });

  /**
   * 🔴 **第 233 项：`/mcp` 报的必须是「真装上了哪些」，不是「服务器声称有哪些」。**
   *
   * 病：工具名过不了 Registry 那道 `^[a-zA-Z0-9_-]{1,64}$` 就**静默失败**
   *（只有一句 `log.warn`），而 `/mcp` 照旧把它列在"N 个工具"里。
   * 现实触发不罕见：非 ASCII 工具名，或 `服务器名__工具名` 拼起来超 64 字符
   *（MCP 的工具名常常很长）。
   *
   * 后果是排查要绕一大圈：`/mcp` 说有这个工具，模型说没有，两边都"没错"。
   *
   * ⚠️ 走**真服务器**，不用桩：这条要验的是"声称"和"真装上"之间的差，
   * 用桩的话两个数都是我自己编的，验不出什么。
   */
  test("🔴 装失败的工具要标出来，不许混在「N 个工具」里当成装上了", async () => {
    const dir = tempDir();
    const script = writeServerScript(dir);
    const manager = new McpManager({ sessionDir: dir, notice: () => {} });
    await manager.connectAll([
      {
        name: "测试",
        transport: McpTransport.Stdio,
        scope: McpScope.Project,
        source: "测试",
        command: process.execPath,
        args: [script],
      },
    ]);
    assert.equal(manager.get("测试")?.state, ServerState.Ready, "前提：得先连上");

    /**
     * 🔴 **`closeAll` 放 `finally`，不放在末尾。**
     * 第一版放末尾，结果断言一挂就跳过了它——子进程活着，
     * `node --test` **整个文件跑到超时**，而真正的失败信息被淹在超时里。
     * 收尾动作只要有一条断言在它前面，就必须放 `finally`。
     */
    try {
      // 假装 `big` 那个工具注册失败了（真实原因通常是名字超 64 字符）。
      const out = makeMcpCommand({
        manager,
        problems: [],
        skipped: () => [{ server: "测试", tool: "big", why: "名字超过 64 字符" }],
      }).run("");
      const text = "text" in out ? out.text : "";

      assert.match(text, /2 个工具可用/u, "🔴 报的还是服务器声称的 3 个——装失败的被算进去了");
      // ⚠️ 工具名是 `服务器__工具`，**没有 `mcp__` 前缀**——带前缀的是提示词命令
      //（`mcpPromptCommandName`）。第一版这里写错了，测试当场抓到。
      assert.match(text, /✗ 测试__big 没装上/u, "🔴 装失败的要单列一行");
      assert.match(text, /名字超过 64 字符/u, "🔴 要给原因，否则用户不知道怎么改");
      // 装上了的照常列。
      assert.match(text, /测试__echo/u);
    } finally {
      await manager.closeAll();
    }
  });

});

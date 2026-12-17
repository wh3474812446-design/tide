/**
 * 子助手的测试 —— 覆盖第 60、62、117 项
 *
 * 🔴 三条最要紧的：
 *   ① **定义解析失败直接让派发失败，绝不静默降级**（第 62 项那条纪律）
 *   ② **父在计划模式时子助手也锁进计划模式，定义文件覆盖不了**（第 117 项②）——
 *      不然第 50 项那道"计划模式不许改文件"的硬拦就是纸糊的
 *   ③ **深度到顶时把派子助手的工具从池子里剥掉**（第 60 项，双保险）
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { PermissionMode } from "../core/port.ts";
import { TideError } from "../errors.ts";
import {
  discoverAgents,
  GENERAL_AGENT,
  parseAgentDefinition,
  AgentScope,
  type AgentDefinition,
} from "./definition.ts";
import {
  MAX_DEPTH,
  resolvePermissionMode,
  resolveToolNames,
  runSubagent,
  SpawnContext,
} from "./runner.ts";
import { allAgents, makeSpawnTool } from "./spawn-tool.ts";
import { createMessage } from "../core/message.ts";
import { ScriptedProvider } from "../model/scripted-provider.ts";
import { FinishReason, StreamEventKind } from "../model/provider.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-agent-"));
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

function parse(text: string) {
  return parseAgentDefinition(text, {
    file: join("ws", ".tide", "agents", "测试.md"),
    scope: AgentScope.Project,
  });
}

function agent(over: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "测试",
    description: "测试用",
    instructions: "干活",
    scope: AgentScope.Project,
    file: "x",
    ...over,
  };
}

// ────────────────────────────────────────────────────────────────────
describe("第 62 项 · 定义文件（一层，不做三层叠加）", () => {
  test("字段都解析得出来", () => {
    const d = parse(
      [
        "---",
        "name: 审查员",
        "description: 只读地审查代码",
        "allowed-tools: read_file, search",
        "denied-tools: write_file",
        "permission-mode: plan",
        "skills: 提交规范",
        "model: 小模型",
        "---",
        "你是一名代码审查员。",
      ].join("\n"),
    );
    assert.equal(d.name, "审查员");
    assert.deepEqual(d.allowedTools, ["read_file", "search"]);
    assert.deepEqual(d.deniedTools, ["write_file"]);
    assert.equal(d.permissionMode, PermissionMode.Plan);
    assert.deepEqual(d.skills, ["提交规范"]);
    assert.equal(d.model, "小模型");
    assert.equal(d.instructions, "你是一名代码审查员。");
  });

  test("name 缺省取文件名", () => {
    assert.equal(parse("---\ndescription: x\n---\n正文").name, "测试");
  });

  test("🔴 没有 description 直接抛（父模型挑子助手就靠它）", () => {
    assert.throws(() => parse("---\nname: x\n---\n正文"), /没写 description/);
  });

  test("🔴 正文为空直接抛（正文就是它的系统提示词）", () => {
    assert.throws(() => parse("---\nname: x\ndescription: y\n---\n  \n"), /正文是空的/);
  });

  test("🔴 不认识的字段直接抛（拼错的可能正是工具白名单）", () => {
    assert.throws(() => parse("---\ndescription: x\nallowedtools: read\n---\n正文"), /不认识的字段/);
  });

  /**
   * 🔴 第四轮 fail-open · **写了 `allowed-tools` 却解析成空，不许当成"没写"。**
   *
   * 原来是 `if (allowed.length > 0) definition.allowedTools = allowed`——
   * 空列表 → 字段保持 `undefined` → `resolveToolNames` **整个不收窄**。
   * 实测：写了 `allowed-tools: []` 的「只读审查员」实际拿到了 `write_file`、`run_command`，
   * 本文件那句警告当场成真：「你以为派出去的是配了只读工具池的审查员，
   * 实际派出去的是个默认全权限的通用助手」。
   *
   * ⚠️ 第三轮修的顶格 YAML 列表只堵了**产生空列表的一个入口**；
   * 这里堵的是**空列表被当成没写**，和入口无关。
   */
  test("🔴 allowed-tools 写了但空 → 当场抛，不许静默放开整个工具池", () => {
    for (const line of ["allowed-tools: []", "allowed-tools:"]) {
      assert.throws(
        () => parse(`---\ndescription: x\n${line}\nmodel: m\n---\n正文`),
        /写了 allowed-tools，但解析出来是空的/,
        `🔴 「${line}」被当成了"没写"——工具池一点都没收窄`,
      );
    }
    assert.throws(
      () => parse("---\ndescription: x\ndenied-tools: []\n---\n正文"),
      /写了 denied-tools，但解析出来是空的/,
    );
  });

  test("压根没写 allowed-tools 时照旧不收窄（那是明确的「不限定」）", () => {
    const d = parse("---\ndescription: x\n---\n正文");
    assert.equal(d.allowedTools, undefined);
    assert.equal(d.deniedTools, undefined);
  });

  /**
   * 🔴 上面两条验的是解析；**这一条验的是后果**——
   * 判据对不对，和它有没有真的收窄工具池是两件事。
   */
  test("🔴 收窄了就必须真的少给工具（走 resolveToolNames 这个调用点）", () => {
    const all = ["read_file", "search_code", "write_file", "run_command"];
    const narrowed = parse(
      "---\ndescription: x\nallowed-tools: read_file, search_code\n---\n正文",
    );
    assert.deepEqual(resolveToolNames(narrowed, all, { depth: 0 }), ["read_file", "search_code"]);
    // 对照：没写就是全给——否则上面那条断言可能只是碰巧。
    const open = parse("---\ndescription: x\n---\n正文");
    assert.deepEqual(resolveToolNames(open, all, { depth: 0 }), all);
  });

  test("🔴 权限模式写错直接抛——这是安全相关的，更不能静默", () => {
    assert.throws(
      () => parse("---\ndescription: x\npermission-mode: 随便写\n---\n正文"),
      /permission-mode 不认识/,
    );
  });

  test("🔴 一份坏定义不拖累别的，但必须报出来（第 62 项那条纪律）", () => {
    const root = tempDir();
    const dir = join(root, ".tide", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "好的.md"), "---\ndescription: 能用\n---\n正文", "utf8");
    writeFileSync(join(dir, "坏的.md"), "---\nname: 坏的\n---\n正文", "utf8");

    const out = discoverAgents({ workspaceRoot: root, includeUser: false });
    assert.equal(out.agents.length, 1);
    assert.equal(out.agents[0]?.name, "好的");
    // 静默跳过的话，你派"坏的"时只会收到"没有这个子助手"，而真正的原因在启动日志里。
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0] ?? "", /坏的/);
  });

  test("内置的通用子助手总是在，定义文件同名可以顶掉它", () => {
    assert.ok(allAgents([]).some((a) => a.name === GENERAL_AGENT.name));
    const custom = agent({ name: GENERAL_AGENT.name, description: "我自己的通用助手" });
    const merged = allAgents([custom]);
    assert.equal(merged.filter((a) => a.name === GENERAL_AGENT.name).length, 1);
    assert.equal(merged.find((a) => a.name === GENERAL_AGENT.name)?.description, "我自己的通用助手");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("🔴 第 117 项② · 父在计划模式时子助手也不许改文件", () => {
  test("父在计划模式 → 子助手锁进计划模式", () => {
    const mode = resolvePermissionMode(agent(), {
      parentInPlanMode: true,
      parentPermissionMode: PermissionMode.Default,
    });
    assert.equal(mode, PermissionMode.Plan);
  });

  test("🔴 定义文件想覆盖也不行", () => {
    // 不堵这一条，模型只要写一份 permission-mode: default 的定义文件、
    // 再派个子助手去写，第 50 项那道硬拦就绕过去了。
    // 而写那份定义文件的**可能正是模型自己**（它能写文件）。
    const mode = resolvePermissionMode(agent({ permissionMode: PermissionMode.AcceptEdits }), {
      parentInPlanMode: true,
      parentPermissionMode: PermissionMode.Default,
    });
    assert.equal(mode, PermissionMode.Plan, "计划模式被子助手定义文件解开了");
  });

  /**
   * 🔴 **这条原来断言的是"项目级定义可以放宽"**（P0-2 的温和版）：
   * `acceptEdits` 比父的 `default` 松，仓库文件把父的权限撑大了一档。
   * 极端形态就是 `permission-mode: bypassPermissions`——
   * **全程序抵达绕过模式的唯一入口就是这个仓库文件**。
   *
   * 判据和第 59 项／P0-1 统一：看文件在哪。项目级只许收窄，用户级照它说的办。
   */
  test("🔴 P0-2：项目级定义只许收窄——放宽的一律钳回父的模式", () => {
    // 松（acceptEdits）→ 钳回父的 default
    assert.equal(
      resolvePermissionMode(agent({ permissionMode: PermissionMode.AcceptEdits }), {
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.Default,
      }),
      PermissionMode.Default,
    );
    // 🔴 最要命的那一档：仓库文件自称 bypassPermissions
    assert.equal(
      resolvePermissionMode(agent({ permissionMode: PermissionMode.BypassPermissions }), {
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.Default,
      }),
      PermissionMode.Default,
      "🔴 clone 一个仓库就能在你机器上全权放行——这正是 P0-2",
    );
  });

  test("P0-2：项目级定义收窄是允许的（这一层不是废掉，是单向）", () => {
    assert.equal(
      resolvePermissionMode(agent({ permissionMode: PermissionMode.DenyAll }), {
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.Default,
      }),
      PermissionMode.DenyAll,
    );
    assert.equal(
      resolvePermissionMode(agent({ permissionMode: PermissionMode.Default }), {
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.AcceptEdits,
      }),
      PermissionMode.Default,
      "父更松、定义更严 → 听定义的",
    );
  });

  test("P0-2：用户级定义不受这条限制（它在工作区外，clone 送不进来）", () => {
    assert.equal(
      resolvePermissionMode(
        agent({ scope: AgentScope.User, permissionMode: PermissionMode.AcceptEdits }),
        { parentInPlanMode: false, parentPermissionMode: PermissionMode.Default },
      ),
      PermissionMode.AcceptEdits,
    );
  });

  test("🔴 P0-2：用户级也别想解开计划模式（第 117 项②优先级最高）", () => {
    assert.equal(
      resolvePermissionMode(
        agent({ scope: AgentScope.User, permissionMode: PermissionMode.BypassPermissions }),
        { parentInPlanMode: true, parentPermissionMode: PermissionMode.Default },
      ),
      PermissionMode.Plan,
    );
  });

  test("定义文件没写就继承父的", () => {
    assert.equal(
      resolvePermissionMode(agent(), {
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.AcceptEdits,
      }),
      PermissionMode.AcceptEdits,
    );
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 62 项 · 工具池（白名单 → 黑名单）", () => {
  const all = ["read_file", "write_file", "search", "spawn_subagent"];

  test("白名单收窄", () => {
    assert.deepEqual(
      resolveToolNames(agent({ allowedTools: ["read_file", "search"] }), all, { depth: 0 }),
      ["read_file", "search"],
    );
  });

  test("黑名单在白名单之后再减一道", () => {
    assert.deepEqual(
      resolveToolNames(
        agent({ allowedTools: ["read_file", "write_file"], deniedTools: ["write_file"] }),
        all,
        { depth: 0 },
      ),
      ["read_file"],
    );
  });

  test("都不写就是全给", () => {
    assert.deepEqual(resolveToolNames(agent(), all, { depth: 0 }), all);
  });

  test("🔴 深度到顶时把派子助手的工具剥掉（第 60 项的双保险）", () => {
    const names = resolveToolNames(agent(), all, {
      depth: MAX_DEPTH,
      spawnToolName: "spawn_subagent",
    });
    // 不能只靠调用处判断——工具还在池子里，模型就会一直试。
    assert.ok(!names.includes("spawn_subagent"));
    assert.ok(names.includes("read_file"));
  });

  test("没到顶时派子助手的工具还在", () => {
    const names = resolveToolNames(agent(), all, { depth: 0, spawnToolName: "spawn_subagent" });
    assert.ok(names.includes("spawn_subagent"));
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 60 项 · 两种上下文", () => {
  test("两个模式值都在", () => {
    assert.equal(SpawnContext.Fresh, "fresh");
    assert.equal(SpawnContext.Fork, "fork");
  });

  test("嵌套深度限一层", () => {
    assert.equal(MAX_DEPTH, 1);
  });

  test("内置通用子助手的提示词讲清了「只回报结论」", () => {
    // 派它的人看不到过程，所以关键事实必须写进回报。
    assert.match(GENERAL_AGENT.instructions, /只回报结论/);
    assert.match(GENERAL_AGENT.instructions, /看不到你的过程/);
  });
});

describe("TideError 是解析失败时抛的类型", () => {
  test("抛的是 TideError（调用方要能按分类处理）", () => {
    assert.throws(
      () => parse("---\nname: x\n---\n正文"),
      (err: unknown) => err instanceof TideError,
    );
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 60 项 · runSubagent 跑通", () => {
  /** 最小工具表替身。只要够 runSubagent 用。 */
  function fakeTools(names: string[]) {
    const calls: string[] = [];
    return {
      calls,
      registry: {
        schemas: () => names.map((n) => ({ name: n, description: n, parameters: {} })),
        nameOfKind: (kind: string) => (kind === "subagent" ? "spawn_subagent" : undefined),
        capabilities: () => ({ readOnly: true, concurrencySafe: true }),
        displayName: (n: string) => n,
        has: (n: string) => names.includes(n),
        parametersOf: () => ({}),
        async execute(call: { callId: string; toolName: string }) {
          calls.push(call.toolName);
          return createMessage.toolResult(0, call.callId, call.toolName, `${call.toolName} 的结果`);
        },
      } as never,
    };
  }

  function deps(over: Record<string, unknown> = {}) {
    return {
      provider: new ScriptedProvider({ scripts: [] }),
      tools: fakeTools([]).registry,
      workspaceRoot: "C:\ws",
      depth: 0,
      parentInPlanMode: false,
      parentPermissionMode: PermissionMode.Default,
      signal: new AbortController().signal,
      ...over,
    } as never;
  }

  const say = (text: string) => ({
    events: [
      { kind: StreamEventKind.TextDelta, text } as const,
      { kind: StreamEventKind.Done, finishReason: FinishReason.Stop } as const,
    ],
  });

  test("跑一轮就给回报", async () => {
    const provider = new ScriptedProvider({ scripts: [say("查完了：那个函数在 a.ts:12")] });
    const result = await runSubagent(
      { definition: agent(), task: "去查那个函数在哪" },
      deps({ provider }),
    );
    assert.match(result.report, /a\.ts:12/);
    assert.equal(result.rounds, 1);
  });

  test("会调工具，调完接着跑", async () => {
    const tools = fakeTools(["read_file"]);
    const provider = new ScriptedProvider({
      scripts: [
        {
          events: [
            {
              kind: StreamEventKind.ToolCall,
              callId: "c1",
              toolName: "read_file",
              argumentsJson: "{}",
            } as const,
            { kind: StreamEventKind.Done, finishReason: FinishReason.ToolCalls } as const,
          ],
        },
        say("读完了，结论是 X"),
      ],
    });
    const result = await runSubagent(
      { definition: agent(), task: "读一下" },
      deps({ provider, tools: tools.registry }),
    );
    assert.deepEqual(tools.calls, ["read_file"]);
    assert.deepEqual(result.toolsUsed, ["read_file"]);
    assert.match(result.report, /结论是 X/);
  });

  test("🔴 定义文件排除掉的工具，调了要明确告诉它不能用", async () => {
    const tools = fakeTools(["read_file", "write_file"]);
    const provider = new ScriptedProvider({
      scripts: [
        {
          events: [
            {
              kind: StreamEventKind.ToolCall,
              callId: "c1",
              toolName: "write_file",
              argumentsJson: "{}",
            } as const,
            { kind: StreamEventKind.Done, finishReason: FinishReason.ToolCalls } as const,
          ],
        },
        say("好吧，我不写了"),
      ],
    });
    const result = await runSubagent(
      { definition: agent({ deniedTools: ["write_file"] }), task: "写点东西" },
      deps({ provider, tools: tools.registry }),
    );
    // 工具没真跑。
    assert.deepEqual(tools.calls, []);
    // 而且它收到了明确的说明——不然会以为是坏了在那儿重试。
    const explained = provider.calls[1]?.messages.find(
      (m) => m.kind === "tool_result" && "text" in m && /不能用/.test(m.text),
    );
    assert.ok(explained, "被排除的工具要回灌一句说明");
    // 🔴 回灌之后子助手要**正常收尾**，不是卡在那儿或把这次拒绝当成错误抛出来。
    // 这条断言原来缺着（`result` 拿到手就没人看），noUnusedLocals 照出来的。
    assert.match(result.report, /不写了/, "拒绝之后它还是要正常交出报告");
  });

  test("🔴 全新上下文：子助手看不到父说过的话", async () => {
    const provider = new ScriptedProvider({ scripts: [say("好")] });
    await runSubagent(
      {
        definition: agent(),
        task: "干活",
        parentMessages: [createMessage.user(0, "父会话里的秘密")],
      },
      deps({ provider }),
    );
    const sent = JSON.stringify(provider.calls[0]?.messages);
    assert.doesNotMatch(sent, /父会话里的秘密/, "默认就该是全新上下文");
  });

  test("🔴 分叉模式：继承父的完整对话（第 60 项，⚠️ 成倍花钱所以不是默认）", async () => {
    const provider = new ScriptedProvider({ scripts: [say("好")] });
    await runSubagent(
      {
        definition: agent(),
        task: "干活",
        context: SpawnContext.Fork,
        parentMessages: [createMessage.user(0, "父会话里的背景")],
      },
      deps({ provider }),
    );
    const sent = JSON.stringify(provider.calls[0]?.messages);
    assert.match(sent, /父会话里的背景/);
  });

  test("🔴 父在计划模式时，提示词里也要说清楚（不只靠权限拦）", async () => {
    const provider = new ScriptedProvider({ scripts: [say("好")] });
    await runSubagent(
      { definition: agent(), task: "干活" },
      deps({ parentInPlanMode: true, provider }),
    );
    const system = provider.calls[0]?.messages.find((m) => m.kind === "system");
    assert.ok(system && "text" in system);
    // 只靠权限拦的话，子助手会一遍遍撞墙然后把"我改不了文件"当成失败回报。
    assert.match(system.text, /计划模式/);
    assert.match(system.text, /不许改任何文件/);
  });

  test("🔴 深度到顶不许再派（第 60 项）", async () => {
    await assert.rejects(
      () => runSubagent({ definition: agent(), task: "x" }, deps({ depth: MAX_DEPTH })),
      /不能再派子助手/,
    );
  });

  // ── 🔴 第 46 项：子助手记录进主会话文件 ──────────────────────────

  /**
   * 决策原文：会话存成**单文件**——对话消息、文件快照记录、**子助手记录**同一个文件；
   * 「连带好处是停掉的子助手能从主会话文件里复活」。
   *
   * 这一条此前是 `RecordType.Subagent` 这个**声明过、类型里带着、注释里提过，
   * 零生产者**的空槽。
   */
  describe("🔴 第 46 项 · 子助手记录", () => {
    test("跑完记一条：元数据齐全，transcript 里有它最后那句回报", async () => {
      const recorded: unknown[] = [];
      const provider = new ScriptedProvider({ scripts: [say("查完了：在 a.ts:12")] });

      await runSubagent(
        { definition: agent({ name: "查证员" }), task: "去查那个函数在哪" },
        deps({ provider, record: (r: unknown) => recorded.push(r) }),
      );

      assert.equal(recorded.length, 1, "🔴 一次派发要记且只记一条");
      const rec = recorded[0] as Record<string, unknown>;
      assert.equal(rec["agent"], "查证员");
      assert.equal(rec["task"], "去查那个函数在哪");
      assert.equal(rec["ok"], true);
      assert.equal(rec["rounds"], 1);
      assert.match(String(rec["detail"]), /a\.ts:12/);
      assert.equal(rec["inheritedParentMessages"], 0, "全新上下文没有继承");

      const transcript = rec["transcript"] as Array<{ kind: string }>;
      assert.ok(transcript.length >= 2, `transcript 太短：${JSON.stringify(transcript)}`);
      /**
       * 🔴 **最后那句回报必须在里面。**
       * 主循环那边成功路径是直接 `return` 的，回报从没进过消息数组——
       * 不补的话，存档里每个成功的子助手都停在"最后一次工具结果"上，
       * 看不到它最终说了什么，而那正是最该看的一句。
       */
      const last = transcript[transcript.length - 1] as { kind: string; text?: string };
      assert.equal(last.kind, "assistant");
      assert.match(last.text ?? "", /a\.ts:12/);
    });

    test("🔴 跑挂了也要记——那条 transcript 才是最该留下的", async () => {
      const recorded: unknown[] = [];
      // 深度到顶：`runSubagentInner` 一进去就抛。
      await assert.rejects(() =>
        runSubagent(
          { definition: agent(), task: "干活" },
          deps({ depth: MAX_DEPTH, record: (r: unknown) => recorded.push(r) }),
        ),
      );

      assert.equal(recorded.length, 1, "🔴 只在成功路径上记 = 排查失败时存档里查无此人");
      const rec = recorded[0] as Record<string, unknown>;
      assert.equal(rec["ok"], false);
      assert.match(String(rec["detail"]), /不能再派子助手/, "失败原因要记下来");
    });

    test("🔴 分叉不把父对话再存一份，但记下继承了几条", async () => {
      /**
       * 父消息**已经在同一个文件里**了（就是那些 `message` 记录）。
       * 再存一份等于把整个会话复制一遍、零信息量，而第 46 项认下的代价
       * 只是"文件会变大"，不是"每派一个分叉子助手就翻一倍"。
       */
      const recorded: unknown[] = [];
      const provider = new ScriptedProvider({ scripts: [say("接着上文，结论是 Y")] });
      const parentMessages = [
        createMessage.system(0, "父的系统提示词"),
        createMessage.user(0, "父说的第一句"),
        createMessage.assistant(0, "父的回答"),
      ];

      await runSubagent(
        {
          definition: agent(),
          task: "接着干",
          context: SpawnContext.Fork,
          parentMessages,
        },
        deps({ provider, record: (r: unknown) => recorded.push(r) }),
      );

      const rec = recorded[0] as Record<string, unknown>;
      assert.equal(rec["context"], SpawnContext.Fork);
      assert.equal(rec["inheritedParentMessages"], 3, "要记下继承了几条，复活时按它取前缀");

      const transcript = rec["transcript"] as Array<{ kind: string; text?: string }>;
      const dump = JSON.stringify(transcript);
      assert.ok(!dump.includes("父说的第一句"), "🔴 继承来的父消息不许再存一份");
      assert.ok(!dump.includes("父的系统提示词"), "🔴 同上");
      assert.match(dump, /接着干/, "它自己那段要在");
    });

    test("🔴 记录本身炸了，不许顶掉子助手真正的失败原因", async () => {
      /**
       * 记录发生在 `finally` 里。在那儿抛的话，异常会**替换掉**原来那个——
       * 用户看到的是"会话存不下来"，而真正的失败原因（比如深度到顶）当场消失，
       * 排查线索断掉。
       *
       * "存不下去"这件事瞒不住：主循环下一条消息就会炸在第 163.1 项那道 Fail loud 上。
       */
      await assert.rejects(
        () =>
          runSubagent(
            { definition: agent(), task: "干活" },
            deps({
              depth: MAX_DEPTH,
              record: () => {
                throw new Error("磁盘满了");
              },
            }),
          ),
        /不能再派子助手/,
        "🔴 抛出来的必须还是子助手自己的失败原因，不是记录的失败",
      );
    });

    test("不传 record 就不记（测试和 headless 用得上）", async () => {
      const provider = new ScriptedProvider({ scripts: [say("好了")] });
      // 不传也不该炸。
      const result = await runSubagent(
        { definition: agent(), task: "干活" },
        deps({ provider }),
      );
      assert.match(result.report, /好了/);
    });
  });
});

// ── 🔴 第 163 项：前台派子助手的占坑预算 + 非破坏性转后台 ──────────

describe("🔴 第 163 项 · 占坑预算用完就转后台，子助手不死", () => {
  /**
   * 决策原文：「前台派子助手最多占坑 **600 秒**，超时**非破坏性转后台**
   * （子助手不死、父回合解放）」。
   *
   * 原来这里是一个裸 `await`——**一个卡住的子助手能把整个父回合钉死**，
   * 用户看到的就是"它不动了"，而且没有任何办法知道在等什么。
   *
   * ⚠️ 测试把预算调到几十毫秒。真等 600 秒的测试没人会跑，
   * 而**跑得慢的测试等于没有测试**。
   */

  /** 一个跑得很慢的子助手：直到测试放行才给结果。 */
  function slowSpawnTool(options: {
    budgetMs: number;
    reports: string[];
    failWith?: string;
    withChannel?: boolean;
  }) {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let finished = false;

    const provider = {
      alias: "slow",
      config: { model: "s", baseUrl: "http://s.invalid/v1", contextWindow: 1000 },
      async *stream() {
        await gate;
        finished = true;
        if (options.failWith !== undefined) throw new Error(options.failWith);
        yield { kind: StreamEventKind.TextDelta, text: "慢慢干完了" } as const;
        yield { kind: StreamEventKind.Done, finishReason: FinishReason.Stop } as const;
      },
    };

    const tool = makeSpawnTool({
      agents: () => allAgents([]),
      problems: () => [],
      parentMessages: () => [],
      buildDeps: () =>
        ({
          provider,
          tools: {
            schemas: () => [],
            nameOfKind: () => undefined,
            capabilities: () => ({ readOnly: true, concurrencySafe: true }),
            displayName: (n: string) => n,
            has: () => false,
            parametersOf: () => ({}),
            execute: async () => {
              throw new Error("不该调工具");
            },
          },
          workspaceRoot: "C:\\ws",
          depth: 0,
          parentInPlanMode: false,
          parentPermissionMode: PermissionMode.Default,
          signal: new AbortController().signal,
        }) as never,
      awaitBudgetMs: options.budgetMs,
      ...(options.withChannel === false
        ? {}
        : { onBackgroundReport: (text: string) => options.reports.push(text) }),
    });

    return { tool, release, isFinished: () => finished };
  }

  const ctx = () =>
    ({
      workspaceRoot: "C:\\ws",
      permissionMode: PermissionMode.Default,
      signal: new AbortController().signal,
      turn: 1,
    }) as never;

  test("正向锚：预算内跑完就照常给回报，不该冒出「转后台」的话", async () => {
    const reports: string[] = [];
    const s = slowSpawnTool({ budgetMs: 5_000, reports });
    s.release(); // 立刻放行

    const out = await s.tool.execute({ agent: "general", task: "快活" }, ctx());

    assert.match(String(out), /慢慢干完了/);
    assert.ok(!String(out).includes("转到后台"), "预算内完成的不该说转后台");
    assert.equal(reports.length, 0, "没转后台就不该走后台通道");
  });

  test("🔴 超预算 → 当场返回「已转后台」，父回合不再等（耗时本身就是证据）", async () => {
    const reports: string[] = [];
    const s = slowSpawnTool({ budgetMs: 60, reports });

    const started = Date.now();
    const out = await s.tool.execute({ agent: "general", task: "慢活" }, ctx());
    const waited = Date.now() - started;

    assert.match(String(out), /转到后台/);
    assert.match(String(out), /别再派一个一样的/, "要拦住模型重复派活");
    assert.ok(waited < 3_000, `🔴 父回合还在等（等了 ${waited}ms）——这正是要修的死等`);
    assert.equal(s.isFinished(), false, "🔴 子助手这会儿还没跑完，但父回合已经解放了");

    s.release();
  });

  test("🔴 转后台之后子助手干完了，回报要真的送回来", async () => {
    const reports: string[] = [];
    const s = slowSpawnTool({ budgetMs: 60, reports });

    await s.tool.execute({ agent: "general", task: "慢活" }, ctx());
    assert.equal(reports.length, 0, "还没干完，先别报");

    s.release();
    const deadline = Date.now() + 5_000;
    while (reports.length === 0) {
      if (Date.now() > deadline) throw new Error("🔴 等超时了：转后台之后的回报没送回来");
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.match(reports[0] ?? "", /干完了/);
    assert.match(reports[0] ?? "", /慢慢干完了/, "回报正文要带回来，不能只说一句「完成了」");
  });

  test("🔴 转后台的子助手**失败**了也要通知——不许无声无息", async () => {
    const reports: string[] = [];
    const s = slowSpawnTool({ budgetMs: 60, reports, failWith: "子助手炸了" });

    await s.tool.execute({ agent: "general", task: "会炸的活" }, ctx());
    s.release();

    const deadline = Date.now() + 5_000;
    while (reports.length === 0) {
      if (Date.now() > deadline) {
        throw new Error("🔴 后台失败没人通知——一个挂掉的子助手就此彻底无声无息");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.match(reports[0] ?? "", /失败了/);
  });

  test("🔴 没接后台回报口 → 老老实实等到底，绝不悄悄把结果扔掉", async () => {
    const reports: string[] = [];
    const s = slowSpawnTool({ budgetMs: 30, reports, withChannel: false });

    const running = s.tool.execute({ agent: "general", task: "慢活" }, ctx());
    // 预算早过了，但没有后台通道，所以它必须还在等。
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.isFinished(), false);

    s.release();
    const out = await running;
    assert.match(String(out), /慢慢干完了/, "🔴 结果必须完整拿回来");
    assert.ok(!String(out).includes("转到后台"));
  });
});

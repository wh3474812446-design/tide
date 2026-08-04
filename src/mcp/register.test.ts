/**
 * MCP 工具注册的测试 —— 第 58 项 + 第 103 项 + 第 51 项
 *
 * 🔴 **T-9：`mcp/register.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * 它管三件容易悄悄坏掉的事：
 *   ① 一个服务器都没连上时**什么都不注册**（连那三个辅助工具也不注册）——
 *      多三个永远返回"没有"的工具是白占前缀字节（第 16 项）
 *   ② 一个工具注册失败（比如撞名）**不该连累其余的**
 *   ③ 注册完**必须重新渲染一次描述**（第 51 项）
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { describeSkip, registerMcpTools, type McpRegisterResult } from "./register.ts";
import { McpRevealState } from "./tools.ts";
import { Registry } from "../tools/define.ts";
import { PermissionMode } from "../core/port.ts";
import { ToolKind } from "../core/tool-registry.ts";
import type { PromptContextTree } from "../prompt/engine.ts";

const ctx: PromptContextTree = { tools: { has: { web_fetch: true } } };

/** 假的 MCP 管家：这个函数只用到 `readyTools()`。 */
function fakeManager(
  tools: ReadonlyArray<{ server: string; name: string }>,
): never {
  return {
    readyTools: () =>
      tools.map((t) => ({
        server: { config: { name: t.server, alwaysLoad: true } },
        tool: {
          name: t.name,
          description: `${t.name} 的说明`,
          inputSchema: { type: "object", properties: {} },
        },
      })),
  } as never;
}

function registerFull(
  registry: Registry,
  tools: ReadonlyArray<{ server: string; name: string }>,
): McpRegisterResult {
  return registerMcpTools({
    registry,
    manager: fakeManager(tools),
    reveal: new McpRevealState(),
    promptContext: ctx,
  });
}

/** 只要成功数的那些用例走这个。 */
function register(
  registry: Registry,
  tools: ReadonlyArray<{ server: string; name: string }>,
): number {
  return registerFull(registry, tools).added;
}

/** 造一个普通工具，用来验渲染。 */
function plainTool(name: string, description: string): never {
  return {
    // 用多实例种类，免得撞上"一个种类只能有一个工具"那道闸。
    kind: ToolKind.McpTool,
    name,
    displayName: name,
    description,
    parameters: {},
    execute: async () => "",
  } as never;
}

function describeOf(registry: Registry, name: string): string | undefined {
  return registry.schemas(PermissionMode.Default).find((s) => s.name === name)?.description;
}

describe("🔴 第 58 项 · 一个 MCP 服务器都没连上时，什么都不注册", () => {
  test("返回 0，且**连那三个辅助工具也不注册**（白占前缀字节）", () => {
    const registry = new Registry();
    const count = register(registry, []);

    assert.equal(count, 0);
    assert.deepEqual(
      registry.names(),
      [],
      "🔴 没有 MCP 服务器时，检索/列资源/读资源这三个也不该出现——它们只会永远返回「没有」",
    );
  });
});

describe("第 58 项 + 第 103 项 · 有工具时注册它们，外加三个辅助工具", () => {
  test("两个服务器工具 → 返回 2，注册表里共 5 个（2 + 检索/列资源/读资源）", () => {
    const registry = new Registry();
    const count = register(registry, [
      { server: "weather", name: "forecast" },
      { server: "mailer", name: "send" },
    ]);

    assert.equal(count, 2, "返回值只数服务器带来的工具，不含辅助工具");
    assert.equal(registry.names().length, 5, "2 个服务器工具 + 3 个辅助工具");
  });

  test("工具名带上服务器名前缀，两个服务器的同名工具不会撞在一起", () => {
    const registry = new Registry();
    const count = register(registry, [
      { server: "alpha", name: "same" },
      { server: "beta", name: "same" },
    ]);

    assert.equal(count, 2, "🔴 两个服务器各有一个 same，都该注册进来");
    const names = registry.names();
    assert.equal(new Set(names).size, names.length, "注册进来的名字不许重复");
    assert.ok(names.includes("alpha__same") && names.includes("beta__same"));
  });
});

describe("🔴 一个工具注册失败，不许连累其余的", () => {
  test("撞名的那个被跳过，同一批里后面的照常注册", () => {
    const registry = new Registry();
    assert.equal(register(registry, [{ server: "srv", name: "taken" }]), 1);

    // 再来一批：第一个撞名必失败，第二个是新的、该进来。
    const second = register(registry, [
      { server: "srv", name: "taken" },
      { server: "srv", name: "fresh" },
    ]);

    assert.equal(second, 1, "🔴 撞名的那个不计数，新的那个要计数");
    assert.ok(registry.has("srv__fresh"), "🔴 前面一个失败不该让后面的也进不来");
  });

  test("🔴 Fail loud：跳过的那个必须出现在返回值里，不许只进日志", () => {
    const registry = new Registry();
    registerFull(registry, [{ server: "srv", name: "taken" }]);

    const second = registerFull(registry, [
      { server: "srv", name: "taken" },
      { server: "srv", name: "fresh" },
    ]);

    assert.equal(second.added, 1);
    assert.equal(second.skipped.length, 1, "🔴 跳了一个就要报一个——只报成功数等于把缺口藏起来");
    assert.match(
      describeSkip(second.skipped[0] ?? { why: "" }),
      /srv.*taken/,
      "跳过的条目要说清是哪个服务器的哪个工具，不然没法排查",
    );
  });

  test("一个都没跳时 skipped 是空的（别反过来永远报警）", () => {
    const registry = new Registry();
    const result = registerFull(registry, [{ server: "srv", name: "alone" }]);
    assert.equal(result.added, 1);
    assert.deepEqual(result.skipped, []);
  });
});

describe("🔴 第 51 项 · 注册完必须重新渲染一次描述", () => {
  test("注册表里既有的模板变量在这一步被渲染掉", () => {
    const registry = new Registry();
    // 代表"启动时已注册、但还没渲染"的那批。
    registry.register(plainTool("existing", "能不能抓网页：${{ tools.has.web_fetch }}"));

    register(registry, [{ server: "weather", name: "forecast" }]);

    assert.equal(
      describeOf(registry, "existing"),
      "能不能抓网页：true",
      "🔴 没渲染的话 `${{ }}` 会原样发给模型（阶段 13 犯过一次）",
    );
  });

  test("🔴 没有 MCP 工具时整个函数提前返回，不会顺手替别人渲染", () => {
    const registry = new Registry();
    registry.register(plainTool("existing", "变量：${{ tools.has.web_fetch }}"));

    register(registry, []);

    // 把「提前返回」的副作用如实钉住：没有 MCP 时本函数**什么都不做**，
    // 渲染由启动时那条正常路径负责，不该指望它来补。
    assert.match(
      describeOf(registry, "existing") ?? "",
      /\$\{\{/,
      "没有 MCP 工具时本函数不做任何事，包括不渲染",
    );
  });
});

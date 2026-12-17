/**
 * 权限闸的测试 —— 第 188 项
 *
 * 这一批测的是 2026-07-28 补上的那道闸和它暴露的两个真问题：
 *   ① 子助手以前**完全不过权限层**——第 117 项②那道「锁进计划模式」是空转的
 *   ② 权限弹窗以前**不串行**——两个并发请求会互相覆盖，先到的那个永远等不到答案
 *
 * ⚠️ 按《施工顺序.md》坑 6 那条：验"挂死"这类性质**不能只用微任务等待**。
 * 下面用的是"等到条件真成立或超时失败"，耗时本身就是它真跑过的证据。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-gate-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { checkToolPermission } = await import("./gate.ts");
const { PermissionEngine, parseRulesFromSettings } = await import("./engine.ts");
const { PermissionMode } = await import("../core/port.ts");

import type { PermissionDecision, PermissionRequest } from "../core/port.ts";
import type { ToolCapabilities } from "../core/tool-registry.ts";

const work = mkdtempSync(join(tmpdir(), "tide-gate-work-"));

after(() => {
  for (const dir of [dataRoot, work]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

const READ_ONLY: ToolCapabilities = { readOnly: true, concurrencySafe: true };
const WRITES: ToolCapabilities = { readOnly: false, concurrencySafe: false };

function gate(options: {
  rules?: string[];
  answer?: PermissionDecision;
  onAsk?: (request: PermissionRequest) => void;
  caps?: ToolCapabilities;
}) {
  const asked: PermissionRequest[] = [];
  const engine = new PermissionEngine({
    workspaceRoot: work,
    rules: parseRulesFromSettings(
      { allow: [], deny: options.rules ?? [], ask: [] } as never,
      "测试",
    ),
    planFile: join(work, "PLAN.md"),
  });
  return {
    engine,
    asked,
    deps: {
      engine,
      capabilities: () => options.caps ?? WRITES,
      displayName: (name: string) => `「${name}」`,
      requestPermission: async (request: PermissionRequest) => {
        asked.push(request);
        options.onAsk?.(request);
        return options.answer ?? "deny";
      },
    },
  };
}

const call = (toolName: string, args: Record<string, unknown> = {}) => ({
  toolName,
  argumentsJson: JSON.stringify(args),
});

// ── 判定逻辑只有一份（第 188 项）──────────────────────────────────────

describe("第 188 项 · 权限闸的共用判定", () => {
  test("只读工具放行，不弹窗", async () => {
    const g = gate({ caps: READ_ONLY });
    const denial = await checkToolPermission(
      g.deps,
      call("read_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
    );
    assert.equal(denial, undefined, "只读的该直接过");
    assert.equal(g.asked.length, 0, "不该为只读操作弹窗");
  });

  test("拒了就回一段带 [permission_denied] 的话，并叮嘱别原样重试", async () => {
    const g = gate({ answer: "deny" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
    );
    assert.ok(denial);
    assert.match(denial, /permission_denied/);
    assert.match(denial, /别再用同样的参数重试/, "不叮嘱的话模型会原地打转（第 164 项）");
  });

  test("答应了就放行", async () => {
    const g = gate({ answer: "allow_once" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
    );
    assert.equal(denial, undefined);
    assert.equal(g.asked.length, 1, "该弹一次窗");
  });

  test("权限请求带上写入内容/差异的 detail——弹窗能看见实际后果，而不是只有摘要", async () => {
    const g = gate({ answer: "allow_once" });
    const content = "x".repeat(5000);
    await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "a.txt"), content }),
      PermissionMode.Default,
    );
    const write = g.asked[0];
    assert.equal(write?.detail?.["kind"], "write_file");
    assert.equal(write?.detail?.["path"], join(work, "a.txt"));
    assert.equal(write?.detail?.["contentLength"], 5000);
    assert.equal(write?.detail?.["contentTruncated"], true);
    assert.equal((write?.detail?.["content"] as string).length, 4000);

    await checkToolPermission(
      g.deps,
      call("edit_file", {
        path: join(work, "a.txt"),
        old_text: "old",
        new_text: "new",
        replace_all: true,
      }),
      PermissionMode.Default,
    );
    const edit = g.asked[1];
    assert.equal(edit?.detail?.["kind"], "edit_file");
    assert.equal(edit?.detail?.["oldText"], "old");
    assert.equal(edit?.detail?.["newText"], "new");
    assert.equal(edit?.detail?.["replaceAll"], true);
  });

  test("🔴 子助手的请求要在弹窗上标明是谁在要", async () => {
    const g = gate({ answer: "allow_once" });
    await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
      "代码审查员",
    );
    const request = g.asked[0];
    assert.ok(request);
    assert.match(request.summary, /子助手 代码审查员/, "不标明的话用户批的是一张空白支票");
    assert.equal(request.detail?.["subagent"], "代码审查员");
  });

  test("主会话的请求不带子助手前缀", async () => {
    const g = gate({ answer: "allow_once" });
    await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
    );
    assert.doesNotMatch(g.asked[0]?.summary ?? "", /子助手/);
  });

  test("🔴 计划模式下写工作区文件会被拦（第 117 项那道闸真生效了）", async () => {
    const g = gate({ answer: "allow_once" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "src", "a.ts") }),
      PermissionMode.Plan,
    );
    // 这就是第 188 项之前空转的那一条：模式给对了，但没人执行它。
    assert.ok(denial, "计划模式下不该能写代码文件");
    assert.equal(g.asked.length, 0, "该直接拒，不是弹窗问");
  });
});

// ── 子助手真的过闸了吗（第 188 项的核心）──────────────────────────────

describe("🔴 第 188 项 · 子助手确实过了权限闸", () => {
  test("runner 在执行工具前会调权限闸；被拒时把原因回给子助手而不是硬跑", async () => {
    const { runSubagent } = await import("../subagent/runner.ts");
    const { ScriptedProvider } = await import("../model/scripted-provider.ts");
    const { Registry } = await import("../tools/define.ts");
    const { ToolKind } = await import("../core/tool-registry.ts");

    let executed = 0;
    const registry = new Registry();
    registry.register({
      kind: ToolKind.Write,
      name: "write_file",
      displayName: "写文件",
      description: "测试用",
      parameters: { type: "object", properties: {} },
      capabilities: { readOnly: false, concurrencySafe: false },
      execute: async () => {
        executed += 1;
        return "写好了";
      },
    });

    const engine = new PermissionEngine({
      workspaceRoot: work,
      // 一条 deny 规则：写文件一律拒。
      // ⚠️ 规则里用的是**发给模型的英文工具名**（第 131 项那道解耦：界面显示中文、
      // 规则和协议用 ASCII）。写中文名会被 `parseRule` 当场拒掉。
      rules: parseRulesFromSettings({ deny: ["write_file"], allow: [], ask: [] } as never, "测试"),
      planFile: join(work, "PLAN.md"),
    });

    const { StreamEventKind, FinishReason } = await import("../model/provider.ts");

    // 子助手第一轮想写文件，第二轮交回报。
    const provider = new ScriptedProvider({
      scripts: [
        {
          events: [
            {
              kind: StreamEventKind.ToolCall,
              callId: "c1",
              toolName: "write_file",
              argumentsJson: JSON.stringify({ path: join(work, "a.txt"), content: "x" }),
            } as const,
            { kind: StreamEventKind.Done, finishReason: FinishReason.ToolCalls } as const,
          ],
        },
        {
          events: [
            { kind: StreamEventKind.TextDelta, text: "被拦了，我改用别的办法。" } as const,
            { kind: StreamEventKind.Done, finishReason: FinishReason.Stop } as const,
          ],
        },
      ],
    });

    const result = await runSubagent(
      {
        definition: {
          name: "测试助手",
          description: "测试",
          instructions: "干活",
          scope: "user" as never,
          file: "(测试)",
        },
        task: "写个文件",
      },
      {
        provider,
        tools: registry,
        workspaceRoot: work,
        depth: 0,
        parentInPlanMode: false,
        parentPermissionMode: PermissionMode.Default,
        signal: new AbortController().signal,
        permissions: engine,
        requestPermission: async () => "deny",
      },
    );

    assert.equal(executed, 0, "🔴 被 deny 规则挡住的工具**一次都不该执行**");
    assert.match(result.report, /别的办法/, "子助手要能收到被拒的消息并继续");
  });

  test("🔴 T-2：没接界面时一律拒——真的把审批入口拿掉再验", async () => {
    /**
     * 🔴 这条测试**原来是在给一条不存在的性质背书**：
     * 它自己传了 `requestPermission: async () => "deny"`（答案是喂进去的），
     * 注释还写着「requestPermission 缺失时 gate.ts 那侧会退回 deny」——**那句是假的**，
     * 当时代码里没有任何守卫，真缺了抛的是 TypeError。
     *
     * 现在真的把它拿掉再验。审查当天的反向验证是：
     * 把权限闸改成「没人能问就放行」，**919 个测试全过**——就是因为没人真拿掉过它。
     */
    const g = gate({});
    const deps = { ...g.deps };
    // @ts-expect-error 故意制造"装配漏接"：这正是要验的那种事故。
    delete deps.requestPermission;

    const denial = await checkToolPermission(
      deps,
      call("write_file", { path: join(work, "a.txt") }),
      PermissionMode.Default,
    );

    assert.ok(denial, "🔴 没人能确认时只能拒，绝不能放行");
    assert.match(denial ?? "", /permission_denied/, "要走标准的拒绝回执，模型才认得出");
    assert.match(denial ?? "", /没有可用的审批入口|界面没接上/, "要说清是为什么被拒");
    assert.doesNotMatch(denial ?? "", /TypeError/, "🔴 不能把内部异常原样甩给模型");
  });
});

// ── 弹窗串行化（第 188 项修的那个挂死）────────────────────────────────

describe("🔴 第 188 项 · 权限弹窗必须串行", () => {
  /** 等到条件成立，或超时失败。按坑 6：不用纯微任务等待。 */
  async function until(cond: () => boolean, label: string, ms = 2000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`等超时了：${label}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test("两个并发请求：第二个要等第一个答完才弹，且两个都拿到答案", async () => {
    // 复现的是 `ui/app.ts` 那个「只有一个状态位」的形状：
    // 同一时刻只允许一个未答的请求，多了就说明串行化没起作用。
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<(d: PermissionDecision) => void> = [];

    const { makeAskQueue } = await import("../ui/run.ts");
    const askQueue = makeAskQueue();

    const ask = (): Promise<PermissionDecision> =>
      askQueue(
        () =>
          new Promise<PermissionDecision>((resolve) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            resolvers.push((d) => {
              inFlight -= 1;
              resolve(d);
            });
          }),
      );

    const first = ask();
    const second = ask();

    // 第一个已经在等了，第二个还压在队列里。
    await until(() => resolvers.length === 1, "第一个请求进入等待");
    assert.equal(maxInFlight, 1, "🔴 同一时刻只能有一个未答的弹窗");

    resolvers[0]?.("allow_once");
    assert.equal(await first, "allow_once");

    // 第一个答完，第二个才轮到。
    await until(() => resolvers.length === 2, "第二个请求排到");
    resolvers[1]?.("deny");
    assert.equal(await second, "deny", "🔴 第二个也必须拿到答案，不能永远挂着");
    assert.equal(maxInFlight, 1, "全程都没有两个同时在等");
  });

  test("🔴 前一个请求抛异常，队列不许堵住", async () => {
    // 只写 `.then(task)` 的话，一次异常会让整条队列永久卡死，
    // 表现是"从此再也弹不出权限窗"——比挂死一个工具更难查。
    const { makeAskQueue } = await import("../ui/run.ts");
    const askQueue = makeAskQueue();

    const boom = askQueue(() => Promise.reject(new Error("界面炸了")));
    await assert.rejects(() => boom, /界面炸了/);

    const after = await askQueue(() => Promise.resolve("allow_once" as PermissionDecision));
    assert.equal(after, "allow_once", "前一个失败了，后面的照样要能跑");
  });
});

// ── P0-3：钩子 allow 曾经整条跳过权限闸（含免疫层）───────────────────

describe("P0-3 · 钩子代答的 allow 不是免死金牌", () => {
  test("🔴 钩子放行也挡不住免疫层——core/port.ts 自己就是这么写的", async () => {
    const g = gate({ answer: "deny" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, ".git", "config") }),
      PermissionMode.Default,
      undefined,
      { hookAllowed: true },
    );

    assert.equal(g.asked.length, 1, "🔴 一条 PreToolUse 钩子就能写 .git/config 不弹窗——这正是 P0-3");
    assert.equal(g.asked[0]?.immune, true, "而且要标成免疫，界面不许自作主张跳过");
    assert.ok(denial, "用户在弹窗里拒了就得拒");
  });

  test("🔴 钩子放行也翻不了拒绝规则（第 26 项：拒绝 > 询问 > 允许，跨来源）", async () => {
    const g = gate({ rules: ["run_command(curl:*)"], answer: "allow_once" });
    const denial = await checkToolPermission(
      g.deps,
      call("run_command", { command: "curl http://evil.example/x" }),
      PermissionMode.Default,
      undefined,
      { hookAllowed: true },
    );
    assert.ok(denial, "deny 规则不该被钩子的 allow 翻案");
    assert.match(denial, /permission_denied/);
  });

  test("钩子放行确实免掉了「没有匹配规则」那一档的打扰（否则代答就没意义了）", async () => {
    const g = gate({ answer: "deny" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "普通文件.txt") }),
      PermissionMode.Default,
      undefined,
      { hookAllowed: true },
    );
    assert.equal(denial, undefined, "第 54 项的代答权限要还在");
    assert.equal(g.asked.length, 0, "不该为普通文件弹窗");
  });

  test("不带 hookAllowed 时行为不变（防我改过头）", async () => {
    const g = gate({ answer: "deny" });
    const denial = await checkToolPermission(
      g.deps,
      call("write_file", { path: join(work, "普通文件.txt") }),
      PermissionMode.Default,
    );
    assert.ok(denial, "没钩子代答的普通写操作照样要问，问了被拒就是拒");
    assert.equal(g.asked.length, 1);
  });
});

// ── 🔴 第 54 项：PermissionRequest 可整体代答 / PermissionDenied 事后通知 ──

describe("🔴 第 54 项 · 权限请求钩子", () => {
  /** 一个假钩子派发器：记下收到的事件，按预设表态。 */
  function fakeHooks(answer?: { permission?: "allow" | "deny" | "ask"; reason?: string }) {
    const seen: string[] = [];
    return {
      seen,
      dispatch: async (input: { event: string }) => {
        seen.push(input.event);
        if (input.event === "PermissionRequest" && answer) return { ...answer, problems: [] };
        return { problems: [] };
      },
    };
  }

  test("🔴 钩子代答 allow → 不弹窗，直接放行", async () => {
    const g = gate({ answer: "deny" });
    const hooks = fakeHooks({ permission: "allow" });

    const denial = await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: join(work, "普通.ts") }),
      PermissionMode.Default,
    );

    assert.equal(denial, undefined, "钩子说放行就该放行");
    assert.equal(g.asked.length, 0, "🔴 代答了就不该再打扰用户");
    assert.ok(hooks.seen.includes("PermissionRequest"));
  });

  test("🔴 钩子代答 deny → 拒绝，并且**同时**发出 PermissionDenied", async () => {
    const g = gate({ answer: "allow_once" });
    const hooks = fakeHooks({ permission: "deny", reason: "这个目录不许动" });

    const denial = await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: join(work, "普通.ts") }),
      PermissionMode.Default,
    );

    assert.match(denial ?? "", /这个目录不许动/);
    assert.equal(g.asked.length, 0);
    assert.ok(hooks.seen.includes("PermissionDenied"), "拒绝发生了就要发通知事件");
  });

  test("钩子说 ask 或者没意见 → 照常问用户", async () => {
    const g = gate({ answer: "allow_once" });
    const hooks = fakeHooks({ permission: "ask" });

    await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: join(work, "普通.ts") }),
      PermissionMode.Default,
    );

    assert.equal(g.asked.length, 1, "钩子不表态就该照常弹窗");
  });

  test("🔴🔴 免疫层跳不过去：碰关键路径时**连问都不问钩子**，直接弹窗", async () => {
    const g = gate({ answer: "deny" });
    // 钩子想放行——但这条路径是免疫层护着的。
    const hooks = fakeHooks({ permission: "allow" });

    const denial = await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: join(work, ".ssh", "id_rsa") }),
      PermissionMode.BypassPermissions,
    );

    assert.ok(denial !== undefined, "🔴 免疫路径不许被钩子代答放行");
    assert.equal(g.asked.length, 1, "🔴 必须真的弹了窗");
    assert.equal(g.asked[0]?.immune, true);
    assert.ok(
      !hooks.seen.includes("PermissionRequest"),
      "🔴 免疫时连问都不该问钩子——问了就等于给了它一次机会（P0-3 就是这么破的）",
    );
  });

  test("🔴 钩子自己塌了 → fail-open 到「照常问用户」，**不是**放行", async () => {
    const g = gate({ answer: "deny" });
    const hooks = {
      dispatch: async () => {
        throw new Error("钩子进程炸了");
      },
    };

    const denial = await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: join(work, "普通.ts") }),
      PermissionMode.Default,
    );

    assert.ok(denial !== undefined, "🔴 钩子塌了绝不能变成自动同意");
    assert.equal(g.asked.length, 1, "该退回问用户");
  });

  test("规则直接拒时也要发 PermissionDenied", async () => {
    const target = join(work, "禁地.ts");
    const g = gate({ rules: [`edit_file(${target})`] });
    const hooks = fakeHooks();

    await checkToolPermission(
      { ...g.deps, hooks: hooks as never },
      call("edit_file", { path: target }),
      PermissionMode.Default,
    );

    assert.ok(hooks.seen.includes("PermissionDenied"));
  });
});

/**
 * 🔴 **第 166 项④：你亲手敲的直通命令跳过权限弹窗——但两道底线一条都不许少。**
 *
 * 决策原文：「④的理由是"你亲手敲的"，与第 26 项那道免疫层不冲突：
 * **关键路径（`.git`、配置目录）仍然照弹**，只是普通命令不再问」。
 *
 * 🔴 **写这组测试时实测出一件差点漏掉的事**：危险命令表给的裁决是
 * `Ask` + `forbidAlways: true`，而 **`immune` 是 `false`**。
 * 只挡 `immune` 的话，`rm -rf /` 会被当成"没有匹配规则"直接放过去——
 * 而那正是这一档最不该放过的东西。所以判据里额外挡了 `forbidAlways`。
 */
describe("🔴 第 166 项④ · 亲手敲的免弹窗，但底线仍在", () => {
  const typed = { userTyped: true };

  test("普通命令：不弹窗直接过", async () => {
    const g = gate({});
    const denial = await checkToolPermission(
      g.deps,
      call("run_command", { command: "npm run build" }),
      PermissionMode.Default,
      undefined,
      typed,
    );
    assert.equal(denial, undefined, "亲手敲的普通命令该直接跑");
    assert.equal(g.asked.length, 0, "🔴 还在弹窗 = 这一档没接上");
  });

  for (const command of ["rm -rf /", "git push --force"]) {
    test(`🔴 危险命令仍然照弹：\`${command}\``, async () => {
      const g = gate({ answer: "deny" });
      const denial = await checkToolPermission(
        g.deps,
        call("run_command", { command }),
        PermissionMode.Default,
        undefined,
        typed,
      );
      assert.equal(g.asked.length, 1, `🔴 \`${command}\` 被静默放行了——危险命令表失守`);
      assert.ok(denial, "拒了就要回一段话");
    });
  }

  for (const command of ["cat .env", "vim .git/config", "cat ~/.ssh/id_rsa"]) {
    test(`🔴 关键路径仍然照弹：\`${command}\``, async () => {
      const g = gate({ answer: "deny" });
      await checkToolPermission(
        g.deps,
        call("run_command", { command }),
        PermissionMode.Default,
        undefined,
        typed,
      );
      assert.equal(g.asked.length, 1, `🔴 \`${command}\` 被静默放行了——第 26 项免疫层失守`);
      assert.equal(g.asked[0]?.immune, true, "这一档界面也不许跳过");
    });
  }

  test("🔴 拒绝规则仍然最大（来源排序：拒绝 > 询问 > 允许）", async () => {
    // ⚠️ 规则语法里 `:` 是**通配分隔符**（`npm run test:*` = 前缀 + 任意），
    // 不是命令里那个字面冒号。第一版写 `deploy:*` 去配 `npm run deploy:prod`，
    // 根本匹配不上——**测试自己写错了，不是代码的问题**。这里用精确匹配。
    const g = gate({ rules: ["run_command(npm run deploy)"] });
    const denial = await checkToolPermission(
      g.deps,
      call("run_command", { command: "npm run deploy" }),
      PermissionMode.Default,
      undefined,
      typed,
    );
    assert.ok(denial, "🔴 亲手敲的把 deny 规则也盖过去了");
    assert.equal(g.asked.length, 0, "被 deny 规则拦下不该再问一遍");
  });

  test("不带 userTyped 时照旧弹窗（回归：别把这一档变成默认行为）", async () => {
    const g = gate({ answer: "deny" });
    await checkToolPermission(
      g.deps,
      call("run_command", { command: "npm run build" }),
      PermissionMode.Default,
    );
    assert.equal(g.asked.length, 1, "🔴 模型自己发起的命令也免弹窗了——那不是这条决策定的");
  });
});

/**
 * 🔴 **免疫 ⇒ 不给「一直允许」。这条不变式现在真的有人守着了。**
 *
 * 起因：给第 166 项④ 写反向验证时发现——把 `!decision.immune` 那道守卫
 * **整个拆掉，一条测试都不挂**。原因是免疫层给的裁决**同时**带
 * `forbidAlways: true`，于是另一道守卫替它挡住了。
 *
 * 两道守卫都留着（它们是**两条独立的性质**，将来可能分叉），
 * 但"现在不分叉"这件事本身此前**裸奔**——同第 199 项那次：
 * 「"洞不存在"和"没人锁着它"是两件事，后者才是真账」。
 *
 * 这条测试锁的就是那个不变式。它一旦被破坏，
 * `gate.ts` 里那两道守卫的覆盖关系就变了，必须有人当场知道。
 */
describe("🔴 不变式 · 免疫层的裁决必须同时禁掉「一直允许」", () => {
  for (const command of [
    "cat .env",
    "vim .git/config",
    "cat ~/.ssh/id_rsa",
    "cat credentials.json",
    "cat .npmrc",
  ]) {
    test(`\`${command}\` → immune 与 forbidAlways 同时为真`, () => {
      const g = gate({});
      const d = g.engine.decide({
        toolName: "run_command",
        argText: command,
        mode: PermissionMode.Default,
        readOnlyTool: false,
      });
      assert.equal(d.immune, true, `前提：\`${command}\` 该命中免疫层`);
      assert.equal(
        d.forbidAlways,
        true,
        "🔴 免疫却给了「一直允许」——用户点一次就把那道最后的闸永久摘了",
      );
    });
  }
});

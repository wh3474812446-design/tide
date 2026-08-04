/**
 * 钩子的测试 —— 覆盖第 42、54、55、170 项
 *
 * 🔴 四条最要紧的：
 *   ① **退出码 2 能阻断**（第 42 项那张王牌）——中间件式钩子和门卫式的分野就在这
 *   ② **保留环境变量要剥离并告警**（第 170 项原文点名）
 *   ③ **生命周期事件拒绝 matcher**（第 170 项）——允许写只会让人以为筛生效了
 *   ④ **多条钩子合并时拒绝优先**——安全边界不许被"多数票"放宽
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseHooks, neverFiredWarnings, HookExecutor } from "./config.ts";
import { HookDispatcher, interpret, type HookDecision } from "./dispatcher.ts";
import { hookEnv, RESERVED_ENV_NAMES } from "./env.ts";
import { acceptsMatcher, ALL_HOOK_EVENTS, HookEvent, NEVER_FIRED, resolveEventName } from "./events.ts";
import { compileMatcher, matches } from "./matcher.ts";
import { resolveHookTimeoutMs } from "./executors.ts";

const deps = {
  workspaceRoot: process.cwd(),
  sessionId: "s-test",
  signal: new AbortController().signal,
};

/** 造一份 hooks 配置。 */
function cfg(event: string, hooks: unknown[], matcher?: string) {
  return { [event]: [matcher === undefined ? { hooks } : { matcher, hooks }] };
}

// ────────────────────────────────────────────────────────────────────
describe("第 54 项 · 27 个事件", () => {
  test("🔴 正好 27 个", () => {
    assert.equal(ALL_HOOK_EVENTS.length, 27);
  });

  test("生态里通用的那 14 个都在，命名逐字相同", () => {
    const shared = [
      "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
      "PermissionDenied", "Stop", "StopFailure", "Notification", "SubagentStart",
      "SubagentStop", "PreCompact", "PostCompact", "SessionEnd",
    ];
    for (const name of shared) {
      assert.ok((ALL_HOOK_EVENTS as readonly string[]).includes(name), `少了 ${name}`);
    }
  });

  test("SubagentEnd 是 SubagentStop 的别名", () => {
    assert.equal(resolveEventName("SubagentEnd"), HookEvent.SubagentStop);
    assert.equal(resolveEventName("不存在的事件"), undefined);
  });

  test("🔴 挂在永远不会触发的事件上要能报出来", () => {
    const hooks = parseHooks(
      cfg("TeammateIdle", [{ type: "command", command: "echo hi" }]),
      "测试",
    );
    const warnings = neverFiredWarnings(hooks);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /组队功能在 B 类已砍掉/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 170 项 · matcher 语法", () => {
  test("`*` 和留空都是全匹配", () => {
    assert.equal(compileMatcher("*", "t"), undefined);
    assert.equal(compileMatcher("", "t"), undefined);
    assert.equal(compileMatcher(undefined, "t"), undefined);
    assert.equal(matches(undefined, "随便什么"), true);
  });

  test("🔴 `A|B` 是**精确**匹配，不是正则的或", () => {
    const m = compileMatcher("read_file|write_file", "t");
    assert.equal(matches(m, "read_file"), true);
    assert.equal(matches(m, "write_file"), true);
    assert.equal(matches(m, "run_command"), false);
    // 按正则处理的话 `read|write` 会匹配上 `read_file`——那和用户想的完全两回事。
    const m2 = compileMatcher("read|write", "t");
    assert.equal(matches(m2, "read_file"), false, "多选档被当成正则做部分匹配了");
    assert.equal(matches(m2, "read"), true);
  });

  test("含正则元字符的整串按正则编译", () => {
    const m = compileMatcher("^mcp__.*__query$", "t");
    assert.equal(matches(m, "mcp__db__query"), true);
    assert.equal(matches(m, "read_file"), false);
  });

  test("MCP 工具名（服务器名__工具名）能被匹配", () => {
    const m = compileMatcher("db__query|db__write", "t");
    assert.equal(matches(m, "db__query"), true);
  });

  test("🔴 正则写坏了当场抛（不能等事件真发生时才发现）", () => {
    assert.throws(() => compileMatcher("(未闭合", "某处"), /matcher 正则写坏了/);
  });
});

describe("第 170 项 · 生命周期事件拒绝 matcher", () => {
  test("哪些是生命周期事件", () => {
    assert.equal(acceptsMatcher(HookEvent.SessionStart), false);
    assert.equal(acceptsMatcher(HookEvent.Stop), false);
    assert.equal(acceptsMatcher(HookEvent.UserPromptSubmit), false);
    assert.equal(acceptsMatcher(HookEvent.PreToolUse), true);
    assert.equal(acceptsMatcher(HookEvent.PostToolUse), true);
  });

  test("🔴 生命周期事件写了 matcher 直接抛", () => {
    assert.throws(
      () => parseHooks(cfg("SessionStart", [{ type: "command", command: "x" }], "读文件"), "测试"),
      /是生命周期事件，不能写 matcher/,
    );
  });

  test("工具类事件写 matcher 没问题", () => {
    const hooks = parseHooks(
      cfg("PreToolUse", [{ type: "command", command: "x" }], "read_file"),
      "测试",
    );
    assert.equal(hooks.length, 1);
    assert.ok(matches(hooks[0]?.matcher, "read_file"));
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 170 项 · 保留环境变量", () => {
  const hook = parseHooks(
    cfg("PreToolUse", [
      { type: "command", command: "x", env: { MY_VAR: "ok", TIDE_SESSION_ID: "冒充的" } },
    ]),
    "测试",
  )[0];

  test("四个保留名注入进去", () => {
    assert.ok(hook);
    const { env } = hookEnv(hook, { sessionId: "真的", workspaceRoot: "C:\\ws" });
    for (const name of RESERVED_ENV_NAMES) {
      assert.ok(env[name] !== undefined, `少了 ${name}`);
    }
    assert.equal(env["TIDE_HOOK_EVENT"], "PreToolUse");
    assert.equal(env["TIDE_WORKSPACE_ROOT"], "C:\\ws");
  });

  test("🔴 用户写的同名值被剥掉，我们的胜出，且要报出来", () => {
    assert.ok(hook);
    const { env, stripped } = hookEnv(hook, { sessionId: "真的", workspaceRoot: "C:\\ws" });
    // 决策原文的理由：覆盖掉 TIDE_SESSION_ID 会让钩子拿到错误的会话号却毫无察觉。
    assert.equal(env["TIDE_SESSION_ID"], "真的");
    assert.deepEqual(stripped, ["TIDE_SESSION_ID"]);
    // 非保留名照常传。
    assert.equal(env["MY_VAR"], "ok");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 54 项 · 配置解析", () => {
  test("四种执行器都认", () => {
    for (const [type, extra] of [
      ["command", { command: "x" }],
      ["prompt", { prompt: "p" }],
      ["agent", { prompt: "p" }],
      ["http", { url: "https://x" }],
    ] as const) {
      const hooks = parseHooks(cfg("PreToolUse", [{ type, ...extra }]), "测试");
      assert.equal(hooks[0]?.spec.type, type);
    }
  });

  test("🔴 缺必填字段当场抛（配错了它只会安静地不响）", () => {
    assert.throws(() => parseHooks(cfg("PreToolUse", [{ type: "command" }]), "测试"), /command 字段/);
    assert.throws(() => parseHooks(cfg("PreToolUse", [{ type: "http" }]), "测试"), /url 字段/);
    assert.throws(() => parseHooks(cfg("PreToolUse", [{ type: "瞎写" }]), "测试"), /不认识的执行器/);
    assert.throws(() => parseHooks({ 瞎写事件: [] }, "测试"), /不认识的钩子事件/);
  });

  test("修饰字段都解析得出来", () => {
    const hooks = parseHooks(
      cfg("PreToolUse", [
        {
          type: "command",
          command: "x",
          if: "run_command(git *)",
          timeout: 5000,
          once: true,
          async: true,
          statusMessage: "正在查…",
        },
      ]),
      "测试",
    );
    const h = hooks[0];
    assert.ok(h);
    assert.equal(h.spec.timeout, 5000);
    assert.equal(h.spec.once, true);
    assert.equal(h.spec.async, true);
    assert.equal(h.spec.statusMessage, "正在查…");
    // `if` 用的是权限规则语法，复用那边的解析器。
    assert.ok(h.ifRule);
    assert.equal(h.ifRule.toolName, "run_command");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 42 项 · 退出码语义与阻断", () => {
  function dispatcher(hooks: unknown[], event = "PreToolUse"): HookDispatcher {
    return new HookDispatcher(parseHooks(cfg(event, hooks), "测试"), deps);
  }

  /**
   * 🔴 T-7：**下面这一组的"放行"一律断言 `permission === undefined`，不写 `notEqual(…, "deny")`。**
   *
   * `HookDecision.permission` 是可选的，「不写就是没意见」。
   * 而 `assert.notEqual(x, "deny")` **连 `undefined` 都满足**——
   * 也就是说：钩子系统整个坏掉、什么都不返回，这类断言照样全绿。
   * 审查一次点了 6 处同样的写法。断言确切值才验得到东西。
   */
  test("退出码 0 → 放行，stdout 当上下文注入", async () => {
    const d = dispatcher([{ type: "command", command: "echo 一切正常" }]);
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.equal(out.permission, undefined, "🔴 T-7：「没意见」要断言确切值");
    assert.match(out.additionalContext?.join("") ?? "", /一切正常/);
  });

  test("🔴 退出码 2 → 拦下，stderr 当理由喂给模型（第 42 项那张王牌）", async () => {
    // Windows 的 cmd 和 POSIX sh 都认这个写法。
    const d = dispatcher([{ type: "command", command: "echo 测试没过 1>&2 && exit 2" }]);
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "write_file" });
    assert.equal(out.permission, "deny");
    assert.match(out.reason ?? "", /测试没过/);
  });

  test("其它退出码 → **不阻断**，只当问题报出来", async () => {
    const d = dispatcher([{ type: "command", command: "echo 出错了 1>&2 && exit 1" }]);
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.notEqual(out.permission, "deny", "退出码 1 不该阻断");
    // 一条钩子 → 精确一条问题记录，且要带上钩子自己吐的那句话。
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0] ?? "", /出错了/, "钩子的 stderr 要进得去，否则用户查不出所以然");
  });

  test("🔴 多条钩子合并：拒绝优先，放行翻不了案", async () => {
    const d = dispatcher([
      { type: "command", command: "echo 拒绝 1>&2 && exit 2" },
      { type: "command", command: "echo 我说可以" },
    ]);
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "write_file" });
    assert.equal(out.permission, "deny", "安全边界被多数票放宽了");
  });

  test("跑不起来的钩子 fail-open，但必须留痕", async () => {
    const d = dispatcher([{ type: "command", command: "这个命令根本不存在xyz", timeout: 5000 }]);
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    // fail-open：实证结论是 fail-closed 误伤太多。
    assert.equal(out.permission, undefined, "🔴 T-7：「没意见」要断言确切值");
    /**
     * 🔴 但"放行"不等于"装没事"，而且**留痕留在哪必须定死**。
     *
     * 这里原来写的是 `problems.length > 0 || additionalContext !== undefined`——
     * **两种不同的行为都算通过**，等于没规定哪个才对：
     * 哪天实现从"记进 problems"改成"塞进 additionalContext"，
     * 用户看到的东西完全变了，而测试一声不吭。
     */
    assert.equal(out.problems.length, 1, "一条跑不起来的钩子 = 一条问题记录");
    assert.match(out.problems[0] ?? "", /这个命令根本不存在xyz/, "要能看出是哪条钩子挂了");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 54 项 · 钩子输出的 JSON 怎么解读", () => {
  /**
   * ⚠️ 这一节测的是**解读规则本身**，用构造好的结果直接喂给 `interpret`。
   *
   * 不通过"真跑一条命令输出 JSON"来测，是因为那会变成在测 shell：
   * `echo {\"a\":1}` 在 cmd.exe 输出 `{\"a\":1}`（反斜杠留着）、在 POSIX sh 输出 `{"a":1}`，
   * 而 `node -p "expr"` 在 cmd 的 `/s` 模式下引号会被剥掉、变成打印字符串字面量。
   * 真实命令那条路由上面退出码那几个用例守着，两边合起来才是完整覆盖。
   */
  const hook = parseHooks(cfg("PreToolUse", [{ type: "command", command: "x" }]), "测试")[0];

  function read(stdout: string, exitCode = 0, stderr = ""): HookDecision {
    assert.ok(hook);
    const decision: HookDecision = { problems: [] };
    interpret({ hook, exitCode, stdout, stderr }, decision);
    return decision;
  }

  test("permissionDecision + reason", () => {
    const out = read('{"permissionDecision":"deny","reason":"不许动这个文件"}');
    assert.equal(out.permission, "deny");
    assert.equal(out.reason, "不许动这个文件");
  });

  test("`decision` 这个别名也认", () => {
    assert.equal(read('{"decision":"ask"}').permission, "ask");
  });

  test("🔴 updatedInput 能改写工具入参（中间件的标志）", () => {
    assert.deepEqual(read('{"updatedInput":{"path":"换过的路径.ts"}}').updatedInput, {
      path: "换过的路径.ts",
    });
  });

  test("🔴 continue:false 叫停整个回合", () => {
    const out = read('{"continue":false,"stopReason":"下班了"}');
    assert.equal(out.stop, true);
    assert.equal(out.stopReason, "下班了");
  });

  test("additionalContext 注入上下文", () => {
    assert.deepEqual(read('{"additionalContext":"记着这件事"}').additionalContext, ["记着这件事"]);
  });

  test("JSON 优先于退出码：给了 JSON 就不再看退出码", () => {
    // 退出码 2 本来是拒绝，但 JSON 明说 allow。
    assert.equal(read('{"permissionDecision":"allow"}', 2, "stderr 里的话").permission, "allow");
  });

  test("不是合法 JSON 就当普通输出，不报协议错误", () => {
    // 钩子作者随手 echo 一句话不该被当成格式错误。
    const out = read("就是一句普通的话");
    assert.deepEqual(out.additionalContext, ["就是一句普通的话"]);
    assert.deepEqual(out.problems, []);
  });

  test("🔴 拒绝优先：已经拒绝了，后面的放行不许翻案", () => {
    assert.ok(hook);
    const decision: HookDecision = { problems: [] };
    interpret({ hook, exitCode: 2, stdout: "", stderr: "先拒绝" }, decision);
    interpret({ hook, exitCode: 0, stdout: '{"permissionDecision":"allow"}', stderr: "" }, decision);
    assert.equal(decision.permission, "deny", "安全边界被后面的放行翻案了");
  });
});

describe("第 54 项 · 筛选（matcher + if 预过滤 + once）", () => {
  test("matcher 不匹配就不跑", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "command", command: "exit 2" }], "write_file"), "测试"),
      deps,
    );
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.equal(out.permission, undefined, "matcher 不匹配却跑了");
  });

  test("🔴 if 预过滤不匹配就连进程都不启动", async () => {
    const d = new HookDispatcher(
      parseHooks(
        cfg("PreToolUse", [{ type: "command", command: "exit 2", if: "run_command(git *)" }]),
        "测试",
      ),
      deps,
    );
    // 工具名对不上 → 不跑
    const skipped = await d.dispatch({
      event: HookEvent.PreToolUse,
      subject: "read_file",
      argText: "git status",
    });
    assert.equal(skipped.permission, undefined);
    // 工具名和参数都对上 → 跑
    const ran = await d.dispatch({
      event: HookEvent.PreToolUse,
      subject: "run_command",
      argText: "git status",
    });
    assert.equal(ran.permission, "deny");
  });

  test("once 的钩子跑过一次就不再跑", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "command", command: "exit 2", once: true }]), "测试"),
      deps,
    );
    const first = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.equal(first.permission, "deny");
    const second = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.equal(second.permission, undefined, "once 的钩子跑了第二次");
  });

  test("has() 能问出这个事件上有没有钩子", () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "command", command: "x" }]), "测试"),
      deps,
    );
    assert.equal(d.has(HookEvent.PreToolUse), true);
    assert.equal(d.has(HookEvent.SessionStart), false);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 55 项 · 四种执行器", () => {
  test("🔴 没配 smallModel 时，判卷类钩子明确报出来（不静默变成总是放行）", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "prompt", prompt: "这样行吗？" }]), "测试"),
      deps,
    );
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.ok(out.problems.some((p) => /没有 smallModel/.test(p)), `实际：${out.problems.join("；")}`);
    assert.equal(out.permission, undefined, "🔴 T-7：「没意见」要断言确切值");
  });

  /**
   * 🔴 第四轮 · **判卷这一类原来完全不接超时。**
   *
   * command（`executors.ts:163`）／http（`:257`）／agent（`:315`）三处都过
   * `resolveHookTimeoutMs`，**唯独 `runPromptHook` 不过**，`callModelOnce` 那时也不收超时。
   * 于是小模型一挂住，这次工具调用就**无限期挂住**——
   * 而 `executors.ts` 开头声明的「超时 → 放行 + 进 problems」在这条路上一次都没发生过。
   *
   * ⚠️ 第 198 项那组测试只断言 `resolveHookTimeoutMs(...) === 30_000`——
   * **查表值对不代表有人去查这张表**。那是「测的是当前实现长什么样」的典型，
   * 所以这个洞在它底下绿了一路。这一条验的是**行为**。
   */
  test("🔴 判卷小模型挂住时，按超时放行，不许把这次调用一起吊死", async () => {
    /** 一个永远不说完的小模型——被 abort 就安静结束（守规矩的 provider 长这样）。 */
    const hanging = {
      async *stream(_req: unknown, signal: AbortSignal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    };

    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "prompt", prompt: "这样行吗？", timeout: 300 }]), "测试"),
      { ...deps, smallModel: hanging as never },
    );

    // 🔴 自己带一条硬止损：没修的时候 dispatch 永远不 resolve，
    //    不 race 的话表现是"整个测试文件跑到超时"，真正的失败信息会被淹掉（坑 33 同型）。
    const out = await Promise.race([
      d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("🔴 判卷挂住了 3 秒还没回来——超时那道闸没接上")), 3_000),
      ),
    ]);

    assert.ok(
      out.problems.some((p) => /没说完/.test(p)),
      `超时要如实进 problems，实际：${out.problems.join("；")}`,
    );
    assert.notEqual(out.permission, "deny", "超时按放行处理——和另外三类一致");
  });

  test("🔴 没接子助手层时，agent 类型明确报出来（不静默变成总是放行）", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "agent", prompt: "验证测试跑过了" }]), "测试"),
      // deps 里没有 spawnVerifier。
      deps,
    );
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "read_file" });
    assert.ok(
      out.problems.some((p) => /没接子助手层/.test(p)),
      `实际：${out.problems.join("；")}`,
    );
    assert.notEqual(out.permission, "deny", "没接就该放行");
  });

  test("接上子助手层之后，agent 类型能拦下（阶段 12 接的）", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "agent", prompt: "验证测试跑过了" }]), "测试"),
      {
        ...deps,
        spawnVerifier: async () => ({ passed: false, report: "测试根本没跑" }),
      },
    );
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "write_file" });
    // 和别的执行器一样映射到退出码语义上：不通过 = 拦下。
    assert.equal(out.permission, "deny");
    assert.match(out.reason ?? "", /测试根本没跑/);
  });

  test("验证子助手说通过就放行", async () => {
    const d = new HookDispatcher(
      parseHooks(cfg("PreToolUse", [{ type: "agent", prompt: "验证" }]), "测试"),
      { ...deps, spawnVerifier: async () => ({ passed: true, report: "都跑过了" }) },
    );
    const out = await d.dispatch({ event: HookEvent.PreToolUse, subject: "write_file" });
    assert.equal(out.permission, undefined, "🔴 T-7：「没意见」要断言确切值");
  });

  test("HookExecutor 四个值齐全", () => {
    assert.deepEqual(Object.values(HookExecutor).sort(), ["agent", "command", "http", "prompt"]);
  });
});

// ── P1-s：钩子权限合并只保护了 deny ────────────────────────────────

describe("P1-s · 钩子权限合并按「拒绝 > 询问 > 允许」", () => {
  function run(stdouts: string[]): { permission?: string } {
    const decision: { permission?: "allow" | "deny" | "ask"; problems: string[] } = {
      problems: [],
    };
    for (const stdout of stdouts) {
      interpret(
        { hook: { name: "h", spec: {} } as never, exitCode: 0, stdout, stderr: "" },
        decision as never,
      );
    }
    return decision;
  }

  test("🔴 先 ask 后 allow：ask 不许被翻案", () => {
    // 文件头声明的是「拒绝>询问>允许」，代码却只保护了 deny——
    // 想拦的那条钩子只要**排在前面**就失效，而钩子顺序对写它的人完全不显式。
    const d = run(['{"permissionDecision":"ask"}', '{"permissionDecision":"allow"}']);
    assert.equal(d.permission, "ask", "🔴 ask 被后一条 allow 翻案了——这正是 P1-s");
  });

  test("先 allow 后 ask：往严的方向走", () => {
    const d = run(['{"permissionDecision":"allow"}', '{"permissionDecision":"ask"}']);
    assert.equal(d.permission, "ask");
  });

  test("deny 仍然谁都翻不了（原有性质没被改坏）", () => {
    assert.equal(run(['{"permissionDecision":"deny"}', '{"permissionDecision":"allow"}']).permission, "deny");
    assert.equal(run(['{"permissionDecision":"deny"}', '{"permissionDecision":"ask"}']).permission, "deny");
    assert.equal(run(['{"permissionDecision":"ask"}', '{"permissionDecision":"deny"}']).permission, "deny");
  });

  test("只有一条钩子表态时照它说的办", () => {
    assert.equal(run(['{"permissionDecision":"allow"}']).permission, "allow");
    assert.equal(run(['{"permissionDecision":"ask"}']).permission, "ask");
  });
});

// ── 🔴 第 54 项：事件表和真实触发点必须对得上 ──────────────────────

describe("🔴 第 54 项 · 每个事件要么有触发点、要么明说永不触发", () => {
  /**
   * 🔴 **这条守的是一件真发生过的事。**
   *
   * 2026-07-28 的审查抓到：`SessionStart`／`SessionEnd`／`PermissionRequest`／
   * `PermissionDenied`／`StopFailure`／`SubagentStart`／`SubagentStop`
   * **七个既没有触发点、也不在 `NEVER_FIRED` 表上**。
   * 用户配了它们，`/hooks` 一声不吭，而它们永远不会响——
   * **界面主动给了假的肯定答复**，比不支持更坏（坑 20）。
   *
   * 用文本扫描而不是运行时断言，是因为「这个事件有没有人发」**运行时根本看不见**：
   * 没人发的事件不会报错，只会安静地什么都不发生。
   * 这和第 111 项那条「整树杀只许有一处定义」是同一类守卫。
   */
  test("🔴 全项目扫一遍：没有触发点又没标「永不触发」的事件，一个都不许有", async () => {
    const { readdirSync, statSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) sources.push(p);
      }
    };
    walk("src");

    // 事件表自己那个文件不算触发点——它只是定义。
    const bodies = sources
      .filter((f) => !f.replaceAll("\\", "/").endsWith("src/hooks/events.ts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");

    const unaccounted = Object.values(HookEvent).filter((event) => {
      if (event in NEVER_FIRED) return false; // 已如实标注
      return !bodies.includes(`HookEvent.${event}`); // 有没有人真的发它
    });

    assert.deepEqual(
      unaccounted,
      [],
      `🔴 这些事件既没人发、也没标「永不触发」：${unaccounted.join("、")}——` +
        `用户配了它们会石沉大海，而 /hooks 还说得好好的`,
    );
  });

  test("🔴 反过来也要对：标了「永不触发」的，就真的不许有人发它", async () => {
    const { readdirSync, statSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) sources.push(p);
      }
    };
    walk("src");

    const bodies = sources
      .filter((f) => !f.replaceAll("\\", "/").endsWith("src/hooks/events.ts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");

    const lying = Object.keys(NEVER_FIRED).filter((event) => bodies.includes(`HookEvent.${event}`));

    assert.deepEqual(
      lying,
      [],
      `🔴 这些事件明明有人发，却在 /hooks 上被标成「永不触发」：${lying.join("、")}——` +
        `假的否定答复和假的肯定答复一样坏`,
    );
  });

  test("这七个已经接上了触发点（审查点名的那一批）", async () => {
    const { readdirSync, statSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) sources.push(p);
      }
    };
    walk("src");
    const bodies = sources
      .filter((f) => !f.replaceAll("\\", "/").endsWith("src/hooks/events.ts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");

    for (const event of [
      "SessionStart",
      "SessionEnd",
      "PermissionRequest",
      "PermissionDenied",
      "StopFailure",
      "SubagentStart",
      "SubagentStop",
    ]) {
      assert.ok(bodies.includes(`HookEvent.${event}`), `${event} 还没有触发点`);
      assert.ok(!(event in NEVER_FIRED), `${event} 不该再标成「永不触发」`);
    }
  });
});

// ────────────────────────────────────────────────────────────────────
describe("🔴 第 198 项 · 钩子超时：按执行器分档 + SessionEnd 一个事件例外", () => {
  const compile = (event: string, spec: Record<string, unknown>) => {
    const hook = parseHooks(cfg(event, [spec]), "测试")[0];
    assert.ok(hook, "样本钩子没编译出来");
    return hook;
  };

  test("按执行器给默认值（这是主分法，没变）", () => {
    assert.equal(resolveHookTimeoutMs(compile("PreToolUse", { type: "command", command: "x" })), 60_000);
    assert.equal(resolveHookTimeoutMs(compile("PreToolUse", { type: "prompt", prompt: "p" })), 30_000);
    assert.equal(resolveHookTimeoutMs(compile("PreToolUse", { type: "agent", prompt: "p" })), 60_000);
    assert.equal(resolveHookTimeoutMs(compile("PreToolUse", { type: "http", url: "https://x" })), 15_000);
  });

  test("🔴 SessionEnd 收紧到 1.5 秒——它跑在用户已经按了退出之后", () => {
    assert.equal(
      resolveHookTimeoutMs(compile("SessionEnd", { type: "command", command: "x" })),
      1_500,
      "🔴 收尾钩子拿到了 60 秒——一条挂住的脚本能把终端拖一分钟回不来",
    );
  });

  test("事件例外压过执行器默认（四种执行器在 SessionEnd 上都是 1.5 秒）", () => {
    for (const spec of [
      { type: "command", command: "x" },
      { type: "prompt", prompt: "p" },
      { type: "agent", prompt: "p" },
      { type: "http", url: "https://x" },
    ]) {
      assert.equal(resolveHookTimeoutMs(compile("SessionEnd", spec)), 1_500, `${spec.type} 没走事件例外`);
    }
  });

  test("🔴 用户自己写的 timeout 压过一切——他比我们清楚那条脚本要跑多久", () => {
    assert.equal(
      resolveHookTimeoutMs(compile("SessionEnd", { type: "command", command: "x", timeout: 20_000 })),
      20_000,
    );
    assert.equal(
      resolveHookTimeoutMs(compile("PreToolUse", { type: "command", command: "x", timeout: 5 })),
      5,
    );
  });

  test("🔴 只有 SessionEnd 一个事件例外——别的事件不许悄悄长出自己的档", () => {
    // 第 29 项原文那句「按事件分档」查无出处（第 198 项已更正）。
    const 例外事件 = ALL_HOOK_EVENTS.filter(
      (event) =>
        resolveHookTimeoutMs(compile(event, { type: "command", command: "x" })) !== 60_000,
    );
    assert.deepEqual(例外事件, [HookEvent.SessionEnd], `事件例外只该有 SessionEnd，实际 ${例外事件.join("、")}`);
  });
});

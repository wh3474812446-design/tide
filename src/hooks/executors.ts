/**
 * 钩子的四种执行器 —— 第 55 项
 *
 * 第 55 项拍板"四种全做"，并连带撤销了第 28 项的"本项不需要小模型"——
 * **配置里必须有一个便宜小模型的位置**，供 `prompt` 判卷和 `agent` 验证用
 * （这两种场景默认都走小快模型）。
 *
 *   `command`  跑一条命令。**退出码有语义**，见下。
 *   `prompt`   单次模型判卷：拿自然语言写验收标准，跑一次小模型
 *   `agent`    派子助手做完整验证。🔴 **子助手在阶段 12，现在跑不了**
 *   `http`     POST 事件 JSON
 *
 * ## 🔴 退出码语义
 *
 *   0     成功，stdout 进记录
 *   2     **stderr 喂给模型**——`PreToolUse` 上是阻断，`PostToolUse` 上是立即回灌
 *   其他   stderr 只给用户看，**不阻断**
 *
 * 第 42 项那张"王牌"就是退出码 2 这一条：事后钩子能把 lint 错误变成
 * 紧跟工具结果的阻断消息回灌给模型。这正是门卫式钩子做不到的事——
 * 那种设计下的事后钩子只能记日志，拦不住。
 *
 * ## 🔴 挂了怎么办：fail-open + 留痕
 *
 * 超时、崩溃、输出格式不对 → **放行**，但**一定记日志、一定进 `problems`**。
 * 这是"保护环境威胁模型"下的取舍，也有实证结论撑着：
 * **fail-closed 的版本误伤太多**。
 * 但"放行"不等于"装没事"——只有显式 deny 才拦，其余都要说出来。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { callModelOnce } from "../model/call.ts";
import { JUDGE_OUTPUT_CONTRACT, parseJudgeVerdict } from "../model/judge.ts";
import type { ModelProvider } from "../model/provider.ts";
import { runCommand } from "../tools/shell.ts";
import { HookExecutor, type CompiledHook } from "./config.ts";
import { hookEnv } from "./env.ts";
import { HookEvent } from "./events.ts";

/** 各类执行器的默认超时（毫秒）。按执行器类型分档，不给一个统一值。 */
const DEFAULT_TIMEOUTS: Record<HookExecutor, number> = {
  command: 60_000,
  prompt: 30_000,
  // agent 要派子助手做完整验证，默认 60s。
  agent: 60_000,
  http: 15_000,
};

/**
 * 🔴 第 198 项：**按事件的例外档**——目前只有一个。
 *
 * 会话收尾的钩子跑在"用户已经按了退出"之后，给它 60 秒等于**让终端 60 秒回不来**。
 * 我们这条路还格外隐蔽：`start.ts` 的 `onExit` 是 `void` 不 await 的，
 * 但 `runCommand` 起的子进程**照样吊着事件循环**，而 `cli.ts` 从头到尾只设
 * `process.exitCode`、**不调 `process.exit()`**——进程要等事件循环排空才走。
 * 于是一条挂住的收尾钩子能把 Tide 拖住整整一分钟，**界面上什么都不显示**。
 *
 * 所以这一档砍到 **1500 毫秒**：收尾钩子跑在退出／清理的途中，
 * 必须有一个紧得多的上限。
 *
 * ⚠️ **只有这一个事件例外**。其余分档一律按执行器类型和总闸走，
 * **不做"按事件分档"**
 * （第 29 项原文那句「收工前跑检查的钩子该给很长时间」查无出处，且方向正好相反，
 * 已由第 198 项更正）。
 */
const EVENT_TIMEOUT_OVERRIDES: Partial<Record<string, number>> = {
  [HookEvent.SessionEnd]: 1_500,
};

/**
 * 🔴 **一条钩子到底给多少毫秒，只由这里回答。**
 *
 * 原来 `?? DEFAULT_TIMEOUTS.x` 在四个地方各写了一遍——
 * 这正是交接文档第五节点名的那个形状（`resolveTimeoutMs` 同款）：
 * **两处各写一遍，就是两处各错一遍**。
 * 实际已经错过一次：超时那句话用 `DEFAULT_TIMEOUTS.command` 现算，
 * 一旦有别的默认值生效，**报给用户的毫秒数就是假的**。
 *
 * 优先级（`hook.timeout` 写了就认它，没写才落到默认）：
 *   **用户在钩子上显式写的 > 事件例外 > 执行器默认**。
 *   用户写了就听用户的——他比我们清楚那条收尾脚本要跑多久。
 */
export function resolveHookTimeoutMs(hook: CompiledHook): number {
  if (hook.spec.timeout !== undefined) return hook.spec.timeout;
  const byEvent = EVENT_TIMEOUT_OVERRIDES[hook.event];
  if (byEvent !== undefined) return byEvent;
  return DEFAULT_TIMEOUTS[hook.spec.type];
}

/** 钩子输出的截断上限（第 166 项：钩子输出截断 10000 字符）。 */
const OUTPUT_LIMIT = 10_000;

/** 一次钩子执行的原始结果。解读成决策是 `dispatcher.ts` 的事。 */
export interface HookRunResult {
  hook: CompiledHook;
  /** 命令类才有。`prompt`/`http` 用 0／2 模拟同一套语义。 */
  exitCode: number;
  stdout: string;
  stderr: string;
  /** 🔴 跑不起来／超时／格式不对。fail-open 放行，但必须报出来。 */
  problem?: string;
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= OUTPUT_LIMIT
    ? trimmed
    : `${trimmed.slice(0, OUTPUT_LIMIT)}\n…（钩子输出太长，后面截掉了）`;
}

export interface ExecutorDeps {
  workspaceRoot: string;
  sessionId: string;
  /** `prompt` 判卷用的便宜小模型（第 55 项连带要求的那个位置）。 */
  smallModel?: ModelProvider;
  /**
   * 第 55 项第三种执行器：派子助手做完整验证（阶段 12 接的）。
   * 不传就是没接子助手层——那时候 `agent` 类型的钩子会明确报出来，不静默放行。
   */
  spawnVerifier?(input: {
    prompt: string;
    payload: string;
    timeoutMs: number;
  }): Promise<{ passed: boolean; report: string }>;
  signal: AbortSignal;
}

/** 事件 JSON —— 喂给钩子的那份数据。 */
export function eventPayload(
  hook: CompiledHook,
  deps: ExecutorDeps,
  extra: Record<string, unknown>,
): string {
  return JSON.stringify({
    hookEventName: hook.event,
    sessionId: deps.sessionId,
    cwd: deps.workspaceRoot,
    ...extra,
  });
}

async function runCommandHook(
  hook: CompiledHook,
  deps: ExecutorDeps,
  payload: string,
): Promise<HookRunResult> {
  const { env, stripped } = hookEnv(hook, deps);
  if (stripped.length > 0) {
    // 🔴 第 170 项：保留名被用户占了要**剥离并告警**。
    // 不告警的话，用户覆盖掉 TIDE_SESSION_ID 会让钩子拿到错误的会话号却毫无察觉。
    log.warn("hook.env_reserved_stripped", { hook: hook.name, stripped });
  }

  try {
    const result = await runCommand({
      // 事件 JSON 走 stdin 是生态里的常见做法，但我们的 runCommand 不接 stdin，
      // 所以改走环境变量：`TIDE_HOOK_PAYLOAD`。**这是有意的偏离，写在完工记录里。**
      command: hook.spec.command as string,
      cwd: deps.workspaceRoot,
      shell: hook.spec.shell === "powershell" ? "powershell" : "default",
      timeoutMs: resolveHookTimeoutMs(hook),
      signal: deps.signal,
      env: { ...env, TIDE_HOOK_PAYLOAD: payload },
    });
    const out: HookRunResult = {
      hook,
      exitCode: result.exitCode ?? -1,
      stdout: clip(result.stdout),
      stderr: clip(result.stderr),
    };
    if (result.spawnError !== undefined) {
      // 🔴 钩子**压根没跑起来**。曾经这里只剩 `exitCode: -1`，
      // 被当成"跑了、返回了非零"——一条安全钩子就这么被静默跳过。
      out.problem = `钩子 ${hook.name} 没能启动（命令一个字节都没执行）：${result.spawnError}`;
    } else if (result.timedOut) {
      out.problem = `钩子 ${hook.name} 超时了（${resolveHookTimeoutMs(hook)}ms），按放行处理`;
    }
    return out;
  } catch (err) {
    return {
      hook,
      exitCode: -1,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 跑不起来：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 🔴 第 247 项：**输出格式那一段来自 `model/judge.ts`，不在这里另写一遍。**
 * 这里只留这道门自己的角色描述（它只看事件 JSON，翻不了文件）。
 */
const JUDGE_PROMPT = [
  "你是一道质量门。下面给你一段验收标准和一份事件数据，判断这次操作**能不能放行**。",
  "",
  JUDGE_OUTPUT_CONTRACT,
].join("\n");

async function runPromptHook(
  hook: CompiledHook,
  deps: ExecutorDeps,
  payload: string,
): Promise<HookRunResult> {
  if (deps.smallModel === undefined) {
    // 🔴 Fail loud：没配小模型就说清楚，不静默降级成"总是放行"。
    return {
      hook,
      exitCode: 0,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 是模型判卷类型，但配置里没有 smallModel，跳过了（按放行处理）`,
    };
  }
  try {
    const reply = await callModelOnce({
      provider: deps.smallModel,
      system: JUDGE_PROMPT,
      user: `验收标准：\n${(hook.spec.prompt as string).replace(/\$ARGUMENTS/g, payload)}\n\n事件数据：\n${payload}`,
      signal: deps.signal,
      /**
       * 🔴 **超时走和另外三类同一份判据**（2026-08-04 第四轮审出来的）。
       *
       * 这一行原来没有：command（`:163`）、http（`:257`）、agent（`:315`）三处都调
       * `resolveHookTimeoutMs`，**唯独判卷这类不调**，`callModelOnce` 那时也不收超时。
       * 后果是小模型一挂住，这次工具调用就**无限期挂住**——
       * 而本文件开头声明的「超时 → 放行 + 进 problems」在这条路上一次都没发生过。
       *
       * ⚠️ 原来那条测试（`hooks.test.ts`）只断言查表值是 30000，
       * **没有一条验行为**——典型的「测的是当前实现长什么样」，所以它一直绿着。
       */
      timeoutMs: resolveHookTimeoutMs(hook),
    });
    // 第 247 项：解析走共享契约那一份，别在这儿另写一条正则。
    const verdict = parseJudgeVerdict(reply);
    // 判卷结果映射到同一套退出码语义上：拦下 = 退出码 2。
    return {
      hook,
      exitCode: verdict.passed ? 0 : 2,
      stdout: verdict.passed ? clip(reply) : "",
      stderr: verdict.passed ? "" : clip(verdict.report),
    };
  } catch (err) {
    return {
      hook,
      exitCode: 0,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 判卷失败：${err instanceof Error ? err.message : String(err)}（按放行处理）`,
    };
  }
}

async function runHttpHook(
  hook: CompiledHook,
  deps: ExecutorDeps,
  payload: string,
): Promise<HookRunResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // 🔴 白名单制：只有列进 allowedEnvVars 的才能进 header。
  // 不这么卡的话，一条 header 模板就能把整个环境变量表发到外部地址去。
  for (const name of hook.spec.allowedEnvVars ?? []) {
    const value = process.env[name];
    if (value !== undefined) headers[`x-tide-${name.toLowerCase()}`] = value;
  }

  const timeout = resolveHookTimeoutMs(hook);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const onAbort = (): void => controller.abort();
  deps.signal.addEventListener("abort", onAbort);
  try {
    const response = await fetch(hook.spec.url as string, {
      method: "POST",
      headers,
      body: payload,
      signal: controller.signal,
    });
    const text = clip(await response.text());
    // HTTP 也映射到同一套退出码语义：非 2xx 当作退出码 2（拦下）。
    return response.ok
      ? { hook, exitCode: 0, stdout: text, stderr: "" }
      : { hook, exitCode: 2, stdout: "", stderr: text || `HTTP ${response.status}` };
  } catch (err) {
    return {
      hook,
      exitCode: 0,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 请求失败：${err instanceof Error ? err.message : String(err)}（按放行处理）`,
    };
  } finally {
    clearTimeout(timer);
    deps.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * 第 55 项第三种执行器：**派子助手做完整验证**（阶段 12 接上）。
 *
 * 和 `prompt` 判卷的区别：判卷只看事件 JSON 一眼就下结论；
 * 这个能**自己去翻文件、跑命令**再下结论（"验证单元测试真的跑过了"这种活）。
 *
 * 结果同样映射到那套退出码语义上：不通过 = 退出码 2 = 拦下。
 */
async function runAgentHook(
  hook: CompiledHook,
  deps: ExecutorDeps,
  payload: string,
): Promise<HookRunResult> {
  if (deps.spawnVerifier === undefined) {
    // Fail loud：没接子助手层就说清楚，不静默变成"总是放行"。
    return {
      hook,
      exitCode: 0,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 是 agent 类型，但没接子助手层，跳过了（按放行处理）`,
    };
  }
  try {
    const verdict = await deps.spawnVerifier({
      prompt: (hook.spec.prompt as string).replace(/\$ARGUMENTS/g, payload),
      payload,
      timeoutMs: resolveHookTimeoutMs(hook),
    });
    return verdict.passed
      ? { hook, exitCode: 0, stdout: clip(verdict.report), stderr: "" }
      : { hook, exitCode: 2, stdout: "", stderr: clip(verdict.report) };
  } catch (err) {
    return {
      hook,
      exitCode: 0,
      stdout: "",
      stderr: "",
      problem: `钩子 ${hook.name} 的验证子助手跑失败：${err instanceof Error ? err.message : String(err)}（按放行处理）`,
    };
  }
}

/** 跑一条钩子。 */
export async function runHook(
  hook: CompiledHook,
  deps: ExecutorDeps,
  extra: Record<string, unknown> = {},
): Promise<HookRunResult> {
  const payload = eventPayload(hook, deps, extra);
  switch (hook.spec.type) {
    case HookExecutor.Command:
      return runCommandHook(hook, deps, payload);
    case HookExecutor.Prompt:
      return runPromptHook(hook, deps, payload);
    case HookExecutor.Http:
      return runHttpHook(hook, deps, payload);
    case HookExecutor.Agent:
      return runAgentHook(hook, deps, payload);
    default:
      throw new TideError(ErrorKind.Internal, `不认识的执行器：${String(hook.spec.type)}`);
  }
}

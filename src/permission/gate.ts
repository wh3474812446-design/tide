/**
 * 权限闸的**唯一一份**判定逻辑 —— 第 188 项
 *
 * ## 这个文件为什么存在
 *
 * 2026-07-28 查出来一件事：**子助手完全不走权限层**。
 * 权限判定原先只写在 `core/agent-loop.ts` 的 `checkPermission` 里，
 * 而 `subagent/runner.ts` 有自己一套循环、直接 `tools.execute()`。
 * 结果是第 117 项②那道「父在计划模式就把子助手锁进计划模式」的闸**空转**——
 * 锁上了，但执行锁的那个东西不在那条路上。
 *
 * 第 188 项拍板：子助手的工具调用也要过权限引擎，撞上「要问用户」就借父会话的界面弹窗。
 *
 * 🔴 **判定逻辑必须只有一份。** 两份的必然结局是它们慢慢长歪，
 * 而"歪了"的表现是某条 deny 规则在子助手那边不生效——
 * 这种漏洞不会报错，只会安静地放行。所以主循环和子助手都调这里。
 */

import { log } from "../log/logger.ts";
import type { PermissionDecision, PermissionMode, PermissionRequest } from "../core/port.ts";
import type { ToolCapabilities } from "../core/tool-registry.ts";
import { describeCallForPermission, Verdict, type PermissionEngine } from "./engine.ts";
import { HookEvent } from "../hooks/events.ts";

export interface PermissionGateDeps {
  engine: PermissionEngine;
  capabilities(toolName: string): ToolCapabilities;
  displayName(toolName: string): string;
  /** 第 1.1 项那个一问一答的口子。子助手借的是**父会话的**这一个。 */
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  /**
   * 🔴 第 54 项：`PermissionRequest` / `PermissionDenied` 两个事件的落点。
   * 不传就不发这两个事件（权限判定本身不受影响）。
   *
   * ⚠️ 只认 `dispatch` 一个方法，不认整个 `HookDispatcher`——
   * 权限层没有理由知道钩子系统长什么样，而且这样好打桩。
   */
  hooks?: {
    dispatch(input: {
      event: HookEvent;
      subject?: string;
      argText?: string;
      payload?: Record<string, unknown>;
    }): Promise<{ permission?: "allow" | "deny" | "ask"; reason?: string; problems: string[] }>;
  };
}

export interface GateCall {
  toolName: string;
  argumentsJson: string;
}

export interface GateOptions {
  /**
   * 第 54 项：PreToolUse 钩子代答了 `allow`。
   *
   * 🔴 **这不等于"跳过整个权限闸"**——免疫层和拒绝规则照样生效，理由见下面那段注释。
   */
  hookAllowed?: boolean;
  /**
   * 🔴 第 166 项④：**这条命令是用户自己在输入框敲的**（第 157 项的 `!` 直通）。
   *
   * 决策原文：「你亲手敲的直通命令跳过权限弹窗……与第 26 项那道免疫层不冲突：
   * **关键路径（`.git`、配置目录）仍然照弹**，只是普通命令不再问」。
   *
   * ⚠️ **和 `hookAllowed` 是同一形状、共用同一段判据**（见下面 `allowedBySource`）：
   * 免掉的只是「没有匹配规则」那一档的打扰，**免不掉**免疫层、拒绝规则、危险命令表。
   * 两处各写一遍的话，迟早在"到底谁能跳过什么"上长歪——
   * 而那种歪法的表现是某条 deny 规则在某一条路上安静地失效。
   */
  userTyped?: boolean;
}

/**
 * 过一遍权限闸。
 *
 * @param onBehalfOf 第 188 项：是哪个子助手在要权限。主会话不传。
 *   **必须显示在弹窗上**——用户不知道是谁要动手的话，他批的其实是一张空白支票。
 * @returns `undefined` = 放行；返回字符串 = 被拒，调用方把它当工具结果回给模型。
 */
export async function checkToolPermission(
  deps: PermissionGateDeps,
  call: GateCall,
  mode: PermissionMode,
  onBehalfOf?: string,
  options: GateOptions = {},
): Promise<string | undefined> {
  const caps = deps.capabilities(call.toolName);
  const { argText, writePaths, cwd, detail } = describeCallForPermission(call);

  const decision = deps.engine.decide({
    toolName: call.toolName,
    argText,
    mode,
    readOnlyTool: caps.readOnly,
    writePaths,
    // 第 218 项：命令的真实工作目录要跟着进判定，相对路径靠它才解析得对。
    ...(cwd === undefined ? {} : { cwd }),
  });

  /**
   * 🔴 **钩子代答的 allow 不是免死金牌。**
   *
   * 曾经 `agent-loop.ts` 在钩子返回 `allow` 时**直接 return，整个权限闸都不走**——
   * 而 `core/port.ts` 上 `PermissionRequest.immune` 的注释白纸黑字写着
   * 「关键路径任何模式、**哪怕钩子已放行**也必须弹窗」。一条 PreToolUse 钩子
   * 就能写 `.git/config` 而不弹窗。
   *
   * 现在钩子的 allow 只免掉「没有匹配规则」这一档的打扰，**免不掉**：
   *   - **免疫层**（`immune`）——第 26 项那道最后的闸，谁都跳不过
   *   - **拒绝规则**——第 26 项的跨来源排序是「拒绝 > 询问 > 允许」，
   *     钩子也是一个来源，它的 allow 排在 deny 后面
   */
  /**
   * 🔴 **两个"已经有人放过行了"的来源共用这一段**：钩子代答的 allow（第 54 项）、
   * 和用户自己敲的直通命令（第 166 项④）。
   *
   * 它们免掉的**只有一档**：`Ask` 且**不免疫**——也就是"没有匹配规则，问一句"。
   * 免不掉的三样，任意一条命中就照常往下走：
   *   - **`Deny`**：拒绝规则最大，来源排序是「拒绝 > 询问 > 允许」
   *   - **`immune`**：第 26 项那道最后的闸，关键路径任何模式都要弹窗
   *   - **危险命令表**（第 28 项）：它给的是 `Ask` + `forbidAlways`，
   *     而 `forbidAlways` 的那一档在 `engine` 里是带 `immune: false` 的 `Ask`……
   *     ⚠️ 所以这里**额外挡一次 `forbidAlways`**——不挡的话
   *     `rm -rf` 这种会被当成"没有匹配规则"直接放过去。
   */
  const preApprovedBy =
    options.hookAllowed === true ? "hook" : options.userTyped === true ? "user_typed" : undefined;
  if (preApprovedBy !== undefined) {
    if (decision.verdict === Verdict.Allow) return undefined;
    if (decision.verdict === Verdict.Ask && !decision.immune && !decision.forbidAlways) {
      log.info("permission.pre_approved", {
        by: preApprovedBy,
        tool: call.toolName,
        reason: decision.reason,
      });
      return undefined;
    }
    log.warn("permission.pre_approval_overridden", {
      by: preApprovedBy,
      tool: call.toolName,
      verdict: decision.verdict,
      immune: decision.immune,
      forbidAlways: decision.forbidAlways,
      reason: decision.reason,
    });
    // 落到下面照常走：Deny 直接拒，免疫层和危险命令表照样弹窗。
  }

  if (decision.verdict === Verdict.Allow) return undefined;

  /** 第 54 项：`PermissionDenied` —— 拒绝**发生之后**通知一声。这一档改不了结果。 */
  const notifyDenied = async (why: string, by: string): Promise<void> => {
    if (deps.hooks === undefined) return;
    try {
      const out = await deps.hooks.dispatch({
        event: HookEvent.PermissionDenied,
        subject: call.toolName,
        argText,
        payload: { tool: call.toolName, argText, reason: why, deniedBy: by },
      });
      for (const problem of out.problems) log.warn("hook.permission_denied_problem", { problem });
    } catch (err) {
      // 通知类钩子塌了不该把"已经拒绝"这件事搅乱。
      log.warn("hook.permission_denied_dispatch_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (decision.verdict === Verdict.Deny) {
    log.warn("permission.denied", {
      tool: call.toolName,
      reason: decision.reason,
      ...(onBehalfOf === undefined ? {} : { subagent: onBehalfOf }),
    });
    await notifyDenied(decision.reason, "rule");
    return (
      `[permission_denied] 这个操作被权限系统拒绝了：${decision.reason}\n` +
      `别再用同样的参数重试——换个做法，或者告诉用户你需要什么权限。`
    );
  }

  /**
   * ── 🔴 第 54 项：`PermissionRequest` —— 钩子可以**整体代答** ──
   *
   * 决策原文：「**权限请求钩子可整体代答**」。落点只能在这里：
   * 走到这一步说明规则没给出结论、要去问用户了，代答替掉的就是这一问。
   *
   * 🔴 **免疫层跳不过去，这一档也不例外。**
   * `core/port.ts` 上 `PermissionRequest.immune` 的注释白纸黑字写着
   * 「关键路径任何模式、**哪怕钩子已放行**也必须弹窗」——
   * 所以 `immune` 时**连问都不问钩子**，直接去弹窗。
   * （P0-3 就是这么破的：钩子返回 allow 曾经整条跳过权限闸。）
   *
   * ⚠️ 危险命令（`forbidAlways`）**仍然可以被钩子代答放行**——
   * 这和上面 `hookAllowed` 那条路的口径**保持一致**，不在这里单开一套。
   * 要改就两处一起改，别让同一件事在两条路上有两种结果。
   */
  if (deps.hooks !== undefined && !decision.immune) {
    let answered: { permission?: "allow" | "deny" | "ask"; reason?: string } | undefined;
    try {
      const out = await deps.hooks.dispatch({
        event: HookEvent.PermissionRequest,
        subject: call.toolName,
        argText,
        payload: {
          tool: call.toolName,
          argText,
          reason: decision.reason,
          ...(onBehalfOf === undefined ? {} : { subagent: onBehalfOf }),
        },
      });
      for (const problem of out.problems) log.warn("hook.permission_request_problem", { problem });
      answered = out;
    } catch (err) {
      // fail-open 到"照常问用户"——**不是**放行。钩子塌了绝不能变成自动同意。
      log.warn("hook.permission_request_dispatch_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (answered?.permission === "allow") {
      log.info("permission.hook_answered_allow", { tool: call.toolName });
      return undefined;
    }
    if (answered?.permission === "deny") {
      const why = answered.reason ?? "钩子代答了拒绝";
      log.warn("permission.hook_answered_deny", { tool: call.toolName, reason: why });
      await notifyDenied(why, "hook");
      return (
        `[permission_denied] 这个操作被一条钩子拒绝了：${why}\n` +
        `别再用同样的参数重试——换个做法，或者告诉用户你需要什么权限。`
      );
    }
    // `ask` 或者没意见 → 照常往下走去问用户。
  }

  // Ask：走第 1.1 项那个一问一答的口子。
  const displayName = deps.displayName(call.toolName);
  const request: PermissionRequest = {
    ...deps.engine.toRequest(call.toolName, displayName, argText, decision),
    ...(detail === undefined ? {} : { detail }),
  };

  const finalRequest: PermissionRequest =
    onBehalfOf === undefined
      ? request
      : {
          ...request,
          // 第 188 项②：标明是哪个子助手在要。
          summary: `［子助手 ${onBehalfOf}］${request.summary}`,
          detail: { ...request.detail, subagent: onBehalfOf },
        };

  /**
   * 🔴 T-2：**没人能问的时候一律拒，不能放行、也不该抛 TypeError。**
   *
   * 这条性质**原来只存在于一条测试的标题和注释里**，代码里根本没有：
   * 下面那行直接 `await deps.requestPermission(...)`，装配漏接时抛的是
   * `TypeError: deps.requestPermission is not a function`——
   * 模型收到的是一句莫名其妙的内部错误，用户更看不出发生了什么。
   *
   * 而那条测试自己传了 `requestPermission: async () => "deny"`，
   * **答案是喂进去的**，所以它既没验到这条性质、也没发现这条性质不存在。
   *
   * 审查当天做过一次反向验证：把权限闸改成「没人能问就放行」，**919 个测试全过**。
   * 这里补的就是那道闸——`deps` 上没有可用的审批入口时，按**拒绝**处理并说清原因。
   */
  if (typeof deps.requestPermission !== "function") {
    log.warn("permission.no_ui", { tool: call.toolName });
    return (
      `[permission_denied] 这个操作需要用户确认，但当前没有可用的审批入口` +
      `（界面没接上），因此按拒绝处理。这是 Tide 自己的装配问题，请报告。`
    );
  }

  const answer = await deps.requestPermission(finalRequest);

  if (answer === "deny") {
    await notifyDenied("用户拒绝了这次操作", "user");
    return (
      `[permission_denied] 用户拒绝了这次操作。别再用同样的参数重试——` +
      `换个做法，或者问清楚用户想怎么做。`
    );
  }

  if (answer === "allow_always") {
    // 第 28 项：危险命令表上的不给「一直允许」，这里再兜一道。
    if (decision.forbidAlways) {
      log.warn("permission.always_refused", { tool: call.toolName, reason: decision.reason });
    } else if (decision.rulePattern) {
      deps.engine.grantAlways(decision.rulePattern);
    }
  }

  return undefined;
}

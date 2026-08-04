/**
 * 给钩子进程的环境变量 —— 第 170 项
 *
 * ## 四个保留名
 *
 *   `TIDE_HOOK_EVENT`      这次是什么事件
 *   `TIDE_HOOK_NAME`       这条钩子叫什么（排查用）
 *   `TIDE_SESSION_ID`      会话号
 *   `TIDE_WORKSPACE_ROOT`  工作区根
 *
 * ## 🔴 用户写同名值要**剥离并告警**（第 170 项原文点名）
 *
 * 决策原文的理由：**"否则用户覆盖掉 `TIDE_SESSION_ID` 会让钩子拿到错误的会话号
 * 却毫无察觉"**。
 *
 * 注意这里"剥离"是指**用户那份被丢掉、我们的值胜出**，不是反过来。
 * 而且必须告警——静默剥离和静默覆盖一样坏：用户以为自己设的值生效了。
 */

import type { CompiledHook } from "./config.ts";

/** 🔴 这四个名字用户不能占。 */
export const RESERVED_ENV_NAMES: readonly string[] = [
  "TIDE_HOOK_EVENT",
  "TIDE_HOOK_NAME",
  "TIDE_SESSION_ID",
  "TIDE_WORKSPACE_ROOT",
];

export interface HookEnvResult {
  env: Record<string, string>;
  /** 🔴 被剥掉的保留名。**调用方必须告警**，不许静默。 */
  stripped: string[];
}

export function hookEnv(
  hook: CompiledHook,
  deps: { sessionId: string; workspaceRoot: string },
): HookEnvResult {
  const stripped: string[] = [];
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(hook.spec.env ?? {})) {
    if (RESERVED_ENV_NAMES.includes(key)) {
      stripped.push(key);
      continue;
    }
    env[key] = value;
  }

  // 我们的值最后写，保证一定胜出。
  env["TIDE_HOOK_EVENT"] = hook.event;
  env["TIDE_HOOK_NAME"] = hook.name;
  env["TIDE_SESSION_ID"] = deps.sessionId;
  env["TIDE_WORKSPACE_ROOT"] = deps.workspaceRoot;

  return { env, stripped };
}

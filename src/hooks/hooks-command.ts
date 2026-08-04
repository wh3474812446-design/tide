/**
 * `/hooks` —— 第 85 项清单里的那一条
 *
 * 看配了哪些钩子、挂在什么事件上、有没有配错。
 *
 * 🔴 **两类东西必须显眼**：
 *   ① 配置解析出的问题（钩子配错的典型症状是"安静地不触发"）
 *   ② 挂在**永远不会触发**的事件上的钩子（第 54 项那批留空的事件）
 * 不说的话，用户会一直等一个永远不来的回调。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import type { HookDispatcher } from "./dispatcher.ts";
import { NEVER_FIRED } from "./events.ts";

export interface HooksCommandDeps {
  dispatcher: HookDispatcher;
  /** 加载时攒下的问题。 */
  problems: readonly string[];
}

export function makeHooksCommand(deps: HooksCommandDeps): SlashCommand {
  return {
    name: "hooks",
    summary: "看配了哪些钩子",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const hooks = deps.dispatcher.list();
      const lines: string[] = [];

      if (hooks.length === 0) {
        lines.push(
          "一条钩子都没配。",
          "",
          "钩子写在用户配置的 `hooks` 段里，比如：",
          '  "hooks": { "PostToolUse": [ { "matcher": "write_file|edit_file",',
          '      "hooks": [ { "type": "command", "command": "npm run lint" } ] } ] }',
          "",
          "退出码 2 的钩子能**拦下**这次操作，错误文本会紧跟工具结果回灌给模型（第 42 项）。",
          "",
          "⚠️ 项目配置里的钩子**不会被加载**——任意仓库都能在你机器上跑代码太危险（第 59 项）。",
        );
      } else {
        lines.push(`配了 ${hooks.length} 条钩子：`, "");
        for (const hook of hooks) {
          const tags: string[] = [hook.spec.type];
          if (hook.spec.if !== undefined) tags.push(`if ${hook.spec.if}`);
          if (hook.spec.once === true) tags.push("只跑一次");
          /**
           * 🔴 P1-q：`async` **解析了但没接**——钩子照样是同步跑的。
           *
           * 曾经这里直接标「后台跑」，那是**界面主动给了一个假的肯定答复**：
           * 用户看到这四个字，会以为自己那条慢钩子不阻塞回合了。
           * 比静默忽略更坏——静默忽略至少不会骗人。
           */
          if (hook.spec.async === true) tags.push("async（写了但没生效，仍然同步跑）");
          const what =
            hook.spec.command ?? hook.spec.url ?? hook.spec.prompt?.slice(0, 40) ?? "（没写内容）";
          lines.push(`  ${hook.event}  [${tags.join("｜")}]  来自${hook.source}`);
          lines.push(`      ${what}`);
          const why = NEVER_FIRED[hook.event];
          if (why !== undefined) {
            // 挂在永远不触发的事件上——不说的话用户会一直等。
            lines.push(`      ⚠️ 这个事件当前永远不会触发：${why}`);
          }
        }
      }

      if (deps.problems.length > 0) {
        lines.push("", `⚠️ 有 ${deps.problems.length} 处问题：`);
        for (const problem of deps.problems) lines.push(`  - ${problem}`);
      }

      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

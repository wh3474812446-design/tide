/**
 * `/trust` —— 第 59 项信任双门的手动入口
 *
 * 首启向导（第 97 项第三步）会问一次，但那只覆盖第一个工作区。
 * 换个项目、或者当时选了不信任，都得有个地方能改。
 *
 * 🔴 **被挡下的东西要列出来**。用户敲 `/trust` 的典型场景就是
 * "我配的钩子怎么不响"——直接告诉他挡了什么，比让他自己猜快得多。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "../commands/commands.ts";
import type { TrustBlock, TrustStore } from "./trust.ts";

export interface TrustCommandDeps {
  store: TrustStore;
  workspaceRoot: string;
  /** 这次启动被信任闸挡下了什么。 */
  blocks: readonly TrustBlock[];
}

export function makeTrustCommand(deps: TrustCommandDeps): SlashCommand {
  return {
    name: "trust",
    summary: "信任当前目录，让它的钩子和外部工具能加载",
    kind: CommandKind.Local,
    run(args): CommandOutcome {
      const arg = args.trim().toLowerCase();
      const trusted = deps.store.isTrusted(deps.workspaceRoot);

      if (arg === "list") {
        const dirs = deps.store.list();
        return {
          kind: "notice",
          text:
            dirs.length === 0
              ? "还没信任任何目录。"
              : `信任了这些目录：\n${dirs.map((d) => `  ${d}`).join("\n")}`,
        };
      }

      if (arg === "revoke") {
        if (!deps.store.revoke(deps.workspaceRoot)) {
          return {
            kind: "notice",
            text:
              `${deps.workspaceRoot} 不在信任列表里。\n` +
              `（如果它仍然被信任，说明是**父目录**被信任了——去那一级撤。敲 /trust list 看全部。）`,
          };
        }
        return {
          kind: "notice",
          text: "撤销了。下次启动起，这个目录的钩子和外部工具不再加载。",
        };
      }

      if (arg !== "" && arg !== "on") {
        return { kind: "error", text: "只认 `/trust`、`/trust list`、`/trust revoke`。" };
      }

      if (trusted && arg === "") {
        const lines = [
          `✓ 已经信任这个目录了：${deps.workspaceRoot}`,
          "",
          "所以它的钩子、外部工具、插件里会跑代码的部分都会加载。",
          "撤销：`/trust revoke`",
        ];
        return { kind: "notice", text: lines.join("\n") };
      }

      deps.store.trust(deps.workspaceRoot);
      const lines = [
        `✓ 信任了：${deps.workspaceRoot}`,
        "",
        "**下次启动生效**——这一次已经跑过加载了，现在再去启动那些东西不安全",
        "（你是看着它们被挡下的名单才决定信任的，中途放行等于跳过了你的判断）。",
      ];
      if (deps.blocks.length > 0) {
        lines.push(
          "",
          "下次会加载的：",
          ...deps.blocks.map((b) => `  ${b.what}（${b.count} 个）`),
        );
      }
      return { kind: "notice", text: lines.join("\n") };
    },
  };
}

/** 没信任时给用户看的那段说明。启动时打一次。 */
export function trustHint(blocks: readonly TrustBlock[], workspaceRoot: string): string | undefined {
  if (blocks.length === 0) return undefined;
  const items = blocks.map((b) => `${b.what}（${b.count} 个）`).join("、");
  return [
    `⚠️ 这个目录没授信任，**没有加载**：${items}`,
    `   ${workspaceRoot}`,
    `   要用就敲 /trust。这道门防的是「clone 一个仓库，它的配置就在你机器上跑起来了」。`,
  ].join("\n");
}

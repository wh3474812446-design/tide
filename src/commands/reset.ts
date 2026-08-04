/**
 * `/reset` —— 清空账号和模型，重起进首启向导（第 254 项）
 *
 * ## 🔴 它**备份**，不删
 *
 * 密钥是这台机器上**唯一的一份**——粘进 `credentials.json` 之后哪儿都没有副本，
 * 删掉就得回各家控制台重新生成。而「清空重来」这个动作本身很容易手滑触发。
 *
 * 所以这里一律把两个文件**改名**成 `<原名>.bak-<时间戳>`：
 * 后悔了把文件名改回去就全回来了。
 * 时间戳进文件名是为了不覆盖上一次的备份——连着 reset 两次，
 * 固定后缀会让第一份备份被第二次悄悄盖掉。
 *
 * ## 为什么要重起
 *
 * 首启向导走 Node 的 `readline`（`app/onboarding.ts`），而这会儿 stdin 归 Ink 管。
 * 两个都要原始模式的东西抢同一个 stdin，表现是按键被吞或者回显错乱。
 * 所以走和 `/resume` 一样的路：界面记一笔就退出，收摊之后 re-exec——
 * 那一次启动 `needsOnboarding()` 为真，向导自己就跑起来了。
 *
 * ⚠️ **不去"命令"新进程进向导**，判据仍然是 `needsOnboarding()` 读文件。
 * 硬传一个"请进向导"的旗标的话，万一备份没成功，就会出现
 * 「文件其实还在、却硬跑了一遍向导」——那会把好配置覆盖掉。
 */

import { existsSync } from "node:fs";
import { paths } from "../paths.ts";
import {
  backupConfigFiles,
  backupStamp,
  readUserSettingsRaw,
  tableOf,
} from "../config/settings-write.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

export function makeResetCommand(deps: {
  /** 现在几点——测试要能钉住备份文件名。 */
  now(): Date;
}): SlashCommand {
  const doReset = (): CommandOutcome => {
    let moved: string[];
    try {
      moved = backupConfigFiles(backupStamp(deps.now()));
    } catch (err) {
      /**
       * 🔴 **这里不许自己下"配置还是原样"的结论**（2026-08-04 第四轮审出来的 P0）。
       *
       * 原来这句话是硬编码的，而 `/reset` 要挪**两个**文件——
       * 第一个挪走了、第二个挪不动时，配置根本不是原样。
       * 现在"到底动没动"由 `backupConfigFiles` 回滚之后**自己在 message 里说**，
       * 这一层只负责把它原样转出去。
       */
      return {
        kind: "error",
        text: `没能清空：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (moved.length === 0) {
      // 本来就没有配置——那就没什么可清的，也不用重起。
      return { kind: "notice", text: "本来就没有配置文件，没什么可清的。" };
    }

    /**
     * 🔴 **备份路径必须说出来**，而且要在重起之前说。
     * 重起会把屏幕清掉，所以这句话得跟着 `restart` 一起交给界面——
     * 界面那边先 push 进历史再退出。
     */
    return {
      kind: "restart",
      notice: [
        "✅ 配置已经备份走了，Tide 这就重起进首启向导。",
        ...moved.map((f) => `   · ${f}`),
        "",
        "🔴 密钥没有被删，只是改了名。想找回来：把上面那些文件名末尾的 `.bak-…` 去掉。",
      ].join("\n"),
    };
  };

  return {
    name: "reset",
    summary: "清空账号和模型，重新走一遍配置向导",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const raw = readUserSettingsRaw();
      const models = Object.keys(tableOf(raw, "models"));
      const providers = Object.keys(tableOf(raw, "providers"));
      const hasCreds = existsSync(paths.credentialsFile);

      if (models.length === 0 && providers.length === 0 && !hasCreds) {
        return { kind: "notice", text: "本来就没有配置，直接跑 `tide` 就会进向导。" };
      }

      /**
       * 🔴 **二次确认，并且把要动的东西逐条列出来**。
       *
       * 只说"确定要清空吗"是不够的——用户此刻未必记得配过几个账号、
       * 哪些模型挂在哪。列出来才谈得上"知情同意"。
       */
      return {
        kind: "picker",
        picker: {
          title: "清空配置，重新走一遍向导？",
          subtitle: [
            `会被备份走（不是删除）的东西：`,
            ...(models.length > 0 ? [`  · ${models.length} 个模型：${models.join("、")}`] : []),
            ...(providers.length > 0
              ? [`  · ${providers.length} 个账号：${providers.join("、")}`]
              : []),
            ...(hasCreds ? ["  · 🔑 所有密钥（credentials.json）"] : []),
            "",
            "两个文件会改名成 `<原名>.bak-<时间戳>`，改回去就能恢复。",
            "⚠️ 确认之后 Tide 会立刻重起，当前这个会话就不接着聊了（存档还在）。",
          ].join("\n"),
          options: [
            { value: "no", label: "算了", hint: "什么都不动" },
            { value: "yes", label: "清空并重新配置", hint: "备份现有配置，然后重起进向导" },
          ],
          onChoose: (v: string): CommandOutcome =>
            v === "yes" ? doReset() : { kind: "notice", text: "没动任何东西。" },
          onCancel: () => {},
        },
      };
    },
  };
}

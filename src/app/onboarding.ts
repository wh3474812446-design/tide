/**
 * 首启向导 —— 第 97 项
 *
 * 第 97 项定的三步：
 *   ① 引导填密钥（第 79 项）
 *   ② 问要不要帮忙配 Shift+Enter（第 38 项）
 *   ③ 信任目录确认（配合第 59 项的信任双门）
 *
 * 🔴 这个向导原本排在阶段 13 收尾，**2026-07-27 提到了关键路径**——
 * 明确「先不配密钥 api，都不要配，我打开 tide 自己填密钥」，
 * 于是它成了第一次打开 Tide 的必经入口。
 *
 * 形态：**纯行内问答**，不用 Ink。理由是它跑在界面起来之前，
 * 而且一次性走完就不再出现，没必要为它引入渲染层。
 */

import { createInterface } from "node:readline/promises";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";
import type { ModelConfig, Settings } from "../config/settings.ts";
import { backupStamp, patchUserSettings, tableOf } from "../config/settings-write.ts";
import { CUSTOM_PRESET_KEY, MODEL_PRESETS } from "../config/model-presets.ts";
import { saveApiKey } from "../config/credentials.ts";
import { TrustStore } from "../trust/trust.ts";
import {
  formatTerminalProbe,
  probeTerminal,
  parseWindowsTerminalSettings,
  shiftEnterBoundIn,
  windowsTerminalSettingsFile,
} from "./terminal-probe.ts";

/**
 * 常见服务商的接入信息，省得让人去翻文档。
 *
 * 🔴 **第 255 项：这张表挪到 `config/model-presets.ts` 了，向导和 `/addmodel` 共用一份。**
 * 两处各写一遍的话，"向导里能选的厂商"和"会话里能加的厂商"会慢慢分叉。
 *
 * ⚠️ **第 255 项覆盖了第 213 项**：那一条（2026-07-31）把预设砍到只剩
 * DeepSeek 和「别的」两档，而 2026-08-04 明确要求反过来——
 * 「把所有国内模型都配好一个直接粘 api 就能用的地方」。理由见那个文件的文件头。
 */
const PRESETS = MODEL_PRESETS;

export interface OnboardingResult {
  completed: boolean;
  settingsPath: string;
}

/**
 * 上下文窗口的下界。
 *
 * 挑 1000 不是因为 1000 有什么魔力，而是**任何比它小的数都不可能是真的**——
 * 系统提示词自己就不止这么多。有这条线，负数和手滑打成 `12` 都会被挡下来。
 */
const MIN_CONTEXT_WINDOW = 1000;

/**
 * 🔴 第 254 项：**读／写配置文件走 `config/settings-write.ts` 那一份**。
 *
 * 这里原来有自己的 `readJson` / `writeJson`。2026-08-04 加 `/provider`、
 * `/addmodel`、`/reset` 时需要同样的语义（读原样 → 只改一个键 → 写回），
 * 与其造第二份，不如把这一份挪到 `config/` 层共用——
 * 那段语义里最要紧的**「绝不整份覆盖」**是 07-31 那场真实事故换来的，
 * 分成两份的话，下一次改动只会改到其中一份。
 */

/** 判断要不要跑向导：一个模型都没配就要跑。 */
export function needsOnboarding(settings: Settings): boolean {
  return Object.keys(settings.models).length === 0 || settings.defaultModel === undefined;
}

export async function runOnboarding(workspaceRoot: string): Promise<OnboardingResult> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let inputClosed = false;
  rl.once("close", () => {
    inputClosed = true;
  });
  /**
   * 输入被 Ctrl+D 或管道提前关闭时，`rl.question()` 的 Promise 不会 settle。
   * 顶层 await 会挂住，Node 最终只打一条 "unsettled top-level await" 并退 13。
   * 这既不是用户能看懂的提示，也把「没配成」伪装成了内部异常。
   * 这里把关闭变成明确的错误，交给 CLI 顶层的错误出口说明下一步。
   */
  const askRaw = (prompt: string): Promise<string> => {
    const closedError = (): TideError =>
      new TideError(ErrorKind.Configuration, "配置向导需要交互输入，但输入已经结束（stdin 关闭）", {
        guidance: "请在终端里运行 `tide setup`，按提示回答。非交互环境请先写好 settings.json 和 credentials.json。",
      });
    if (inputClosed) return Promise.reject(closedError());
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const onClose = (): void => {
        if (settled) return;
        settled = true;
        reject(closedError());
      };
      rl.once("close", onClose);
      rl.question(prompt).then(
        (value) => {
          if (settled) return;
          settled = true;
          rl.off("close", onClose);
          resolve(value);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          rl.off("close", onClose);
          reject(err);
        },
      );
    });
  };
  const ask = async (prompt: string, fallback = ""): Promise<string> => {
    const answer = (await askRaw(prompt)).trim();
    return answer === "" ? fallback : answer;
  };
  const confirm = async (prompt: string, defaultYes = true): Promise<boolean> => {
    const suffix = defaultYes ? "[Y/n] " : "[y/N] ";
    const answer = (await askRaw(`${prompt} ${suffix}`)).trim().toLowerCase();
    if (answer === "") return defaultYes;
    return answer === "y" || answer === "yes" || answer === "是";
  };

  try {
    process.stdout.write(
      [
        "",
        "  ╭───────────────────────────────────────╮",
        "  │  Tide —— 第一次启动，先配三件事       │",
        "  ╰───────────────────────────────────────╯",
        "",
        `  配置会写到：${paths.userSettingsFile}`,
        `  密钥单独存：${paths.credentialsFile}`,
        "",
      ].join("\n"),
    );

    // ── 第一步：模型和密钥（第 79 项）──
    process.stdout.write("【1/3】配一个模型\n\n");
    PRESETS.forEach((p, i) => {
      process.stdout.write(`  ${i + 1}. ${p.label}\n     ${p.hint}\n`);
    });
    process.stdout.write("\n");

    const choice = Number.parseInt(await ask("  选一个（输数字，默认 1）：", "1"), 10);
    const preset = PRESETS[Number.isFinite(choice) && choice >= 1 && choice <= PRESETS.length ? choice - 1 : 0];
    if (!preset) throw new Error("选项越界");

    /**
     * 🔴 **第 255 项：选了预设就不再逐项追问，直接进密钥。**
     *
     * 要的是「配完 api 直接能用」。原来这里对**每一项**都问一遍
     * （名字／地址／模型名／窗口），虽然每项都能回车用默认值，
     * 但首次启动连按四次回车这件事本身就在说"你还得懂这些"。
     *
     * 地址、模型名、窗口预设里都有；**想换模型名进去之后 `/model` 里能换**
     * （而且那条路是实时从接口拉的，不会过期）。
     *
     * 「别的（自己填接口地址）」那一档照旧逐项问——它本来就没有默认值可用。
     */
    const isCustom = preset.key === CUSTOM_PRESET_KEY;
    if (!isCustom) {
      process.stdout.write(
        `\n  已经帮你填好了：${preset.baseUrl}\n` +
          `  模型 ${preset.model} · 窗口 ${preset.contextWindow.toLocaleString()}` +
          `${preset.vision ? " · 能看图" : ""}\n` +
          `  （想换模型名：进去之后用 /model，那儿是实时从接口拉的）\n\n`,
      );
    }

    const alias = isCustom ? await ask(`  给它起个名字（默认 ${preset.key}）：`, preset.key) : preset.key;
    const baseUrl = isCustom
      ? await ask(`  接口地址（必填）：`, preset.baseUrl)
      : preset.baseUrl;
    const model = isCustom ? await ask(`  模型名（必填）：`, preset.model) : preset.model;
    const windowInput = isCustom
      ? await ask(`  上下文窗口有多大（默认 ${preset.contextWindow}）：`, String(preset.contextWindow))
      : String(preset.contextWindow);
    /**
     * 🔴 **要有下界**：`parseInt(...) || preset` 只挡得住"填的不是数字"。
     *
     * 填 `-5` 的话 `-5` 是真值，直接原样写进配置。之后
     * `ratio = usedTokens / contextWindow` 全是负数——
     * 状态条百分比、预警线、压缩线**一起失效**，而且没有任何一处会报错。
     * 原来的测试只覆盖了"填非数字"，负数这一档漏了。
     */
    const parsedWindow = Number.parseInt(windowInput, 10);
    const contextWindow =
      Number.isFinite(parsedWindow) && parsedWindow >= MIN_CONTEXT_WINDOW
        ? parsedWindow
        : preset.contextWindow;
    if (Number.isFinite(parsedWindow) && parsedWindow < MIN_CONTEXT_WINDOW) {
      // Fail loud：悄悄换成默认值的话，用户会以为自己填的那个数生效了。
      process.stdout.write(
        `  ⚠ ${parsedWindow} 太小了（至少 ${MIN_CONTEXT_WINDOW}），按默认的 ${preset.contextWindow} 算。\n`,
      );
    }

    if (baseUrl === "" || model === "") {
      process.stdout.write("\n  ✗ 接口地址和模型名都不能空。重新跑一次 tide 再来。\n\n");
      return { completed: false, settingsPath: paths.userSettingsFile };
    }

    /**
     * 🔴 第 214 项：这个标记决定**读文件工具能不能读图**。
     * 标了 true 才把图直接递给模型；没标就当场报错——
     * 把 `image_url` 发给没有视觉的模型会被服务端拒掉整条请求。
     * 预设自己知道的就不问（DeepSeek 看不了图）；自己填地址那档只有用户知道。
     */
    const hasVision =
      preset.askVision === true
        ? /^(y|yes|是)$/i.test((await ask("  这个模型能看图吗（y/N）：", "n")).trim())
        : preset.vision;

    /**
     * 🔴 **第 207 项：这里原来写的是「密钥不会显示在屏幕上」——那是句假话。**
     *
     * 下面 `ask()` 走的就是普通 `rl.question`，`output` 是 `process.stdout`，
     * 这条路上没有掩码（没有 `_writeToOutput` 覆盖、没有 `terminal: false`），
     * Node 的 readline 在 TTY 下**默认回显**——密钥是明晃晃打在屏幕上的。
     *
     * 程序对用户撒谎比不做掩码本身更糟：用户会据此判断"周围有人也没关系"。
     * **在做出来之前先说实话。**
     *
     * ⚠️ **2026-08-01 更正：原来这里写的是「全项目没有任何掩码实现」，已经不成立**——
     * 第 231 项给 `/key` 做了掩码（`ui/app.ts` 的 `mask` 档 + `commands/key.ts`）。
     * **但那是另一条路**：`/key` 走的是 Tide 自己画的 Ink 输入框，
     * 而向导走 Node `readline`，两者一个组件都不共用。
     * 所以对**向导**来说这句「掩码还没做」仍然是实话，
     * 只是不能再说"全项目没有"——那会让人以为要从零写一个。
     */
    process.stdout.write("\n  ⚠ 提醒：输入会显示在屏幕上（掩码还没做），注意旁边有没有人。\n");
    const apiKey = await ask("  密钥：");

    const modelConfig: ModelConfig = {
      model,
      baseUrl,
      contextWindow,
      ...(hasVision ? { vision: true } : {}),
    };

    patchUserSettings((raw) => {
      raw["models"] = { ...tableOf(raw, "models"), [alias]: modelConfig };
      raw["defaultModel"] = alias;
    });

    if (apiKey !== "") {
      // 🔴 第 231 项：写密钥走 `credentials.ts` 那一份（它管权限位，也管热重载缓存）。
      // 这里原来自己拼了一份，`/key` 一来就会有第二份——改权限位时漏一处就静默留着 0644。
      saveApiKey(alias, apiKey);
      process.stdout.write("  ✓ 模型和密钥都存好了。\n\n");
    } else {
      process.stdout.write(
        `  ⚠ 没填密钥。之后手动写进 ${paths.credentialsFile} 的 apiKeys.${alias}。\n\n`,
      );
    }

    // 第 55 / 83 项那两个位置：告诉他有这回事，但不逼他现在填。
    process.stdout.write(
      [
        // 🔴 这里原来写的是「另外两个位置」，而底下只列了一个：
        //    另一个是 visionModel，第 214 项已经把它删掉了——条目删了、数字没跟着改。
        "  另外一个位置先空着，以后想配再说：",
        "    · smallModel  —— 便宜小模型，用在权限前缀提取、钩子判卷、记忆召回（第 156 项）",
        "",
      ].join("\n"),
    );

    // ── 第二步：Shift+Enter（第 38 项）+ 终端能力探测（第 171 项）──
    process.stdout.write("【2/3】多行输入\n\n");

    /**
     * 🔴 第 171 项：诊断出口**并入这一步**，决策原文的理由——
     * 「帮你配 Shift+Enter 之前，**得先知道终端是什么、当前能不能区分**；
     * 第 38 项那条『自动配置失败必须明确报出来』正需要它来判断」。
     *
     * 所以先摆状态、再问要不要配。顺序反过来就变成"先动手再告诉你现状"。
     */
    process.stdout.write(`${formatTerminalProbe(probeTerminal()).join("\n")}\n\n`);

    const isWindowsTerminal = process.env["WT_SESSION"] !== undefined;
    if (isWindowsTerminal) {
      process.stdout.write(
        [
          "  Windows Terminal 默认不区分 Shift+Enter 和 Enter，要加一条按键绑定才能换行。",
          "  Tide 可以帮你写进 Windows Terminal 的设置文件。",
          "",
        ].join("\n"),
      );
      const wantBinding = await confirm("  要现在配吗？");
      if (wantBinding) {
        const result = configureShiftEnter();
        // 🔴 第 38 项：**自动配置失败必须明确报出来并给手动办法**，不能静默失败。
        process.stdout.write(
          result.ok
            ? `  ✓ 已写进 ${result.file}。重开一个标签页生效。\n` +
                /**
                 * 🔴 **写回会丢注释，这件事必须说出来**（2026-08-04 第四轮）。
                 * 不说的话用户下次打开 WT 设置，会以为是自己弄丢的、或者 WT 出了问题。
                 * 备份路径也一起给——那是找回来的唯一线索。
                 */
                (result.backup === undefined
                  ? "\n"
                  : `    原文件备份成 ${result.backup}\n` +
                    `    注意：写回时 WT 设置里的注释会丢掉（我们只认 JSON），\n` +
                    `    想找回注释就去看那份备份。\n\n`)
            : `  ✗ 没配成：${result.error}\n` +
                `    手动办法：打开 Windows Terminal 设置 → 操作 → 新增，\n` +
                `    命令选「输入文本」，内容填 \\n，按键设为 shift+enter。\n\n`,
        );
      } else {
        process.stdout.write("  跳过了。之后想配就重跑 `tide setup`。\n\n");
      }
    } else {
      process.stdout.write("  不是 Windows Terminal，这一步跳过。\n\n");
    }

    // ── 第三步：信任这个目录（第 59 项的信任双门）──
    process.stdout.write("【3/3】信任目录\n\n");
    process.stdout.write(
      [
        `  当前工作区：${workspaceRoot}`,
        "",
        "  Tide 会读这个目录里的项目配置（.tide/settings.json）。",
        // ⚠️ 向导走 Node readline，是纯文本输出，写 markdown 用户看到的就是星号。
        "  🔴 但里面「会跑代码的东西」（钩子、外部工具）需要你单独授信任才会加载——",
        "     防的是「clone 一个仓库，它的配置就在你机器上执行了」。",
        "",
      ].join("\n"),
    );
    const trusted = await confirm("  信任这个目录吗？", false);
    if (trusted) {
      // 走同一个 `TrustStore`——路径归一、父目录继承这些规则只该有一份实现。
      // 早先这里自己读写那个 JSON，和第⑥块的信任模块是两份逻辑，迟早对不上。
      new TrustStore().trust(workspaceRoot);
      process.stdout.write("  ✓ 记下了。\n\n");
    } else {
      process.stdout.write("  好，只读纯文本配置，不加载会跑代码的东西。\n\n");
      process.stdout.write("  以后想信任，在那个目录里敲 /trust。\n\n");
    }

    /**
     * 🔴 **没填密钥就不许说"配好了"**（2026-07-31 审出来的）。
     *
     * 密钥那一问默认是空串，于是**一路回车走完向导**是一条必然踩到的路径：
     * 向导把 settings 写好、打印「配好了。开始干活吧。」，
     * 紧接着 `startInteractive` 重读配置——`needsOnboarding` 已经是 false
     * （models 有了、defaultModel 有了）——`buildProvider` 一头撞上
     * `credentials.ts` 的「模型「x」没有可用的密钥」，进程退出码 1。
     *
     * **默认路径必然以报错收场，而收场前那句话说的是"配好了"。**
     * 现在如实说，并且把话说到能动手为止（给出文件路径和字段名）。
     */
    if (apiKey === "") {
      process.stdout.write(
        [
          "  ⚠ 模型配好了，但没有密钥，现在还跑不起来。",
          "",
          `  把密钥写进：${paths.credentialsFile}`,
          `      { "apiKeys": { "${alias}": "你的密钥" } }`,
          "",
          "  或者再跑一次 `tide setup`，这次在「密钥」那一问填上。",
          "  填好之后 `tide doctor` 自检一下。",
          "",
        ].join("\n"),
      );
      log.info("onboarding.completed_without_key", { alias, model, trusted });
      /**
       * 仍然算 `completed: true`：向导本身**确实走完了**，配置也真写进去了。
       * 报成 false 会让调用方以为"用户中途退出"，从而不提示他去补密钥——
       * 而这里最要紧的恰恰是把补密钥的办法说清楚。
       * 起不起得来交给 `buildProvider` 那条既有的报错路径去判，那里的话是准的。
       */
      return { completed: true, settingsPath: paths.userSettingsFile };
    }

    process.stdout.write("  配好了。开始干活吧。\n\n");
    log.info("onboarding.completed", { alias, model, trusted });
    return { completed: true, settingsPath: paths.userSettingsFile };
  } finally {
    rl.close();
  }
}

/**
 * 第 38 项：把 Shift+Enter 的按键绑定写进 Windows Terminal 设置。
 * 🔴 失败必须明确返回原因——调用方要把它连同手动办法一起显示出来。
 */
export function configureShiftEnter(
  now: Date = new Date(),
): { ok: true; file: string; backup?: string } | { ok: false; error: string } {
  if (!process.env["LOCALAPPDATA"]) return { ok: false, error: "找不到 LOCALAPPDATA 环境变量" };

  /**
   * 🔴 候选路径只有**一份**（`terminal-probe.ts`）：那边探测"配没配"要读同一个文件。
   * 两处各写一遍候选列表，就会出现「探测说没配、配置器写到另一个文件」这种对不上的情况，
   * 而那种错看起来像"配了没生效"，没人会想到是两份路径列表分叉了。
   */
  const file = windowsTerminalSettingsFile();
  if (!file) return { ok: false, error: "找不到 Windows Terminal 的设置文件" };

  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, error: `读不了设置文件：${String(err)}` };
  }

  // 解析走 `terminal-probe.ts` 那一份——探测器读同一个文件，
  // 两处各写一遍解析就会出现「探测说配好了、配置器说 JSON 不合法」这种对不上。
  const settings = parseWindowsTerminalSettings(raw);
  if (settings === undefined) {
    return { ok: false, error: "设置文件不是合法 JSON（可能有块注释）" };
  }

  const binding = {
    command: { action: "sendInput", input: "\n" },
    keys: "shift+enter",
  };

  /**
   * 🔴 第 248 项：**判据走 `terminal-probe.ts` 那一份，别在这儿只扫 `actions`。**
   *
   * 只扫 `actions` 的后果在新版 Windows Terminal 上必然发生：它把动作定义和按键
   * 分成两个数组，`keys` 写在 `keybindings` 里。那时候 `doctor` 说「已经配好了」，
   * 而这里看不见它、**再追加一条重复绑定**。详见那个函数的注释。
   */
  const list = Array.isArray(settings.actions) ? settings.actions : [];
  if (shiftEnterBoundIn(settings)) return { ok: true, file };

  settings.actions = [...list, binding];

  /**
   * 🔴 **写之前先备份**（2026-08-04 第四轮审出来的）。
   *
   * ## 病灶
   *
   * 上面那句 `JSON.parse` 是**剥掉 `//` 注释之后**才解析的，
   * 所以 `settings` 这个对象里根本没有注释；再 `JSON.stringify` 整份写回，
   * **用户 Windows Terminal 设置里的注释和原有格式就永久没了**——
   * 而 WT 的出厂配置自带好几条注释（"// This file was initially generated…"），
   * 于是 `tide setup` 第二步答一次 y 基本必中，界面还照打「✓ 已写进」。
   *
   * ## 🔴 为什么这条比 `/reset` 那条更要紧
   *
   * **这个文件不是我们的**。它是 Windows Terminal 的全局设置，
   * 影响这台机器上所有用 WT 的程序。第三轮那条 P0-1 踩的就是这个文件，
   * 当时定下的口径是「改它先备份」——那条口径只落到了文档里，没落到代码里。
   *
   * ⚠️ 备份不了就**不改**：拿不到退路的情况下动别人的全局配置，不是我们该做的事。
   */
  const backup = `${file}.bak-${backupStamp(now)}-tide`;
  try {
    copyFileSync(file, backup);
  } catch (err) {
    return { ok: false, error: `备份不了设置文件，所以没敢改它：${String(err)}` };
  }

  try {
    writeFileSync(file, `${JSON.stringify(settings, null, 4)}\n`, "utf8");
  } catch (err) {
    return { ok: false, error: `写不进设置文件：${String(err)}` };
  }
  return { ok: true, file, backup };
}

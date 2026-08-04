/**
 * `/addmodel` —— 加一个模型（第 254 项）
 *
 * ## 为什么需要它
 *
 * `/model`（第 230 项）只能在**已经配好的**模型之间切；配置里只有一个的时候，
 * 它看起来就像"只能用这一个"。而全部命令里**没有任何新增入口**——
 * 加模型只能手写 `settings.json`。2026-08-04 真实使用中撞上的正是这个
 * （「`/model` 没法切 flash」——因为配置里根本没有 flash）。
 *
 * ## 收哪几样
 *
 * | 收什么 | 为什么非收不可 |
 * |---|---|
 * | 别名 | `settings.models` 的键，`/model` 里显示的就是它 |
 * | 挂哪个账号 | 决定 `baseUrl` 和**密钥按谁找**（第 229 项的 `keyOwner`） |
 * | 模型名 | 真正发给接口的那个字符串 |
 * | 上下文窗口 | 🔴 第 11 项的压缩线按它算——**猜错了要么早压要么爆**，所以必须问 |
 * | 能不能看图 | 🔴 第 214 项：这是**唯一判据**，标错了要么读不了图、要么整条请求被服务端拒 |
 *
 * ## ⚠️ 加完要重启才生效，而且**如实说**
 *
 * `settings` 是装配时读死的一个对象，进程内改文件不会让它变。
 * 这里**有意不做隐式重启**：直接把人踢出去重启会吞掉"存好了"这句确认，
 * 而那正是这个项目最忌讳的「看起来什么都没发生」。
 * 所以做完只说两句话：已经写进哪个文件、想立刻生效敲哪条命令。
 */

import { paths } from "../paths.ts";
import { patchUserSettings, readUserSettingsRaw, tableOf } from "../config/settings-write.ts";
import { saveApiKey } from "../config/credentials.ts";
import {
  CUSTOM_PRESET_KEY,
  MODEL_PRESETS,
  presetOf,
  type ModelPreset,
} from "../config/model-presets.ts";
import { listFailureNotice, listModels } from "../model/list-models.ts";
import { checkName } from "./provider.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

/** 窗口大小的判据。和 `onboarding.ts` 那条口径一致。 */
export const MIN_CONTEXT_WINDOW = 1000;

export function checkWindow(text: string): { ok: true; value: number } | { ok: false; why: string } {
  // 允许写 128000 也允许写 128_000——手打大数字很容易数错零。
  const cleaned = text.replace(/[_,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) return { ok: false, why: "只填数字，比如 128000。" };
  const n = Number(cleaned);
  if (n < MIN_CONTEXT_WINDOW) {
    return {
      ok: false,
      why:
        `${n} 太小了（至少 ${MIN_CONTEXT_WINDOW}）。` +
        "这个数是上下文窗口（模型一次能看多少 token），不是最大输出。",
    };
  }
  return { ok: true, value: n };
}

/** 攒着的那几样，逐步填满。 */
interface Draft {
  alias: string;
  /** 挂在哪个账号下。`undefined` = 老的扁平写法，自带 baseUrl。 */
  provider?: string;
  /** 只有扁平写法才有。 */
  baseUrl?: string;
  model?: string;
  contextWindow?: number;
}

export function makeAddModelCommand(deps: {
  /** 当前会话 id——提示里要给出「立刻生效」的那条命令。 */
  currentSessionId(): string;
  /**
   * 问服务商有哪些模型。**只给测试替换**，生产走 `model/list-models.ts` 那一份。
   *
   * 🔴 不开这个口子的话，这条路上唯一能测的就是"没崩"——
   * 而真正要锁的是：拉到了要让人选、**拉不到也要能用**（配置和密钥已经落盘了）。
   */
  listModels?: typeof listModels;
}): SlashCommand {
  const askServer = deps.listModels ?? listModels;

  /**
   * 🔴 **配好之后那一步：让它真的生效**（2026-08-04 第四轮审出来的 P0）。
   *
   * ## 病灶
   *
   * 这里原来印的是「重起一次：`/resume <当前会话id>`（接回现在这个会话）」，
   * 而 `commands/resume.ts` 对「id 就是当前会话」有一条**故意的**早退：
   * 只回一句「你已经在会话 X 里了」，**根本不重起**（选择器那条路同样）。
   * 那条早退本身没写错——手敲 `/resume` 接自己确实是白折腾；
   * **错的是这里在教用户去敲一条下游会拒绝的命令**。
   * 照着做完屏幕上只多一句话，新模型永远没生效，用户接着去 `/key`、`/model`
   * 找不到它，只会以为压根没存上。坑 20 的同一形状，第 254 项落地当天刚栽过。
   *
   * ## 🔴 第二个洞：预设那条路从不写 `defaultModel`
   *
   * 于是就算真重起了，**用的还是旧模型**。而手填那条路的提示里是列了
   * `/model` 这一步的——缺那一步的偏偏是第 255 项那句
   * 「选一家 + 贴一把密钥就能用」要走的主路。
   *
   * ## 修法
   *
   * 不再教用户敲一条做不到的命令，**这里直接给能按的按钮**：
   * 返回 `kind: "resume"` 带上当前会话 id，界面收摊之后 re-exec 再接回来
   * （和 `/reset` 同一条路，第 227 项）。要不要顺手切成默认模型也摆在这一步——
   * 静默替用户改 `defaultModel` 是另一种形式的自作主张，得他自己按。
   */
  const finishStep = (headline: string[], alias: string, keyOwner: string): CommandOutcome => {
    const restartTo = (makeDefault: boolean): CommandOutcome => {
      if (makeDefault) {
        try {
          patchUserSettings((raw) => {
            raw["defaultModel"] = alias;
          });
        } catch (err) {
          return {
            kind: "error",
            text:
              `模型存好了，但没能把它设成默认：${err instanceof Error ? err.message : String(err)}\n` +
              `重起之后用 \`/model\` 手动切过去也一样。`,
          };
        }
      }
      return { kind: "resume", sessionId: deps.currentSessionId() };
    };

    return {
      kind: "picker",
      picker: {
        title: "配好了。现在让它生效？",
        subtitle: [
          ...headline,
          "",
          // 🔴 密钥归谁必须说出来：走账号和扁平写法找的是不同的名字，
          //    这一步搞错的表现是 401，而没人会联想到是密钥存错了名字。
          `🔑 它的密钥按「${keyOwner}」这个名字找。没配过的话重起之后用 \`/key\`。`,
          "",
          "⚠️ 配置是启动时读死的，所以要重起一次这个会话才看得见它。",
        ].join("\n"),
        options: [
          {
            value: "default",
            label: `重起，并把「${alias}」设成默认模型`,
            hint: "回来就直接在用它",
          },
          { value: "restart", label: "只重起，不换默认模型", hint: "回来之后自己 `/model` 切" },
          { value: "later", label: "待会儿自己弄", hint: "下次启动它自动就在了" },
        ],
        onChoose: (v: string): CommandOutcome =>
          v === "later"
            ? {
                kind: "notice",
                text: [
                  ...headline,
                  "",
                  `🔑 密钥按「${keyOwner}」这个名字找。`,
                  "",
                  "这次会话还看不到它。下次启动它自动就在了，那时：",
                  `  · \`/key\` 选「${keyOwner}」把密钥粘进去（没配过的话）`,
                  `  · \`/model\` 切到「${alias}」`,
                ].join("\n"),
              }
            : restartTo(v === "default"),
        onCancel: () => {},
      },
    };
  };

  /** 最后一步：写盘。 */
  const save = (d: Draft, vision: boolean): CommandOutcome => {
    const config: Record<string, unknown> = {
      ...(d.provider === undefined ? {} : { provider: d.provider }),
      model: d.model,
      ...(d.baseUrl === undefined ? {} : { baseUrl: d.baseUrl }),
      contextWindow: d.contextWindow,
      ...(vision ? { vision: true } : {}),
    };

    try {
      patchUserSettings((raw) => {
        raw["models"] = { ...tableOf(raw, "models"), [d.alias]: config };
      });
    } catch (err) {
      return {
        kind: "error",
        text: `没能写进配置：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const keyOwner = d.provider ?? d.alias;
    return finishStep(
      [
        `✅ 模型「${d.alias}」已写进 ${paths.userSettingsFile}。`,
        `   ${d.model} · 窗口 ${d.contextWindow?.toLocaleString()} · ${vision ? "能看图" : "看不了图"}` +
          `${d.provider === undefined ? "" : ` · 挂在账号「${d.provider}」下`}`,
      ],
      d.alias,
      keyOwner,
    );
  };

  const askVision = (d: Draft): CommandOutcome => ({
    kind: "picker",
    picker: {
      title: `「${d.alias}」能看图吗`,
      subtitle: [
        "🔴 这是唯一判据（第 214 项）：标了才会把图发出去。",
        "标错的代价不对称：标成能看而其实不能 → 读一张图整条请求被服务端拒掉；",
        "标成不能而其实能 → 只是读不了图，当场有明确报错。拿不准就选不能。",
      ].join("\n"),
      options: [
        { value: "no", label: "看不了图", hint: "拿不准就选这个" },
        { value: "yes", label: "能看图", hint: "确认过这个模型支持视觉输入再选" },
      ],
      onChoose: (v: string): CommandOutcome => save(d, v === "yes"),
      onCancel: () => {},
    },
  });

  const askWindow = (d: Draft): CommandOutcome => ({
    kind: "input",
    input: {
      label: `「${d.alias}」的上下文窗口有多大（token 数）`,
      placeholder: "128000",
      onSubmit: (typed: string): CommandOutcome => {
        const r = checkWindow(typed.trim());
        if (!r.ok) return { kind: "error", text: r.why };
        return askVision({ ...d, contextWindow: r.value });
      },
      onCancel: () => {},
    },
  });

  const askModelName = (d: Draft): CommandOutcome => ({
    kind: "input",
    input: {
      label: `「${d.alias}」真正发给接口的模型名是什么`,
      placeholder: "gemini-2.5-flash",
      onSubmit: (typed: string): CommandOutcome => {
        const model = typed.trim();
        if (model === "") return { kind: "error", text: "模型名不能是空的。" };
        return askWindow({ ...d, model });
      },
      onCancel: () => {},
    },
  });

  const askBaseUrl = (d: Draft): CommandOutcome => ({
    kind: "input",
    input: {
      label: `「${d.alias}」的接口地址（不挂账号，所以要自己填）`,
      placeholder: "https://api.example.com/v1",
      onSubmit: (typed: string): CommandOutcome => {
        const baseUrl = typed.trim();
        if (baseUrl === "") return { kind: "error", text: "接口地址不能是空的。" };
        return askModelName({ ...d, baseUrl });
      },
      onCancel: () => {},
    },
  });

  const askProvider = (alias: string): CommandOutcome => {
    const providers = Object.keys(tableOf(readUserSettingsRaw(), "providers"));
    return {
      kind: "picker",
      picker: {
        title: `「${alias}」挂在哪个账号下`,
        subtitle: [
          "账号决定接口地址和密钥按谁找（第 229 项：一把密钥挂多个模型）。",
          providers.length === 0
            ? "⚠️ 还没有任何账号。可以先 `/provider` 建一个，或者这次走「自己填地址」。"
            : "同一个账号下的模型共用一把密钥。",
        ].join("\n"),
        options: [
          ...providers.map((p) => ({
            value: p,
            label: p,
            hint: "共用这个账号的地址和密钥",
          })),
          {
            value: "",
            label: "不挂账号，自己填地址",
            hint: "老的扁平写法：密钥按模型别名单独存",
          },
        ],
        onChoose: (v: string): CommandOutcome =>
          v === "" ? askBaseUrl({ alias }) : askModelName({ alias, provider: v }),
        onCancel: () => {},
      },
    };
  };

  /**
   * 「别的（自己填接口地址）」那一档 —— 原来那条完整的手填链。
   *
   * 🔴 **这条路留着，不是冗余**：预设表只收常见的几家，而第 0.3 项定的是
   * 「OpenAI 兼容协议，一套接口通吃多家」。本机自建的推理服务、公司内网、
   * 还没进预设的新厂商，都得有一条自己填的路。
   */
  const askCustomAlias = (existing: string[]): CommandOutcome => ({
    kind: "input",
    input: {
      label: "这个模型在 Tide 里叫什么（你自己起的别名，/model 里显示的就是它）",
      placeholder: existing.length > 0 ? `已有：${existing.join("、")}` : "本机",
      onSubmit: (typed: string): CommandOutcome => {
        const alias = typed.trim();
        const bad = checkName(alias);
        if (bad !== undefined) return { kind: "error", text: bad };
        /**
         * 🔴 **重名当场拦下**：放过去会覆盖已有模型的全部配置，
         * 而 `defaultModel` 可能正指着它——表现是"默认模型悄悄变成了另一个厂商"。
         */
        if (existing.includes(alias)) {
          return {
            kind: "error",
            text: `已经有一个叫「${alias}」的模型了。换个别名，免得把它覆盖掉。`,
          };
        }
        return askProvider(alias);
      },
      onCancel: () => {},
    },
  });

  /**
   * 🔴 **预设那条路的最后一步：把模型名换成这家真正有的那个**（第 255 项）。
   *
   * 预设表里的模型名**会过期**（`deepseek-chat` 就下线过），所以贴完密钥立刻
   * 去问一次 `GET /models`——那儿拿到的永远是最新的。
   *
   * ⚠️ **拉不到不算失败**：配置和密钥这会儿已经写进去了，用预设那个模型名照样能用。
   * 所以这里只是"能换就让你换"，拉不到就如实说一句、把路指给 `/model`。
   */
  const offerRealModelNames = async (
    preset: ModelPreset,
    apiKey: string,
  ): Promise<CommandOutcome> => {
    const done = (chosen: string, extra: string): CommandOutcome => {
      if (chosen !== preset.model) {
        try {
          patchUserSettings((raw) => {
            const models = tableOf(raw, "models");
            const mine = { ...(models[preset.key] as Record<string, unknown>), model: chosen };
            raw["models"] = { ...models, [preset.key]: mine };
          });
        } catch (err) {
          return {
            kind: "error",
            text:
              `模型名没能改成「${chosen}」：${err instanceof Error ? err.message : String(err)}\n` +
              `不过账号和密钥已经存好了，用的还是 ${preset.model}。`,
          };
        }
      }
      // 🔴 收尾走公共那一步（见 `finishStep`）：这条路原来教用户敲一条
      //    `/resume` 空操作，而且**从不写 `defaultModel`**——
      //    于是「选一家 + 贴一把密钥就能用」这句承诺在主路上兑现不了。
      return finishStep(
        [
          `✅ ${preset.label} 配好了，用的是 ${chosen}。`,
          `   账号和模型都叫「${preset.key}」，密钥已写进 credentials.json（权限 0600）。`,
          ...(extra === "" ? [] : ["", extra]),
        ],
        preset.key,
        preset.key,
      );
    };

    const listed = await askServer({ baseUrl: preset.baseUrl, apiKey });
    if (!listed.ok) {
      return done(preset.model, listFailureNotice(listed.why));
    }

    return {
      kind: "picker",
      picker: {
        title: `${preset.label} 有这些模型，用哪个`,
        subtitle: [
          `这是刚从接口拉到的真实列表（共 ${listed.models.length} 个），不是写死的。`,
          `默认给你选了 ${preset.model}${listed.models.includes(preset.model) ? "" : "（不在列表里，可能已经下线）"}。`,
          "以后想换：`/model` 里也能换模型名。",
        ].join("\n"),
        options: listed.models.map((m) => ({
          value: m,
          label: `${m === preset.model ? "● " : "  "}${m}`,
          ...(m === preset.model ? { hint: "预设里的默认值" } : {}),
        })),
        onChoose: (v: string): CommandOutcome => done(v, ""),
        // Esc 取消 = 就用预设那个，配置已经写好了。
        onCancel: () => {},
      },
    };
  };

  /** 预设那条路：选完厂商，只剩粘密钥。 */
  const askKeyForPreset = (preset: ModelPreset): CommandOutcome => ({
    kind: "input",
    input: {
      label: `${preset.label} 的 API 密钥（${preset.hint}）`,
      placeholder: "粘贴进来，屏幕上只显示圆点",
      // 🔴 和 `/key` 一样打成圆点。密钥不该出现在屏幕上（第 231 项）。
      mask: true,
      onSubmit: async (typed: string): Promise<CommandOutcome> => {
        const apiKey = typed.trim();
        if (apiKey === "") return { kind: "error", text: "没输入任何东西，什么都没配。" };

        /**
         * 🔴 **先把配置和密钥落盘，再去拉模型列表**。
         *
         * 反过来的话，拉列表超时（10 秒）或者网断了，用户粘的那把密钥就白粘了——
         * 而拉列表本来就是"锦上添花"的一步。先落盘保证**最差也是能用的**。
         */
        try {
          patchUserSettings((raw) => {
            raw["providers"] = {
              ...tableOf(raw, "providers"),
              [preset.key]: { baseUrl: preset.baseUrl },
            };
            raw["models"] = {
              ...tableOf(raw, "models"),
              [preset.key]: {
                provider: preset.key,
                model: preset.model,
                contextWindow: preset.contextWindow,
                ...(preset.vision ? { vision: true } : {}),
              },
            };
          });
          // 🔴 密钥走 `credentials.ts` 那一份（它管权限位 0600 和热重载缓存）。
          saveApiKey(preset.key, apiKey);
        } catch (err) {
          return {
            kind: "error",
            text: `没能写进配置：${err instanceof Error ? err.message : String(err)}`,
          };
        }

        return await offerRealModelNames(preset, apiKey);
      },
      onCancel: () => {},
    },
  });

  return {
    name: "addmodel",
    summary: "接一家服务商（选一个，贴上密钥就能用）",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const raw = readUserSettingsRaw();
      const existingModels = Object.keys(tableOf(raw, "models"));
      const existingProviders = Object.keys(tableOf(raw, "providers"));

      return {
        kind: "picker",
        picker: {
          title: "接哪一家",
          subtitle: [
            "选一个，贴上密钥就能用——地址、模型名、窗口大小都预置好了。",
            "🔴 贴完会去问一次这家真正有哪些模型，让你挑（预设里的名字可能已经过期）。",
          ].join("\n"),
          options: MODEL_PRESETS.map((p) => {
            const already = existingModels.includes(p.key) || existingProviders.includes(p.key);
            return {
              value: p.key,
              label: `${already ? "● " : "  "}${p.label}`,
              hint:
                p.key === CUSTOM_PRESET_KEY
                  ? p.hint
                  : already
                    ? "已经配过了 · 换密钥用 /key，换模型名用 /model"
                    : `${p.model} · 窗口 ${p.contextWindow.toLocaleString()} · ${p.hint}`,
            };
          }),
          onChoose: (value: string): CommandOutcome => {
            // 「别的」那档走原来那条手填链：别名 → 账号 → 地址 → 模型名 → 窗口 → 看图。
            if (value === CUSTOM_PRESET_KEY) return askCustomAlias(existingModels);

            const preset = presetOf(value);
            if (preset === undefined) return { kind: "error", text: `没有「${value}」这个预设。` };

            /**
             * 🔴 **已经配过就不许再走一遍**：那会**覆盖**已有配置，
             * 而 `defaultModel` 可能正指着它——表现是"默认模型悄悄变了"。
             * 换密钥有 `/key`，换模型名有 `/model`，两条路都在，指过去就行。
             */
            if (existingModels.includes(preset.key) || existingProviders.includes(preset.key)) {
              return {
                kind: "notice",
                text: [
                  `${preset.label} 已经配过了（账号和模型都叫「${preset.key}」）。`,
                  "  换密钥：`/key` 选它",
                  "  换模型名：`/model` 里换",
                  "  真要重配：先手动删掉 settings.json 里那两条，或者用 `/reset` 全清。",
                ].join("\n"),
              };
            }
            return askKeyForPreset(preset);
          },
          onCancel: () => {},
        },
      };
    },
  };
}

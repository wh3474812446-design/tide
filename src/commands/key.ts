/**
 * `/key` —— 第 231 项（2026-08-01 拍板）
 *
 * ## 做什么
 *
 * 选一个**账号**（第 229 项），掩码输入新密钥，写进 `credentials.json`，
 * **那个账号底下所有模型一起生效**。
 *
 * ## 🔴 掩码：为什么这里能做，而首启向导做不了
 *
 * 第 207 项记着「掩码还没做」——那说的是**首启向导**：它跑在界面起来之前，
 * 走 Node 的 `readline`，`output` 是 `process.stdout`，要藏住输入得覆盖
 * `_writeToOutput` 那种私有方法。而这里是 Tide **自己画的** Ink 输入框，
 * 值就是一个 React prop，打成圆点是几行的事（`InputRequest.mask`）。
 * **两条路不是一回事，别把那条结论套过来。**
 *
 * ## 🔴 不预先验证（拍板定的）
 *
 * 存下就生效。填错了下一句话会拿到「密钥被拒（HTTP 401）」——
 * `classifyHttpError` 已经把那条错误做得很明确。
 * 预先验证要真发一次请求，那是**花钱操作**，不该每换一次密钥就默默花一次。
 */

import { configuredKeyOwners, saveApiKey } from "../config/credentials.ts";
import { modelsByProvider, type Settings } from "../config/settings.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

export interface KeyCommandDeps {
  settings: Settings;
  /**
   * 存完之后要做的事：让当前模型带着新密钥重建一次。
   * 不接的话表现是「说存好了，但这一次会话还在用老密钥」——
   * 界面说了话、事情没发生，正是这个项目一直在防的那类。
   *
   * 🔴 **返回「当前模型是不是真的换过去了」**（2026-08-04 第三轮补的返回值）。
   * 原来是 `void`，于是下面那句提示只能照"应该换了"去写——
   * 而换的是**别的账号**的密钥时它压根不会重建，提示却照样说得像全生效了。
   */
  afterSave(owner: string): boolean;
}

/**
 * 一个「密钥归属」——第 229 项之后，走账号的模型按**账号名**共用一把，
 * 老的扁平写法按**别名**各自一把。这里把两种都列出来，用同一套交互改。
 */
interface KeyOwner {
  /** 存进 `credentials.json` 时用的键。 */
  name: string;
  /** 这一把密钥管着哪几个模型——选之前要看得见，不然改错了不知道影响谁。 */
  models: string[];
  /** 是账号还是单个模型（老写法）。 */
  isAccount: boolean;
}

function keyOwners(settings: Settings): KeyOwner[] {
  const owners: KeyOwner[] = [];
  const seen = new Set<string>();
  for (const group of modelsByProvider(settings)) {
    if (group.provider !== undefined) {
      owners.push({
        name: group.provider,
        models: group.models.map((m) => m.alias),
        isAccount: true,
      });
      seen.add(group.provider);
      continue;
    }
    // 老的扁平写法：一个模型一把，各自成一档。
    for (const m of group.models) {
      owners.push({ name: m.alias, models: [m.alias], isAccount: false });
      seen.add(m.alias);
    }
  }

  /**
   * 🔴 **补上「建了账号、还没挂模型」的那些**（第 254 项当天补的）。
   *
   * `modelsByProvider` 是按 **`settings.models`** 分组的——一个刚用 `/provider`
   * 建好、底下一个模型都没有的账号，**在那张表里根本不存在**。
   * 于是 `/provider` → `/key` 这条最自然的路走不通：
   * 用户刚建完账号，来 `/key` 想把密钥贴上，**列表里没有它**。
   *
   * ⚠️ 这是 `/provider`（第 254 项）落地当天暴露的：那条命令的提示原来就写着
   * 「下一步去 /key」，而那一步**当时做不到**——又一次「文档在陈述一件没发生的事」。
   *
   * 账号是独立实体，先配密钥后挂模型是完全正常的顺序，所以这里把它们收进来。
   */
  for (const name of Object.keys(settings.providers ?? {})) {
    if (seen.has(name)) continue;
    owners.push({ name, models: [], isAccount: true });
  }
  return owners;
}

export function makeKeyCommand(deps: KeyCommandDeps): SlashCommand {
  /** 收下新密钥并写盘。**写盘那一步只在这一处**。 */
  const submit = (owner: KeyOwner, typed: string): CommandOutcome => {
    const key = typed.trim();
    if (key === "") {
      // 空的不许写下去——那会把原来那把好的覆盖掉，而且要到下一句话才发现。
      return { kind: "error", text: "没输入任何东西，密钥没动。" };
    }

    try {
      saveApiKey(owner.name, key);
    } catch (err) {
      return {
        kind: "error",
        text: `密钥没能存下来：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let rebuiltCurrent = false;
    try {
      rebuiltCurrent = deps.afterSave(owner.name);
    } catch (err) {
      /**
       * 🔴 密钥**已经存下去了**，只是当前这次会话没能用上。
       * 这两件事要分开说——含糊成一句「失败了」的话，
       * 用户会以为要重新输一遍，而其实文件里已经是新的了。
       */
      return {
        kind: "error",
        text:
          `密钥已经写进 credentials.json 了，但当前会话没能切过去：` +
          `${err instanceof Error ? err.message : String(err)}\n` +
          `重启 Tide 就会用上新的。`,
      };
    }

    /**
     * 🔴 **这句话必须和真实发生的事对得上**（2026-08-04 第三轮审出来的）。
     *
     * 原来写的是「账号「X」底下的 N 个模型都用新密钥了」——**说宽了**。
     * 第 231 项原文承诺的只有「**当前模型**带新密钥重建」，实现也只做了这一样：
     * 备用模型（`start.ts` 装配时建）和几个小模型辅助位是**启动时**一次性建的，
     * 本次会话一直握着旧密钥。于是这条真实路径会把人带偏——
     * 「密钥过期 → `/key` 换新 → 主模型好了 → 一连过载切到备用 → **还是 401**」，
     * 而用户刚看过一句"都用新密钥了"，只会去别处找原因。
     *
     * 坑 20：**界面主动给假的肯定答复，比静默忽略更坏。**
     * 所以三档分开说：这就生效的、切过去才生效的、要重启才生效的。
     */
    const lines = ["✓ 已写入 credentials.json（权限 0600）。"];
    lines.push(
      rebuiltCurrent
        ? "  当前模型这就用上新密钥了。"
        : "  当前模型用的不是这一把，本次会话不受影响。",
    );
    if (owner.isAccount && owner.models.length > 1) {
      lines.push(
        `  这把管着 ${owner.models.length} 个模型（${owner.models.join("、")}）；` +
          `其余那几个 /model 切过去时自然拿的是新的。`,
      );
    }
    lines.push("  ⚠️ 备用模型和小模型辅助位是启动时建的，本次会话仍是旧密钥——要它们也换，重启 Tide。");
    return { kind: "notice", text: lines.join("\n") };
  };

  /** 弹掩码输入框。 */
  const askKey = (owner: KeyOwner): CommandOutcome => ({
    kind: "input",
    input: {
      label: owner.isAccount
        ? owner.models.length === 0
          ? // 还没挂模型的账号：别说"影响 "然后跟一片空白。
            `账号「${owner.name}」的新密钥（还没挂模型，Esc 取消）：`
          : `账号「${owner.name}」的新密钥（影响 ${owner.models.join("、")}，Esc 取消）：`
        : `模型「${owner.name}」的新密钥（Esc 取消）：`,
      placeholder: "粘贴进来，屏幕上只显示圆点",
      // 🔴 第 231 项：打成圆点。只影响显示，`onSubmit` 拿到的是原文。
      mask: true,
      onSubmit: (text) => submit(owner, text),
      // 界面上写着「Esc 取消」，那就真得能取消（第 220 项③那条教训）。
      onCancel: () => {},
    },
  });

  return {
    name: "key",
    summary: "换一个账号的 API 密钥（那个账号底下的模型一起生效）",
    kind: CommandKind.Local,
    run(args: string): CommandOutcome {
      const owners = keyOwners(deps.settings);
      if (owners.length === 0) {
        return { kind: "error", text: "配置里一个模型都没有，没有密钥可以换。跑 `tide setup` 配一个。" };
      }

      const wanted = args.trim();
      if (wanted !== "") {
        const hit = owners.find((o) => o.name === wanted);
        if (hit === undefined) {
          // Fail loud：指名道姓找不到就说找不到，不要退回去列全部让人以为找到了。
          return {
            kind: "error",
            text: `没有叫「${wanted}」的账号或模型。可选的：${owners.map((o) => o.name).join("、")}`,
          };
        }
        return askKey(hit);
      }

      // 只有一个的时候不必多选一次——那是纯打扰。
      if (owners.length === 1 && owners[0] !== undefined) return askKey(owners[0]);

      const configured = new Set(configuredKeyOwners());
      return {
        kind: "picker",
        picker: {
          title: "换哪一个的密钥",
          subtitle: [
            "🔴 一个账号一把密钥，底下的模型全都跟着变。",
            "输入时屏幕上只显示圆点。存下就生效，不会预先发请求验证——",
            "填错的话下一句话会拿到「密钥被拒（HTTP 401）」。",
          ].join("\n"),
          options: owners.map((o) => ({
            value: o.name,
            label: `${configured.has(o.name) ? "● " : "○ "}${o.name}`,
            hint: o.isAccount
              ? // 🔴 `models` 可能是空的：`/provider` 刚建好、还没挂模型的账号也要能配密钥。
                //    那时候说「0 个模型：」是句废话，直接说清它现在的状态。
                `账号 · ${
                  o.models.length === 0
                    ? "还没挂模型（/addmodel 挂一个）"
                    : `${o.models.length} 个模型：${o.models.join("、")}`
                }${configured.has(o.name) ? "" : " · 还没配过密钥"}`
              : `单个模型（没挂账号）${configured.has(o.name) ? "" : " · 还没配过密钥"}`,
          })),
          onChoose: (value: string): CommandOutcome => {
            const hit = owners.find((o) => o.name === value);
            if (hit === undefined) return { kind: "error", text: `找不到「${value}」。` };
            return askKey(hit);
          },
          onCancel: () => {},
        },
      };
    },
  };
}

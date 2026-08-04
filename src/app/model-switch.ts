/**
 * 换模型时要连带做的那几件事 —— 第 230 / 231 项
 *
 * ## 🔴 为什么这两段要从 `start.ts` 的回调里抽出来
 *
 * 它们原来是装配点里的两个内联箭头函数。**那一层只能靠子进程整体测**，
 * 于是这两段的性质一条都照不到——而它们错了**都不报错**：
 *   · 漏了重写系统提示词 → 模型一直以为自己是另一个（它据此判断能不能看图、窗口多大）；
 *   · 漏了推状态栏 → 界面写着 pro 而实际在用 flash；
 *   · `/key` 那段的 `keyOwner` 判断写反 → 要么换了密钥当前会话不生效，
 *     要么每次改任何账号的密钥都白重建一次。
 *
 * 抽出来不是为了好看，是为了**能验**。这是这一轮第三次用同一个办法了
 * （前两次是 `rewriteSystemPromptModel` 和 `stripSessionFlags`），
 * 形状一致：**装配点只负责把依赖接上，判断逻辑放在能测的地方。**
 */

import type { Conversation } from "../core/conversation.ts";
import { resolveModel, type Settings } from "../config/settings.ts";
import type { ActiveModel } from "../model/active-model.ts";
import type { ModelProvider } from "../model/provider.ts";
import type { PromptContextTree } from "../prompt/engine.ts";
import { rewriteSystemPromptModel } from "../prompt/main.ts";
import { log } from "../log/logger.ts";

export interface ModelSwitchDeps {
  active: ActiveModel;
  settings: Settings;
  conversation: Conversation;
  promptContext: PromptContextTree;
  /** 按别名建一个 provider。装配点给的那份（它知道密钥怎么取）。 */
  buildProvider(alias: string): ModelProvider;
  /** 把新的模型名和窗口推给状态栏。headless 没有状态栏，所以可空。 */
  pushToUi?: (model: string, contextWindow: number) => void;
  /** 主提示词那两个开关，重写时要原样带上。 */
  promptOptions: { memory?: boolean; projectRules?: string };
}

/**
 * `/model` 换过去：换 provider → 重写系统提示词 → 推状态栏。
 *
 * 🔴 **顺序有讲究**：先换 `active`，后面两步才读得到新模型的名字和窗口。
 * 反过来的话两处都还是旧值，而且**不会有任何报错**。
 *
 * ⚠️ 「换不换得过去」的判断**不在这里**——那是 `commands/model.ts` 的事
 * （窗口装不装得下、看不看得了图）。这里只管"已经决定换了，要连带做什么"。
 */
export function applyModelSwitch(deps: ModelSwitchDeps, alias: string): void {
  deps.active.switchTo(deps.buildProvider(alias));

  /**
   * 🔴 换模型**唯一**一处非惰性的连带修改。
   * 看着违反第 16 项（前缀字节稳定），其实不是：换模型本来就是换到另一个
   * 服务端缓存命名空间，旧缓存无论如何都不复用，重写一分钱不多花。
   * 详见 `prompt/main.ts` 里 `rewriteSystemPromptModel` 的注释。
   */
  rewriteSystemPromptModel(
    deps.conversation,
    deps.promptContext,
    deps.active.config.model,
    deps.promptOptions,
  );

  deps.pushToUi?.(deps.active.config.model, deps.active.config.contextWindow);
  log.info("model.switched", { alias, model: deps.active.config.model });
}

/**
 * `/key` 换完密钥之后：当前模型正用着这把密钥的话，带新密钥重建一次。
 *
 * 🔴 **那个条件两个方向都会错，而且都不报错**：
 *   · 判反了（用别的账号也重建）→ 白重建一次，还会把 provider 换成一个新对象；
 *   · 漏了判断直接不重建 → **说"已生效"但这次会话还在用老密钥**，
 *     界面说了话、事情没发生。
 *
 * 判据用 `resolveModel(...).keyOwner`（第 229 项那份唯一实现），
 * **不在这里重判"走没走账号"**——判两遍就会有两种口径。
 *
 * @returns 真的重建了返回 true。
 */
export function rebuildAfterKeyChange(deps: ModelSwitchDeps, owner: string): boolean {
  // 别的账号的密钥变了不关当前模型的事——那个模型下次切过去时自然拿的是新的。
  if (resolveModel(deps.active.alias, deps.settings).keyOwner !== owner) return false;

  deps.active.switchTo(deps.buildProvider(deps.active.alias));
  log.info("model.rebuilt_after_key", { alias: deps.active.alias, owner });
  return true;
}

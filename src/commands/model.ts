/**
 * `/model` —— 第 230 项（2026-08-01 拍板）
 *
 * ## 做什么
 *
 * 列出配置里的模型（**按账号分组**，第 229 项），选一个**当场换过去**。
 *
 * ## 🔴 为什么是进程内换，而 `/resume` 是重起
 *
 * 两者绑的东西**不是一回事**：
 *   · 换会话绑的是**磁盘上的会话目录**（计划文件、检查点、存档、图片目录…），
 *     没法惰性化，只能重起（第 227 项）。
 *   · 换模型绑的只是**一个配置对象上的几个标量**。第 230 项已经把它们
 *     全改成惰性取值／可推送了（见 `model/active-model.ts`），
 *     所以这里只要换掉那一个引用。
 * 而换模型是会**频繁**做的事（粗活用便宜的、撞到难题换强的），
 * 每次重起一遍代价太大。
 *
 * ## 🔴 换过去之前必须先查「接不接得住」
 *
 * 两种情况会让**下一条请求直接失败**，而那时用户已经忘了刚才切过模型：
 *   · 新模型的窗口装不下现有上下文；
 *   · 对话里有图，而新模型没有视觉——`image_url` 发过去
 *     **整条请求被服务端拒掉**（不是"忽略那张图"）。
 * 拍板定的是**当场拒绝并把数字摆出来**，不是"警告一声照切"：
 * 后者正是这个项目一直在防的「看起来成功、实际错位」。
 */

import { estimateTokens } from "../model/tokens.ts";
import { IMAGE_BEARING_KINDS } from "../core/message.ts";
import type { Conversation } from "../core/conversation.ts";
import {
  modelsByProvider,
  resolveModel,
  unresolvableModels,
  type ResolvedModel,
  type Settings,
} from "../config/settings.ts";
import { listModels } from "../model/list-models.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

export interface ModelCommandDeps {
  settings: Settings;
  /** 当前用的是哪个别名。 */
  currentAlias(): string;
  /** 当前对话——算装不装得下、有没有图都要它。 */
  conversation: Conversation;
  /**
   * 真正换过去。装配点负责：重建 provider、换 `ActiveModel`、
   * 重写系统提示词里那句模型名、把新的模型名和窗口推给状态栏。
   * 失败要抛——这里会接住并如实报出来。
   */
  switchTo(alias: string): void;
  /**
   * 🔴 第 255 项：**换当前这个别名底下的「模型名」**（不是换别名）。
   *
   * 装配点要做三件事：写盘、改内存里那份 `settings`、重建 provider。
   * 三件缺一件的表现都不同且都难查：
   *   · 不写盘 → 重启就变回去了
   *   · 不改内存 → `buildProvider` 拿的还是旧值，**界面说换了、实际没换**
   *   · 不重建 → 同上
   */
  switchToModelName(name: string): void;
  /** 当前模型发到哪儿、用哪把密钥——拉模型列表要用。拿不到返回 undefined。 */
  currentEndpoint(): { baseUrl: string; apiKey: string } | undefined;
  /** 问服务商有哪些模型。**只给测试替换。** */
  listModels?: typeof listModels;
}

/** 选择器里那一档「换模型名」的哨兵值。别和真别名撞上。 */
export const RENAME_OPTION = "__tide_rename_model__";

/**
 * 解析一个别名，解析不了就当没有——**不抛**。
 *
 * 只用在"顺带看一眼当前是什么模型"这种地方：那儿解析失败不该让整条路断掉，
 * 真正会拦人的那道判据在 `attempt` 里（它会把原因原样报出来）。
 */
function resolveModelSafely(alias: string, settings: Settings): ResolvedModel | undefined {
  try {
    return resolveModel(alias, settings);
  } catch {
    return undefined;
  }
}

/** 对话现在大约占多少 token。判据和 `/context` 那边一致。 */
function usedTokens(conversation: Conversation): number {
  let total = 0;
  for (const message of conversation.all()) {
    const text = "text" in message ? message.text : (message.argumentsJson ?? "");
    total += estimateTokens(text);
  }
  return total;
}

/** 对话里还挂着几张图。判据用 `IMAGE_BEARING_KINDS`（第 228 项那份唯一清单）。 */
function imageCount(conversation: Conversation): number {
  let n = 0;
  for (const message of conversation.all()) {
    if (!IMAGE_BEARING_KINDS.has(message.kind)) continue;
    n += (message as { images?: readonly unknown[] }).images?.length ?? 0;
  }
  return n;
}

interface SwitchProblem {
  /**
   * 选择器 hint 里那一行——**必须带上具体数字**。
   *
   * 🔴 2026-08-01 全量 review 查出：这里原来只有一句
   * 「窗口装不下或看不了图」，用**分类替代了原因**（方法论⑩）。
   * 而上面那段注释承诺的是「把**原因**写在 hint 上」——承诺和代码对不上。
   * 用户看到"或"字还得自己猜是哪一样，而两样的处置完全不同
   *（前者 `/compact`，后者换个能看图的）。
   */
  short: string;
  /** 真去切被拒时那一段完整的话，带怎么办。 */
  long: string;
}

/**
 * 换过去接不接得住？接不住就返回该说的那几句话。
 *
 * 🔴 **两条判据都要查完再返回**，不是查到第一条就走：
 * 两样都不满足时只说一样，用户改完那一样再来一次又被挡，
 * 那是在挤牙膏。
 */
function whyNot(target: ResolvedModel, conversation: Conversation): SwitchProblem[] {
  const problems: SwitchProblem[] = [];

  const used = usedTokens(conversation);
  if (used >= target.contextWindow) {
    problems.push({
      short: `窗口 ${target.contextWindow.toLocaleString()} 装不下当前的 ${used.toLocaleString()}`,
      long:
        `当前上下文约 ${used.toLocaleString()} token，而「${target.alias}」的窗口只有 ` +
        `${target.contextWindow.toLocaleString()}——装不下。` +
        `先 /compact 压一次，或者换一个窗口够大的。`,
    });
  }

  const images = imageCount(conversation);
  if (images > 0 && !target.vision) {
    problems.push({
      short: `看不了图，而对话里还挂着 ${images} 张`,
      // ⚠️ 不用 markdown 粗体：这句话走 error 那一档，是纯文本渲染
      //（`ui/app.ts` 只有模型输出过 Markdown），写星号用户看到的就是星号。
      long:
        `对话里还挂着 ${images} 张图，而「${target.alias}」看不了图。` +
        `发过去「整条请求」会被服务端拒掉，不是只忽略那几张图。`,
    });
  }

  return problems;
}

export function makeModelCommand(deps: ModelCommandDeps): SlashCommand {
  const askServer = deps.listModels ?? listModels;

  /**
   * 🔴 第 255 项：**换当前别名底下的模型名**（不是换别名）。
   *
   * 实时问一次 `GET /models`——预设表里那个默认模型名会过期，这条不会。
   * 拉不到就让人自己填，**不许把整条路堵死**（那是把"少一个便利"变成"功能不可用"）。
   */
  const askRealModelName = async (alias: string): Promise<CommandOutcome> => {
    const endpoint = deps.currentEndpoint();
    if (endpoint === undefined) {
      return {
        kind: "error",
        text: `拿不到「${alias}」的接口地址或密钥，问不了它有哪些模型。先确认这个模型配置是完整的。`,
      };
    }

    const apply = (name: string): CommandOutcome => {
      const now = resolveModelSafely(alias, deps.settings);
      if (now !== undefined && now.model === name) {
        return { kind: "notice", text: `已经在用 ${name} 了。` };
      }
      try {
        deps.switchToModelName(name);
      } catch (err) {
        return {
          kind: "error",
          text: `没换成：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return {
        kind: "notice",
        text: `已换成 ${name}（别名还是「${alias}」）。对话没丢，配置也写进去了，重启还是它。`,
      };
    };

    const listed = await askServer({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey });
    if (!listed.ok) {
      // 拉不到 → 退回手填。**不是错误**，只是少了个便利。
      return {
        kind: "input",
        input: {
          label: `「${alias}」换成哪个模型名（${listed.why}）`,
          placeholder: "服务商文档里那个 id",
          onSubmit: (typed: string): CommandOutcome => {
            const name = typed.trim();
            if (name === "") return { kind: "error", text: "模型名不能是空的。" };
            return apply(name);
          },
          onCancel: () => {},
        },
      };
    }

    const currentModel = resolveModelSafely(alias, deps.settings)?.model;
    return {
      kind: "picker",
      picker: {
        title: `「${alias}」换成哪个模型`,
        subtitle: [
          `这是刚从接口拉到的真实列表（共 ${listed.models.length} 个），不是写死的。`,
          "换的是模型名，账号和密钥都不动。",
        ].join("\n"),
        options: listed.models.map((m) => ({
          value: m,
          label: `${m === currentModel ? "● " : "  "}${m}`,
          ...(m === currentModel ? { hint: "现在用的就是它" } : {}),
        })),
        onChoose: (v: string): CommandOutcome => apply(v),
        onCancel: () => {},
      },
    };
  };

  /** 换过去，或者说清楚为什么不换。**换与不换的判据只在这一处。** */
  const attempt = (alias: string): CommandOutcome => {
    const current = deps.currentAlias();
    if (alias === current) {
      return { kind: "notice", text: `已经在用「${alias}」了。` };
    }

    let target: ResolvedModel;
    try {
      target = resolveModel(alias, deps.settings);
    } catch (err) {
      // 配错了要原样说出来（`resolveModel` 的报错已经带了"有哪些可选"）。
      return { kind: "error", text: err instanceof Error ? err.message : String(err) };
    }

    const problems = whyNot(target, deps.conversation);
    if (problems.length > 0) {
      return {
        kind: "error",
        text: [
          `没切，「${alias}」接不住现在这个会话：`,
          "",
          ...problems.map((p) => `  · ${p.long}`),
        ].join("\n"),
      };
    }

    try {
      deps.switchTo(alias);
    } catch (err) {
      // Fail loud：换不过去就说清楚，绝不留下"以为换了其实没换"的状态。
      return {
        kind: "error",
        text: `没能换到「${alias}」：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const window = target.contextWindow.toLocaleString();
    const vision = target.vision ? "，能看图" : "";
    return {
      kind: "notice",
      text: `已换到「${alias}」（${target.model}，窗口 ${window}${vision}）。对话原样留着。`,
    };
  };

  return {
    name: "model",
    summary: "换一个模型（同一个账号下的模型共用一把密钥）",
    kind: CommandKind.Local,
    run(args: string): CommandOutcome {
      const wanted = args.trim();
      if (wanted !== "") return attempt(wanted);

      const groups = modelsByProvider(deps.settings);
      const broken = unresolvableModels(deps.settings);
      const total = groups.reduce((n, g) => n + g.models.length, 0);

      if (total === 0) {
        return {
          kind: "error",
          text: [
            "配置里一个能用的模型都没有。",
            ...(broken.length === 0
              ? ["跑 `tide setup` 配一个。"]
              : ["", "这几个配错了：", ...broken.map((b) => `  · ${b.alias}：${b.why}`)]),
          ].join("\n"),
        };
      }

      const current = deps.currentAlias();
      const used = usedTokens(deps.conversation);
      const images = imageCount(deps.conversation);

      /**
       * 🔴 **接不住的也照样列出来，但把原因写在 hint 上**。
       * 藏起来的话，用户会以为"配置里没有这个模型"然后跑去翻配置文件；
       * 而真相是它在、只是现在切不过去。
       */
      const options = groups.flatMap((group) =>
        group.models.map((m) => {
          const problems = whyNot(m, deps.conversation);
          const account = group.provider ?? "（没挂账号）";
          const mark = m.alias === current ? "● " : "  ";
          return {
            value: m.alias,
            label: `${mark}${m.alias}`,
            // 🔴 报**原因**不报分类：两条同时不满足就都说出来，别让用户挤牙膏。
            hint:
              problems.length > 0
                ? `⚠️ 切不过去：${problems.map((p) => p.short).join("；")}`
                : `${account} · ${m.model} · 窗口 ${m.contextWindow.toLocaleString()}${m.vision ? " · 能看图" : ""}`,
          };
        }),
      );

      /**
       * 🔴 第 255 项：**多一档「换模型名」**。
       *
       * 上面那些是"换到另一个**配置条目**"，而这一档是"同一个条目、换成这家的
       * 另一个模型"——比如从 `qwen-plus` 换到 `qwen-max`。
       *
       * 在这之前那件事只能去手写 `settings.json`，而预设表里那个默认模型名
       * **会过期**（`deepseek-chat` 就下线过）。这一档是从接口**实时拉**的，
       * 永远是最新的。
       */
      options.push({
        value: RENAME_OPTION,
        label: "  ⟳ 换模型名（问一下这家现在有哪些）",
        hint: `不换账号，只把「${current}」用的那个模型名换掉`,
      });

      return {
        kind: "picker",
        picker: {
          title: "换一个模型",
          subtitle: [
            `当前：${current}。对话不会丢——只换模型本身。`,
            `现在的上下文约 ${used.toLocaleString()} token${images > 0 ? `，挂着 ${images} 张图` : ""}。`,
            // Fail loud：配错的不许静默消失，它可能正是他要找的那个。
            ...(broken.length === 0
              ? []
              : [`⚠️ 另有 ${broken.length} 个模型配错了没能列出来：${broken.map((b) => b.alias).join("、")}`]),
          ].join("\n"),
          options,
          onChoose: async (value: string): Promise<CommandOutcome> =>
            value === RENAME_OPTION ? await askRealModelName(current) : attempt(value),
          // 界面上写着「Esc 取消」，那就真得能取消（第 220 项③那条教训）。
          onCancel: () => {},
        },
      };
    },
  };
}

/**
 * 主系统提示词的装配 —— 第 77 / 167 / 3.2 / 16 项
 *
 * ## 模板为什么是一个独立的 .md 文件而不是代码里的字符串
 *
 * 两个实打实的理由，不是审美：
 *   1. TypeScript 的模板字符串用 `${...}` 做插值，而模板引擎的定界符是 `${{ }}`——
 *      写进 .ts 里会被 TS 先解释一遍，直接编译错误。
 *   2. 提示词是要反复读、反复改的正文。放成 .md，能直接打开看、直接改，
 *      不用在一堆转义符里找句子。
 *
 * 路径用 `import.meta.url` 解析，**锚定的是安装目录不是当前工作目录**——
 * 这正是第 79 项那条硬要求（旧版 Tide 从别的目录启动就读不到东西，栽的就是这个）。
 *
 * ## 第 3.2 项「启动即预搭」在这里是什么意思
 *
 * 之所以有的实现要后台预搭，是因为拼前缀时要做异步的活（读 git 状态之类）。
 * 我们的渲染是**纯同步、纯函数**，没有可以并行的等待，所以「预搭」落到实处就是：
 * **启动时搭一次、整个会话复用同一份字符串**。
 *
 * 这不只是省时间，更是第 16 项的硬要求：我们只能靠隐式前缀缓存省钱，
 * 每回合重搭一次就有重搭出不同字节的机会（比如跨过午夜日期变了），
 * 前缀一变缓存全丢。**搭一次、存着、不再动**，是最稳的做法。
 */

import { createMessage, MessageKind, type SystemMessage } from "../core/message.ts";
import type { Conversation } from "../core/conversation.ts";
import { render, type PromptContextTree } from "./engine.ts";
import { MAIN_TEMPLATE, MEMORY_TEMPLATE } from "./templates.ts";

/**
 * 第 52 项②那道字节预算。
 *
 * 做法是给主模板定一条字节软上限。
 * 这个数字的作用不是"卡到刚刚好"，是**盯住失控**——提示词是最容易越写越长的东西，
 * 每加一段都觉得"就这一句"，半年后就成了两千词。
 *
 * 🔴 **超了不许直接调大这个数**。先回答一个问题：新加的那段，
 * 是不是第 50 项说的"能用代码拦住的"？能拦就去写代码，别写进提示词。
 */
export const MAIN_PROMPT_BYTE_BUDGET = 9000;

/**
 * 渲染主提示词。纯函数：同一份上下文渲染两次逐字节相同（第 169 项）。
 *
 * 入参就是 `createRegistry()` 还回来的那份上下文——**不要在这里另搭一份**。
 * 工具描述和主提示词共用同一份，是"说明书和正文说的是同一件事"的保证。
 */
export function renderMainPrompt(ctx: PromptContextTree): string {
  return render(MAIN_TEMPLATE, ctx);
}

/**
 * 第 64 项的记忆指南。**不占第 77 项那 15 段的名额**——
 * 它是拼在主提示词之后的动态段（静态段 + 动态段注册表，两段分开管）。
 *
 * 放在最后、紧挨着环境信息，也是第 16 项的考虑：这两段是整份提示词里
 * 唯二会随会话变化的，摞在尾巴上，前面的字节才稳得住。
 */
export function renderMemoryGuide(ctx: PromptContextTree): string {
  return render(MEMORY_TEMPLATE, ctx);
}

/**
 * 启动时搭一次，做成对话里第 0 条消息。
 *
 * 🔴 顺序上有两个坑：
 *   1. 上下文**必须在工具全部注册完之后**搭——模板里 `${% if tools.has.read %}`
 *      这类守卫读的就是注册表的当前状态，早搭一步，提示词里就会少几个工具的说明。
 *      `createRegistry()` 保证了这个顺序。
 *   2. 记忆段跟着一起搭一次就定死，**整个会话不再重算**（第 16 项铁律②③）。
 *      本次会话新写的记忆，下次会话才生效。
 */
export function buildSystemMessage(
  ctx: PromptContextTree,
  options: { memory?: boolean; projectRules?: string } = {},
): SystemMessage {
  const parts = [renderMainPrompt(ctx)];
  if (options.memory) parts.push(renderMemoryGuide(ctx));
  /**
   * 第 76d 项：规则正文进系统提示词，**放在最后**。
   *
   * 两个理由：①第 16 项要前缀字节稳定，会变的东西一律往尾巴上摞；
   * ②第 76d 项定了"越深越后、冲突时后面的胜出"，而规则整体又该压过
   * 主提示词里的通用做法——摆在最后正好把这两层顺序一次满足。
   *
   * 🔴 铁律②（第 16 项）：一旦注入**永不替换**。会话中途规则文件改了不重读
   * （第 16.1 项：开新会话才生效）；中途访问到新目录发现的规则走
   * `rules/reminder.ts` 那条路**追加**，同样不动这里已经定下的字节。
   */
  if (options.projectRules) {
    parts.push(`# 项目规则\n\n${options.projectRules}`);
  }
  return createMessage.system(0, parts.join("\n\n"));
}

/** 今天的日期，`YYYY-MM-DD`。整个会话只该调一次（见文件头）。 */
export function todayString(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type { PromptContextTree };

/**
 * 🔴 **换模型之后把第 0 条系统提示词里那句模型名重写一遍**（第 230 项）。
 *
 * 这是换模型**唯一**一处非惰性的连带修改：`main.md` 里有一行
 * 「你正跑在模型 `${{ env.model }}` 上」，而它已经是一条躺在对话里的消息了。
 *
 * ## 看着违反第 16 项，其实不是
 *
 * 第 16 项要前缀字节稳定，是为了保住服务端的前缀缓存。而**换模型本来就是
 * 换到另一个缓存命名空间**——旧缓存无论如何都不复用，重写一分钱不多花。
 * 反过来不重写才有害：模型会一直以为自己是另一个模型，
 * 而它**据此判断自己能不能看图、上下文有多大**。
 *
 * ## 两个坑（都不会报错，只会悄悄错）
 *
 * ① **只克隆 `promptContext` 换掉 `env.model`，不重跑 `createRegistry`**——
 *    那会把工具再注册一遍，第 131 项定的是重复注册当场抛。
 * ② **保住第 0 条的 `id`／`ts`**：`/rewind` 和存档都按 id 认消息，
 *    换一个 id 相当于凭空替换掉一条消息。
 *
 * 抽成独立函数是为了**能测**：它原来埋在 `start.ts` 的装配回调里，
 * 而那一层只能靠子进程整体测，上面这两条性质根本照不到。
 *
 * @returns 真的改了返回 true；第 0 条不是系统提示词（不该发生）返回 false。
 */
export function rewriteSystemPromptModel(
  conversation: Conversation,
  promptContext: PromptContextTree,
  modelName: string,
  options: { memory?: boolean; projectRules?: string } = {},
): boolean {
  const all = conversation.all();
  const head = all[0];
  if (head === undefined || head.kind !== MessageKind.System) return false;

  const nextCtx: PromptContextTree = {
    ...promptContext,
    env: { ...(promptContext["env"] as PromptContextTree), model: modelName },
  };
  const rebuilt = buildSystemMessage(nextCtx, options);
  // 🔴 只换正文，`id`／`ts`／`turn` 原样留着（见上面坑②）。
  const patched: SystemMessage = { ...head, text: rebuilt.text };
  conversation.replaceAll([patched, ...all.slice(1)]);
  return true;
}

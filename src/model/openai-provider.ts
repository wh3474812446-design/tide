/**
 * OpenAI 兼容协议的实现 —— 第 0.3 项 + 第 2.1 项 + 第 4 项 + 第 115 项
 *
 * 这一层负责把内部消息格式翻译成线上格式、解析 SSE 流、把用量捞出来。
 * **不做重试**——那是 `retry.ts` 的事（第 7.1 项那笔债要求重试预算统一管）。
 *
 * ⚠️ 一处真实的技术冲突，实现时按下面的办法处理了（已记进《施工顺序.md》）：
 *   第 16 项铁律①要求「思维链条目按模型产出的原始顺序**原样存回、原样传回**」，
 *   目的是保住前缀缓存。但 **DeepSeek 的 OpenAI 兼容接口明确不接受把
 *   `reasoning_content` 回传**（会直接报错）。既然服务端根本不收，也就谈不上缓存。
 *   办法：**默认不回传**，模型配置里给一个 `sendThinkingBack` 开关，
 *   给那些确实支持回传的模型用。思维链本身**照常存进内部消息和存档**——
 *   铁律①里"原样存"那一半没有打折。
 */

import { readFile } from "node:fs/promises";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { InjectionSource, MessageKind, type ImageRef, type Message } from "../core/message.ts";
import { sealTags } from "../core/untrusted.ts";
import type { UsageReport } from "../core/port.ts";
import type { ResolvedModel } from "../config/settings.ts";
import {
  FinishReason,
  StreamEventKind,
  type ModelProvider,
  type ModelRequest,
  type StreamEvent,
} from "./provider.ts";
// 🔴 只借这一个枚举：把「这是哪一档可恢复错误」的结论**显式**交给下游，
//    而不是让它从中文人话里再嗅一遍。见 `classifyHttpError` 里那段。
import { RecoverableKind } from "./retry.ts";

// ── 内部格式 → 线上格式（第 2.1 项的那层转换）──────────────────────

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | Array<Record<string, unknown>>;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

/**
 * 🔴 第 197 项（2026-07-30）：**注入的外层包裹标签是 `<system-reminder>`。**
 *
 * ## 为什么是这个名字，而不是我们自己起一个
 *
 * `system-reminder` 是这类附加内容**业界通行**的那个名字，
 * 模型在训练里见过它。自造一个 `<tide-注入>` 换不来任何东西。
 *
 * ## 「来源」去哪了——它**不在文本里**（这一点曾经被搞混过）
 *
 * 第 2.2 项那个「结构化来源标签」是**消息数据结构上的一个序列化字段**
 * （连"认不出的值落到 Unknown"这个兼容出口也在那一层），**不是标签名的一部分**。
 * 要点就在这儿：下游**不用解析文本**就能区分来源。
 *
 * 我们这边它落在 `Message.source`（`core/message.ts:267`），一直都在。
 * 所以外层标签换名字**不丢任何东西**——曾经把两者合成一个文本标签，
 * 才让「A 类标签名」和「第 2.2 项」看起来像在打架。
 *
 * ## 要让模型看见类别的，用**内层**标签（第 161 项）
 *
 * 第 161 项要求 @ 引用「注入时包在带来源标签的块里」。做法是**两层**：
 * `<user_query>` 之后跟 **`<system-reminder>` 包裹的 `<attached_files>`**。
 * 外层统一、内层标类别，两者不冲突。
 *
 * ## 🔴 正文里的闭合标签必须先破掉，否则这层包裹一钱不值
 *
 * 注入的内容大量来自外部（@ 引用的文件、工具结果尾巴、钩子输出、子助手回报），
 * 只要正文里出现一个闭合的 system-reminder 标签，包裹块**当场提前闭合**，
 * 后面的文字就跑到包裹外面去了——模型会把它当成系统自己说的话。
 * `sealTags` 负责这件事，**它封的标签名必须和这里用的一致**。
 */

/**
 * 来源 → 内层类别标签。**只给"模型确实需要知道这是什么"的那几类。**
 * 其余一律只有外层 `<system-reminder>`。
 */
const INNER_TAG: Partial<Record<string, string>> = {
  [InjectionSource.AtMention]: "attached_files",
};

/**
 * 图片 → OpenAI 的 `image_url` 内容块。用户消息和工具结果两条路共用这一份。
 *
 * 图片在消息里只存路径（第 46 项：base64 进存档会把单文件撑爆），这里才读盘转 base64。
 */
async function imageParts(images: readonly ImageRef[]): Promise<Array<Record<string, unknown>>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const img of images) {
    let base64: string;
    try {
      base64 = (await readFile(img.path)).toString("base64");
    } catch (err) {
      /**
       * 🔴 **图读不到不许抛——抛出去会把整个会话砖化**（2026-07-31 安全审出来的）。
       *
       * 这里在 `toWireMessages` 里，而 `toWireMessages` **每一次请求都要跑一遍**，
       * 包括压缩请求。所以一张图从磁盘上消失（`git checkout` 删掉、清了临时目录、
       * 或者 `--resume` 接一个几天前的会话）之后：
       *   · 说什么都发不出去；
       *   · **连 `/compact` 都发不出去**，因为压缩自己也要走这条路；
       *   · 恢复梯队救不了它——`classifyRecoverable` 认的是服务端返回的
       *     英文关键字（`image` / `media` + `large`），而这条是本地文件系统错误、
       *     文案还是中文，**一个字都匹配不上**，`onMediaTooLarge` 那档永不触发。
       * 结果是**没有任何自救路径**，只能杀掉重开——而那张图早就不重要了。
       *
       * 原来那句「Fail loud：不许悄悄发一条没有图的消息过去，那会让模型
       * 对着不存在的图瞎猜」的**意图是对的，落法是错的**：真正兑现那个意图的
       * 是**明确告诉模型这张图没了**，而不是让整个会话再也发不出请求。
       * 现在把图换成一句可见的说明——模型不会瞎猜，会话也还活着。
       */
      log.warn("model.image_missing", {
        path: img.path,
        error: err instanceof Error ? err.message : String(err),
      });
      parts.push({
        type: "text",
        text: `［这个位置原本有一张图（${img.path}），现在读不到了——可能被删了或移走了。别对它的内容做任何猜测；需要的话让用户重新贴一次。］`,
      });
      continue;
    }
    parts.push({
      type: "image_url",
      image_url: { url: `data:${img.mediaType};base64,${base64}` },
    });
  }
  return parts;
}

function wrapInjection(source: string, text: string): string {
  const sealed = sealTags(text);
  const inner = INNER_TAG[source];
  const body = inner === undefined ? sealed : `<${inner}>\n${sealed}\n</${inner}>`;
  return `<system-reminder>\n${body}\n</system-reminder>`;
}

/**
 * 🔴 `sealTags`（破掉正文里我们自己的框架标签）搬去 `core/untrusted.ts` 了。
 *
 * 原因：第 193 项要让**项目规则文件**也过同一道防伪造，而规则走的是系统提示词、
 * 不经过本文件。按「一件事只能有一份实现」，两边共用那一份，别在这里再写一个。
 * 第 195 项定的容器三档也记在那里。
 */

/**
 * 第 164 项⑥：**用户说的话要包在标签里**，标签是 `<user_query>`。
 *
 * 为什么值得多这一层包裹：对话里塞进去的东西越来越多——注入的上下文、
 * 工具结果尾巴上的提醒、以后的记忆召回和技能发现——它们全都走 user 这个角色。
 * 不做区分的话，**模型分不清哪句是人说的、哪句是系统附的**，
 * 于是会把"被外部改过的文件"这类系统提醒当成用户的新指令去执行。
 *
 * 这和主提示词第 6 段（认清哪些内容是数据）是配套的：
 * 那一段告诉模型这些标签各是什么意思，这里负责真的把标签打上。
 */
function wrapUserText(text: string): string {
  // 🔴 第 208 项：标签是 `<user_query>`（第 164 项⑥的原文）。
  // 同 `wrapInjection`：用户可以粘贴任何东西进来，包括一个闭合标签。
  return `<user_query>\n${sealTags(text)}\n</user_query>`;
}

/**
 * 内部消息 → 线上消息。
 *
 * 是 **async** 的，因为图片按第 83 项只在消息里存**路径**（base64 进存档会
 * 把第 46 项那个单文件撑爆），要发的时候才读盘转 base64。
 */
export async function toWireMessages(
  messages: readonly Message[],
  sendThinkingBack: boolean,
): Promise<WireMessage[]> {
  const out: WireMessage[] = [];
  /** 攒着的思维链，等下一条 assistant 或 tool_call 来认领。 */
  let pendingThinking: string | undefined;

  /**
   * 🔴 **攒着的「工具结果带的图」，等这一批 tool 消息全发完再放**
   * （2026-08-04 第三轮审出来的 P0）。
   *
   * ## 病灶
   *
   * 图片原来是**紧跟在它自己那条 `tool` 后面**就 push 一条 `role:"user"`。
   * 一批只有一个工具调用时没问题；**一批有两个、而第一个读到了图**，就成了：
   *
   * ```
   * [assistant tool_calls=[A,B]]  [tool A]  [user 图]  [tool B]
   *                                          ↑ 插在两条 tool 中间
   * ```
   *
   * 而「带 `tool_calls` 的 assistant 后面必须紧跟那几个 tool 结果，
   * 中间插一条 user 消息**直接 400**」这句话，本仓库在 `conversation.ts`
   * 和 `agent-loop.ts` 四处逐字写着。
   *
   * ## 为什么那道闸看不见
   *
   * `validateForRequest()` 查的是**内部消息**的配对，而这处畸形是**转换器
   * 自己在下游造出来的** —— 实跑过：闸放行，线上消息已经断了。
   *
   * ## 触发条件全是生产默认值
   *
   * `read_file` 是 `concurrencySafe: true`，模型一批发两个读、其中一个是图，
   * 就撞上了。原来那四条测试**全是单条工具结果**，从没测过同批还有别的调用。
   */
  const pendingToolImages: WireMessage[] = [];
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return;
    out.push(...pendingToolImages);
    pendingToolImages.length = 0;
  };

  const flushThinkingOnto = (msg: WireMessage): WireMessage => {
    if (sendThinkingBack && pendingThinking !== undefined) {
      msg.reasoning_content = pendingThinking;
    }
    pendingThinking = undefined;
    return msg;
  };

  for (const msg of messages) {
    /**
     * 🔴 **必须在 push 这条消息之前 flush。**
     *
     * 放在 switch 之后是错的（我第一版就写错了）：那样图会跑到下一条
     * assistant **后面**去，变成「模型先说了话，图才递过来」。
     * 放在这里，语义才是「这一批 tool 结果发完了，紧接着把图递上，然后才是下一条」。
     */
    if (msg.kind !== MessageKind.ToolResult) flushToolImages();

    switch (msg.kind) {
      case MessageKind.System:
        out.push({ role: "system", content: msg.text });
        break;

      case MessageKind.User: {
        // 能看图的模型直接传图片块。图片在消息里只存路径，这里才读盘。
        if (msg.images && msg.images.length > 0) {
          out.push({
            role: "user",
            content: [
              { type: "text", text: wrapUserText(msg.text) },
              ...(await imageParts(msg.images)),
            ],
          });
        } else {
          out.push({ role: "user", content: wrapUserText(msg.text) });
        }
        break;
      }

      case MessageKind.Assistant:
        out.push(flushThinkingOnto({ role: "assistant", content: msg.text }));
        break;

      case MessageKind.Thinking:
        // 攒着，挂到紧随其后的 assistant / tool_call 上。
        pendingThinking = (pendingThinking ?? "") + msg.text;
        break;

      case MessageKind.ToolCall: {
        const call: WireToolCall = {
          id: msg.callId,
          type: "function",
          function: { name: msg.toolName, arguments: msg.argumentsJson },
        };
        // 同一批的多个工具调用要合并进同一条 assistant 消息（第 5 项：一批里并行执行）。
        const last = out[out.length - 1];
        if (last && last.role === "assistant" && last.tool_calls && !last.content) {
          last.tool_calls.push(call);
        } else {
          out.push(flushThinkingOnto({ role: "assistant", tool_calls: [call] }));
        }
        break;
      }

      case MessageKind.ToolResult:
        out.push({ role: "tool", tool_call_id: msg.callId, content: msg.text });
        /**
         * 🔴 **第 214 项：工具结果带的图，得另起一条 user 消息递过去。**
         *
         * 协议约束：OpenAI 兼容协议里 `role:"tool"` 的 `content` **只能是纯字符串**，
         * 放不下图片块。
         *
         * ⚠️ **这一手是我们自己合出来的**——厂商私有协议允许把图片当「视觉块」
         * 直接塞进工具结果里，那是更干净的形态。
         * 我们第 0.3 项定的 OpenAI 兼容协议不允许，只能用紧跟一条消息来近似。
         *
         * 包裹用 `system-reminder`（第 197 项）而不是 `user_query`：
         * **这不是用户说的话**，是 Tide 递进去的东西。不区分的话，
         * 模型会把"这是你刚才要读的图"当成用户的新指令。
         */
        if (msg.images && msg.images.length > 0) {
          // 🔴 **攒着，不当场 push**——当场 push 会插进同一批的两条 tool 之间（见上方注释）。
          pendingToolImages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: wrapInjection(
                  InjectionSource.ToolImage,
                  `这是你上一步用读文件工具要看的图（共 ${msg.images.length} 张）。`,
                ),
              },
              ...(await imageParts(msg.images)),
            ],
          });
        }
        break;

      case MessageKind.Injection:
        out.push({ role: "user", content: wrapInjection(msg.source, msg.text) });
        break;
    }
  }

  // 对话以工具结果收尾时，攒着的图也要发出去。
  flushToolImages();

  return out;
}

// ── SSE 解析 ────────────────────────────────────────────────────────

interface WireDelta {
  content?: string | null;
  /** DeepSeek 等家用这个字段吐思维链。 */
  reasoning_content?: string | null;
  /** 另一些家用这个。 */
  reasoning?: string | null;
  tool_calls?: Array<{
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

interface WireChunk {
  choices?: Array<{ delta?: WireDelta; finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string; type?: string; code?: string };
}

function mapFinishReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case "stop":
      return FinishReason.Stop;
    case "tool_calls":
    case "function_call":
      return FinishReason.ToolCalls;
    case "length":
      return FinishReason.Length;
    case "content_filter":
      return FinishReason.ContentFilter;
    default:
      return FinishReason.Unknown;
  }
}

/**
 * 把 HTTP 错误翻译成分类明确的 TideError。
 * 🔴 第 7.3 项：**上下文超限判为确定性错误，绝不重试**——
 * 重试一模一样的请求只会再超一次，纯属浪费钱和时间。
 */
/**
 * 🔴 **`Retry-After` 是个 HTTP 头，而这个函数原来只收状态码和正文**
 * （2026-08-04 第三轮审出来的）。
 *
 * 第 7.3 项白纸黑字：「**服务端说了等多久就等多久**，它的指令优先于我们自己算的」，
 * 落点是 `retry.ts` 的 `serverRetryHintSeconds` —— 而它只会去 `context.body` 里
 * 正则捞 `retry-after: N`。**全仓库 `headers.get` 零命中**，所以标准写法的
 * `Retry-After` 头一次都没进来过：这条决策在生产上从未生效。
 *
 * 唯一那条测试是**手搓**一个 body 里含 `retry-after: 7` 的 TideError ——
 * 生产上没有任何一条路会产出那种 body。典型的「接了但判据弱」。
 *
 * 具体后果：服务端 429 + `Retry-After: 60`，我们照自己的指数退避等 2/4/8 秒，
 * 三次全撞回 429 → 重试预算耗尽、整个回合失败。
 *
 * headers 是**可选**的：这个函数有十几个测试调用点只关心状态码分类，
 * 加成必填会把它们全改一遍，而那批测试和这条修复没关系。
 */
function retryAfterFromHeaders(headers?: Headers): number | undefined {
  const raw = headers?.get("retry-after");
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  // 形态一：秒数。
  const seconds = Number.parseFloat(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  // 形态二：HTTP 日期（RFC 9110 允许）。换算成"从现在起还要等几秒"。
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  const wait = (at - Date.now()) / 1000;
  return wait > 0 ? wait : 0;
}

export function classifyHttpError(status: number, bodyText: string, headers?: Headers): TideError {
  const lower = bodyText.toLowerCase();
  const retryAfter = retryAfterFromHeaders(headers);
  /** 有就带上；没有就一个字段都不加，别在 context 里留一堆 undefined。 */
  const hint = retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter };
  const looksLikeContextOverflow =
    lower.includes("context") &&
    (lower.includes("length") || lower.includes("window") || lower.includes("exceed"));

  if (status === 413 || looksLikeContextOverflow) {
    return new TideError(ErrorKind.InvalidArgument, `上下文超出模型窗口（HTTP ${status}）`, {
      retryable: false, // 🔴 第 7.3 项
      /**
       * 🔴 **结论要写进 context，不能只写进那句中文**（2026-08-04 第四轮）。
       *
       * 下游 `classifyRecoverable` 原来是从 `message + body` 里嗅**英文**
       * `context` + `length/exceed`——而这里给出的 message 是中文、
       * 413 的正文常常是 nginx 的 `request entity too large` 甚至是空的。
       * 于是第 9 项那套「压缩后重试」的恢复梯队**在 413 上一次都没触发过**，
       * 整回合直接报废。这边拿着状态码是知道答案的，别让下游再猜一遍。
       */
      context: {
        status,
        body: bodyText.slice(0, 2000),
        recoverable: RecoverableKind.PromptTooLong,
      },
      guidance: "先压缩上下文再重发。",
    });
  }
  if (status === 401 || status === 403) {
    return new TideError(ErrorKind.Configuration, `密钥被拒（HTTP ${status}）`, {
      retryable: false,
      context: { status },
      guidance: "检查配置里的 apiKey 是不是过期或写错了。",
    });
  }
  if (status === 429) {
    return new TideError(ErrorKind.Upstream, "被限流了（HTTP 429）", {
      retryable: true,
      // 限流是 `Retry-After` 最典型的场景，头里的指令必须带下去（第 7.3 项）。
      context: { status, body: bodyText.slice(0, 500), ...hint },
    });
  }
  if (status >= 500) {
    const said5xx = serverMessage(bodyText);
    return new TideError(
      ErrorKind.Upstream,
      said5xx === undefined ? `服务端出错（HTTP ${status}）` : `服务端出错（HTTP ${status}）：${said5xx}`,
      { retryable: true, context: { status, body: bodyText.slice(0, 500), ...hint } },
    );
  }
  /**
   * 🔴 **服务端说了原因就必须转述给用户，不许只剩一句「请求失败（HTTP 400）」。**
   *
   * 这条是实战逼出来的（2026-07-31）：首启向导里模型名填成了展示名
   *「deepseek v4 pro」而不是接口认的 `deepseek-chat`，DeepSeek 返回
   * `{"error":{"message":"Model Not Exist"}}`——**那一句话就能立刻定位**。
   * 而当时的实现把它塞进只进日志的 `context`，界面上只显示"请求失败（HTTP 400）"，
   * 结果是对着一个什么都没说的错误干瞪眼。三层（界面／模型／日志）全丢了。
   */
  const said = serverMessage(bodyText);
  return new TideError(
    ErrorKind.Upstream,
    said === undefined ? `请求失败（HTTP ${status}）` : `请求失败（HTTP ${status}）：${said}`,
    {
      retryable: false,
      context: { status, body: bodyText.slice(0, 2000) },
      ...(looksLikeBadModelName(said) ? { guidance: BAD_MODEL_GUIDANCE } : {}),
    },
  );
}

/**
 * 从服务端正文里抠出那句人话。
 *
 * OpenAI 兼容协议的错误体一般是 `{"error":{"message":"…"}}`，但各家不完全一致，
 * 所以解析不出来就**退回原文**——原文再难看也比"请求失败"这四个字有用。
 */
function serverMessage(bodyText: string): string | undefined {
  const trimmed = bodyText.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: unknown }; message?: unknown };
    const msg = parsed.error?.message ?? parsed.message;
    if (typeof msg === "string" && msg.trim() !== "") return msg.trim().slice(0, 300);
  } catch {
    // 不是 JSON。用原文。
  }
  return trimmed.slice(0, 300);
}

/**
 * 服务端这句话像不像"模型名写错了"。
 *
 * ⚠️ 这是**启发式**，判错了最坏也只是多给一条无关的建议，不影响错误本身。
 * 之所以值得单独判：本项目走 OpenAI 兼容协议、模型名是**用户自己填的**
 *（首启向导那一问），所以"模型名写错"是这条路上最高频的 400。
 */
function looksLikeBadModelName(said: string | undefined): boolean {
  if (said === undefined) return false;
  const lower = said.toLowerCase();
  return (
    lower.includes("model") &&
    (lower.includes("not exist") ||
      lower.includes("not found") ||
      lower.includes("does not exist") ||
      lower.includes("invalid"))
  );
}

const BAD_MODEL_GUIDANCE =
  "配置里的模型名多半写错了——要填**接口认的 id**（如 `deepseek-chat`），不是展示名（如「deepseek v4 pro」）。" +
  "跑 `tide doctor` 看当前配的是什么，改 settings.json 里 models.<别名>.model。";

export interface OpenAiProviderOptions {
  alias: string;
  config: ResolvedModel;
  apiKey: string;
  /** 见文件头的说明：默认不回传思维链。 */
  sendThinkingBack?: boolean;
}

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly alias: string;
  readonly config: ResolvedModel;
  private readonly apiKey: string;
  private readonly sendThinkingBack: boolean;

  constructor(options: OpenAiProviderOptions) {
    this.alias = options.alias;
    this.config = options.config;
    this.apiKey = options.apiKey;
    this.sendThinkingBack = options.sendThinkingBack ?? false;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: await toWireMessages(request.messages, this.sendThinkingBack),
      stream: true,
      // 要服务端在流末尾带上用量——第 175 项的「锚」就靠它。
      stream_options: { include_usage: true },
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const maxOut = request.maxOutputTokens ?? this.config.maxOutputTokens;
    if (maxOut !== undefined) body["max_tokens"] = maxOut;
    if (request.temperature !== undefined) body["temperature"] = request.temperature;
    // 第 124 项：结构化输出。
    if (request.responseSchema !== undefined) {
      body["response_format"] = {
        type: "json_schema",
        json_schema: { name: "tide_output", schema: request.responseSchema, strict: true },
      };
    }

    const started = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        throw new TideError(ErrorKind.ExecutionFailed, "请求被取消", { cause: err, retryable: false });
      }
      throw new TideError(ErrorKind.Upstream, `连不上模型接口：${url}`, {
        cause: err,
        retryable: true,
        guidance: "检查网络，或者确认 baseUrl 配对了。",
      });
    }

    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => "");
      // 🔴 headers 一定要传：`Retry-After` 是头不是正文（见 classifyHttpError 上方注释）。
      const err = classifyHttpError(response.status, text, response.headers);
      log.error("model.http_error", err, { alias: this.alias, status: response.status });
      throw err;
    }

    // TextDecoder 开 stream 模式——**中文会跨 chunk**，不开就会在边界上劈出乱码。
    const decoder = new TextDecoder("utf-8");
    const reader = response.body.getReader();
    let buffer = "";

    /** 工具调用按 index 累积（服务端是分片吐的），第 4 项要求攒完整了才吐出去。 */
    const toolAccumulator = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: FinishReason = FinishReason.Unknown;
    let sawUsage = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line === "" || !line.startsWith("data:")) continue;

          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;

          let chunk: WireChunk;
          try {
            chunk = JSON.parse(payload) as WireChunk;
          } catch {
            // 单个坏帧不该毁掉整条流，但要留痕（Fail loud：不静默）。
            log.warn("model.bad_sse_frame", { alias: this.alias, frame: payload.slice(0, 200) });
            continue;
          }

          if (chunk.error) {
            throw new TideError(ErrorKind.Upstream, chunk.error.message ?? "服务端在流里报错", {
              retryable: true,
              context: { alias: this.alias, error: chunk.error },
            });
          }

          if (chunk.usage) {
            sawUsage = true;
            const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
            const prompt = chunk.usage.prompt_tokens ?? 0;
            const usage: UsageReport = {
              // 第 86 项计费字段语义：输入只算**未命中缓存**的，缓存读取单列。
              inputTokens: Math.max(0, prompt - cached),
              cacheReadTokens: cached,
              outputTokens: chunk.usage.completion_tokens ?? 0,
              totalTokens: chunk.usage.total_tokens ?? prompt + (chunk.usage.completion_tokens ?? 0),
              // 🔴 第 115 项：算不出钱就标脏，**不填 0**。定价表在阶段 13 接。
              incomplete: true,
              modelAlias: this.alias,
            };
            yield { kind: StreamEventKind.Usage, usage };
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);

          const delta = choice.delta;
          if (!delta) continue;

          const thinking = delta.reasoning_content ?? delta.reasoning;
          if (typeof thinking === "string" && thinking !== "") {
            yield { kind: StreamEventKind.ThinkingDelta, text: thinking };
          }
          if (typeof delta.content === "string" && delta.content !== "") {
            yield { kind: StreamEventKind.TextDelta, text: delta.content };
          }
          for (const tc of delta.tool_calls ?? []) {
            const slot = toolAccumulator.get(tc.index) ?? { id: "", name: "", args: "" };
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name = tc.function.name;
            if (tc.function?.arguments) slot.args += tc.function.arguments;
            toolAccumulator.set(tc.index, slot);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    // 第 4 项：流结束了，这时候才把攒完整的工具调用吐出去。
    for (const [index, slot] of [...toolAccumulator.entries()].sort((a, b) => a[0] - b[0])) {
      if (slot.name === "") {
        log.warn("model.tool_call_without_name", { alias: this.alias, index });
        continue;
      }
      yield {
        kind: StreamEventKind.ToolCall,
        callId: slot.id === "" ? `tide-call-${index}` : slot.id,
        toolName: slot.name,
        // 参数为空串时补成 `{}`，否则第 10 项那道最终校验会判它不是合法 JSON。
        argumentsJson: slot.args === "" ? "{}" : slot.args,
      };
    }

    if (!sawUsage) {
      // 🔴 第 115 项：服务端没给用量，**显式标脏**，不许当作零。
      log.warn("model.usage_missing", { alias: this.alias });
      yield {
        kind: StreamEventKind.Usage,
        usage: {
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          incomplete: true,
          modelAlias: this.alias,
        },
      };
    }

    log.info("model.call_done", {
      alias: this.alias,
      model: this.config.model,
      ms: Date.now() - started,
      finishReason,
    });

    yield { kind: StreamEventKind.Done, finishReason };
  }
}

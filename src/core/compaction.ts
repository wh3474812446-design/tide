/**
 * 上下文压缩 —— 第 12 / 13 / 14 / 15 / 16 / 17 / 164 项
 *
 * ══ 第 13 项：全量压缩前先做四招轻量减压 ══
 *
 * 🔴 **顺序即语义**（第 13 项 + 遗留标记表：这四招的排序本身就是设计的一部分）。
 * 流水线顺序，以及每一步为什么排在那个位置：
 *
 *   ① 工具结果尺寸预算  —— 放 microcompact 前：microcompact 纯按 tool_use_id 操作、
 *                          从不检查内容，内容替换对它不可见，两者可以干净组合
 *   ② snip 剪历史片段   —— snip 释放的 token 量**显式传给**全量压缩的阈值判断，
 *                          因为幸存消息的 usage 仍反映剪前大小，不传就看不见节省
 *   ③ 时间触发就地清理  —— 距上次模型响应超时 → 判定服务端缓存已冷，
 *                          反正要全量重写，干脆先就地清掉旧工具结果内容（第 168 项补的第四招）
 *   ④ 旧段折叠成投影    —— 放全量压缩前：赌「折叠后降到阈值下，全量压缩变 no-op，
 *                          **保住细粒度上下文而不是换成一坨摘要**」
 *
 * ⚠️ **cached microcompact 那一招已排除**（第 13 项明确）——
 * 它要厂商私有的缓存编辑接口配合，我们这条协议接不到。
 *
 * ══ 第 14 项：压缩走旁路调用，不进主循环 ══
 * 旁路调用**结构性免疫死锁**。另一条路是复用主循环、再靠一道"查询来源"守卫
 * 把压缩请求排除出去——那种写法漏排除一次就死锁。
 *
 * 🔴 **死规矩（与走哪条代码路径无关）**：压缩请求必须是
 * **「原对话 + 一条压缩指令」**的形状，前缀与主对话一致，否则服务端隐式缓存全丢。
 * 实测过的代价：不共享缓存的那条路径 98% 未命中、一天烧掉 380 亿 token。
 * 我们没有显式缓存管理，隐式命中是唯一省钱手段，**所以这条在我们身上格外要紧**。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { InjectionSource, MessageKind, createMessage, type Message } from "./message.ts";
import { estimateTokens } from "../model/tokens.ts";

// ── 参数 ────────────────────────────────────────────────────────────

export const RELIEF_LIMITS = {
  /** 招①：单条工具结果超过这个字符数就整体换占位符。 */
  toolResultBudgetChars: 4000,
  /** 招①：最近 3 个回合的工具结果永不动。 */
  protectRecentTurns: 3,
  /** 招③：距上次模型响应超过这么久，判定服务端缓存已冷。 */
  cacheColdAfterMs: 5 * 60 * 1000,
  /** 🔴 第 12 项遗留标记：**文件重读必须设预算上限**，否则重读吃掉刚省下的空间。 */
  fileRereadBudgetChars: 20_000,
} as const;

/**
 * 🔴 第 168 项：**时间触发那招的判据，只有这一份。**
 *
 * 两个地方都要用它：
 *   ① 减压器里的招③——决定"要不要就地清旧工具结果"；
 *   ② **主循环**——决定"要不要在还没撞线的时候先清一轮"。
 *
 * 决策原文：「离上次压缩过了足够久就先做一轮轻量清理，**不等撞线**」。
 * ⚠️ 第 ② 处原来根本不存在：整个减压入口被关在「到了 85% 才进」那道门后面，
 * 于是这一招**结构上永远等到撞线才可能触发**，"不等撞线"那半句从没成立过。
 *
 * 两处各写一遍判据 = 两处各错一遍（第 129／111 项刚踩过），所以收在这里。
 */
export function isCacheCold(lastResponseAtMs: number | undefined, nowMs: number): boolean {
  if (lastResponseAtMs === undefined) return false;
  return nowMs - lastResponseAtMs > RELIEF_LIMITS.cacheColdAfterMs;
}

export interface ReliefResult {
  messages: Message[];
  /**
   * 🔴 释放了多少 token（估算）。
   * 必须**显式传给**全量压缩的阈值判断——幸存消息的 usage 还是减压前的数字，
   * 不传就看不见节省——这是个专门点过名的坑。
   */
  tokensFreed: number;
  /** 每一招各自干了什么，供日志和界面留痕。 */
  actions: string[];
}

/** 招①用的占位符。**记编号可回读**（第 13 项原文）。 */
function toolResultPlaceholder(callId: string, originalChars: number): string {
  return `[工具结果已省略——太大（原 ${originalChars} 字符）。要看全文就用编号重新读：${callId}]`;
}

/** 招③用的占位符。 */
function coldCachePlaceholder(callId: string): string {
  return `[工具结果已就地清理——服务端缓存已冷，反正要重写前缀。编号：${callId}]`;
}

export interface ReliefContext {
  /** 当前回合号，用来判断"最近 N 个回合"。 */
  currentTurn: number;
  /** 上次模型响应的时间戳（毫秒）。招③靠它判断缓存冷没冷。 */
  lastResponseAtMs?: number;
  /** 现在几点（毫秒）。显式传进来，测试才好写。 */
  nowMs: number;
  /**
   * 🔴 招④用：**还差多少 token 才回到线下**。
   *
   * 不传（或 0）＝ 不折叠。折叠是四招里最伤的一招，
   * 只有"前面三招还不够"时才值得动它，而且**只折到够为止**。
   * 时间触发那条路（还没撞线，只是闲了一阵）传的就是 0——
   * 提前清理不该顺手把历史啃掉一截。
   */
  tokensStillNeeded?: number;
  /**
   * 🔴 第 222 项：这一趟**只是缓存冷了顺手清清**，还远没有上下文压力。
   *
   * 传 `true` 时**只跑招③**，招①②④一律跳过。
   *
   * 为什么非分这一档不可（2026-07-31 拍板）：
   * 原来这条路跑的是全套。于是离开几分钟回来打个字——**哪怕上下文才用了 5%**——
   * 所有超过 4000 字的工具结果和**全部旧思维链**就被清掉了。
   * 招③自己的理由是「反正要全量重写前缀，那就趁机清掉」，
   * 而这条路上**并没有全量压缩**，那个前提根本不成立；
   * 招①②更是纯粹的损失：没有任何压力，却把上下文丢了。
   *
   * 招③留着是因为它确实随缓存失效一起"免费"：那些工具结果反正要重发一遍。
   */
  coldOnly?: boolean;
}

/**
 * 第 13 项的四招轻量减压。**顺序不许改**，理由见文件头。
 */
export function applyLightweightRelief(
  input: readonly Message[],
  ctx: ReliefContext,
): ReliefResult {
  let messages = [...input];
  let tokensFreed = 0;
  const actions: string[] = [];

  const isProtected = (msg: Message): boolean =>
    msg.turn > ctx.currentTurn - RELIEF_LIMITS.protectRecentTurns;

  // ── 招① 工具结果尺寸预算 ────────────────────────────────────────
  // 排第一的理由：内容替换对后续几招是"可见"的，先做它，后面几招才能在
  // 已经瘦下来的内容上做判断，不会互相抵消。
  // 🔴 第 222 项：只是缓存冷了的那一趟不跑这招——没有压力就不该丢东西。
  if (ctx.coldOnly !== true) {
    let hits = 0;
    messages = messages.map((msg) => {
      if (msg.kind !== MessageKind.ToolResult) return msg;
      if (isProtected(msg)) return msg;
      if (msg.text.length <= RELIEF_LIMITS.toolResultBudgetChars) return msg;
      tokensFreed += estimateTokens(msg.text) - estimateTokens(toolResultPlaceholder(msg.callId, msg.text.length));
      hits += 1;
      return { ...msg, text: toolResultPlaceholder(msg.callId, msg.text.length) };
    });
    if (hits > 0) actions.push(`招①工具结果换占位符 ${hits} 条`);
  }

  // ── 招② 剪历史片段（snip）──────────────────────────────────────
  // 这里剪的是"已经没有引用价值"的中间产物：思维链。
  // 🔴 剪掉的量必须计入 tokensFreed 传给阈值判断。
  // 🔴 第 222 项：同上。思维链一旦剪掉就找不回来了，没压力时更不该动。
  if (ctx.coldOnly !== true) {
    const before = messages.length;
    messages = messages.filter((msg) => {
      if (msg.kind !== MessageKind.Thinking) return true;
      if (isProtected(msg)) return true;
      tokensFreed += estimateTokens(msg.text);
      return false;
    });
    const cut = before - messages.length;
    if (cut > 0) actions.push(`招②剪掉旧思维链 ${cut} 条`);
  }

  // ── 招③ 时间触发就地清理（第 168 项补的第四招）──────────────────
  // 排在这个位置，对应流水线上 microcompact 那个槽位。
  // 理由：距上次响应超时 → 服务端缓存已冷 → 反正要全量重写前缀，
  // 那就趁机把旧工具结果就地清掉，不必等撞线才手忙脚乱。
  if (isCacheCold(ctx.lastResponseAtMs, ctx.nowMs)) {
    let hits = 0;
    messages = messages.map((msg) => {
      if (msg.kind !== MessageKind.ToolResult) return msg;
      if (isProtected(msg)) return msg;
      if (msg.text.startsWith("[工具结果已")) return msg; // 已经被招①处理过了
      tokensFreed += estimateTokens(msg.text) - estimateTokens(coldCachePlaceholder(msg.callId));
      hits += 1;
      return { ...msg, text: coldCachePlaceholder(msg.callId) };
    });
    if (hits > 0) actions.push(`招③缓存已冷，就地清理 ${hits} 条旧工具结果`);
  }

  // ── 招④ 旧段折叠成摘要投影 ──────────────────────────────────────
  // 🔴 排在**全量压缩之前**的理由：
  // 赌「折叠后降到阈值下，全量压缩就变 no-op，**保住细粒度上下文而不是换成一坨摘要**」。
  //
  // 🔴 **只在前面三招不够时才动手，而且只折到够为止。**
  // 折叠是四招里最伤的一招（旧回合的过程整段变成一行提要），
  // 无条件跑等于每次减压都把历史啃掉一截——那不是"赌一把省下全量压缩"，是提前交学费。
  // 🔴 第 222 项：`coldOnly` 的契约是「只跑招③」，这里也要真挡住。
  // 原来只靠调用方恰好传 `tokensStillNeeded: 0`——那是**约定**不是**闸**，
  // 任何一个传了 `coldOnly: true` 且 `tokensStillNeeded > 0` 的调用方
  // 都会让上面那句文档变成谎话。（2026-07-31 牵连复查揪出的：
  // 当时把 `coldOnly` 从代码里整个删掉，配套那条测试照样是绿的。）
  if (ctx.coldOnly !== true) {
    const shortfall = (ctx.tokensStillNeeded ?? 0) - tokensFreed;
    if (shortfall > 0) {
      const folded = foldOldTurns(messages, ctx.currentTurn, shortfall);
      if (folded.turnsFolded > 0) {
        messages = folded.messages;
        tokensFreed += folded.tokensFreed;
        actions.push(`招④折叠了 ${folded.turnsFolded} 个旧回合`);
      }
    }
  }

  if (tokensFreed === 0) {
    /**
     * 🔴 **两条路要分开说，因为后半句在 `coldOnly` 那条路上是假的**
     * （2026-08-01 全量 review 查出）。
     *
     * `coldOnly` 是第 222 项那条「只跑招③」的路，触发它的是缓存变冷、
     * 不是撞了阈值——`pressure.shouldCompact` 本来就是 false，
     * `agent-loop` 那边必然从 `if (!stillOver)` 返回，**后面根本没有全量压缩**。
     * 照原样写「交给全量压缩」就是在编造一个不会发生的后续（方法论⑤）。
     *
     * 只进日志、不上界面，所以危害有限——但下一个人查压缩为什么没生效时，
     * 读到的就是这句话。
     */
    actions.push(
      ctx.coldOnly === true
        ? "招③没能省出空间（缓存变冷这条路只跑这一招，到此为止）"
        : "四招都没能省出空间，交给全量压缩",
    );
  }

  return { messages, tokensFreed, actions };
}

/**
 * 🔴 招④：把**旧回合整个**折成一行投影。
 *
 * ## 为什么按「整回合」折，不按消息折
 *
 * 线上格式要求带 `tool_calls` 的 assistant 消息后面**必须紧跟**它那几条 `tool` 结果。
 * 挑着删消息 → 留下一条没有配对的工具结果 → **请求直接 400**，
 * 而第 10 项那道兜底闸只查配对不查顺序，这种畸形它看不出来。
 * 按整回合进出，配对天然成立。
 *
 * ## 折掉的东西去哪了
 *
 * **原文还在会话存档里**（第 46 项），折叠只影响"这一次请求带什么"。
 * 换句话说，折叠是一次**可逆的读时投影**，不是删除。
 *
 * ## 🔴 保护线和招①共用同一条
 *
 * 最近 `protectRecentTurns` 个回合一律不折——正在干的那件事的现场不能动。
 * 系统提示（第 17 项：压缩后原样保留）和用户自己说的话也不折：
 * 折掉用户的原话，模型就再也不知道最初被要求做什么了。
 */
function foldOldTurns(
  input: readonly Message[],
  currentTurn: number,
  needed: number,
): { messages: Message[]; tokensFreed: number; turnsFolded: number } {
  const oldestKept = currentTurn - RELIEF_LIMITS.protectRecentTurns;

  /** 这一回合里可以折掉的：助手说的话、思维链、工具调用和结果。 */
  const foldable = (msg: Message): boolean =>
    msg.kind === MessageKind.Assistant ||
    msg.kind === MessageKind.Thinking ||
    msg.kind === MessageKind.ToolCall ||
    msg.kind === MessageKind.ToolResult;

  const byTurn = new Map<number, Message[]>();
  for (const msg of input) {
    if (msg.turn > oldestKept || !foldable(msg)) continue;
    const list = byTurn.get(msg.turn);
    if (list === undefined) byTurn.set(msg.turn, [msg]);
    else list.push(msg);
  }

  /**
   * 🔴 **从最旧的开始折，折够了就停。**
   * 一次全折掉等于把能留的细节也扔了——第 13 项赌的是"折叠后降到线下"，
   * 不是"把历史清空"。留得越多，下一轮可用的上下文越好。
   */
  const targets = new Set<number>();
  let projected = 0;
  for (const [turn, list] of [...byTurn].sort((a, b) => a[0] - b[0])) {
    if (projected >= needed) break;
    // 只有一条的回合折了也省不下什么，反而多一行噪音。
    if (list.length < 2) continue;
    targets.add(turn);
    for (const msg of list) {
      projected += estimateTokens("text" in msg ? msg.text : "");
      if (msg.kind === MessageKind.ToolCall) projected += estimateTokens(msg.argumentsJson);
    }
  }
  if (targets.size === 0) return { messages: [...input], tokensFreed: 0, turnsFolded: 0 };

  let tokensFreed = 0;
  const out: Message[] = [];
  const emitted = new Set<number>();

  for (const msg of input) {
    if (!targets.has(msg.turn) || !foldable(msg)) {
      out.push(msg);
      continue;
    }
    tokensFreed += estimateTokens("text" in msg ? msg.text : "");
    if (msg.kind === MessageKind.ToolCall) tokensFreed += estimateTokens(msg.argumentsJson);

    if (emitted.has(msg.turn)) continue;
    emitted.add(msg.turn);
    const projection = projectTurn(msg.turn, byTurn.get(msg.turn) ?? []);
    tokensFreed -= estimateTokens(projection);
    out.push(createMessage.injection(msg.turn, InjectionSource.CompactionNotice, projection));
  }

  return { messages: out, tokensFreed: Math.max(0, tokensFreed), turnsFolded: targets.size };
}

/**
 * 一个旧回合折成什么样。
 *
 * 🔴 **确定性拼装，不叫模型**（第 50 项那条倾向：能用代码拦住的就别问模型）。
 * 折叠发生在"快到线了"的时候——那正是最不该再多发一次请求的时刻。
 */
function projectTurn(turn: number, messages: readonly Message[]): string {
  const tools = messages
    .filter((m) => m.kind === MessageKind.ToolCall)
    .map((m) => (m.kind === MessageKind.ToolCall ? m.toolName : ""))
    .filter((n) => n !== "");
  const lastSaid = [...messages].reverse().find((m) => m.kind === MessageKind.Assistant);

  const parts = [`【第 ${turn} 回合 · 已折叠】`];
  if (tools.length > 0) parts.push(`用过：${[...new Set(tools)].join("、")}（共 ${tools.length} 次）`);
  if (lastSaid !== undefined && "text" in lastSaid && lastSaid.text.trim() !== "") {
    const said = lastSaid.text.trim();
    // 截断要**说明截断了**，不然模型会把半句话当成完整结论。
    parts.push(`当时的结论：${said.length <= 200 ? said : `${said.slice(0, 200)}…（截断）`}`);
  }
  // 🔴 折掉了什么要说清楚，否则模型会以为这一回合本来就这么点内容。
  parts.push("（这一回合的完整过程已折叠，只留这条提要；原文在会话存档里。）");
  return parts.join("\n");
}

// ── 第 12 项：全量压缩时两边都要 ────────────────────────────────────

export interface KeyAssets {
  /** 项目规则文件内容（第 16 项铁律②：一旦注入永不替换）。 */
  projectRules?: string;
  /** 最后一条真实提问。 */
  lastUserQuestion?: string;
  /**
   * 🔴 **第 203 项：用户干活途中插的话（第 37 项），按时间顺序**。
   *
   * 它和 `lastUserQuestion` 是**两样东西**：插话的 `kind` 是 `Injection` 不是 `User`，
   * 所以下面 `collectKeyAssets` 那个"往回找最后一条 `User`"的循环**看不见它**。
   * 而它是**用户原话**——「等一下，别动 src/pay 目录」这种，丢了模型会拿旧前提接着干，
   * 后果是事实错误，不是少一层反馈。
   *
   * 判据是**一条布尔**（"是不是插话"），不是排名——通行的做法就是白名单。
   * 第 155 项那张 15 级优先级表已按第 203 项撤销，理由见 `core/message.ts` 那段注释。
   */
  interjections: string[];
  /** 当前回合的工具结果尾巴。 */
  recentToolResults: string[];
  /** 最近访问过的文件，压缩后要重新读回来（第 12 项的后半）。 */
  recentFiles: Array<{ path: string; content: string }>;
}

/**
 * 第 12 项：**关键资产逐字回填**（不经摘要模型）+ **最近文件重读**。
 *
 * 🔴 遗留标记：**文件重读必须设预算上限**，否则重读会吃掉刚省下来的空间、
 * 压缩完很快又到线。超预算的文件只留路径，让模型自己按需再读。
 */
export function buildPostCompactionContext(assets: KeyAssets): {
  verbatim: string[];
  rereadFiles: string[];
  skippedFiles: string[];
} {
  const verbatim: string[] = [];

  // 逐字回填，一个字都不经摘要模型。
  if (assets.projectRules) verbatim.push(`【项目规则·原样保留】\n${assets.projectRules}`);
  if (assets.lastUserQuestion) verbatim.push(`【最后一条提问·原样保留】\n${assets.lastUserQuestion}`);
  // 第 203 项：插话是用户原话，和上面那条提问同级——**不设预算、不排名、一条不丢**。
  for (const said of assets.interjections) {
    verbatim.push(`【用户中途交代·原样保留】\n${said}`);
  }
  for (const result of assets.recentToolResults) {
    verbatim.push(`【当前回合工具结果·原样保留】\n${result}`);
  }

  // 文件重读，带硬预算。
  const rereadFiles: string[] = [];
  const skippedFiles: string[] = [];
  let budget = RELIEF_LIMITS.fileRereadBudgetChars;
  for (const file of assets.recentFiles) {
    if (file.content.length <= budget) {
      rereadFiles.push(`【重读】${file.path}\n${file.content}`);
      budget -= file.content.length;
    } else {
      // Fail loud：跳过了要说，别让模型以为它手里是最新的。
      skippedFiles.push(file.path);
    }
  }

  return { verbatim, rereadFiles, skippedFiles };
}

/**
 * 从对话里挑出第 12 项要求「逐字回填」的那几样。
 *
 * 第 12 项原文：关键资产逐字回填（**项目规则、最后一条真实提问、当前回合工具结果尾巴**，
 * 都不经摘要模型）+ 把最近访问过的文件重新读回来。
 * **第 203 项另加一样：用户中途插的话**（理由见 `KeyAssets.interjections`）。
 *
 * ⚠️ 这个函数**不是**唯一的填充处：`projectRules` 和 `recentFiles` 由调用方
 * （`agent-loop.ts` 的 `runFullCompaction`）补上——前者从规则提醒器取，
 * 后者要从磁盘重读。看这里返回 `recentFiles: []` 就断定"文件重读没实现"是会看错的。
 */
export function collectKeyAssets(messages: readonly Message[]): KeyAssets {
  const lastTurn = messages[messages.length - 1]?.turn ?? 0;

  // 最后一条真实提问：**用户自己说的**，不算注入。
  let lastUserQuestion: string | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.kind === MessageKind.User) {
      lastUserQuestion = msg.text;
      break;
    }
  }

  /**
   * 🔴 第 203 项：插话也是用户原话，但它的 `kind` 是 `Injection`——
   * **上面那个循环只认 `User`，从来看不见它**，于是「等一下，别动 src/pay 目录」
   * 这种话每次全量压缩都被卷进摘要。这里单独捞一遍，按时间顺序保留全部。
   */
  const interjections = messages
    .filter((m) => m.kind === MessageKind.Injection && m.source === InjectionSource.Interjection)
    // `filter` 不收窄类型，这里照隔壁 `recentToolResults` 的既有写法再判一次。
    .map((m) => (m.kind === MessageKind.Injection ? m.text : ""))
    .filter((t) => t !== "");

  // 当前回合的工具结果尾巴——正在干的那件事的现场，丢了模型就断片。
  const recentToolResults = messages
    .filter((m) => m.kind === MessageKind.ToolResult && m.turn >= lastTurn)
    .map((m) => (m.kind === MessageKind.ToolResult ? `${m.toolName}：${m.text}` : ""))
    .filter((t) => t !== "");

  return {
    ...(lastUserQuestion === undefined ? {} : { lastUserQuestion }),
    interjections,
    recentToolResults,
    recentFiles: [],
  };
}

// ── 第 164 项：压缩那次调用自己的提示词 ─────────────────────────────

/**
 * 第 164 项：压缩要有自己的提示词——九段结构
 * + 用完即删的草稿块 + **前后夹击的禁工具条款**。
 *
 * 禁工具条款为什么要"前后夹击"（放开头也放结尾）：有实测数据，
 * 这样写工具误调率是 0.01%，只放一处是 2.79%。压缩这一趟要是被模型
 * 顺手调了个工具，整个压缩就废了。
 */
export const COMPACTION_PROMPT = `你现在要把上面这段对话压缩成一份摘要，好让它能接着往下干活。

⛔ 这一趟**不许调用任何工具**。只输出摘要正文。

请按下面九段来写，每段都要有；某段确实没内容就写"无"：

1. **要干什么**：用户最初的目标，以及中途调整过什么
2. **已经干完的**：具体做了哪些改动，改了哪些文件
3. **当前进行到哪一步**：正在做什么，下一步该做什么
4. **关键决定**：过程中定下的方案和理由（这部分不许压缩掉理由）
5. **踩过的坑**：试过但不行的路子，避免重复走
6. **涉及的文件**：路径清单，标出哪些改过
7. **待办**：还没做完的事
8. **用户明确交代过的要求**：原话尽量保留
9. **接下来第一步该做什么**

写摘要时的纪律：
- 宁可长一点也不要丢掉"为什么"——只留结论不留理由，接手的人会重复犯错
- 文件路径、函数名、命令这类具体信息**原样保留**，不要概括成"相关文件"
- 不要写"用户似乎""大概是"这类模糊表述，不确定就不写

⛔ 再说一次：**这一趟不许调用任何工具**，只输出摘要正文。`;

/**
 * 🔴 第 14 项那条死规矩的落地：压缩请求 = **原对话 + 一条压缩指令**。
 *
 * 前缀必须与主对话**逐字节一致**，否则服务端隐式缓存全丢。
 * 所以这里**只在末尾追加一条**，绝不改动前面任何一条消息，也不换系统提示词
 * （第 17 项：压缩后系统提示词保持原样，不换极简版）。
 */
export function buildCompactionRequest(
  messages: readonly Message[],
  /**
   * 第 165 项④：`/compact` 带的那句自定义指令（"这次重点保留什么"）。
   * 拼在压缩指令后面，不替换它——第 164 项那份九段结构是压缩质量的保证，不能被一句话顶掉。
   */
  extraInstruction?: string,
): Message[] {
  if (messages.length === 0) {
    throw new TideError(ErrorKind.Internal, "没有可压缩的对话");
  }
  const lastTurn = messages[messages.length - 1]?.turn ?? 0;
  const prompt =
    extraInstruction === undefined || extraInstruction.trim() === ""
      ? COMPACTION_PROMPT
      : [
          COMPACTION_PROMPT,
          "",
          "## 这一次的额外要求（用户特别交代的）",
          "",
          extraInstruction.trim(),
          "",
          "🔴 这条是**加在上面九段之上**的侧重，不是替代——上面每一段照旧要写。",
        ].join("\n");
  return [...messages, createMessage.user(lastTurn, prompt)];
}

/**
 * 第 165 项③：**压缩请求自己都放不下**时，按轮次截掉最老的一组再试。
 *
 * ## 为什么会发生
 *
 * 压缩请求的形状是「原对话 + 一条压缩指令」（第 14 项那条死规矩）。
 * 如果对话本身已经把窗口撑满，那这份请求也超限——**压缩本身失败了**，
 * 而压缩正是用来解决超限的，于是卡死：想压缩要先压缩。
 *
 * ## 怎么破
 *
 * 按**回合**为单位从最老的开始丢。按回合而不是按条：
 * 一个回合里的工具调用和工具结果必须配对（第 10 项那道最终校验会拦下不配对的），
 * 按条截会截出半个回合。
 *
 * 🔴 **丢了多少要说出来**，写进留给模型的说明里——
 * 摘要里少了最早那几轮的内容，不说的话下游没人知道那段是"没写"还是"本来没有"。
 *
 * @returns 截掉之后的消息，以及被丢掉的回合数。丢不动了（只剩一个回合）就返回 undefined。
 */
export function dropOldestTurn(
  messages: readonly Message[],
): { messages: Message[]; droppedTurn: number } | undefined {
  // 系统消息不算回合，永远留着（第 17 项：压缩后系统提示词保持原样）。
  const system = messages.filter((m) => m.kind === MessageKind.System);
  const rest = messages.filter((m) => m.kind !== MessageKind.System);
  if (rest.length === 0) return undefined;

  const turns = [...new Set(rest.map((m) => m.turn))].sort((a, b) => a - b);
  // 只剩一个回合就丢不动了——再丢就什么都不剩，那不叫压缩。
  if (turns.length <= 1) return undefined;

  const oldest = turns[0]!;
  return {
    messages: [...system, ...rest.filter((m) => m.turn !== oldest)],
    droppedTurn: oldest,
  };
}

/**
 * 把摘要 + 关键资产装配成压缩后的新对话。
 *
 * 第 2.2 项：压缩说明本身也是一条注入，**带来源标签**。
 */
export function assembleCompactedConversation(
  systemMessage: Message | undefined,
  summary: string,
  assets: KeyAssets,
  turn: number,
): Message[] {
  const { verbatim, rereadFiles, skippedFiles } = buildPostCompactionContext(assets);
  const out: Message[] = [];

  // 第 17 项：系统提示词原样保留。
  if (systemMessage) out.push(systemMessage);

  const parts = [`【上文摘要】\n${summary}`, ...verbatim, ...rereadFiles];
  if (skippedFiles.length > 0) {
    // Fail loud：跳过的文件要出现在正文里，不能只埋日志。
    parts.push(
      `【这些文件太大没有重读，需要时自己用工具读】\n${skippedFiles.map((p) => `- ${p}`).join("\n")}`,
    );
  }

  out.push(createMessage.injection(turn, InjectionSource.CompactionNotice, parts.join("\n\n")));

  log.info("compaction.assembled", {
    summaryChars: summary.length,
    verbatimBlocks: verbatim.length,
    rereadFiles: rereadFiles.length,
    skippedFiles: skippedFiles.length,
  });

  return out;
}

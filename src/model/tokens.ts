/**
 * token 估算 —— 第 175 项 + 第 11 项
 *
 * 第 175 项定的架构：**服务端返回的 usage 当锚点 + 本地估增量**。
 * 成熟实现独立收敛到同一个「锚 + 增量」形状，属标准答案。
 * 明确**不做**走接口真数 token 的精确通道——专门的 token 计数接口是厂商私有协议上的东西，
 * 我们走 OpenAI 兼容协议接不上。
 *
 * 第 11 项：压缩触发线走**百分比制默认 85%**，窗口大小写在模型配置里。
 *
 * ⚠️ **本地估算公式偏离了通行做法，理由如下**（已记进《施工顺序.md》的施工中的发现）：
 *   通行的粗估是「字节/4」，或者「字符/4 再乘 4/3」——
 *   这两个公式都是**为英文调的**。项目主人 全程用中文，而中文的 token 密度完全不同：
 *   常用汉字在主流分词器里大约 1 字符 ≈ 0.6～1 token，按「字符/4」估会**低估三到五倍**，
 *   直接后果是压缩触发线形同虚设、真到窗口上限时才发现。
 *   所以这里**分别统计 CJK 与非 CJK 字符**再加权。成本一样是一次遍历。
 *   架构（锚+增量）没有变，变的只是增量那一项的估法。
 */

/** 第 11 项：压缩触发线默认 85%。 */
export const DEFAULT_COMPACTION_THRESHOLD = 0.85;

/**
 * 第 80 项「快满时提前警告」的那条线：**压缩线往前 10 个百分点**（默认 75%）。
 *
 * 成熟做法的预警线都是**相对压缩线**定的，不是绝对百分比：
 *   - 一种口径是挂在「阈值 − 10%」上；
 *   - 另一种是「自动压缩线再往回减 20k」。
 * 我们是百分比制（第 11 项），所以取「阈值 − 10 个百分点」。
 *
 * 🔴 **必须从压缩线算出来，不许写死 0.75**：写死的那天有人调了压缩线，
 * 预警就会跑到压缩线后面去——"提前警告"变成"事后通知"，而这种错在界面上看不出来。
 *
 * ⚠️ 只做一档（黄），不做 20%/10% 两档：第二档（红）对应的是
 * "已经越过压缩线还在涨"，而我们越线就自动压缩了，那一档在这套设计里没有对应状态。
 */
export const CONTEXT_WARN_THRESHOLD = DEFAULT_COMPACTION_THRESHOLD - 0.1;

/**
 * 每张图片按常数 765 计。
 * 各家实际计价不同，但图片本来就少，且真实值会被下一次服务端 usage 冲掉。
 */
export const TOKENS_PER_IMAGE = 765;

/** CJK 统一表意文字、扩展 A、兼容表意、假名、谚文，以及全角标点。 */
const CJK_PATTERN =
  /[　-〿぀-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]/gu;

/**
 * 粗估一段文本的 token 数。
 *
 * - CJK 字符：× 0.7（保守偏高一点——**估高了只是早一点压缩，估低了会撞窗口**，
 *   两种错的代价不对称）
 * - 其余字符：/ 4（英文的通行经验值）
 * - 再整体 × 4/3 作保守垫（理由同上：宁可早压）
 */
export function estimateTokens(text: string): number {
  if (text === "") return 0;
  const cjkCount = text.match(CJK_PATTERN)?.length ?? 0;
  const restCount = text.length - cjkCount;
  const raw = cjkCount * 0.7 + restCount / 4;
  return Math.ceil((raw * 4) / 3);
}

export interface UsageAnchor {
  /** 服务端报的全量 token 数——**权威值**。 */
  totalTokens: number;
  /** 这个锚点对应到第几条消息（之后的消息才需要本地估）。 */
  anchoredAtIndex: number;
}

/**
 * 第 175 项的「锚 + 增量」：
 * 用最后一次服务端 usage 当锚，其后新增的内容用本地估算累加。
 *
 * @param anchor 最近一次服务端返回的用量。没有锚（第一轮）时传 undefined。
 * @param textsSinceAnchor 锚之后新加进对话的文本片段。
 * @param imagesSinceAnchor 锚之后新加的图片张数。
 */
export function tokenCountWithEstimation(
  anchor: UsageAnchor | undefined,
  textsSinceAnchor: readonly string[],
  imagesSinceAnchor = 0,
): number {
  const base = anchor?.totalTokens ?? 0;
  let delta = imagesSinceAnchor * TOKENS_PER_IMAGE;
  for (const text of textsSinceAnchor) {
    delta += estimateTokens(text);
  }
  return base + delta;
}

export interface ContextPressure {
  used: number;
  window: number;
  ratio: number;
  /** 到没到压缩线（第 11 项）。 */
  shouldCompact: boolean;
  /** 已经超过窗口了——第 3.3 项那次「工具输出灌完后」的检查靠它。 */
  overflowing: boolean;
}

/**
 * 算当前的上下文压力。第 3.3 项要求一个回合查**两次**：
 * 调模型前一次、工具输出灌完后再一次。
 */
export function contextPressure(
  usedTokens: number,
  contextWindow: number,
  threshold = DEFAULT_COMPACTION_THRESHOLD,
): ContextPressure {
  // 窗口配成 0 或负数是配置错误，按"随时该压"处理比除零安全。
  if (contextWindow <= 0) {
    return { used: usedTokens, window: contextWindow, ratio: 1, shouldCompact: true, overflowing: true };
  }
  const ratio = usedTokens / contextWindow;
  return {
    used: usedTokens,
    window: contextWindow,
    ratio,
    shouldCompact: ratio >= threshold,
    overflowing: ratio >= 1,
  };
}

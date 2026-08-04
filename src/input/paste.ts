/**
 * 大段粘贴：真替换成占位符 —— 第 35 项 + 第 152 项（阈值）
 *
 * ## 「真替换」和「只是折叠显示」的区别，是这一项的全部要害
 *
 * 把大段粘贴在输入框里缩成一个小标签有两种做法，看起来一模一样，但底下完全不同
 * （决策记录第 35 项的更正说明）：
 *
 *   只折叠显示   纯**显示层**折叠，不是卸载阈值，发送时全文照发。
 *   真替换       输入框里存的就是占位符，提交给模型时才展开。
 *
 * 我们选真替换。它额外买到一道**安全边界**，这是第 35 项选它的关键理由：
 *
 * 🔴 **命令判定、关键词检测用的都是展开前文本。**
 *    你粘贴进来的东西不管长什么样——哪怕头一行就是 `/exit`——
 *    它在输入框里只是一个 `[粘贴内容 #1 ＋900 行]`，斜杠命令路由**看不见**它，
 *    所以粘贴内容伪装不成用户指令。展开只发生在流水线最后一步。
 *
 *    这件事的落地位置在 `app/start.ts` 的 `onInput`：**先 route 再 expand**。
 *    顺序反了这道边界就没了，而且不会有任何报错——所以那里写了注释钉住顺序。
 *
 * ## 阈值（第 152 项）
 *
 * 800 折叠 / 10000 截断。
 * 只折叠显示的做法可以**不截断**——它不截断是因为发送时全文照发，我们不是。
 *
 * 🔴 截断必须**说出来**（Fail loud）：展开后的文本里写明原文多少字符、砍掉多少，
 * 不许悄悄少送一半内容让模型以为自己看到了全文。
 */

/**
 * 第 152 项：超过这么多字符就折叠成芯片。
 *
 * ⚠️ 改它要同时改单测里的断言。
 */
export const PASTE_CHIP_THRESHOLD = 800;

/** 第 152 项：超过这么多字符就截断（并在展开时明说砍了多少）。 */
export const PASTE_TRUNCATE_LIMIT = 10_000;

/** 一段被收进 store 的粘贴。 */
export interface PasteEntry {
  /** 芯片编号，从 1 起，一个会话内递增。 */
  id: number;
  /** 真正要发给模型的内容（已按第 152 项截断过）。 */
  text: string;
  /** 原文有多少字符。截断了的话它比 `text.length` 大。 */
  originalLength: number;
  /** 原文有多少行——芯片上显示的就是这个数。 */
  lines: number;
}

/**
 * 占位符长这样：`[粘贴内容 #1 ＋900 行]`
 *
 * ⚠️ 用全角 ＋ 不是半角 +，是为了让它在一堆代码符号里更显眼、也更难被
 * 正常文本凑巧撞上。**别改成半角**，改了要同步改下面的正则和单测。
 */
export function pastePlaceholder(entry: PasteEntry): string {
  return `[粘贴内容 #${entry.id} ＋${entry.lines} 行]`;
}

/** 反向识别占位符。捕获组 1 是编号。 */
const PLACEHOLDER_PATTERN = /\[粘贴内容 #(\d+) ＋\d+ 行\]/g;

/** 结尾是一个完整芯片。退格要整块删（N-7）。 */
const TRAILING_PLACEHOLDER = /\[粘贴内容 #\d+ ＋\d+ 行\]$/;

/**
 * 🔴 N-7：**输入框里以一个完整芯片结尾时，退格必须整块删掉它。**
 *
 * 曾经退格就是 `slice(0, -1)`：削掉末尾那个 `]`，芯片变成
 * `[粘贴内容 #1 ＋900 行`，从此**再也匹配不上** `PLACEHOLDER_PATTERN`。
 * 展开时它被原样留着当普通文字发出去，**900 行内容一个字都没发**——
 * 而用户看着输入框里那半截，完全不知道内容已经没了。
 *
 * 芯片是一个不可分割的东西，退格就该按一个东西删。
 *
 * @returns 删掉芯片之后的文本；结尾不是芯片就返回 undefined（走普通退格）。
 */
export function stripTrailingChip(text: string): string | undefined {
  const match = TRAILING_PLACEHOLDER.exec(text);
  if (match === null) return undefined;
  return text.slice(0, match.index);
}

/**
 * 🔴 N-7 的兜底：认出**被削坏的芯片**。
 *
 * 上面那条修好了退格这一条路，但用户还可以中间插字、剪切、从历史里粘一半。
 * 只要正文里出现「芯片开头但没闭合」，就说明有内容会静默丢掉——必须报出来。
 */
const DAMAGED_PLACEHOLDER = /\[粘贴内容 #\d+(?![^[\]]*\])/;

export function findDamagedChip(text: string): boolean {
  return DAMAGED_PLACEHOLDER.test(text);
}

/**
 * 把文本里的芯片编号改写成另一套编号（第 153 项从输入历史召回时用）。
 *
 * 为什么需要它：历史文件里存的是**当时那个会话**的编号，而现在这个会话的
 * store 里 `#1` 可能已经是别的东西了。召回时内容要重新登记、拿到新编号，
 * 文本里的旧编号也得跟着改，不然展开出来就是张冠李戴。
 *
 * 🔴 **捞不到内容的占位符换成一句明说"丢了"的话**，不是原样留着。
 * 原样留着的话它会静默展开成字面量发给模型，模型完全看不出这里少了东西。
 */
export function remapPlaceholderIds(text: string, remap: ReadonlyMap<number, PasteEntry>): string {
  PLACEHOLDER_PATTERN.lastIndex = 0;
  return text.replace(PLACEHOLDER_PATTERN, (whole, idText: string) => {
    const entry = remap.get(Number(idText));
    if (entry === undefined) return `[粘贴内容 #${idText} 已丢失——存盘的内容找不回来了]`;
    return pastePlaceholder(entry);
  });
}

/**
 * 一个会话内的粘贴内容暂存处。
 *
 * 为什么是「一个会话一份」而不是全局单例：编号 `#1` `#2` 是给人看的，
 * 每次开 Tide 都从 1 开始才符合直觉；跨会话共享编号只会让人困惑。
 */
export class PasteStore {
  private readonly entries = new Map<number, PasteEntry>();
  private nextId = 1;

  /**
   * 收下一段粘贴。
   *
   * 返回 `undefined` 表示**这段不够长、不该折叠**——调用方直接把原文插进输入框。
   * 这里不替调用方做那件事，是为了让「够不够阈值」只有一处判断。
   */
  capture(text: string): PasteEntry | undefined {
    if (text.length <= PASTE_CHIP_THRESHOLD) return undefined;

    const entry: PasteEntry = {
      id: this.nextId,
      // 🔴 第 152 项的截断在这里发生，且原长度留着——展开时要拿它算砍了多少。
      text: text.length > PASTE_TRUNCATE_LIMIT ? text.slice(0, PASTE_TRUNCATE_LIMIT) : text,
      originalLength: text.length,
      lines: text.split("\n").length,
    };
    this.nextId += 1;
    this.entries.set(entry.id, entry);
    return entry;
  }

  /**
   * 收下一段**已经存过盘**的粘贴（第 153 项从输入历史召回时走这条）。
   *
   * 和 `capture` 的区别有两处，都是有意的：
   *   ① **不判阈值**——它当初进磁盘就是因为超了阈值，现在再判一次没有意义，
   *      而且截断过的内容长度本来就可能落回阈值以下，判了反而不折叠。
   *   ② **原长度是传进来的**，不是 `text.length`——截断过的话原文比这长，
   *      这个数关系到展开时那句「砍了多少字符」还准不准。
   */
  adopt(text: string, originalLength: number): PasteEntry {
    const entry: PasteEntry = {
      id: this.nextId,
      text,
      originalLength,
      lines: text.split("\n").length,
    };
    this.nextId += 1;
    this.entries.set(entry.id, entry);
    return entry;
  }

  /** 按编号取回。展开和界面画芯片都用它。 */
  get(id: number): PasteEntry | undefined {
    return this.entries.get(id);
  }

  /** 这段文本里引用了哪些芯片编号（去重、按出现顺序）。存历史时要按它去捞内容。 */
  referencedIds(text: string): number[] {
    PLACEHOLDER_PATTERN.lastIndex = 0;
    const seen = new Set<number>();
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_PATTERN.exec(text)) !== null) {
      seen.add(Number(match[1]));
    }
    return [...seen];
  }

  /** 这个会话到目前为止收了几段。`/paste` 之类的诊断用。 */
  get size(): number {
    return this.entries.size;
  }

  /**
   * 把带占位符的文本展开成要发给模型的完整文本。
   *
   * 🔴 **单趟替换，不递归。** 展开出来的内容里如果又出现一个像占位符的字符串，
   * 不再当占位符处理——递归展开会让「粘贴一段内容，里面写着 `[粘贴内容 #1 ＋5 行]`」
   * 变成一个能自我引用的口子。
   *
   * ⚠️ 认不出编号的占位符**原样留着**，不删也不报错：那多半是用户自己手打的
   * 方括号文本，凭什么替他删掉。
   */
  expand(text: string): string {
    PLACEHOLDER_PATTERN.lastIndex = 0;
    return text.replace(PLACEHOLDER_PATTERN, (whole, idText: string) => {
      const entry = this.entries.get(Number(idText));
      if (entry === undefined) return whole;
      return this.renderForModel(entry);
    });
  }

  /**
   * 一段粘贴发给模型时长什么样。
   *
   * 🔴 截断了就必须在正文里说清楚（Fail loud）。模型看不到被砍掉的部分，
   * 但它至少要知道**自己没看到全部**，否则它会拿半截内容当全文推理。
   */
  private renderForModel(entry: PasteEntry): string {
    const dropped = entry.originalLength - entry.text.length;
    if (dropped <= 0) return entry.text;
    return [
      entry.text,
      "",
      `〔粘贴内容 #${entry.id} 已截断：原文 ${entry.originalLength} 字符，` +
        `超过 ${PASTE_TRUNCATE_LIMIT} 字符上限，这里只有前 ${entry.text.length} 字符，` +
        `后面 ${dropped} 字符没有发给你。需要完整内容的话让用户存成文件，用读文件工具看。〕`,
    ].join("\n");
  }
}

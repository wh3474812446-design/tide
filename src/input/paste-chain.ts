/**
 * 粘贴处理链 —— 第 83 项的四步，抽出来是为了能测
 *
 * ## 决策原文（第 83 项）
 *
 * 「**文本里有文件路径就按拖拽文件走；否则异步探测剪贴板位图
 * （图片优先于文字）；都没有才当纯文本**」
 *
 * ## 🔴 为什么单独一个文件
 *
 * 它原来是 `app/start.ts` 里的一个闭包，而那个文件**要 TTY 要 Ink、有意不追行覆盖**。
 * 结果是：整条链只能靠"字符串扫描有没有调 `readClipboardText`"这种结构性测试锁着，
 * 而那种判据**挡得住整段删掉，挡不住顺序调换或某个分支写反**——
 * 比如把「图片优先于文字」写成「有文本就直接用文本」，扫描照样绿。
 *
 * 方法论 ⑭：**测不到就把它抽出来，别改用弱判据。** 这就是那一条。
 *
 * ## ⚠️ 顺序是决策定的，不是实现细节
 *
 * 尤其是**第 ② 步在已经读到文本的情况下仍然要探位图**——原文写着「图片优先于文字」。
 * 从 Word／浏览器／截图工具复制时剪贴板里**两样都有**，那时候该收的是图。
 * 想改成「有文本就不探图」（能省一次子进程）得**先拍一条新决策**。
 */

/** 一次粘贴链跑完之后，要往输入框里塞什么。 */
export type ClipboardPaste =
  /** 已经收成图片芯片了（剪贴板里是位图，或者是一个图片文件的路径）。 */
  | { kind: "chip"; text: string }
  /** 就是一段文本。**交回界面走和终端粘贴一模一样的处理**（折叠阈值、路径判据）。 */
  | { kind: "text"; text: string };

export interface PasteChainDeps {
  /** 读剪贴板文本。读不到（含空串）返回 `undefined`。 */
  readText(): Promise<string | undefined>;
  /**
   * 这段文本是不是一个图片文件的路径？是就收下并返回芯片，不是返回 `undefined`。
   * **判据在装配层**——只有它知道什么算图片、存哪。
   */
  captureImagePath(text: string): string | undefined;
  /** 读剪贴板**位图**并收成芯片。没有位图返回 `undefined`。**它不说话。** */
  readBitmapChip(): Promise<string | undefined>;
  /**
   * 四步全落空时说一声。
   *
   * 🔴 必须说。什么都不做的话用户会以为按键没生效、然后反复按——
   * 而每按一次都是两个子进程。
   */
  onEmpty(): void;
}

/**
 * 跑完整条链。
 *
 * @returns 要塞进输入框的东西；剪贴板里什么都没有时返回 `undefined`
 *          （**并且已经通过 `onEmpty` 说过话了**）。
 */
export async function runPasteChain(deps: PasteChainDeps): Promise<ClipboardPaste | undefined> {
  const text = await deps.readText();

  // ① 文本是一个图片文件路径 → 按拖拽文件走。命中就不必再探位图。
  if (text !== undefined) {
    const chip = deps.captureImagePath(text);
    if (chip !== undefined) return { kind: "chip", text: chip };
  }

  // ② 位图。🔴 即使上面已经读到文本也要探——原文「图片优先于文字」。
  const bitmap = await deps.readBitmapChip();
  if (bitmap !== undefined) return { kind: "chip", text: bitmap };

  // ③ 都没有才当纯文本。
  if (text !== undefined && text !== "") return { kind: "text", text };

  // ④ 真的什么都没有。
  deps.onEmpty();
  return undefined;
}

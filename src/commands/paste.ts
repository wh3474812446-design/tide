/**
 * `/paste` —— 第 243 项（2026-08-04 拍板）
 *
 * ## 为什么会有这条命令
 *
 * 第 83 项是 拍板定的：**粘贴必须是 Ctrl+V**。
 * 2026-08-04 他亲手按了那一下——**截图粘不进去**。
 *
 * 🔴 **不是 Tide 的 bug**：他的 Windows Terminal `settings.json` 里有
 * `{"id":"User.paste","keys":"ctrl+v"}`，WT 自己把这个键吃掉了；
 * 剪贴板里是纯位图时它没有文本可发，于是**什么都没发生**——
 * 按键事件根本到不了 Tide。（`app/start.ts` 那段注释早就推断出这个结果了，
 * 实测只是把「推断」变成了「实测」。）
 *
 * **摆在面前的三条路**：① 解绑 WT 那条键绑定（代价：WT 里所有程序粘贴文本
 * 都要改按 Ctrl+Shift+V）／② 加这条 `/paste`／③ 不做，写进欠账。
 * **拍板选了 ②**——不动用户的全局终端配置。
 *
 * ## 🔴 它和 Ctrl+V 是同一个函数，不是第二套实现
 *
 * `deps.pasteImage` 就是装配层喂给 `onPasteImage` 的**那一个**闭包
 * （`app/start.ts` 里的 `pasteClipboardImage`）。这不是省事，是防走样：
 * 两处各写一遍的表现是「Ctrl+V 收下了、`/paste` 没收下」这类**只在一条入口上
 * 出现**的差异，而那种 bug 从界面上看像"时灵时不灵"，最难查。
 * 第 18 项那句「两份装配 = 两份会走样的真相」说的就是这件事。
 *
 * ## 🔴 读不到时谁说话
 *
 * **`pasteImage` 自己说完**（它内部 `emitNotice`）。这里只把 `undefined`
 * 翻译成「什么都别插」。**别在这儿再补一句提示**——那会变成弹两次，
 * 而两条提示迟早会说得不一样。
 */

import { type CommandOutcome, type SlashCommand } from "./commands.ts";

export interface PasteCommandDeps {
  /**
   * 读剪贴板位图、存盘、收进 `ImageStore`，返回要插进输入框的芯片。
   *
   * 🔴 **必须和 Ctrl+V 那条路是同一个函数。** 装配层只有 `pasteClipboardImage`
   * 一份，`onPasteImage` 和这里指的是同一个东西——别在装配时另建一个。
   *
   * @returns 芯片文本；剪贴板里没有图片（或那张图太大／不是图）返回 `undefined`，
   *          **且提示已经由它自己发出去了**。
   */
  pasteImage(): Promise<string | undefined>;
}

export function makePasteCommand(deps: PasteCommandDeps): SlashCommand {
  return {
    name: "paste",
    summary: "把剪贴板里的截图收进输入框",
    async run(args: string): Promise<CommandOutcome> {
      const chip = await deps.pasteImage();
      /**
       * 🔴 读不到就 `none`，**不是 `error`**。
       *
       * 剪贴板里没有图片是**常态**（你可能刚复制了一段文字），不是错误；
       * 而且话已经由 `pasteImage` 说过了，这里再报一条错等于同一件事说两遍。
       * 走 `none` 界面就什么都不画——用户看到的正好是那一条提示。
       *
       * ⚠️ **这里连 `args` 一起丢掉是对的**：图都没收下，把那句话单独塞进
       * 输入框只会让人以为图收下了。用户重敲一次 `/paste 那句话` 就行。
       */
      if (chip === undefined) return { kind: "none" };

      /**
       * 🔴 **`/paste 这张图里的报错是什么` —— 后面那句话不许静默丢掉。**
       *
       * 用户十有八九会连着话一起敲，而不是先 `/paste` 再打字。
       * 丢掉它就是项目最忌讳的那种失败：**界面上什么都没说，字没了**。
       *
       * 摆的位置和「先按 Ctrl+V 再打字」完全一致：**芯片在前、话在后**，
       * 中间一个空格。这样两条入口敲出来的输入框内容一模一样。
       */
      const trailing = args.trim();
      return { kind: "insert", text: trailing === "" ? chip : `${chip} ${trailing}` };
    },
  };
}

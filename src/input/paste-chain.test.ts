/**
 * 粘贴处理链 —— 第 83 项那四步（第 244 项抽出来的）
 *
 * 🔴 **这组测试锁的是「顺序」，不是「能跑」。**
 * 链里每一步单独看都平平无奇，真正会坏的是**它们的先后**——
 * 尤其「图片优先于文字」那条：写成「有文本就直接用文本」的话，
 * 从 Word／浏览器复制（剪贴板里图和字都有）时该收的图会被丢掉，
 * 而**平时用起来一点异常都看不出来**。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { runPasteChain, type PasteChainDeps } from "./paste-chain.ts";

/** 造一组假 deps，并记下每一步被调了没有。 */
function makeDeps(
  overrides: Partial<PasteChainDeps> & { text?: string | undefined; bitmap?: string | undefined },
): { deps: PasteChainDeps; log: string[]; emptyCalls: () => number } {
  const log: string[] = [];
  let emptyCalls = 0;
  const deps: PasteChainDeps = {
    readText: async () => {
      log.push("readText");
      return overrides.text;
    },
    captureImagePath: (t) => {
      log.push(`captureImagePath(${t})`);
      return undefined;
    },
    readBitmapChip: async () => {
      log.push("readBitmapChip");
      return overrides.bitmap;
    },
    onEmpty: () => {
      log.push("onEmpty");
      emptyCalls += 1;
    },
    ...(overrides.captureImagePath ? { captureImagePath: overrides.captureImagePath } : {}),
  };
  return { deps, log, emptyCalls: () => emptyCalls };
}

describe("🔴 第 83 项 · 粘贴处理链的四步", () => {
  test("① 文本是图片文件路径 → 收成芯片，且**不再去探位图**", async () => {
    // 命中第一支就该收工。多探一次位图是白起一个子进程，用户能感觉到那 300ms。
    const { deps, log } = makeDeps({
      text: "C:/tmp/shot.png",
      captureImagePath: () => "[图片 #1 ＋42KB]",
    });

    const result = await runPasteChain(deps);

    assert.deepEqual(result, { kind: "chip", text: "[图片 #1 ＋42KB]" });
    assert.ok(!log.includes("readBitmapChip"), "🔴 第一支命中之后不该再探位图");
  });

  test("🔴 ② 剪贴板里图和字都有 → 收图（决策原文：图片优先于文字）", async () => {
    /**
     * 🔴 **这条是整组里最重要的一条。**
     *
     * 从 Word／浏览器／很多截图工具复制时，剪贴板里**同时**有位图和文字。
     * 把链写成「读到文本就直接当文本用」的话，这里会收下一段没用的文字、
     * 把图丢掉——而**界面上完全看不出异常**，用户只会觉得"图没粘上"。
     *
     * 决策原文第 83 项那句「（图片优先于文字）」管的就是这个情形。
     */
    const { deps } = makeDeps({
      text: "从网页上复制下来的一段说明文字",
      bitmap: "[图片 #1 ＋42KB]",
    });

    const result = await runPasteChain(deps);

    assert.deepEqual(
      result,
      { kind: "chip", text: "[图片 #1 ＋42KB]" },
      "🔴 图和字都有时收了字——「图片优先于文字」被写反了",
    );
  });

  test("② 只有位图（没有文本）→ 收图", async () => {
    // 截图之后直接按 Ctrl+V，最常见的一种。
    const { deps } = makeDeps({ text: undefined, bitmap: "[图片 #1 ＋42KB]" });

    const result = await runPasteChain(deps);

    assert.deepEqual(result, { kind: "chip", text: "[图片 #1 ＋42KB]" });
  });

  test("③ 只有文本、不是路径、也没有位图 → 当纯文本交回界面", async () => {
    const { deps } = makeDeps({ text: "console.log(1)", bitmap: undefined });

    const result = await runPasteChain(deps);

    assert.deepEqual(
      result,
      { kind: "text", text: "console.log(1)" },
      "🔴 纯文本兜底断了——解绑 WT 之后这条路就是「能粘图、粘不了字」",
    );
  });

  test("🔴 ③ 纯文本必须原样交回，不许 trim、不许加工", async () => {
    /**
     * 交回去之后还要过第 152 项的折叠阈值（**按字符数**）和芯片处理。
     * 这里动一个字符，那边的判据就跟着偏。
     */
    const raw = "  行首两个空格\n\n中间空行\n行尾三个空格   ";
    const { deps } = makeDeps({ text: raw, bitmap: undefined });

    const result = await runPasteChain(deps);

    assert.equal(result?.kind === "text" ? result.text : undefined, raw);
  });

  test("④ 什么都没有 → 返回 undefined，而且**必须说一声**", async () => {
    /**
     * 🔴 不说话的坏法很具体：用户以为按键没生效，于是反复按——
     * 而每按一次是两个子进程。
     */
    const { deps, emptyCalls } = makeDeps({ text: undefined, bitmap: undefined });

    const result = await runPasteChain(deps);

    assert.equal(result, undefined);
    assert.equal(emptyCalls(), 1, "🔴 四步全落空却一声不吭");
  });

  test("④ 文本读到的是空串 → 算什么都没有，不是「粘了个空」", async () => {
    // 空串塞进输入框是个无声的怪事：按了键、什么都没变、也没有提示。
    const { deps, emptyCalls } = makeDeps({ text: "", bitmap: undefined });

    const result = await runPasteChain(deps);

    assert.equal(result, undefined);
    assert.equal(emptyCalls(), 1);
  });

  test("🔴 步骤顺序：读文本永远在探位图之前", async () => {
    /**
     * 顺序反过来的话，第①支（文件路径）就永远轮不到——
     * 因为位图那一步一旦命中就 return 了。表现是**复制一个图片文件粘不进去**，
     * 而截图能粘，非常难联想到是顺序问题。
     */
    const { deps, log } = makeDeps({ text: "一段文字", bitmap: "[图片 #1 ＋42KB]" });

    await runPasteChain(deps);

    const textAt = log.indexOf("readText");
    const bitmapAt = log.indexOf("readBitmapChip");
    assert.ok(textAt >= 0 && bitmapAt >= 0, "🔴 样本没取到，下面那条断言会空转");
    assert.ok(textAt < bitmapAt, "🔴 顺序反了：位图探在了读文本之前");
  });
});

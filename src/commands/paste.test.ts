/**
 * `/paste` —— 第 243 项
 *
 * 🔴 **这组测试要锁的是"接线的形状"，不是"函数能跑"。**
 * `/paste` 本身只有十来行，真正会坏的地方全在它和装配层的约定上：
 * 谁说话、芯片原样不原样、用户跟着敲的那句话有没有被吞掉。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { makePasteCommand } from "./paste.ts";

/** 造一个假的 `pasteImage`，顺便记下它被调了几次。 */
function stubPaste(result: string | undefined): {
  paste: () => Promise<string | undefined>;
  calls: () => number;
} {
  let calls = 0;
  return {
    paste: async () => {
      calls += 1;
      return result;
    },
    calls: () => calls,
  };
}

describe("🔴 第 243 项 · /paste 把截图收进输入框", () => {
  test("读到图 → insert，芯片一个字都不许改", async () => {
    /**
     * 🔴 **原样**这件事是硬要求，不是洁癖。
     *
     * 芯片的退格整块删（`stripTrailingImageChip`）、削坏检测
     * （`findDamagedImageChip`）、提交时的展开（`imageStore.expand`）
     * 三样全都在拿正则匹配这串字面量。这里但凡 trim 一下、补个空格、
     * 或者加个前缀，**那三样会一起悄悄失效**——而界面上看起来完全正常。
     */
    const chip = "[图片 #1 ＋42KB]";
    const { paste } = stubPaste(chip);
    const command = makePasteCommand({ pasteImage: paste });

    const outcome = await command.run("");

    assert.equal(outcome.kind, "insert");
    assert.equal(
      outcome.kind === "insert" ? outcome.text : undefined,
      chip,
      "🔴 芯片被改过了——退格整块删／削坏检测／提交展开会一起失效",
    );
  });

  test("🔴 读不到图 → none，且**不许**自己再报一句", async () => {
    /**
     * 提示是 `pasteImage`（装配层的 `pasteClipboardImage`）发的，它内部
     * `emitNotice("剪贴板里没有图片。…")`。这里再返回一条 `error`／`notice`
     * 的话，用户会**连着看到两条**，而两条话迟早会说得不一样。
     *
     * 🔴 判据必须是「等于 none」，不能是「不等于 insert」——
     * 后者对 `error` 也成立，正好放过要防的那个错法。
     * （这条判据形状是第 199 项那个教训：写成「不等于 Allow」漏掉了 `ask`。）
     */
    const { paste } = stubPaste(undefined);
    const command = makePasteCommand({ pasteImage: paste });

    const outcome = await command.run("");

    assert.equal(outcome.kind, "none", "🔴 读不到图时只该静默——话已经有人说了");
  });

  test("🔴 `/paste 这张图里的报错是什么` —— 后面那句话不许丢", async () => {
    /**
     * 用户十有八九连着话一起敲。静默吞掉 = 界面什么都没说、字没了，
     * 正是这个项目的 Fail loud 硬规矩点名要防的。
     */
    const { paste } = stubPaste("[图片 #1 ＋42KB]");
    const command = makePasteCommand({ pasteImage: paste });

    const outcome = await command.run("这张图里的报错是什么");

    assert.equal(
      outcome.kind === "insert" ? outcome.text : undefined,
      "[图片 #1 ＋42KB] 这张图里的报错是什么",
      "🔴 参数被吞了，或者拼的顺序不对（芯片在前、话在后）",
    );
  });

  test("参数只有空白时不留下尾巴空格", async () => {
    // 敲 `/paste ` 带个尾随空格是很自然的事，不该因此在芯片后面留个空格——
    // 那会让「输入框里只有一个芯片」这件事在字符串上不成立。
    const { paste } = stubPaste("[图片 #1 ＋42KB]");
    const command = makePasteCommand({ pasteImage: paste });

    const outcome = await command.run("   ");

    assert.equal(outcome.kind === "insert" ? outcome.text : undefined, "[图片 #1 ＋42KB]");
  });

  test("🔴 读不到图时，用户敲的那句话也一起丢掉（有意的）", async () => {
    /**
     * 图没收下却把话塞进输入框，用户会以为图收下了——那比什么都不做更坏。
     * 这条钉的是"有意为之"，免得下一个人当成漏做给"修"了。
     */
    const { paste } = stubPaste(undefined);
    const command = makePasteCommand({ pasteImage: paste });

    const outcome = await command.run("这张图里的报错是什么");

    assert.equal(outcome.kind, "none");
  });

  test("每次跑只问剪贴板一次", async () => {
    // 问两次的表现是：两个芯片、两份图落盘，而用户只截了一张。
    const { paste, calls } = stubPaste("[图片 #1 ＋42KB]");
    const command = makePasteCommand({ pasteImage: paste });

    await command.run("");

    assert.equal(calls(), 1);
  });

  test("命令的名字和说明是给 /help 看的，别改成空的", () => {
    const { paste } = stubPaste(undefined);
    const command = makePasteCommand({ pasteImage: paste });

    assert.equal(command.name, "paste");
    assert.ok(command.summary.length > 0, "🔴 /help 里会显示成一片空白");
  });
});

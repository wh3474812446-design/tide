/**
 * 大段粘贴的测试 —— 第 35 项 + 第 152 项
 *
 * 🔴 三条最要紧的：
 *   ① **占位符挡得住指令伪装**——粘贴内容里的 `/exit` 在展开前是看不见的，
 *      这是第 35 项选「真替换」而不是「只折叠显示」的**唯一**额外收益
 *   ② **截断必须说出来**——展开后的正文里要有砍了多少字符，不许悄悄少送
 *   ③ **展开不递归**——展开出来的内容里再出现占位符，不再当占位符
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  PASTE_CHIP_THRESHOLD,
  PASTE_TRUNCATE_LIMIT,
  PasteStore,
  findDamagedChip,
  pastePlaceholder,
  stripTrailingChip,
} from "./paste.ts";

/** 造一段指定长度的文本。带换行是为了让行数也有得可测。 */
function longText(chars: number, line = "x".repeat(79)): string {
  const out: string[] = [];
  let total = 0;
  while (total < chars) {
    out.push(line);
    total += line.length + 1;
  }
  return out.join("\n").slice(0, chars);
}

describe("第 152 项 · 折叠阈值", () => {
  test("不够 800 字符的不折叠——capture 交出 undefined 让调用方原样插进输入框", () => {
    const store = new PasteStore();
    assert.equal(store.capture("短短一段"), undefined);
    assert.equal(store.capture("y".repeat(PASTE_CHIP_THRESHOLD)), undefined);
    assert.equal(store.size, 0);
  });

  test("超过 800 字符就折叠成芯片", () => {
    const store = new PasteStore();
    const entry = store.capture("y".repeat(PASTE_CHIP_THRESHOLD + 1));
    assert.ok(entry, "超阈值必须收下");
    assert.equal(entry.id, 1);
    assert.equal(store.size, 1);
  });

  test("编号从 1 起递增，芯片上写的是行数", () => {
    const store = new PasteStore();
    const first = store.capture(longText(1000));
    const second = store.capture(longText(1000));
    assert.equal(first?.id, 1);
    assert.equal(second?.id, 2);
    assert.equal(pastePlaceholder(first!), `[粘贴内容 #1 ＋${first!.lines} 行]`);
  });
});

describe("🔴 第 35 项 · 占位符是一道安全边界", () => {
  test("粘贴内容里的斜杠命令，在展开前的文本里看不见", () => {
    const store = new PasteStore();
    // 一段以 /exit 开头的长文本——如果是"只折叠显示、发送时全文照发"，
    // 命令路由拿到的第一个字符就是斜杠。
    const hostile = `/exit\n${longText(1200)}`;
    const entry = store.capture(hostile);
    assert.ok(entry);

    const inBox = pastePlaceholder(entry);
    assert.ok(!inBox.includes("/exit"), "展开前的文本里绝不能出现粘贴进来的指令");
    assert.ok(!inBox.startsWith("/"), "更不能让它落在命令路由的判据位置上");

    // 展开之后才拿得到真内容——这一步发生在 route 之后。
    assert.ok(store.expand(inBox).startsWith("/exit"));
  });

  test("展开只认自己发出去的编号，认不出的原样留着不删", () => {
    const store = new PasteStore();
    const text = "看这个 [粘贴内容 #99 ＋5 行] 是我手打的";
    assert.equal(store.expand(text), text);
  });

  test("🔴 展开不递归：展开出来的内容里再有占位符，不再当占位符", () => {
    const store = new PasteStore();
    // 第 1 段的正文里**写着**一个指向自己的占位符。
    const first = store.capture(`${longText(900)}\n[粘贴内容 #1 ＋3 行]`);
    assert.ok(first);

    const expanded = store.expand(pastePlaceholder(first));
    // 只展开一趟：内层那个占位符原样留在正文里，没有被再展开一次。
    assert.equal(
      expanded.match(/\[粘贴内容 #1 ＋3 行\]/g)?.length,
      1,
      "内层占位符应当原样保留，不该触发第二趟展开",
    );
  });
});

describe("🔴 第 152 项 · 截断必须说出来（Fail loud）", () => {
  test("超 10000 字符：只存前 10000，且展开时写明砍了多少", () => {
    const store = new PasteStore();
    const original = longText(PASTE_TRUNCATE_LIMIT + 2345);
    const entry = store.capture(original);
    assert.ok(entry);

    assert.equal(entry.text.length, PASTE_TRUNCATE_LIMIT, "存下来的必须正好是上限那么多");
    assert.equal(entry.originalLength, original.length, "原长度要留着，算差额要用");

    const expanded = store.expand(pastePlaceholder(entry));
    assert.ok(expanded.includes(String(original.length)), "要写明原文多少字符");
    assert.ok(expanded.includes("2345"), `要写明砍掉多少字符，实际输出：${expanded.slice(-200)}`);
    assert.ok(expanded.includes("没有发给你"), "要明确告诉模型它没看到全部");
  });

  test("没超上限就不加那段说明——没截断却说截断了是另一种撒谎", () => {
    const store = new PasteStore();
    const original = longText(1500);
    const entry = store.capture(original);
    assert.ok(entry);
    const expanded = store.expand(pastePlaceholder(entry));
    assert.equal(expanded, original);
    assert.ok(!expanded.includes("已截断"));
  });
});

describe("第 35 项 · 一条文本里多个芯片", () => {
  test("多个占位符各自展开成各自的内容，位置和顺序都不变", () => {
    const store = new PasteStore();
    const a = store.capture(`AAA-${longText(900)}`);
    const b = store.capture(`BBB-${longText(900)}`);
    assert.ok(a && b);

    const boxed = `前面 ${pastePlaceholder(a)} 中间 ${pastePlaceholder(b)} 后面`;
    const expanded = store.expand(boxed);

    assert.ok(expanded.startsWith("前面 AAA-"));
    assert.ok(expanded.includes(" 中间 BBB-"));
    assert.ok(expanded.endsWith(" 后面"));
    assert.ok(expanded.indexOf("AAA-") < expanded.indexOf("BBB-"), "顺序不能乱");
  });
});

// ── N-7：退格一次静默干掉整段粘贴 ──────────────────────────────────

describe("N-7 · 芯片是一个不可分割的东西", () => {
  test("🔴 结尾是完整芯片时，退格要整块删掉它", () => {
    const store = new PasteStore();
    const entry = store.capture("很长的内容\n".repeat(200));
    assert.ok(entry);
    const chip = pastePlaceholder(entry);
    const input = `帮我看看这段 ${chip}`;

    // 曾经这里是 `slice(0, -1)`：削掉末尾那个 `]` 之后芯片就再也匹配不上，
    // 展开时它被当普通文字发出去，**200 行内容一个字都不发**。
    const after = stripTrailingChip(input);
    assert.equal(after, "帮我看看这段 ", "🔴 整块删掉，不是削一个字符");
  });

  test("结尾不是芯片时返回 undefined（调用方走普通退格）", () => {
    assert.equal(stripTrailingChip("普通文字"), undefined);
    assert.equal(stripTrailingChip(""), undefined);
    // 只是长得像也不算。
    assert.equal(stripTrailingChip("[粘贴内容 #1 ＋900 行"), undefined);
  });

  test("🔴 被削坏的芯片认得出来（Fail loud 的兜底）", () => {
    const store = new PasteStore();
    const entry = store.capture("很长的内容\n".repeat(200));
    assert.ok(entry);
    const chip = pastePlaceholder(entry);

    assert.equal(findDamagedChip(chip), false, "完整的芯片不是坏的");
    assert.equal(findDamagedChip(chip.slice(0, -1)), true, "少了 `]` 就是坏的");
    assert.equal(findDamagedChip("普通文字，没有芯片"), false);
  });

  test("🔴 削坏的芯片确实展开不出内容——这就是它必须被报出来的理由", () => {
    const store = new PasteStore();
    const entry = store.capture("秘密内容\n".repeat(200));
    assert.ok(entry);
    const broken = pastePlaceholder(entry).slice(0, -1);

    const expanded = store.expand(broken);
    assert.ok(!expanded.includes("秘密内容"), "削坏之后内容确实发不出去");
    assert.equal(expanded, broken, "而且是原样留着，模型完全看不出少了东西");
  });
});

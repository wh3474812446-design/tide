/**
 * 粘贴图片存盘的测试 —— 第 83 项（前半）
 *
 * 决策原文：图片输入「**粘贴即存盘并给模型路径**」。
 * 解说员（后半）和第 113 项的注入防御在 `tools/file-media.ts`，2026-07-29 已经做完；
 * 这里补的是前半——在这之前 `Message.images` **有一堆消费者、零生产者**。
 *
 * 🔴 最要紧的两条：
 *   ① **芯片要从正文里摘掉**，只留 `images`——留着模型会看到一串字面量
 *   ② **认不出编号的芯片要明说"丢了"**，不许静默变成字面量（同 N-7 那族）
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  ImageStore,
  imagePlaceholder,
  stripTrailingImageChip,
  findDamagedImageChip,
} from "./paste-image.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-img-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 把一段字节写成图片再交给 `ImageStore`。
 *
 * 🔴 **这原来是 `ImageStore.captureBytes`，2026-08-04 第四轮从生产代码挪到这里。**
 * 它的注释写着「拖进来的文件、测试用」，而拖拽那条真路（`app/start.ts`）走的是
 * `reserve()` + `capture()`——**生产零调用点，只有这个文件里的四处在用**。
 * 留在生产代码里的坏处不是多几行，是**测试在给一段没人走的路背书**：
 * 看起来 `ImageStore` 有测试，实际测的是一个生产上不存在的入口。
 */
function captureBytes(store: InstanceType<typeof ImageStore>, data: Buffer, extension = "png") {
  const path = store.reserve(extension);
  writeFileSync(path, data);
  return store.capture(path, "image/png", data.length);
}

describe("🔴 第 83 项 · 粘贴图片存盘", () => {
  test("收下一张图 → 真落盘了，芯片上带大小", () => {
    const store = new ImageStore({ dir: tempDir() });
    const entry = captureBytes(store, PNG);

    assert.ok(existsSync(entry.path), "🔴 决策原文是「粘贴即**存盘**并给模型路径」");
    assert.deepEqual(readFileSync(entry.path), PNG, "存下去的要是原样的字节");
    assert.match(imagePlaceholder(entry), /\[图片 #1 ＋\d+KB\]/);
  });

  test("🔴 提交时芯片换成 images，且芯片本身从正文里摘掉", () => {
    const store = new ImageStore({ dir: tempDir() });
    const entry = captureBytes(store, PNG);
    const chip = imagePlaceholder(entry);

    const out = store.expand(`看看这个 ${chip} 哪里不对`);

    assert.equal(out.images.length, 1);
    assert.equal(out.images[0]?.path, entry.path);
    assert.equal(out.images[0]?.mediaType, "image/png");
    assert.ok(
      !out.text.includes("图片 #"),
      `🔴 芯片留在正文里，模型会看到一串字面量：${out.text}`,
    );
    assert.match(out.text, /看看这个/);
    assert.match(out.text, /哪里不对/);
  });

  test("多张图按出现顺序给出来", () => {
    const store = new ImageStore({ dir: tempDir() });
    const a = imagePlaceholder(captureBytes(store, PNG));
    const b = imagePlaceholder(captureBytes(store, PNG));

    const out = store.expand(`前 ${a} 中 ${b} 后`);
    assert.equal(out.images.length, 2);
    assert.match(out.images[0]?.path ?? "", /粘贴-1\.png$/);
    assert.match(out.images[1]?.path ?? "", /粘贴-2\.png$/);
  });

  test("🔴 认不出编号的芯片要明说「丢了」，不许静默变字面量", () => {
    /**
     * 同 `remapPlaceholderIds` 那条的理由：原样留着会静默发成一串字面量，
     * **模型完全看不出这里少了一张图**。
     */
    const store = new ImageStore({ dir: tempDir() });
    const out = store.expand("看这个 [图片 #99 ＋10KB]");

    assert.equal(out.images.length, 0);
    assert.match(out.text, /已丢失/);
  });

  test("🔴 N-7 同款：结尾是完整芯片时退格整块删", () => {
    const chip = "[图片 #1 ＋42KB]";
    assert.equal(stripTrailingImageChip(`看看 ${chip}`), "看看 ");
    assert.equal(stripTrailingImageChip("普通文字"), undefined, "不是芯片就走普通退格");
  });

  test("🔴 N-7 兜底：削坏的芯片要认得出来", () => {
    // 削掉 `]` 之后它再也匹配不上，那张图会静默不发——必须报出来。
    assert.equal(findDamagedImageChip("看看 [图片 #1 ＋42KB"), true);
    assert.equal(findDamagedImageChip("看看 [图片 #1 ＋42KB]"), false);
    assert.equal(findDamagedImageChip("普通文字"), false);
  });

  test("没有图片芯片时正文一个字不动", () => {
    const store = new ImageStore({ dir: tempDir() });
    const out = store.expand("就是一句普通的话");
    assert.equal(out.text, "就是一句普通的话");
    assert.deepEqual(out.images, []);
  });

  test("reserve 给的路径每次不同，不会互相覆盖", () => {
    const store = new ImageStore({ dir: tempDir() });
    const first = store.reserve("png");
    store.capture(first, "image/png", 100);
    const second = store.reserve("png");
    assert.notEqual(first, second, "🔴 同名的话第二张会把第一张盖掉");
  });
});

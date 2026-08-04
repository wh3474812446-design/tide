/**
 * 粘贴进来的图片：存盘 + 芯片 —— 第 83 项（+ 第 113 项的防御在解说员那侧）
 *
 * 决策原文：图片输入「**粘贴即存盘并给模型路径**；当前模型能看图就直接传图片块；
 * 看不了图就先调一个有视觉能力的模型把图描述成文字」。
 *
 * 解说员（后半）和注入防御（第 113 项）在 2026-07-29 做第 126 项时已经建好并接上了
 * （`tools/file-media.ts` 的 `describeImage`）。**这里补的是前半：粘贴 → 存盘 → 给路径。**
 * 在这之前 `Message.images` 有一堆消费者（provider 拼图片块、主循环计数和驱逐），
 * **粘贴那条路上零生产者**。
 *
 * ## 形状照抄输入框里那套粘贴芯片（第 35 / 152 项）
 *
 * 一样是「输入框里只留一个芯片，真东西存在别处，提交时才换回来」。
 * 不另起一套的理由很实在：退格整块删、削坏的芯片要报出来、召回时重编号——
 * 那几条坑（N-7 那一串）已经在 `paste.ts` 上踩平了，形状一致才能共用同一套心智。
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ImageRef } from "../core/message.ts";

/** 一张被收进 store 的图片。 */
export interface ImageEntry {
  /** 芯片编号，从 1 起，一个会话内递增。 */
  id: number;
  /** 存盘后的绝对路径。 */
  path: string;
  mediaType: string;
  /** 字节数，芯片上显示它——用户要能看出粘进来的是不是他想的那张。 */
  bytes: number;
}

/**
 * 芯片长这样：`[图片 #1 ＋42KB]`
 *
 * ⚠️ 和粘贴芯片一样用**全角 ＋**，理由同 `paste.ts`：在一堆代码符号里更显眼、
 * 也更难被正常文本凑巧撞上。改成半角要同步改下面的正则和单测。
 */
export function imagePlaceholder(entry: ImageEntry): string {
  return `[图片 #${entry.id} ＋${Math.max(1, Math.round(entry.bytes / 1024))}KB]`;
}

const IMAGE_PLACEHOLDER_PATTERN = /\[图片 #(\d+) ＋\d+KB\]/g;
const TRAILING_IMAGE_PLACEHOLDER = /\[图片 #\d+ ＋\d+KB\]$/;
/** 开了头没闭合——和 N-7 同一个形状。 */
const DAMAGED_IMAGE_PLACEHOLDER = /\[图片 #\d+(?![^[\]]*\])/;

/** 🔴 N-7 同款：结尾是完整芯片时，退格整块删。 */
export function stripTrailingImageChip(text: string): string | undefined {
  const match = TRAILING_IMAGE_PLACEHOLDER.exec(text);
  if (match === null) return undefined;
  return text.slice(0, match.index);
}

/** 🔴 N-7 的兜底：削坏的芯片要能认出来并报出去，不许静默丢图。 */
export function findDamagedImageChip(text: string): boolean {
  return DAMAGED_IMAGE_PLACEHOLDER.test(text);
}

export interface ImageStoreOptions {
  /** 存哪。通常是会话目录下的一个子目录。 */
  dir: string;
}

/**
 * 一个会话内粘贴进来的图片。
 *
 * 🔴 **和 `PasteStore` 必须是同一个实例贯穿始终**（同 `paste.ts` 的告诫）：
 * 界面这边收下图片、发出芯片，`app/start.ts` 提交时拿同一个 store 把芯片换回路径。
 * 两个实例的表现是"粘的图全变成 `[图片 #1 …]` 字面量发出去了"。
 */
export class ImageStore {
  private readonly dir: string;
  private nextId = 1;
  private readonly byId = new Map<number, ImageEntry>();

  constructor(options: ImageStoreOptions) {
    this.dir = options.dir;
  }

  /** 这次会话存图片的目录。调用方要用它当落盘目标。 */
  get directory(): string {
    return this.dir;
  }

  /** 下一张图该存到哪个文件。**先拿路径、再让剪贴板往里写**。 */
  reserve(extension = "png"): string {
    mkdirSync(this.dir, { recursive: true });
    return join(this.dir, `粘贴-${this.nextId}.${extension}`);
  }

  /** 收下一张已经落盘的图片，返回它的芯片条目。 */
  capture(path: string, mediaType: string, bytes: number): ImageEntry {
    const entry: ImageEntry = { id: this.nextId, path, mediaType, bytes };
    this.nextId += 1;
    this.byId.set(entry.id, entry);
    return entry;
  }

  /**
   * 把文本里的图片芯片摘出来，换成给模型的 `images`。
   *
   * 🔴 **芯片本身从正文里删掉**：它是界面上的一个显示物，不是用户说的话。
   * 留在正文里的话模型会看到一串 `[图片 #1 ＋42KB]` 字面量，
   * 而它旁边就挂着真正的图片块——那只会让它困惑。
   *
   * 🔴 **认不出编号的芯片换成一句明说"丢了"的话**，同 `remapPlaceholderIds` 的理由：
   * 原样留着会静默变成字面量，模型完全看不出这里少了一张图。
   */
  expand(text: string): { text: string; images: ImageRef[] } {
    const images: ImageRef[] = [];
    IMAGE_PLACEHOLDER_PATTERN.lastIndex = 0;
    const out = text.replace(IMAGE_PLACEHOLDER_PATTERN, (_whole, idText: string) => {
      const entry = this.byId.get(Number(idText));
      if (entry === undefined) return `[图片 #${idText} 已丢失——存盘的那张找不回来了]`;
      images.push({ path: entry.path, mediaType: entry.mediaType });
      return "";
    });
    // 芯片摘掉之后可能留下多余空白，收一收。
    return { text: out.replace(/[ \t]{2,}/g, " ").trim(), images };
  }

  /** 这个会话收了几张。界面提示要用。 */
  get count(): number {
    return this.byId.size;
  }
}

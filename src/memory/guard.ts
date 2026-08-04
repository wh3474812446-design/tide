/**
 * 记忆写入的两道闸 —— 第 137 项 + 第 178 项①
 *
 * 第 64 项定了"模型自己写记忆"，但**没定怎么防它反复写同一件事**。
 * 记忆库里堆三条意思一样的卡片，之后每次召回、每次整理都要为它们多花钱。
 * 第 137 项因此定了两招，两招都要：
 *
 *   ① **写前相似度比对**——太像的不重复写
 *   ② **主／后台互斥**——模型本回合自己写过，
 *      后台抽取就跳过这一段，同一段对话绝不产两份记忆
 *
 * ②在第 178 项里是"三重节制"的第一重，实现落在这里：
 * 主循环写记忆时打个标记，后台抽取开跑前问一句。
 */

import { readFileSync } from "node:fs";
import { log } from "../log/logger.ts";
import {
  MemoryScope,
  findSimilarCard,
  isInsideMemoryDir,
  parseCard,
  scanCards,
  similarity,
  type MemoryCardFile,
} from "./store.ts";
import { dirname } from "node:path";

export interface MemoryWriteVerdict {
  /** 放行。 */
  ok: boolean;
  /** 不放行时给模型的话（要说清为什么、以及该怎么办）。 */
  reason?: string;
}

export class MemoryWriteGuard {
  /** 第 178 项①：模型这一回合自己写过记忆没有。 */
  private wroteThisTurn = false;
  /** 打标记时是第几回合——回合一换，标记自动作废。 */
  private markedTurn = -1;

  /**
   * 🔴 写记忆卡片之前过这道闸。
   *
   * 只管记忆目录里的写入，别的文件一律放行——
   * 这道闸是记忆专用的策略，不该变成一个到处生效的通用拦截器。
   */
  check(path: string, content: string, turn: number): MemoryWriteVerdict {
    if (!isInsideMemoryDir(path)) return { ok: true };

    // 目录页是索引不是卡片，不参与查重（它本来就该反复改）。
    if (path.endsWith("MEMORY.md")) {
      this.mark(turn);
      return { ok: true };
    }

    const card = parseCard(content);
    if (card === undefined) {
      // Fail loud：格式不对就直接说清楚，不要写进去等以后扫描时才发现认不出来。
      return {
        ok: false,
        reason:
          "这不是一张合法的记忆卡片：开头要有 frontmatter，三个字段 name／description／metadata.type，" +
          "type 只能是 user／feedback／project／reference 之一。",
      };
    }

    const existing = this.existingCards(path);
    const similar = findSimilarCard(existing, card);
    if (similar !== undefined && similar.path !== path) {
      const score = similarity(
        `${card.description}\n${card.body}`,
        `${similar.description}\n${similar.body}`,
      );
      log.info("memory.duplicate_blocked", {
        path,
        similarTo: similar.path,
        score: Number(score.toFixed(3)),
      });
      return {
        ok: false,
        reason:
          `已经有一张很像的卡片了：${similar.name}（${similar.path}）。\n` +
          `它记的是：${similar.description}\n` +
          "别再写一张——要么就这么算了，要么把那张改得更准（用改文件工具）。",
      };
    }

    this.mark(turn);
    return { ok: true };
  }

  /** 第 178 项①：后台抽取开跑前问这一句。 */
  modelWroteMemoryThisTurn(turn: number): boolean {
    return this.wroteThisTurn && this.markedTurn === turn;
  }

  private mark(turn: number): void {
    this.wroteThisTurn = true;
    this.markedTurn = turn;
  }

  /**
   * 读同目录下已有的卡片来比对。
   *
   * 只比**同一个目录**：全局记忆和项目记忆本来就可能讲相似的事
   * （"他喜欢简洁" vs "这个项目文档要简洁"），跨目录判重会误伤。
   */
  private existingCards(path: string): MemoryCardFile[] {
    const dir = dirname(path);
    const scan = scanCards(dir, MemoryScope.Project);
    // 扫描只读了前 30 行，正文没读全；查重要比正文，所以这里补读一次。
    return scan.cards.map((card) => {
      try {
        const full = parseCard(readFileSync(card.path, "utf8"));
        return full === undefined ? card : { ...card, body: full.body };
      } catch {
        return card;
      }
    });
  }
}

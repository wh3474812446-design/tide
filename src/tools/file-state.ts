/**
 * 文件状态跟踪 —— 第 41 项 + 第 174 项
 *
 * 第 41 项：**编辑前发现文件被改过就硬拒**，逼模型重读。
 * 防的是「模型拿旧内容盖掉你手改的东西」。
 *
 * 🔴 并带一个 **Windows 补丁**（第 41 项原文）：
 * 「Windows 上文件时间戳会被云同步和杀毒软件虚晃，所以对**完整读过**的文件
 *   退回内容逐字节比对防误伤。」
 * ——这个补丁正是为本机这种环境打的（OneDrive + Windows Defender）。
 *
 * 第 174 项：外部改动感知走**拉模式**——每回合把读过的文件比对一遍修改时间，
 * 变了就重读、**只把变化的那段 diff 注入**。拉模式按回合结算，省常驻资源。
 * 换成常驻监听的推模式撑不起第 41 项：它没有编辑前的那道新鲜度门。
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { ErrorKind, TideError } from "../errors.ts";
import { fileIdentityKey } from "../paths.ts";

export interface FileReadRecord {
  path: string;
  /** 读到的时候文件的修改时间。 */
  mtimeMs: number;
  size: number;
  /**
   * 内容哈希。**只有完整读过整个文件时才有**——
   * Windows 上 mtime 会虚晃，那时候要靠它兜底（第 41 项的补丁）。
   * 只读了部分（带 offset/limit）时留 undefined，那种情况没法逐字节比对。
   */
  contentHash?: string;
  /** 完整内容。压缩时的「文件重读」（第 12 项）和 diff 注入（第 174 项）要用。 */
  content?: string;
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 「读过哪些文件」的账本。
 * 它同时服务三处：第 41 项的编辑前硬门、第 174 项的每回合外部改动检测、
 * 第 12 项压缩时的文件重读。
 */
export class FileStateTracker {
  private readonly records = new Map<string, FileReadRecord>();

  /** 读文件工具读完之后登记一笔。 */
  record(record: FileReadRecord): void {
    const key = fileIdentityKey(record.path);
    /**
     * 🔴 先删再塞：`Map` 的遍历顺序是**插入顺序**，而 `set` 一个已有的键**不会把它挪到末尾**。
     * 不删的话，一个反复读的文件会永远停在它第一次被读到的位置上，
     * 于是 `recentPaths()` 拿到的「最近」是假的——第 12 项的文件重读要靠这个顺序。
     */
    this.records.delete(key);
    this.records.set(key, record);
  }

  get(path: string): FileReadRecord | undefined {
    return this.records.get(fileIdentityKey(path));
  }

  paths(): string[] {
    return [...this.records.values()].map((r) => r.path);
  }

  /** 第 12 项：**最近读过的在前**。压缩时按这个顺序重读，预算先花在最新的上面。 */
  recentPaths(limit: number): string[] {
    return this.paths().reverse().slice(0, limit);
  }

  /**
   * 🔴 第 41 项：**编辑前的新鲜度硬门**。
   *
   * 判定顺序：
   *   1. 压根没读过 → 拒（第 78a 项那条「不先读就改直接报错」做进行为里）
   *   2. mtime 没变 → 放行
   *   3. mtime 变了但**完整读过** → 用内容哈希再判一次（Windows 补丁）
   *      内容其实没变（云同步/杀软虚晃）→ 放行，并把 mtime 更新掉
   *   4. 内容真变了 → 拒
   */
  /**
   * 🔴 **整体覆盖之前：不光要"读过"，还要"读全过"。**（P1-x）
   *
   * `assertFresh` 只问"有没有读过"，而 `read_file` 带 `limit: 1` 读一行也算读过——
   * 于是模型可以**读 1 行然后整体覆盖一个 5000 行的文件**，
   * 它没见过的 4999 行就这么没了。第 41 项那道门防的是"拿旧内容盖掉手改的东西"，
   * 而这个形态比那个更糟：**它连旧内容是什么都没看过**。
   *
   * 判据用 `contentHash`——它只在**完整读过整个文件**时才被记下来（见 `FileReadRecord`）。
   *
   * ⚠️ 超过 256KB 的文件读不全（`read_file` 会报错），所以它们**过不了这道门**。
   * 这是有意的：一个读不全的大文件，本来就不该被整体覆盖。报错里要说清怎么办。
   *
   * 改文件（`edit_file`）**不受这条约束**——它做的是精确串替换，
   * 替换的正是模型自己引用出来的那段文字，部分读足够支撑那个操作。
   */
  async assertFullyRead(path: string): Promise<void> {
    await this.assertFresh(path);
    const record = this.records.get(fileIdentityKey(path));
    if (record?.contentHash !== undefined) return;
    throw new TideError(
      ErrorKind.InvalidArgument,
      `只读过 ${path} 的一部分，不能整体覆盖它`,
      {
        guidance:
          "整体覆盖会把你没读到的那部分一起冲掉。要么先完整读一遍再覆盖，" +
          "要么改用改文件工具做精确替换（那个只动你指定的那一段）。" +
          "文件太大读不全的话，就更该用改文件工具。",
      },
    );
  }

  async assertFresh(path: string): Promise<void> {
    const key = fileIdentityKey(path);
    const record = this.records.get(key);
    if (record === undefined) {
      throw new TideError(ErrorKind.InvalidArgument, `还没读过这个文件就要改它：${path}`, {
        guidance: "先用读文件工具把它读一遍，再来改。",
      });
    }

    let current;
    try {
      current = await stat(path);
    } catch (err) {
      throw new TideError(ErrorKind.NotFound, `文件不见了：${path}`, { cause: err });
    }

    if (current.mtimeMs === record.mtimeMs && current.size === record.size) return;

    // ── Windows 补丁：mtime 变了不代表内容真变了 ──
    if (record.contentHash !== undefined) {
      let currentContent: string;
      try {
        currentContent = await readFile(path, "utf8");
      } catch (err) {
        throw new TideError(ErrorKind.ExecutionFailed, `读不了 ${path} 来做新鲜度比对`, {
          cause: err,
        });
      }
      if (hashContent(currentContent) === record.contentHash) {
        // 虚晃一枪：内容一个字节都没变，只是 mtime 被云同步/杀软碰了。
        // 更新时间戳免得每次都要重算哈希。
        this.records.set(key, {
          ...record,
          mtimeMs: current.mtimeMs,
          size: current.size,
        });
        return;
      }
    }

    throw new TideError(ErrorKind.ExecutionFailed, `文件在你读过之后被改动了：${path}`, {
      guidance: "重新读一遍这个文件，看清现在的内容再改——不然会盖掉别人的改动。",
      context: {
        recordedMtime: record.mtimeMs,
        currentMtime: current.mtimeMs,
      },
    });
  }

  /**
   * 第 174 项：**每回合**把读过的文件比对一遍，找出被外部改动的。
   * 返回变化的文件及其新内容，由调用方做成注入（只注入变化的那段）。
   */
  async detectExternalChanges(): Promise<
    Array<{ path: string; oldContent: string | undefined; newContent: string }>
  > {
    const changed: Array<{ path: string; oldContent: string | undefined; newContent: string }> = [];

    for (const [key, record] of this.records) {
      let current;
      try {
        current = await stat(record.path);
      } catch {
        // 文件没了：不在这里报错——用户删文件是正常操作，等模型真要用时再说。
        this.records.delete(key);
        continue;
      }
      if (current.mtimeMs === record.mtimeMs && current.size === record.size) continue;

      let newContent: string;
      try {
        newContent = await readFile(record.path, "utf8");
      } catch {
        continue;
      }
      // 同样过一遍 Windows 虚晃的判定。
      if (record.contentHash !== undefined && hashContent(newContent) === record.contentHash) {
        this.records.set(key, { ...record, mtimeMs: current.mtimeMs, size: current.size });
        continue;
      }

      changed.push({ path: record.path, oldContent: record.content, newContent });
      this.records.set(key, {
        ...record,
        mtimeMs: current.mtimeMs,
        size: current.size,
        contentHash: hashContent(newContent),
        content: newContent,
      });
    }

    return changed;
  }
}

/**
 * 🔴 第 12 项后半：压缩时把最近读过的文件**从磁盘重新读一遍**。
 *
 * 关键是「重新读」而不是把 tracker 里那份 `content` 掏出来——
 * 决策原文的理由是「**保证压缩后文件内容是最新的**」。
 * 掏旧副本的话，压缩反而把一份过期内容钉进上下文，比不回填更糟：
 * 模型会拿它当现状。
 *
 * 条数上限只是免得为了 2 万字符的预算去读 50 个文件；
 * 真正的闸是 `buildPostCompactionContext` 里那条预算（超了只留路径并说出来）。
 */
export async function rereadRecentFiles(
  tracker: FileStateTracker,
  limit: number,
): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  for (const path of tracker.recentPaths(limit)) {
    try {
      out.push({ path, content: await readFile(path, "utf8") });
    } catch {
      /**
       * 文件没了或读不动：跳过。
       * 用户删文件是正常操作（和 `detectExternalChanges` 对缺失文件的口径一致），
       * 而且模型随时能自己再读一次——这里硬抛会拖垮整次压缩，代价完全不成比例。
       */
    }
  }
  return out;
}

// 🔴 第 250 项：文件身份的判据走 `paths.ts` 的 `fileIdentityKey`，这里不再自己写一份。
// 这个账本是编辑硬门的依据，它和检查点必须对同一个文件给出同一个键。

/**
 * 第 174 项：**只把变化的那段**做成注入，不是整个文件重发。
 * 这是拉模式省 token 的关键——文件可能很大，但改动通常只有几行。
 */
export function summarizeChange(
  path: string,
  oldContent: string | undefined,
  newContent: string,
): string {
  if (oldContent === undefined) {
    return `文件 ${path} 被外部改动了（没有旧内容可比对，下面是现在的开头几行）：\n${firstLines(newContent, 20)}`;
  }

  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");

  // 找出前后未变的部分，中间夹的就是变化区。够用且不引 diff 依赖。
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) {
    tail += 1;
  }

  const removed = oldLines.slice(head, oldLines.length - tail);
  const added = newLines.slice(head, newLines.length - tail);

  const parts = [`文件 ${path} 在你上次读过之后被外部改动了。变化在第 ${head + 1} 行附近：`];
  if (removed.length > 0) parts.push(`【原来】\n${cap(removed.join("\n"))}`);
  if (added.length > 0) parts.push(`【现在】\n${cap(added.join("\n"))}`);
  parts.push("你手里那份已经不是最新的了。");
  return parts.join("\n");
}

function firstLines(text: string, n: number): string {
  return text.split("\n").slice(0, n).join("\n");
}

function cap(text: string, max = 2000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（还有 ${text.length - max} 字符）`;
}

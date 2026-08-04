/**
 * 检查点与回滚 —— 第 47 / 163 / 48 / 2.3 / 163.1 / 173 项
 *
 * ## 一个检查点是什么
 *
 * 第 47 项：**每次用户发话就是一个检查点**，列表永远是完整的 [0..N-1]。理由是心智：
 * 人想回的永远是「我说那句话之前」，不是「第 37 条消息之前」。
 * 另一种粒度是每条消息一个，更细，但列表会长到认不出来、也更占磁盘。
 *
 * 检查点本身只记两样东西：**那句话的元数据**，和**从那一刻起被改过的文件的改动前内容**。
 * 它不是"整个工作区的快照"——那太贵，也没必要。
 *
 * ## 备份是怎么省的（第 47 项「懒惰增量」）
 *
 * 两条合起来：
 *   1. **改动前才备份**：工具动一个文件之前才去存它的旧内容，
 *      而且当前检查点已经存过这个文件就不再存第二遍——一个回合里同一个文件改十次，只备份一次。
 *   2. **按内容哈希存**：内容一样就是同一个备份文件，天然去重。
 *      第 47 项要的「没变的文件直接复用旧备份」就是这么落地的，
 *      比 `{哈希}@v{版本号}` 那种版本链更简单，效果一样。
 *
 * ## `null` 是有意义的
 *
 * 备份表里一个路径映射到 `null`，表示**那个时刻这个文件还不存在**。
 * 没有这个约定，"模型新建的文件"就回滚不掉——回滚会把它留在那儿。
 * 有了它，回滚看到 null 就知道该把文件删掉。
 *
 * ## 🔴 第 173 项：不做改动归因
 *
 * 另有一条路是做 hunk 级的"这行是 AI 改的还是人改的"追踪，从而"只回滚 AI 的改动"。
 * 这个门 2026-07-27 最终确认关上。**所以回滚的粒度就是"退回某个时间点"**——
 * 那个时间点之后的改动，不管是谁改的，一起回。
 * 这里不许偷偷加"只回 AI 改的"逻辑，那是被否掉的方案。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { readFile, stat, mkdir, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { fileIdentityKey, paths, projectSlug } from "../paths.ts";
import { PermissionMode } from "../core/port.ts";
import type { Conversation } from "../core/conversation.ts";

/** 第 163 项：文件快照上限 100 条滚动淘汰。 */
export const MAX_CHECKPOINTS = 100;

/** 第 47 项：列表里每个点带一行预览，60 字符截断。 */
const PREVIEW_MAX = 60;

/**
 * 一个检查点。
 *
 * 🔴 `before` 里存的是**备份引用**不是内容——第 47 项那条
 * 「画列表时只读元数据不加载快照内容」全靠这个分离：
 * 只是为了画一张选择列表，不该把那些很大的文件内容快照实体化出来。
 */
export interface Checkpoint {
  /** 这句话是第几回合说的。回滚到这个点 = 把对话截断到 `turn - 1`。 */
  turn: number;
  /** 那句话的首行预览。 */
  preview: string;
  /** 🔴 第 2.3 项：当时的权限模式，回滚时一并还原。 */
  permissionMode: PermissionMode;
  createdAt: string;
  /**
   * 路径 → 改动前内容的哈希。三种取值：
   *
   * | 值 | 含义 | 回滚时 |
   * |---|---|---|
   * | 哈希串 | 备份好了 | 还原成备份的内容 |
   * | `null` | 那时这个文件**还不存在** | **删掉它** |
   * | `UNREADABLE` | 那时它**存在但读不出来**，没备份成 | **原样不动**，并报进 failures |
   *
   * 🔴 第三态不能省。把"读不出来"记成 `null` 的后果是**回滚会删掉一个原本存在的文件**——
   * 而 `stat` 明明已经告诉我们它在了。
   *
   * 空表 = 这一回合没动过任何文件（列表上显示成「没改代码」）。
   */
  before: Record<string, string | null>;
}

/**
 * 「这个文件当时存在，但备份不下来」的哨兵值。
 *
 * ⚠️ 用一个**不可能是 sha256 的串**：真哈希是 64 位十六进制，
 * 这个串带冒号和中文，结构上撞不上（坑 11：要唯一性就用前缀编码，别用不可见字符）。
 */
export const UNREADABLE = "tide:未能备份";

/**
 * 🔴 **这个引用真的指着一个快照文件吗。**
 *
 * `before` 的三态里只有**哈希串**那一档对应磁盘上的文件，
 * 另外两档（`null` 没存在过、`UNREADABLE` 没备份成）都不需要快照。
 *
 * 抽成一个函数是因为 2026-08-01 查出 `countMissingBackups` 只挡了 `null`——
 * **用排除法枚举特殊值，加第三态那天就会漏**。收成一处正面判据，
 * 以后再加第四态，编译器管不了，但至少只有这一个地方要改。
 */
function isBackupRef(ref: string | null): ref is string {
  return ref !== null && ref !== UNREADABLE;
}

/** 画列表用的元数据，不含备份引用（第 47 项）。 */
export interface CheckpointSummary {
  index: number;
  turn: number;
  preview: string;
  createdAt: string;
  /** 这一回合有没有动过文件。 */
  hasFileChanges: boolean;
  changedFileCount: number;
}

/** 第 48 项：代码和对话能分开回滚。 */
export const RewindScope = {
  Code: "code",
  Conversation: "conversation",
  Both: "both",
} as const;
export type RewindScope = (typeof RewindScope)[keyof typeof RewindScope];

export interface RewindResult {
  scope: RewindScope;
  /** 还原了几个文件。 */
  filesRestored: number;
  /** 删掉了几个"那时还不存在"的文件。 */
  filesDeleted: number;
  /** 对话丢了几条消息。 */
  messagesDropped: number;
  /** 还原到的权限模式（只回代码时是 undefined）。 */
  permissionMode?: PermissionMode;
  /**
   * 🔴 回滚点落在一次压缩**之前**——那段历史早被摘要接管了，对话回不到原样。
   *
   * 第 2.3 项是知情选择：「用父子链手术能处理『回滚点跨过一次压缩』
   * 这种复杂形态，但实现复杂得多、出问题难查，自用场景不值」。
   * 接受代价可以，**但不能让用户以为回到了原样**——所以这里必须报出来。
   */
  historyLostToCompaction: boolean;
  /**
   * 🔴 还原不了的文件。**必须报给用户**——Fail loud 要求跳过的数量和原因
   * 出现在输出里，不许埋进日志。回滚只回了一半却说"完成了"是最坏的情况。
   */
  failures: Array<{ path: string; reason: string }>;
}

/** 存档里那条检查点记录的形状（走 SessionStore 的 appendOpaque）。 */
interface CheckpointRecord {
  kind: "checkpoint";
  checkpoint: Checkpoint;
}

export interface CheckpointStoreOptions {
  workspaceRoot: string;
  /** 备份内容存哪。默认 `%LOCALAPPDATA%\Tide\checkpoints\<项目>\`。 */
  backupDir?: string;
  /** 每建一个检查点就落一条记录进会话存档（第 46 项）。 */
  persist?: (payload: unknown) => void;
}

export class CheckpointStore {
  private readonly backupDir: string;
  /**
   * 这个 store 经手过的备份哈希（自己写的 + 从存档恢复出来的）。
   *
   * 🔴 `gc()` **只清这个集合里的**。`backupDir` 按项目分，同一个项目可能有
   * 好几个 Tide 同时开着——删掉不在自己集合里的文件，就是在删别人的回滚点。
   */
  private readonly ownBackups = new Set<string>();
  private readonly persist: ((payload: unknown) => void) | undefined;
  private readonly checkpoints: Checkpoint[] = [];
  /** 只在第一次写备份时建目录。 */
  private dirReady = false;

  constructor(options: CheckpointStoreOptions) {
    this.backupDir =
      options.backupDir ?? join(paths.checkpointsDir, projectSlug(options.workspaceRoot));
    this.persist = options.persist;
  }

  /** 从存档里读回来的检查点（第 1.3 项：恢复会话时一并恢复快照索引）。 */
  static restoreFromRecords(
    options: CheckpointStoreOptions,
    records: readonly unknown[],
  ): CheckpointStore {
    const store = new CheckpointStore(options);
    // 🔴 必须先按回合去重：`persistCurrent` 每备份一个文件就追加一条，
    // 同一个回合在存档里会有好几条，**最后那条才是完整的**。
    // 不去重的话，一个检查点会被读成好几个。
    for (const raw of dedupeCheckpointRecords(records)) {
      const parsed = reviveCheckpoint(raw);
      if (parsed === undefined) continue;
      store.checkpoints.push(parsed);
      /**
       * 从存档恢复出来的也算"我们经手的"：这些回滚点现在归这个 store 管，
       * 等它们被 `evict()` 挤掉之后，对应的备份该由我们清。
       * 不认领的话，接过会话的实例反而清不掉自己产生的垃圾。
       */
      // 同 `countMissingBackups`：只有真哈希那一档对应磁盘上的文件。
      // `UNREADABLE` 混进来不会造成错删（它永远不会等于任何一个真文件名），
      // 但让判据保持一致，免得下一个人以为这里是有意放宽的。
      for (const ref of Object.values(parsed.before)) {
        if (isBackupRef(ref)) store.ownBackups.add(ref);
      }
    }
    store.evict();
    return store;
  }

  get count(): number {
    return this.checkpoints.length;
  }

  /**
   * 第 221 项：恢复回来的检查点里，有多少个**快照文件已经不在了**。
   *
   * 🔴 **接会话时必须把这个数说出来。**
   *
   * 索引记在会话存档里（跟着会话走），而快照内容是**另一套文件**、
   * 归 `gc()` 管——同一个项目开过别的会话、或者备份被清理过，
   * 索引还在、内容早没了。这时候 `/rewind` 会逐文件报「备份内容丢了」，
   * 那是**动手之后**才知道；而用户在决定要不要回滚**之前**就该知道
   * "这个回滚点其实是空的"。
   *
   * 只数**真需要内容**的那些。`before` 是**三态**（见 `Checkpoint.before` 那张表）：
   *
   * | 值 | 回滚时 | 需要快照文件吗 |
   * |---|---|---|
   * | 哈希串 | 还原成备份的内容 | **要** ← 只有这一档该数 |
   * | `null` | 当时文件不存在，删掉它 | 不要 |
   * | `UNREADABLE` | 当时读不出来，原样不动 | 不要 |
   *
   * 🔴 **`UNREADABLE` 这一档曾经被数成"丢了"**（2026-08-01 全量 review）：
   * 它是个字符串（`"tide:未能备份"`），躲得过 `ref === null`，
   * 于是去 `existsSync(backupDir/tide:未能备份)` → **恒 false** → 记成丢失。
   * 用户看到的是 `start.ts` 那句「⚠️ 其中 N 个文件的快照内容已经不在了
   * （备份被清理过）」——**而备份根本没被清理过，是当初就没备份成**。
   * 方法论⑤：不许编造诊断。
   *
   * 判据改成**正面的**「只数真哈希」，而不是排除已知的两种特殊值——
   * 排除法的毛病就是第三态加进来那天没人记得回来补一笔。
   */
  countMissingBackups(): number {
    let missing = 0;
    for (const cp of this.checkpoints) {
      for (const ref of Object.values(cp.before)) {
        if (!isBackupRef(ref)) continue;
        if (!existsSync(this.backupFile(ref))) missing += 1;
      }
    }
    return missing;
  }

  /**
   * 第 47 项：用户发话时开一个新检查点。
   *
   * 注意这里**不做任何文件备份**——建点是零成本的。
   * 备份要等到真有工具去动文件时才发生（`recordBeforeChange`），这就是"懒惰"。
   */
  begin(turn: number, userText: string, permissionMode: PermissionMode): Checkpoint {
    const checkpoint: Checkpoint = {
      turn,
      preview: makePreview(userText),
      permissionMode,
      createdAt: new Date().toISOString(),
      before: {},
    };
    this.checkpoints.push(checkpoint);
    this.evict();
    this.persist?.({ kind: "checkpoint", checkpoint } satisfies CheckpointRecord);
    return checkpoint;
  }

  /**
   * 🔴 **动一个文件之前必须先叫这个**（第 47 项的懒惰增量）。
   *
   * 当前检查点已经记过这个文件就直接返回——一个回合里同一个文件改十次只备份一次，
   * 而且第一次记下的才是对的（那才是"这一回合开始前"的内容）。
   *
   * 文件不存在就记 `null`，回滚时据此把它删掉。
   */
  async recordBeforeChange(path: string): Promise<void> {
    const current = this.checkpoints[this.checkpoints.length - 1];
    // 没有检查点说明还没有人发过话（比如启动期的内部操作），不用记。
    if (current === undefined) return;

    const key = fileIdentityKey(path);
    if (key in current.before) return;

    /**
     * 🔴 **「不存在」和「存在但读不了」是两回事，绝不能记成同一个值。**
     *
     * 曾经这两种情况都记 `null`，而 `null` 的语义是"那时候这个文件还不存在"——
     * 回滚时据此**把文件删掉**。于是：一个文件明明在（`stat` 都成功了），
     * 只是这一刻读不了（Windows 上被别的进程占着、权限、编码），
     * 回滚就把**一个原本存在的文件删了**。这是数据丢失，且无声无息。
     *
     * `stat` 成功就说明它存在。存在而读不了，记第三态 `UNREADABLE`：
     * 回滚时**不动它**，并把这件事报给用户。
     */
    let existed = false;
    let content: string | undefined;
    try {
      await stat(path);
      existed = true;
    } catch {
      // 真的不存在。回滚时删掉它是对的。
      current.before[key] = null;
      this.persistCurrent();
      return;
    }

    try {
      content = await readFile(path, "utf8");
    } catch (err) {
      // 存在、但这一刻读不出来。**这里不能抛**——
      // 备份失败把用户的编辑操作整个带走，代价比丢一个回滚点大得多。
      // 但也绝不能记成 `null`（那等于授权回滚去删它）。
      log.warn("checkpoint.backup_unreadable", {
        path,
        existed,
        error: err instanceof Error ? err.message : String(err),
      });
      current.before[key] = UNREADABLE;
      this.persistCurrent();
      return;
    }

    const hash = hashOf(content);
    try {
      await this.writeBackup(hash, content);
    } catch (err) {
      // 🔴 第 163.1 项：存不下去不许静默失败。
      // 但也不能让它炸掉编辑——所以是"记下 null 之外的第三态"：
      // 直接抛，由工具层决定怎么办。工具层会把这条错误如实回给模型和用户。
      throw new TideError(ErrorKind.Configuration, `检查点存不下来，这次改动没有回滚点`, {
        cause: err,
        context: { path, backupDir: this.backupDir },
        guidance: `检查 ${paths.dataRoot} 是不是只读，或者磁盘满了。`,
      });
    }

    current.before[key] = hash;
    this.persistCurrent();
  }

  /** 第 47 项：画列表只读元数据，不碰备份内容。 */
  list(): CheckpointSummary[] {
    return this.checkpoints.map((cp, index) => {
      const changed = Object.keys(cp.before).length;
      return {
        index,
        turn: cp.turn,
        preview: cp.preview,
        createdAt: cp.createdAt,
        hasFileChanges: changed > 0,
        changedFileCount: changed,
      };
    });
  }

  at(index: number): Checkpoint | undefined {
    return this.checkpoints[index];
  }

  /**
   * 回滚到第 `index` 个检查点**之前**的状态。
   *
   * 第 48 项：`scope` 决定回什么——只回代码／只回对话／一起回。
   * 「只回对话」的实际用途（决策原文）：代码改对了但解释得一塌糊涂，让它重说一遍。
   */
  async rewind(
    index: number,
    scope: RewindScope,
    conversation: Conversation,
  ): Promise<RewindResult> {
    const target = this.checkpoints[index];
    if (target === undefined) {
      throw new TideError(ErrorKind.InvalidArgument, `没有第 ${index} 个检查点`, {
        guidance: `现在一共 ${this.checkpoints.length} 个。`,
      });
    }

    const result: RewindResult = {
      scope,
      filesRestored: 0,
      filesDeleted: 0,
      messagesDropped: 0,
      historyLostToCompaction: false,
      failures: [],
    };

    if (scope === RewindScope.Code || scope === RewindScope.Both) {
      await this.restoreCode(index, result);
    }

    if (scope === RewindScope.Conversation || scope === RewindScope.Both) {
      // 压缩会把一整段历史换成一条摘要，那些回合的消息就不在对话里了。
      // 截断之前先看一眼：目标回合的消息还在不在？不在就说明这个点跨过了一次压缩。
      const stillThere = conversation.all().some((m) => m.turn === target.turn);
      result.historyLostToCompaction = !stillThere;

      // 第 2.3 项：按回合序号一刀截断。回到"说这句话之前" = 保留到上一回合。
      result.messagesDropped = conversation.truncateToTurn(target.turn - 1);
      result.permissionMode = target.permissionMode;
    }

    // 回滚之后，这个点及之后的检查点就不该再存在了——它们描述的历史已经被抹掉。
    // 只回代码时不砍：对话还在，那些点仍然是有效的回滚目标。
    if (scope !== RewindScope.Code) {
      const removed = this.checkpoints.splice(index);
      log.info("checkpoint.dropped_after_rewind", { removed: removed.length });
      this.gc();
    }

    log.info("checkpoint.rewound", {
      index,
      scope,
      filesRestored: result.filesRestored,
      filesDeleted: result.filesDeleted,
      messagesDropped: result.messagesDropped,
      failures: result.failures.length,
    });

    return result;
  }

  /**
   * 把文件还原到第 `index` 个检查点开始时的样子。
   *
   * 做法：从 `index` 往后扫每个检查点，**每个文件只取最早的那一笔备份**——
   * 那一笔记的正是"这个文件在 index 之后第一次被动之前"的内容，
   * 也就是 index 开始时的内容。后面的备份都是更晚的状态，要跳过。
   */
  private async restoreCode(index: number, result: RewindResult): Promise<void> {
    /** 路径 → 该还原成什么（哈希或 null）。先到先得。 */
    const wanted = new Map<string, string | null>();
    for (let i = index; i < this.checkpoints.length; i += 1) {
      const cp = this.checkpoints[i];
      if (cp === undefined) continue;
      for (const [path, ref] of Object.entries(cp.before)) {
        if (!wanted.has(path)) wanted.set(path, ref);
      }
    }

    // 按路径排序，让回滚顺序稳定、日志可比对。
    for (const path of [...wanted.keys()].sort()) {
      const ref = wanted.get(path) ?? null;
      try {
        if (ref === UNREADABLE) {
          /**
           * 🔴 这个文件当时**存在**，只是备份不下来（见 `recordBeforeChange`）。
           * 既不能还原（没内容）也不能删（它本来就在）——**原样留着并报出来**。
           */
          result.failures.push({
            path,
            reason: "这一回合开始前这个文件就读不出来，没能备份，所以回滚时原样留着没动它",
          });
          continue;
        }
        if (ref === null) {
          // 那时这个文件还不存在 → 删掉它。
          if (existsSync(path)) {
            await unlink(path);
            result.filesDeleted += 1;
          }
          continue;
        }
        const content = await this.readBackup(ref);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, "utf8");
        result.filesRestored += 1;
      } catch (err) {
        // 🔴 单个文件还原失败不该中断整场回滚，但**必须记进 failures 报给用户**。
        result.failures.push({
          path,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ── 备份文件的读写 ────────────────────────────────────────────────

  private async writeBackup(hash: string, content: string): Promise<void> {
    this.ensureDir();
    const file = this.backupFile(hash);
    /**
     * 内容寻址：同样的哈希就是同样的内容，已经在了就不用重写（第 47 项的"复用旧备份"）。
     *
     * 🔴 **认领要排在这道去重之后**（2026-07-31 牵连复查揪出的，第一版排在前面）。
     *
     * 备份是**按内容**寻址的：同一个项目的两个会话备份同一份文件内容时
     * 拿到的是**同一个 hash**。排在前面的话，B 会话即使一个字节都没写，
     * 也把 A 写的那份认领进 `ownBackups`——于是 `gc()` 照删不误，
     * 「只清自己经手的」这道闸只挡住了"内容从没碰过"的那一半。
     * 而"两个会话都从同一个已提交状态开始改同一个文件"恰恰是**最常见**的情形。
     *
     * 现在只认领**真的由我们写出来**的那一份。
     */
    if (existsSync(file)) return;
    await writeFile(file, content, "utf8");
    this.ownBackups.add(hash);
  }

  private async readBackup(hash: string): Promise<string> {
    const file = this.backupFile(hash);
    try {
      return await readFile(file, "utf8");
    } catch (err) {
      throw new TideError(ErrorKind.NotFound, `备份内容丢了：${hash.slice(0, 12)}`, {
        cause: err,
        guidance: "这个回滚点的备份文件不在了，可能被清理掉了。",
      });
    }
  }

  private backupFile(hash: string): string {
    return join(this.backupDir, `${hash}.snap`);
  }

  private ensureDir(): void {
    if (this.dirReady) return;
    try {
      mkdirSync(this.backupDir, { recursive: true });
      this.dirReady = true;
    } catch (err) {
      // 第 163.1 项：建不了目录当场说，不静默降级。
      throw new TideError(ErrorKind.Configuration, `建不了检查点目录：${this.backupDir}`, {
        cause: err,
        guidance: `检查 ${paths.dataRoot} 是不是只读。`,
      });
    }
  }

  // ── 滚动淘汰与回收 ───────────────────────────────────────────────

  /** 第 163 项：上限 100 条，超了从最老的开始丢。 */
  private evict(): void {
    if (this.checkpoints.length <= MAX_CHECKPOINTS) return;
    const dropped = this.checkpoints.splice(0, this.checkpoints.length - MAX_CHECKPOINTS);
    log.info("checkpoint.evicted", { dropped: dropped.length, limit: MAX_CHECKPOINTS });
    this.gc();
  }

  /**
   * 删掉没有任何检查点还在引用的备份文件。
   *
   * 这是清理不是数据操作——删不掉只是白占磁盘，不会丢东西，
   * 所以这里记警告而不是抛错。但**必须记**，不能装作没发生。
   */
  private gc(): void {
    const live = new Set<string>();
    for (const cp of this.checkpoints) {
      for (const ref of Object.values(cp.before)) {
        if (ref !== null) live.add(ref);
      }
    }

    let removed = 0;
    let failed = 0;
    let notOurs = 0;
    for (const hash of this.knownBackups()) {
      if (live.has(hash)) continue;
      /**
       * 🔴 **只清我们自己经手的那些**（第 222 项）。
       *
       * `backupDir` 是**按项目**分的，不是按会话分的（`:162`）。
       * 原来这里把"不在本 store 的 live 集合里"一律当垃圾删——
       * 于是同一个项目开两个 Tide，B 做一次 `/rewind` 触发 gc，
       * **A 的回滚点全被删光**。A 那边会在 `failures` 里报「备份内容丢了」
       * （不是静默），但那些回滚点已经没了。
       *
       * 别人的文件不归我们清。代价是崩溃的会话会留下孤儿文件——
       * 那只是白占磁盘，**比删掉别人正在用的回滚点轻得多**，
       * 而且下面会把数量记出来，不是无声无息地漏。
       */
      if (!this.ownBackups.has(hash)) {
        notOurs += 1;
        continue;
      }
      try {
        unlinkSync(this.backupFile(hash));
        removed += 1;
      } catch {
        failed += 1;
      }
    }
    if (removed > 0 || failed > 0 || notOurs > 0) {
      log.info("checkpoint.gc", { removed, failed, notOurs });
    }
  }

  /** 目录里现有哪些备份。读不了目录就当没有——GC 跳过总比崩掉好。 */
  private knownBackups(): string[] {
    try {
      if (!existsSync(this.backupDir)) return [];
      return readdirSync(this.backupDir)
        .filter((name) => name.endsWith(".snap"))
        .map((name) => name.slice(0, -".snap".length));
    } catch {
      return [];
    }
  }

  /**
   * 当前检查点的 before 表变了，重新落一条记录。
   *
   * 走追加而不是改写：会话存档是 JSONL，同一个 turn 的检查点记录以**最后一条为准**
   * （恢复时后来的覆盖先前的）。这样才能保持"只追加、崩了也不坏"的性质。
   */
  private persistCurrent(): void {
    const current = this.checkpoints[this.checkpoints.length - 1];
    if (current === undefined) return;
    this.persist?.({ kind: "checkpoint", checkpoint: current } satisfies CheckpointRecord);
  }
}

// ── 工具函数 ────────────────────────────────────────────────────────

function hashOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** 第 47 项：首行预览，60 字符截断。 */
function makePreview(text: string): string {
  const firstLine = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return firstLine.length <= PREVIEW_MAX ? firstLine : `${firstLine.slice(0, PREVIEW_MAX)}…`;
}

// 🔴 第 250 项：文件身份的判据走 `paths.ts` 的 `fileIdentityKey`，这里不再自己写一份。

/** 从存档记录里读回一个检查点。认不出来的返回 undefined（跳过并计数由调用方管）。 */
function reviveCheckpoint(raw: unknown): Checkpoint | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as { kind?: unknown; checkpoint?: unknown };
  if (record.kind !== "checkpoint") return undefined;
  const cp = record.checkpoint as Partial<Checkpoint> | undefined;
  if (cp === undefined || typeof cp.turn !== "number") return undefined;

  const before: Record<string, string | null> = {};
  if (typeof cp.before === "object" && cp.before !== null) {
    for (const [path, ref] of Object.entries(cp.before)) {
      if (ref === null || typeof ref === "string") before[path] = ref;
    }
  }

  return {
    turn: cp.turn,
    preview: typeof cp.preview === "string" ? cp.preview : "",
    permissionMode: isPermissionMode(cp.permissionMode) ? cp.permissionMode : PermissionMode.Default,
    createdAt: typeof cp.createdAt === "string" ? cp.createdAt : new Date(0).toISOString(),
    before,
  };
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && Object.values(PermissionMode).includes(value as PermissionMode);
}

/** 存档里同一回合可能有多条检查点记录，**后来的覆盖先前的**（见 persistCurrent）。 */
export function dedupeCheckpointRecords(records: readonly unknown[]): unknown[] {
  const byTurn = new Map<number, unknown>();
  for (const raw of records) {
    const cp = reviveCheckpoint(raw);
    if (cp === undefined) continue;
    byTurn.set(cp.turn, raw);
  }
  return [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([, raw]) => raw);
}

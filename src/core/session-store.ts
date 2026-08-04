/**
 * 会话存档 —— 第 46 项 + 第 1.3 项 + 第 163.1 项
 *
 * 第 46 项：会话存成**单文件**——对话消息、文件快照记录、子助手记录都在同一个文件里。
 * 理由：简单、好备份、出事能直接打开看。连带好处是**停掉的子助手能从主会话文件里复活**。
 * 代价是文件会变大（接受了）。
 *
 * 文件格式选 **JSONL**（一行一条记录）而不是一个大 JSON 对象：
 *   - 追加写，不用每次全量重写整个文件；
 *   - 中途崩了，已经写下的行仍然是完整可读的；
 *   - 「单文件」的要求照样满足——不同类型的记录靠行内的 `type` 字段区分。
 *
 * 第 1.3 项：会话恢复的权威源是**对话记录**，不是事件流。存什么恢复什么。
 *
 * 🔴 第 163.1 项：**数据目录只读时不许静默失败**——存不下去就当场报错并告诉用户，
 * 不做"静默失败 + 文档里写一句"那一套。静默失败的后果是
 * 你以为存了、实际整个会话没落盘，等发现时已经不可恢复。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { paths, projectSlug } from "../paths.ts";
import { Conversation } from "./conversation.ts";
import type { Message } from "./message.ts";

/** 存档格式版本。以后改结构时靠它做兼容。 */
const FORMAT_VERSION = 1;

export const RecordType = {
  Meta: "meta",
  Message: "message",
  /** 第 47 项的检查点（阶段 8 填内容）。 */
  Checkpoint: "checkpoint",
  /** 第 60 项的子助手记录（阶段 12 填内容）——第 46 项说的"能从主会话文件里复活"靠它。 */
  Subagent: "subagent",
  /** 第 44 项的待办快照。每次变更追加一条，恢复时取最后一条。 */
  Todo: "todo",
} as const;

export type RecordType = (typeof RecordType)[keyof typeof RecordType];

interface MetaRecord {
  type: typeof RecordType.Meta;
  version: number;
  id: string;
  workspaceRoot: string;
  createdAt: string;
}

interface MessageRecord {
  type: typeof RecordType.Message;
  message: Message;
}

interface OpaqueRecord {
  type: typeof RecordType.Checkpoint | typeof RecordType.Subagent | typeof RecordType.Todo;
  payload: unknown;
}

type SessionRecord = MetaRecord | MessageRecord | OpaqueRecord;

export interface SessionInfo {
  id: string;
  file: string;
  workspaceRoot: string;
  createdAt: string;
}

/**
 * 🔴 会话 id 直接拼进文件路径，**任何一条拿 id 找文件的路都要先过这里**
 *（`create` 写、`resolveId` 读，两条都要）。
 *
 * 只收 ASCII 字母数字下划线短横：`.`、`/`、`\` 全不在集合里，路径穿越无从谈起。
 * 形状抄 `tools/define.ts` 的工具名校验（惯例大于新颖）。
 */
function assertSafeSessionId(id: string): void {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
  throw new TideError(
    ErrorKind.InvalidArgument,
    `会话 id 只能是字母数字下划线短横、1–64 字符，你给的是「${id}」`,
    { guidance: "这个 id 会直接变成文件名，所以不能带路径分隔符、点号之类的字符。" },
  );
}

/** 列会话时的一行。 */
export interface SessionSummary {
  id: string;
  file: string;
  /** 最后一次写入的时间戳（毫秒）。「最近的」按它排。 */
  modifiedAt: number;
}

export class SessionStore {
  private readonly file: string;
  private readonly info: SessionInfo;
  /** 只在第一次写入时建目录，省掉每行一次 mkdir。 */
  private dirReady = false;

  private constructor(file: string, info: SessionInfo) {
    this.file = file;
    this.info = info;
  }

  /**
   * 新开一个会话。
   *
   * `wantedId` 是第 163 项那三个旗标里的第三个（「只用于**新建**指定 ID」）——
   * 🔴 **它只能用来新建，不是"没有就新建、有就接着写"**。
   * 那种"顺手接着写"的语义会让一条命令有时候新建、有时候续写，
   * 而调用方（脚本）根本分不清自己拿到的是哪一种。撞了就报错，让人自己决定。
   */
  static create(workspaceRoot: string, wantedId?: string): SessionStore {
    if (wantedId !== undefined) assertSafeSessionId(wantedId);
    const id = wantedId ?? randomUUID();
    const dir = join(paths.sessionsDir, projectSlug(workspaceRoot));
    if (wantedId !== undefined && existsSync(join(dir, `${wantedId}.jsonl`))) {
      throw new TideError(ErrorKind.InvalidArgument, `会话 id 已经被占了：${wantedId}`, {
        guidance: "--session-id 只用于新建。要接着聊那个会话请用 --resume。",
      });
    }
    const file = join(dir, `${id}.jsonl`);
    const info: SessionInfo = {
      id,
      file,
      workspaceRoot,
      createdAt: new Date().toISOString(),
    };
    const store = new SessionStore(file, info);
    store.writeRecord({
      type: RecordType.Meta,
      version: FORMAT_VERSION,
      id,
      workspaceRoot,
      createdAt: info.createdAt,
    });
    log.info("session.created", { id, file });
    return store;
  }

  get id(): string {
    return this.info.id;
  }

  /**
   * 第 163 项：这个项目下已有的会话，**最近写过的排最前**。
   *
   * 返回值带上 `unreadable`（读不了的文件名）——Fail loud 要求跳过数出现在输出里，
   * 不许只留在日志。调用方要把它转述给用户。
   */
  static listFor(workspaceRoot: string): { list: SessionSummary[]; unreadable: string[] } {
    const dir = join(paths.sessionsDir, projectSlug(workspaceRoot));
    if (!existsSync(dir)) return { list: [], unreadable: [] };
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      throw new TideError(ErrorKind.Configuration, `读不了会话目录：${dir}`, { cause: err });
    }

    const out: SessionSummary[] = [];
    const unreadable: string[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        // 用修改时间而不是 meta 里的 createdAt：「最近的」指的是**最近聊过的**，
        // 不是"最近开的"——开了没说话的会话不该抢在昨天聊到一半的那个前面。
        out.push({ id: name.slice(0, -".jsonl".length), file, modifiedAt: statSync(file).mtimeMs });
      } catch {
        /**
         * 🔴 单个文件 stat 不了不该毁掉整张列表，但**跳过数必须报出去**。
         *
         * 悄悄摘掉的后果很具体：`--continue` 走的就是这张表，
         * 最新那个存档要是 stat 不了，它会去接**第二新**的那个，
         * 然后宣告"已接上会话"——用户以为接的是昨天那半截活，其实是前天的。
         */
        unreadable.push(name);
      }
    }
    if (unreadable.length > 0) {
      log.warn("session.list_unreadable", { dir, count: unreadable.length, files: unreadable });
    }
    return { list: out.sort((a, b) => b.modifiedAt - a.modifiedAt), unreadable };
  }

  /** 第 163 项旗标一（精确恢复）：按 id 找存档文件。找不到当场报错。 */
  static resolveId(workspaceRoot: string, id: string): string {
    /**
     * 🔴 **这里也要校验，不只是 `create`。**
     *
     * id 直接拼进路径。少了这道闸，`--resume ../<别的项目>/<id>` 能读到
     * **别的项目的存档**，而报错文案还写着"这个项目下没有 id 为 X 的会话"——
     * 读成功了它更不会说什么。读比写更隐蔽，所以两条路都得挡。
     */
    assertSafeSessionId(id);
    const file = join(paths.sessionsDir, projectSlug(workspaceRoot), `${id}.jsonl`);
    if (existsSync(file)) return file;
    const { list, unreadable } = SessionStore.listFor(workspaceRoot);
    throw new TideError(ErrorKind.NotFound, `这个项目下没有 id 为 ${id} 的会话`, {
      guidance:
        (list.length === 0
          ? "这个项目还没有任何存档会话。"
          : `有的是：${list.slice(0, 5).map((s) => s.id).join("、")}`) +
        // 🔴 有读不了的就要说：它可能正是用户要找的那个。
        (unreadable.length === 0 ? "" : `（另有 ${unreadable.length} 个存档读不了）`),
    });
  }

  /**
   * 第 163 项旗标二（继续当前目录最近的）。没有就返回 undefined，由调用方决定怎么说。
   *
   * 🔴 **`unreadable` 必须一起交出去**（2026-07-31 审出来的）。
   *
   * `listFor` 上面那段注释点名的危险场景**就是这条路**：
   * 「最新那个存档要是 stat 不了，它会去接**第二新**的那个，然后宣告已接上会话」。
   * 修复当时给 `listFor` 加了返回值，`resolveId` 和 `/resume` 都接了，
   * **偏偏 `--continue` 这条——注释里点名的那条——把它丢了**。
   * 调用方要把这个数转述给用户，不然就是"悄悄接了前天的活还宣告成功"。
   */
  static latestFor(workspaceRoot: string): {
    latest: SessionSummary | undefined;
    unreadable: string[];
  } {
    const { list, unreadable } = SessionStore.listFor(workspaceRoot);
    return { latest: list[0], unreadable };
  }

  get path(): string {
    return this.file;
  }

  /**
   * 🔴 第 163.1 项在这里落地：写不进去**当场抛错**。
   * 不 try/catch 吞掉、不降级成"只在内存里"——那等于让用户以为存住了。
   */
  private writeRecord(record: SessionRecord): void {
    if (!this.dirReady) {
      try {
        mkdirSync(join(this.file, ".."), { recursive: true });
        this.dirReady = true;
      } catch (err) {
        throw new TideError(ErrorKind.Configuration, `建不了会话目录，这次对话存不下来`, {
          cause: err,
          context: { file: this.file },
          guidance: `检查 ${paths.dataRoot} 是不是只读，或者磁盘满了。`,
        });
      }
    }

    try {
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, "utf8");
    } catch (err) {
      throw new TideError(ErrorKind.Configuration, `会话存不下来：${this.file}`, {
        cause: err,
        guidance: `检查 ${paths.dataRoot} 是不是只读，或者磁盘满了。这次对话不会被保存。`,
      });
    }
  }

  appendMessage(message: Message): void {
    this.writeRecord({ type: RecordType.Message, message });
  }

  /** 第 47 项检查点、第 60 项子助手记录都走这里，内容形状由各自阶段定义。 */
  appendOpaque(
    type: typeof RecordType.Checkpoint | typeof RecordType.Subagent | typeof RecordType.Todo,
    payload: unknown,
  ): void {
    this.writeRecord({ type, payload });
  }

  /**
   * 第 1.3 项：从存档恢复。
   *
   * 坏行的处理：**跳过并计数**，不让一行坏数据毁掉整个会话。
   * 🔴 但跳过的数量必须返回给调用方报给用户（Fail loud 要求"跳过数量和原因
   * 要出现在输出里，而不是埋在日志"）。
   */
  static load(file: string): {
    store: SessionStore;
    conversation: Conversation;
    info: SessionInfo;
    droppedLines: number;
    droppedMessages: number;
    /** 第 47 项的检查点记录，原样交给 `CheckpointStore.restoreFromRecords` 去认。 */
    checkpointRecords: unknown[];
    /** 第 44 项的待办快照，原样交给 `TodoStore.restore` 去认。 */
    todoRecords: unknown[];
    /**
     * 🔴 第 46 项的子助手记录（形状见 `subagent/runner.ts` 的 `SubagentRecord`）。
     *
     * 决策原文那句「停掉的子助手能从主会话文件里复活」要的就是这一份。
     *
     * ✅ **2026-08-04（第 253 项）有入口了**：`/subagent` 列出这些记录，
     * 选一个把它的**结论捞回输入框**。走的是 `commands/subagent.ts`，
     * 每次都重读存档，所以本回合刚跑完的也在。
     *
     * ⚠️ **拍板的只是"捞结论"这一档**，「接着它的 `transcript` 继续跑」**有意没做**
     * （边界一堆：图被驱逐过、文件被删、权限模式怎么继承）。要做得先拍新决策。
     * ⚠️ **恢复会话时它仍然不自动回到上下文里**：第 211 项的会话恢复只恢复
     * **对话本身**，子助手记录要靠 `/subagent` 主动去捞。
     * 🔴 **`app/start.ts` 恢复时会把这件事明说出来**（坑 20：界面给假的肯定答复
     * 比静默忽略更坏）——别改成只说"已接上会话"就完事。
     */
    subagentRecords: unknown[];
  } {
    if (!existsSync(file)) {
      throw new TideError(ErrorKind.NotFound, `找不到会话存档：${file}`);
    }

    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      throw new TideError(ErrorKind.Configuration, `读不了会话存档：${file}`, { cause: err });
    }

    let meta: MetaRecord | undefined;
    const rawMessages: unknown[] = [];
    const checkpointRecords: unknown[] = [];
    const todoRecords: unknown[] = [];
    const subagentRecords: unknown[] = [];
    let droppedLines = 0;

    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        droppedLines += 1;
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) {
        droppedLines += 1;
        continue;
      }
      const record = parsed as { type?: unknown };
      if (record.type === RecordType.Meta) {
        meta = parsed as MetaRecord;
      } else if (record.type === RecordType.Message) {
        rawMessages.push((parsed as MessageRecord).message);
      } else if (record.type === RecordType.Todo) {
        // 第 44 项：待办快照，最后一条为准（TodoStore.restore 负责取）。
        todoRecords.push((parsed as OpaqueRecord).payload);
      } else if (record.type === RecordType.Checkpoint) {
        // 第 47 项：同一个回合可能有多条（每备份一个文件就追加一次），
        // 这里全收下，由 CheckpointStore 那边按回合去重、后来的覆盖先前的。
        checkpointRecords.push((parsed as OpaqueRecord).payload);
      } else if (record.type === RecordType.Subagent) {
        // 第 46 项：一次派发一条，按发生顺序全收下。
        subagentRecords.push((parsed as OpaqueRecord).payload);
      }
    }

    if (meta === undefined) {
      throw new TideError(ErrorKind.Configuration, `会话存档缺少头部记录，认不出来：${file}`, {
        guidance: "这个文件可能不是 Tide 的会话存档，或者第一行被截断了。",
      });
    }

    const { conversation, dropped: droppedMessages } = Conversation.fromSerialized(rawMessages);
    const info: SessionInfo = {
      id: meta.id,
      file,
      workspaceRoot: meta.workspaceRoot,
      createdAt: meta.createdAt,
    };

    if (droppedLines > 0 || droppedMessages > 0) {
      log.warn("session.load_dropped", { file, droppedLines, droppedMessages });
    }

    return {
      store: new SessionStore(file, info),
      conversation,
      info,
      droppedLines,
      droppedMessages,
      checkpointRecords,
      todoRecords,
      subagentRecords,
    };
  }
}

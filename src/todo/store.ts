/**
 * 待办清单 —— 第 82 项 + 第 44 项 + 第 148 项
 *
 * ## 形状（第 82 项）
 *
 * 五个字段：编号、主题、描述、**进行时短语**、状态。
 * 进行时短语是个很实用的细节——转圈动画上显示「正在改登录逻辑」
 * 比显示「改登录逻辑」自然，界面那边已经在用了。
 *
 * 🔴 **不做依赖图。** 有的任务工具族带显式依赖（这个卡住那个、
 * 删任务自动清引用），那是为多助手抢任务准备的，而组队那条路已经砍了。
 *
 * ## 🔴 状态是四态，不是第 82 项写的三态
 *
 * 第 82 项（2026-07-26）定的是三态：待办／进行中／已完成。
 * 但第 148 项（2026-07-27）要求「真有外部阻塞必须明说，**并在同一回合把受影响的
 * 待办标成已取消附原因**，不许装死」——那需要第四个状态。
 *
 * 两条决策里第 148 更晚、而且它那条正是 Fail loud 规则在待办上的落地：
 * **被卡住不说、把待办一直挂着，是最难排查的一种失败**。
 * 所以这里实现四态。⚠️ 已在报告里点出来，若不认同这个取舍可以退回三态。
 *
 * ## 落盘（第 44 项）
 *
 * 落盘，**但不加文件锁**。锁的唯一用途是防多个助手同时抢改一份任务表，
 * 而组队已砍——加锁只会带来新的失败模式（锁没释放就卡死）。
 * 落的是快照：每次变更追加一条，恢复时取最后一条。
 */

import { TodoStatus, type Todo } from "../core/port.ts";
import { ErrorKind, TideError } from "../errors.ts";

/** 第 148 项要的第四态。 */
export const TODO_CANCELLED = "cancelled";

/** 四态全集。第 82 项那三个 + 第 148 项要的「已取消」。 */
export type TodoState = TodoStatus | typeof TODO_CANCELLED;

export const ALL_TODO_STATES: readonly string[] = [
  TodoStatus.Pending,
  TodoStatus.InProgress,
  TodoStatus.Completed,
  TODO_CANCELLED,
];

export interface TodoItem extends Omit<Todo, "status"> {
  status: TodoState;
  /** 🔴 标成已取消时**必须**写原因（第 148 项：不许装死）。 */
  cancelReason?: string;
}

export interface TodoSnapshot {
  kind: "todos";
  items: TodoItem[];
}

export class TodoStore {
  private items: TodoItem[] = [];
  private readonly persist: ((payload: unknown) => void) | undefined;
  private readonly onChange: ((items: readonly TodoItem[]) => void) | undefined;

  constructor(options: {
    persist?: (payload: unknown) => void;
    onChange?: (items: readonly TodoItem[]) => void;
  } = {}) {
    this.persist = options.persist;
    this.onChange = options.onChange;
  }

  list(): readonly TodoItem[] {
    return this.items;
  }

  /** 还没干完的（待办 + 进行中）。催办判据要用（第 148 项）。 */
  unfinished(): TodoItem[] {
    return this.items.filter(
      (t) => t.status === TodoStatus.Pending || t.status === TodoStatus.InProgress,
    );
  }

  /**
   * 整表替换。
   *
   * 只提供替换不提供增量改：模型每次把完整清单交上来，
   * 状态机最简单，也不会出现「改了第 3 条但第 5 条其实已经不存在了」这种脏账。
   */
  replace(items: readonly TodoItem[]): void {
    /**
     * 🔴 **先校验，校验过了才动状态**（2026-07-31 审出来的）。
     *
     * 原来是先 `this.items = …` 再 `validate(…)`。`validate` 抛错时：
     * 新清单**已经装进内存了**，而 `persist` 和 `onChange` 都在抛点后面没跑到。
     * 于是三方分叉——
     *   · 内存：被拒的那份（`list()`／`unfinished()` 拿到的就是它）
     *   · 界面：还是旧的（`onChange` 没触发）
     *   · 磁盘：还是旧的（`persist` 没触发）
     *
     * 触发不需要什么巧合：模型交一条 `status: "cancelled"` 却不写 `cancelReason`，
     * 工具层把 `TideError` 回给模型，而**原来那几条待办已经从内存里没了**——
     * 第 45.2 项那条「没干完不让收工」的督促跟着失效，
     * 而 `--resume` 又会把磁盘上的旧清单复活。全程零报错。
     *
     * `normalize` 是纯函数、`validate` 只读，所以在临时变量上跑完再赋值就够了。
     */
    const next = items.map(normalize);
    validate(next);
    this.items = next;
    this.persist?.({ kind: "todos", items: this.items } satisfies TodoSnapshot);
    this.onChange?.(this.items);
  }

  /**
   * 第 211／221 项：把从存档读回来的清单装进这个 store。
   *
   * 🔴 **不走 `replace()`**，两个原因：
   *   ① `replace` 会 `persist` 一遍，等于把刚读出来的快照原样再追加进存档——
   *      每接一次会话文件就长一截，纯粹的垃圾；
   *   ② 存档里的东西**已经过过一次校验**了（写进去的时候），
   *      而 `restore()` 对认不出的条目是"整条丢掉"而不是抛错——
   *      这里再 `validate` 一次，一条旧数据就能把整次恢复变成崩溃。
   *
   * 界面还是要通知的：接上会话之后待办面板得显示出来。
   */
  hydrate(items: readonly TodoItem[]): void {
    this.items = [...items];
    this.onChange?.(this.items);
  }

  /** 从存档恢复。认不出来的整条丢掉，不让一条坏数据毁掉整张表。 */
  static restore(records: readonly unknown[]): TodoItem[] {
    let latest: TodoItem[] = [];
    for (const raw of records) {
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw as { kind?: unknown; items?: unknown };
      if (record.kind !== "todos" || !Array.isArray(record.items)) continue;
      const items: TodoItem[] = [];
      for (const item of record.items) {
        const revived = revive(item);
        if (revived !== undefined) items.push(revived);
      }
      latest = items; // 后来的覆盖先前的
    }
    return latest;
  }

  /**
   * 给界面用：转成 `Todo`。
   *
   * 🔴 **取消原样传过去，不许折成"已完成"**（第 148 项：不许装死）。
   * 曾经这里写的是 `t.status === TODO_CANCELLED ? TodoStatus.Completed : …`——
   * 「这条我不做了，因为 X」在界面上和「做完了」长得一模一样，
   * 而 `cancelReason` 用户一次都看不到。
   */
  forUi(): Todo[] {
    return this.items.map((t) => ({
      id: t.id,
      // 取消原因跟在标题后面——界面只画 title，不带上它就等于没报。
      title:
        t.status === TODO_CANCELLED && (t.cancelReason ?? "").trim() !== ""
          ? `${t.title}（不做了：${t.cancelReason}）`
          : t.title,
      ...(t.description === undefined ? {} : { description: t.description }),
      ...(t.activeForm === undefined ? {} : { activeForm: t.activeForm }),
      status: t.status as TodoStatus,
    }));
  }
}

function normalize(item: TodoItem): TodoItem {
  return {
    ...item,
    id: item.id.trim(),
    title: item.title.trim(),
  };
}

/**
 * 🔴 第 148 项那条硬要求在这里落地：**标已取消必须带原因**。
 * 不带就直接抛——让模型悄悄把待办标成取消、不说为什么，
 * 正是那条决策要防的「装死」。
 */
function validate(items: readonly TodoItem[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (item.id === "") {
      throw new TideError(ErrorKind.InvalidArgument, "待办缺少编号");
    }
    if (seen.has(item.id)) {
      throw new TideError(ErrorKind.InvalidArgument, `待办编号重复：${item.id}`);
    }
    seen.add(item.id);
    if (item.title === "") {
      throw new TideError(ErrorKind.InvalidArgument, `待办 ${item.id} 没有主题`);
    }
    if (!ALL_TODO_STATES.includes(item.status)) {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `待办 ${item.id} 的状态不认识：${item.status}`,
        { guidance: `只能是 ${ALL_TODO_STATES.join("／")}` },
      );
    }
    if (item.status === TODO_CANCELLED && (item.cancelReason ?? "").trim() === "") {
      throw new TideError(
        ErrorKind.InvalidArgument,
        `待办「${item.title}」标成了已取消，但没写原因`,
        {
          guidance:
            "取消一条待办必须说清为什么（缺凭证？权限被拒？断网？）——" +
            "把它挂在那儿不说话，是最难排查的一种失败。",
        },
      );
    }
  }
}

function revive(raw: unknown): TodoItem | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj["id"] === "string" ? obj["id"] : undefined;
  const title = typeof obj["title"] === "string" ? obj["title"] : undefined;
  const status = typeof obj["status"] === "string" ? obj["status"] : undefined;
  if (id === undefined || title === undefined || status === undefined) return undefined;
  if (!ALL_TODO_STATES.includes(status)) return undefined;

  return {
    id,
    title,
    status: status as TodoState,
    ...(typeof obj["description"] === "string" ? { description: obj["description"] } : {}),
    ...(typeof obj["activeForm"] === "string" ? { activeForm: obj["activeForm"] } : {}),
    ...(typeof obj["cancelReason"] === "string" ? { cancelReason: obj["cancelReason"] } : {}),
  };
}

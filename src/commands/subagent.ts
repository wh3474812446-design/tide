/**
 * `/subagent` —— 把跑过的子助手的结论捞回来（第 253 项）
 *
 * ## 这条命令补的是什么欠账
 *
 * 第 46 项把会话存成**单文件**：对话消息、文件快照、**子助手记录**都在里面。
 * 决策原文说那样做的「连带好处是**停掉的子助手能从主会话文件里复活**」。
 *
 * 数据从那天起就是齐的（元数据 + `transcript` + 分叉继承条数，
 * `SessionStore.load` 也读得回来），**但入口一个字都没定过**——
 * 于是 `subagentRecords` 一直是「读出来了没人接」。
 *
 * 🔴 **入口迟迟没做不是忘了，是缺口径**：谁触发、怎么选、复活成什么、失败怎么办。
 * 交接文档里明写着「**没有编一个入口出来充数**」。
 * 2026-08-04 拍板：**只把结论捞回来，不接着跑**。
 *
 * ## ⚠️ 「捞结论」不是「真复活」，这条界线要守住
 *
 * 拍板的是**轻的那一档**：列出跑过的子助手 → 选一个 → 把它的结论
 * **追加进输入框**（`insert`，和 `/paste` 同一个形状）。
 *
 * **有意不做**的是「接着它的 `transcript` 继续跑」：那一档要处理一堆边界
 * （图被驱逐过、文件被删了、权限模式怎么继承、工具注册表变了），
 * 而真正常用的场景只是「刚那个子助手查到啥来着」。
 * 要做那一档**得先拍新决策**，别当增强顺手加上。
 *
 * ## 为什么是 `insert` 而不是 `prompt`
 *
 * `prompt` 会**当场发一轮请求**（花钱、且不给人反悔的机会）。
 * `insert` 把文字放进输入框，用户能接着写「基于这个继续做 X」、也能删掉不要。
 * 捞回来的东西是给人看完再决定怎么用的，不该替他按下回车。
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

/**
 * 记录里我们真正用得上的那几个字段。
 *
 * 🔴 **有意不引 `SubagentRecord` 类型**：存档里读出来的是 `unknown`，
 * 它可能来自**旧版本写的文件**（字段少、或者形状变过）。
 * 按接口去断言等于假设它一定合规，而这里最该做的恰恰相反——
 * 逐个字段松散地认，认不出来的**如实丢掉并报数**（见 `parseRecords`）。
 */
interface Revivable {
  agent: string;
  task: string;
  detail: string;
  ok: boolean;
  rounds: number;
  finishedAt: string;
  toolsUsed: string[];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * 把存档里那堆 `unknown` 认成能用的记录。
 *
 * 🔴 **认不出来的要报数，不许静默跳过**（规矩：跳过数量和原因要出现在输出里）。
 * 一条都认不出来时，用户看到的必须是「有 3 条但都读不了」，
 * 而不是「这个会话没跑过子助手」——后者是**假的肯定答复**（坑 20）。
 */
export function parseRecords(raw: readonly unknown[]): {
  usable: Revivable[];
  unreadable: number;
} {
  const usable: Revivable[] = [];
  let unreadable = 0;

  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      unreadable += 1;
      continue;
    }
    const r = item as Record<string, unknown>;
    const agent = str(r["agent"]);
    const task = str(r["task"]);
    // `detail` 是结论本身——**没有它这条记录就没有捞回来的价值**。
    const detail = str(r["detail"]);
    if (agent === undefined || task === undefined || detail === undefined) {
      unreadable += 1;
      continue;
    }
    usable.push({
      agent,
      task,
      detail,
      // 缺 `ok` 时按**失败**算：把一条来历不明的记录说成"成功"更糟。
      ok: r["ok"] === true,
      rounds: typeof r["rounds"] === "number" ? r["rounds"] : 0,
      finishedAt: str(r["finishedAt"]) ?? "",
      toolsUsed: Array.isArray(r["toolsUsed"])
        ? r["toolsUsed"].filter((t): t is string => typeof t === "string")
        : [],
    });
  }

  return { usable, unreadable };
}

/** 一行摘要，截断到能放进选项行里。 */
function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}

/**
 * 🔴 结论太长时截断，**并且把截掉多少说出来**。
 *
 * 不说的话，用户会拿着一份被悄悄砍掉一半的结论当全部——
 * 而完整的那份就在会话存档里，本来一句话就能指过去。
 */
export const MAX_INSERT_CHARS = 4000;

export function buildInsert(r: Revivable, sessionPath: string): string {
  const head = `【子助手「${r.agent}」的结论${r.ok ? "" : "（❌ 它是失败收场的）"}】`;
  const meta = [
    `任务：${clip(r.task, 200)}`,
    r.finishedAt === "" ? undefined : `结束于 ${r.finishedAt}`,
    r.rounds > 0 ? `${r.rounds} 轮` : undefined,
    r.toolsUsed.length > 0 ? `用过：${r.toolsUsed.join("、")}` : undefined,
  ]
    .filter((s) => s !== undefined)
    .join(" · ");

  const tooLong = r.detail.length > MAX_INSERT_CHARS;
  const body = tooLong ? r.detail.slice(0, MAX_INSERT_CHARS) : r.detail;
  const tail = tooLong
    ? `\n\n⚠️ 这段结论有 ${r.detail.length} 字，上面只捞了前 ${MAX_INSERT_CHARS} 字。` +
      `完整的那份在会话存档里：${sessionPath}`
    : "";

  return `${head}\n${meta}\n\n${body}${tail}\n`;
}

export function makeSubagentCommand(deps: {
  /** 读当前会话存档里的子助手记录。**每次调用都重读**——本回合刚跑完的也要能看到。 */
  records(): readonly unknown[];
  /** 会话存档路径，截断时要指给用户。 */
  sessionPath(): string;
}): SlashCommand {
  return {
    name: "subagent",
    summary: "看这个会话跑过的子助手，把它的结论捞回输入框",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      let raw: readonly unknown[];
      try {
        raw = deps.records();
      } catch (err) {
        // 🔴 读不了存档要说清楚，不能装作"没有子助手"。
        return {
          kind: "error",
          text: `读不了会话存档，列不出子助手：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const { usable, unreadable } = parseRecords(raw);

      if (usable.length === 0) {
        return {
          kind: "notice",
          text:
            unreadable === 0
              ? "这个会话还没派过子助手。"
              : `存档里有 ${unreadable} 条子助手记录，但一条都读不出来（格式对不上，可能是旧版本写的）。`,
        };
      }

      const sessionPath = deps.sessionPath();
      const options = usable.map((r, i) => ({
        value: String(i),
        label: `${r.ok ? "✅" : "❌"} ${r.agent}`,
        hint: `${clip(r.task, 60)}${r.rounds > 0 ? ` · ${r.rounds} 轮` : ""}${
          r.finishedAt === "" ? "" : ` · ${r.finishedAt}`
        }`,
      }));

      return {
        kind: "picker",
        picker: {
          title: "把哪个子助手的结论捞回来",
          subtitle: [
            "选中的结论会追加进输入框，不会自动发出去——你可以在后面接着写。",
            // Fail loud：读不了的不许静默消失。
            ...(unreadable === 0
              ? []
              : [`⚠️ 另有 ${unreadable} 条记录读不出来（格式对不上），没能列在这里。`]),
            "⚠️ 这是「捞结论」，不是接着它继续跑——那一档还没有决策定义过。",
          ].join("\n"),
          options,
          onChoose: (value: string): CommandOutcome => {
            const picked = usable[Number(value)];
            if (picked === undefined) {
              return { kind: "error", text: "选中的那条记录不见了，再试一次。" };
            }
            return { kind: "insert", text: buildInsert(picked, sessionPath) };
          },
          // 界面上写着「Esc 取消」，那就真得能取消（第 220 项③那条教训）。
          onCancel: () => {},
        },
      };
    },
  };
}

/**
 * 后台任务的两个工具 —— 第 87 项
 *
 * `monitor`：起/停/列长驻脚本的实时输出监控。
 * `schedule_task`：建/撤/列周期性检查。
 *
 * 分工那句话**要写进工具描述**，否则模型会拿 monitor 去做周期检查
 * （`monitor("while true; do check; sleep 60; done")`），那是在用错工具。
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { optionalNumber, requireString, type ToolDefinition } from "../tools/define.ts";
import {
  MAX_SCHEDULED_TASKS,
  MAX_WAIT_TARGETS,
  MIN_SCHEDULE_INTERVAL_MS,
  MONITOR_MAX_LINES,
  WAIT_BUDGET_MS,
  type BackgroundTasks,
  type WaitResult,
} from "./tasks.ts";

/**
 * 🔴 第 87 项点名要写进工具描述的那条纪律。
 *
 * 单独提出来是因为**两个工具都要提**：monitor 是主犯，定时任务里
 * 也可能有人写 `cat app.log` 之类。
 */
const NEVER_DUMP_LOGS = [
  "🔴 **永远不要裸灌日志。**",
  "`tail -f app.log` 这种会把每一行都变成一条通知——一个正常服务一秒几十行，",
  "几分钟就把上下文窗口烧光，而且全是噪音。",
  "**在命令里就把过滤条件写好**：`tail -f app.log | grep -i error`、",
  "`npm run build --watch 2>&1 | grep -E \"error|warning\"`。",
].join("\n");

export function makeMonitorTool(tasks: BackgroundTasks): ToolDefinition {
  return {
    kind: ToolKind.Monitor,
    name: "monitor",
    displayName: "盯输出",
    description: [
      "盯一个长驻命令的输出：它每吐一行，你就会收到一条通知。",
      "用来盯构建、盯日志、盯测试 watch 模式——**你不用守着**，有动静会来找你。",
      "",
      "什么时候用它、什么时候用 ${{ tools.by_kind.schedule_task }}：",
      "- **实时事件流用这个**（有输出就通知我）。",
      "- **周期性检查用定时任务**（每隔多久去查一次）。",
      "  别拿这个工具写 `while true; do ...; sleep 60; done`——那是定时任务的活。",
      "",
      NEVER_DUMP_LOGS,
      "",
      `吐超过 ${MONITOR_MAX_LINES} 行会被**自动停掉**并告诉你，这时该收紧过滤条件重起，`,
      "而不是原样再起一个。",
      "",
      "参数：`action` 传 `start`／`stop`／`list`。`start` 要带 `command`，`stop` 要带 `id`。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop", "list"] },
        command: { type: "string", description: "要盯的命令（start 时必填）。记得带上过滤" },
        id: { type: "string", description: "要停的那个的 id（stop 时必填）" },
      },
      required: ["action"],
    },
    // 会起子进程，按最保守算。
    capabilities: { readOnly: false, concurrencySafe: false },

    async execute(args, _ctx: ToolContext) {
      const action = requireString(args, "action", "盯输出");

      if (action === "list") {
        const list = tasks.listMonitors();
        if (list.length === 0) return "现在没有在盯任何东西。";
        return list
          .map(
            (m) =>
              `- ${m.id}：${m.command}（已吐 ${m.lines} 行` +
              `${m.running ? "" : `，已停：${m.stoppedReason ?? "进程退出"}`}）`,
          )
          .join("\n");
      }

      if (action === "stop") {
        const id = requireString(args, "id", "盯输出");
        return tasks.stopMonitor(id)
          ? `已停掉 ${id}。`
          : `没有 ${id} 这个 monitor（可能已经自己停了，用 list 看看）。`;
      }

      if (action === "start") {
        const command = requireString(args, "command", "盯输出");
        const handle = tasks.startMonitor(command);
        return [
          `已经开始盯了（id：${handle.id}）。`,
          `命令：${command}`,
          "",
          "**别守着它**——有输出会自动通知你。现在去干别的。",
        ].join("\n");
      }

      throw new TideError(ErrorKind.InvalidArgument, `action 只能是 start／stop／list，你给的是「${action}」`);
    },
  };
}

export function makeScheduleTool(tasks: BackgroundTasks): ToolDefinition {
  return {
    kind: ToolKind.ScheduleTask,
    name: "schedule_task",
    displayName: "定时任务",
    description: [
      "建一个周期性检查：每隔一段时间，用你写的那句话唤醒你自己一次。",
      "用来盯「每 10 分钟看看 CI 过了没」「每小时查一次那个长任务」这类事。",
      "",
      "和 ${{ tools.by_kind.monitor }} 的分工：",
      "- **周期性检查用这个**（每隔多久去查一次）。",
      "- **实时事件流用 monitor**（有输出就通知我）。",
      "",
      NEVER_DUMP_LOGS,
      "",
      `限制：最多 ${MAX_SCHEDULED_TASKS} 个；间隔最少 ${MIN_SCHEDULE_INTERVAL_MS / 1000} 秒；`,
      "**建了超过 7 天的会自动撤销**（会告诉你）。",
      "",
      "参数：`action` 传 `create`／`cancel`／`list`。",
      "`create` 要带 `prompt`（到点让你干什么）和 `interval_seconds`。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "cancel", "list"] },
        prompt: { type: "string", description: "到点之后要干的事，写清楚（create 时必填）" },
        interval_seconds: { type: "number", description: "每隔多少秒（create 时必填）" },
        once: { type: "boolean", description: "只跑一次就撤" },
        id: { type: "string", description: "要撤的那个的 id（cancel 时必填）" },
      },
      required: ["action"],
    },
    capabilities: { readOnly: false, concurrencySafe: false },

    async execute(args, _ctx: ToolContext) {
      const action = requireString(args, "action", "定时任务");

      if (action === "list") {
        const list = tasks.listScheduled();
        if (list.length === 0) return "现在没有定时任务。";
        return list
          .map(
            (t) =>
              `- ${t.id}：每 ${Math.round(t.intervalMs / 1000)} 秒` +
              `${t.once ? "（只跑一次）" : ""}，已跑 ${t.fired} 次 → ${t.prompt}`,
          )
          .join("\n");
      }

      if (action === "cancel") {
        const id = requireString(args, "id", "定时任务");
        return tasks.cancelSchedule(id)
          ? `已撤掉 ${id}。`
          : `没有 ${id} 这个定时任务（用 list 看看）。`;
      }

      if (action === "create") {
        const prompt = requireString(args, "prompt", "定时任务");
        const seconds = optionalNumber(args, "interval_seconds");
        if (seconds === undefined) {
          throw new TideError(ErrorKind.InvalidArgument, "定时任务要给 interval_seconds");
        }
        const task = tasks.schedule({
          prompt,
          intervalMs: Math.round(seconds * 1000),
          ...(args["once"] === true ? { once: true } : {}),
        });
        return [
          `定时任务建好了（id：${task.id}）。`,
          `每 ${Math.round(task.intervalMs / 1000)} 秒${task.once ? "（只跑一次）" : ""}会来找你一次：${task.prompt}`,
          "",
          "不用了就用 cancel 撤掉。7 天后会自动撤。",
        ].join("\n");
      }

      throw new TideError(
        ErrorKind.InvalidArgument,
        `action 只能是 create／cancel／list，你给的是「${action}」`,
      );
    },
  };
}

// ── 第 163 项：批量等待 ──────────────────────────────────────────────

/** 把 `ids` 参数抠出来并校验。两个等待工具共用，不写两份。 */
function requireIds(args: Record<string, unknown>, tool: string): string[] {
  const raw = args["ids"];
  if (!Array.isArray(raw)) {
    throw new TideError(ErrorKind.InvalidArgument, `${tool} 要给一个 ids 数组`);
  }
  const ids = raw.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  if (ids.length !== raw.length) {
    // Fail loud：静默丢掉几个 id 会让「等全部」变成「等剩下那几个」，
    // 而模型拿到的回话仍然写着「全都做完了」。
    throw new TideError(
      ErrorKind.InvalidArgument,
      `${tool} 的 ids 里有 ${raw.length - ids.length} 个不是字符串，整条拒绝——不替你猜`,
    );
  }
  if (ids.length === 0) {
    throw new TideError(ErrorKind.InvalidArgument, `${tool} 的 ids 是空的，没东西可等`);
  }
  return ids;
}

/** 两个等待工具的回话长得一样，只有"够不够"的判词不同。 */
function describeWait(result: WaitResult, mode: "any" | "all"): string {
  const lines: string[] = [];
  if (result.timedOut) {
    // 🔴 超时必须说清楚，否则"没等到"会被读成"都干完了"。
    lines.push(
      `⚠️ **等到预算用完了（${Math.round(WAIT_BUDGET_MS / 1000)} 秒），不是全都做完了。**`,
      "没做完的**还在后台跑**，什么都没被杀掉；它们干完照样会来通知你。",
      "",
    );
  }
  if (result.done.length > 0) {
    lines.push(`做完的 ${result.done.length} 个：`, "");
    for (const outcome of result.done) lines.push(outcome.text, "");
  } else {
    lines.push("一个都没等到。", "");
  }
  if (result.stillRunning.length > 0) {
    lines.push(
      `还在跑的 ${result.stillRunning.length} 个：${result.stillRunning.join("、")}`,
      mode === "any"
        ? "（等到一个就回来了，这是这个工具该有的行为——要全等完请用另一个。）"
        : "",
    );
  }
  return lines.filter((l, i, all) => !(l === "" && all[i - 1] === "")).join("\n").trim();
}

const WAIT_SHARED_NOTES = [
  `一次最多等 ${MAX_WAIT_TARGETS} 个。`,
  `等满 ${Math.round(WAIT_BUDGET_MS / 1000)} 秒还没齐就回来告诉你谁还没好——`,
  "**超时不会杀掉任何任务**，它们照常在后台跑完、照常通知你。",
  "",
  "id 从起后台命令／盯输出时的回话里拿。定时任务是周期性的、永远不会「做完」，等不了。",
].join("\n");

export function makeWaitAnyTool(tasks: BackgroundTasks): ToolDefinition {
  return {
    kind: ToolKind.WaitAny,
    name: "wait_any",
    displayName: "等任意一个",
    description: [
      "等一批后台任务，**只要有一个做完就回来**。",
      "",
      `什么时候用它、什么时候用 \${{ tools.by_kind.wait_all }}：`,
      "- **谁先好就先处理谁**用这个（比如同时起了三种构建，先好的先看结果）。",
      "- **全部结果凑齐才能往下走**用等全部。",
      "",
      WAIT_SHARED_NOTES,
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: `要等的后台任务 id，最多 ${MAX_WAIT_TARGETS} 个`,
        },
      },
      required: ["ids"],
    },
    // 只是等，不改任何东西。
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, _ctx: ToolContext) {
      const ids = requireIds(args, "等任意一个");
      return describeWait(await tasks.waitFor(ids, "any"), "any");
    },
  };
}

export function makeWaitAllTool(tasks: BackgroundTasks): ToolDefinition {
  return {
    kind: ToolKind.WaitAll,
    name: "wait_all",
    displayName: "等全部",
    description: [
      "等一批后台任务，**全部做完才回来**。",
      "",
      `只要有一个先好就想动手的话，用 \${{ tools.by_kind.wait_any }}。`,
      "",
      WAIT_SHARED_NOTES,
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: `要等的后台任务 id，最多 ${MAX_WAIT_TARGETS} 个`,
        },
      },
      required: ["ids"],
    },
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, _ctx: ToolContext) {
      const ids = requireIds(args, "等全部");
      return describeWait(await tasks.waitFor(ids, "all"), "all");
    },
  };
}

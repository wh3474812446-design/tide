/**
 * 待办工具 —— 第 82 项 + 第 18 项那份清单里的「待办清单」
 *
 * 只有**整表替换**一个动作：模型每次把完整清单交上来。
 * 不做增量改（改第 3 条、删第 5 条那种）——增量接口的状态机复杂得多，
 * 而且容易产生「改了一条其实已经不存在的待办」这类脏账。
 *
 * 第 78a 项：这类工具描述精瘦，不写成防坑清单。
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { TodoStatus } from "../core/port.ts";
import { ALL_TODO_STATES, TODO_CANCELLED, type TodoItem, type TodoStore } from "../todo/store.ts";
import type { ToolDefinition } from "./define.ts";

export function makeTodoTool(store: TodoStore): ToolDefinition {
  return {
    kind: ToolKind.Todo,
    name: "todo_write",
    displayName: "待办清单",
    description: [
      "把当前的完整待办清单写上去（整表替换，不是追加）。",
      "任务超过两三步就开一张清单，做完一条**立刻**把它标成已完成，不要攒到最后一起勾。",
      "同一时刻只该有一条是进行中。",
      "🔴 被外部卡住做不下去（缺凭证、权限被拒、断网），把那条标成 cancelled 并写 reason——",
      "挂着不吭声比直接说做不了糟糕得多。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "完整的待办清单",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "编号，自己起，同一张表里不能重复" },
              title: { type: "string", description: "一句话说清这条要干什么" },
              description: { type: "string", description: "需要展开时才写" },
              active_form: {
                type: "string",
                description: "进行时的说法，如「正在改登录逻辑」。界面转圈时显示它",
              },
              status: {
                type: "string",
                description: `${ALL_TODO_STATES.join(" | ")}`,
              },
              reason: { type: "string", description: "标成 cancelled 时必须写：卡在哪了" },
            },
            required: ["id", "title", "status"],
          },
        },
      },
      required: ["todos"],
    },
    // 待办只动内存和存档，不碰工作区文件；可以和别的工具并发。
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, _ctx: ToolContext) {
      const raw = args["todos"];
      if (!Array.isArray(raw)) {
        throw new TideError(ErrorKind.InvalidArgument, "todos 要是一个数组");
      }

      const items: TodoItem[] = raw.map((entry, index) => {
        if (typeof entry !== "object" || entry === null) {
          throw new TideError(ErrorKind.InvalidArgument, `第 ${index + 1} 条待办不是对象`);
        }
        const obj = entry as Record<string, unknown>;
        return {
          id: String(obj["id"] ?? ""),
          title: String(obj["title"] ?? ""),
          status: String(obj["status"] ?? TodoStatus.Pending) as TodoItem["status"],
          ...(typeof obj["description"] === "string" ? { description: obj["description"] } : {}),
          ...(typeof obj["active_form"] === "string" ? { activeForm: obj["active_form"] } : {}),
          ...(typeof obj["reason"] === "string" ? { cancelReason: obj["reason"] } : {}),
        };
      });

      // 校验在 store 里（含第 148 项那条「取消必须带原因」），不合法直接抛。
      store.replace(items);

      const done = items.filter((t) => t.status === TodoStatus.Completed).length;
      const cancelled = items.filter((t) => t.status === TODO_CANCELLED);
      const parts = [`待办已更新：${items.length} 条，完成 ${done} 条。`];
      if (cancelled.length > 0) {
        parts.push(`取消 ${cancelled.length} 条：${cancelled.map((t) => `${t.title}（${t.cancelReason}）`).join("；")}`);
      }
      return parts.join("\n");
    },
  };
}

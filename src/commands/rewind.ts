/**
 * `/rewind` 命令 —— 第 39.2 项 + 第 48 项 + 第 30 项
 *
 * 第 39.2 项定的是**入口**（命令 + 空输入时双击 Esc），存档点粒度是第 47 项、
 * 回滚语义是第 48 项，都在 `src/checkpoint/checkpoint.ts` 里。这里只做那层壳。
 *
 * 两步选择（第 30 项：长列表临时进全屏）：
 *   第一步选**回到哪个点** —— 列表上显示的是"你当时说的那句话"，不是消息序号（第 47 项）
 *   第二步选**回什么**     —— 只回代码／只回对话／一起回（第 48 项）
 *
 * 分两步而不是一步列出 3×N 个选项，是因为第二步的三个选项对每个点都一样，
 * 混在一起列表会长三倍且难认。
 */

import { RewindScope, type CheckpointStore } from "../checkpoint/checkpoint.ts";
import type { Conversation } from "../core/conversation.ts";
import type { PermissionMode } from "../core/port.ts";
import type { CommandOutcome, PickerOption, SlashCommand } from "./commands.ts";

export interface RewindDeps {
  checkpoints: CheckpointStore;
  conversation: Conversation;
  /** 第 2.3 项：回滚要把当时的权限模式还原回去。 */
  restorePermissionMode(mode: PermissionMode): void;
}

export function makeRewindCommand(deps: RewindDeps): SlashCommand {
  return {
    name: "rewind",
    summary: "回到之前某次发话的状态（可以只回代码、只回对话，或者一起回）",
    run() {
      const points = deps.checkpoints.list();
      if (points.length === 0) {
        return { kind: "notice", text: "还没有可回滚的点——你得先说过至少一句话。" };
      }

      // 最近的排最前面：想回的绝大多数时候是刚才那次。
      const options: PickerOption[] = [...points].reverse().map((point) => ({
        value: String(point.index),
        label: point.preview === "" ? "（空消息）" : point.preview,
        hint: `${formatTime(point.createdAt)} · ${
          point.hasFileChanges ? `改了 ${point.changedFileCount} 个文件` : "没改代码"
        }`,
      }));

      return {
        kind: "picker",
        picker: {
          title: "回到哪一次发话之前？",
          subtitle: "选中的那句话，以及它之后的一切，都会被撤回",
          options,
          onChoose: (value) => chooseScope(deps, Number(value)),
        },
      };
    },
  };
}

function chooseScope(deps: RewindDeps, index: number): CommandOutcome {
  const point = deps.checkpoints.at(index);
  if (point === undefined) {
    return { kind: "error", text: "这个回滚点不见了，重新敲一次 /rewind 看看。" };
  }
  const changed = Object.keys(point.before).length;

  return {
    kind: "picker",
    picker: {
      title: `回到「${point.preview}」之前`,
      subtitle:
        changed > 0
          ? `这一步之后改动过 ${changed} 个文件`
          : "这一步之后没有改动过任何文件，只回对话即可",
      options: [
        {
          value: RewindScope.Both,
          label: "代码和对话一起回",
          hint: "最常用",
        },
        {
          value: RewindScope.Code,
          label: "只回代码",
          hint: "文件退回去，对话留着",
        },
        {
          value: RewindScope.Conversation,
          label: "只回对话",
          hint: "代码改对了但解释得不好，让它重说一遍",
        },
      ],
      onChoose: (scope) => perform(deps, index, scope as RewindScope),
    },
  };
}

async function perform(
  deps: RewindDeps,
  index: number,
  scope: RewindScope,
): Promise<CommandOutcome> {
  const result = await deps.checkpoints.rewind(index, scope, deps.conversation);

  if (result.permissionMode !== undefined) {
    deps.restorePermissionMode(result.permissionMode);
  }

  const parts: string[] = [];
  if (scope !== RewindScope.Conversation) {
    parts.push(
      result.filesRestored === 0 && result.filesDeleted === 0
        ? "没有文件需要还原"
        : `还原了 ${result.filesRestored} 个文件` +
            (result.filesDeleted > 0 ? `，删掉了 ${result.filesDeleted} 个新建的文件` : ""),
    );
  }
  if (scope !== RewindScope.Code) {
    parts.push(`对话回退了 ${result.messagesDropped} 条消息`);
  }

  // 🔴 Fail loud：还原不了的必须报出来，不能只说"回滚完成了"。
  if (result.failures.length > 0) {
    const lines = result.failures.map((f) => `  · ${f.path}：${f.reason}`);
    return {
      kind: "error",
      text: [
        `回滚只完成了一部分。${parts.join("；")}。`,
        `下面 ${result.failures.length} 个文件没能还原，它们还是回滚前的样子：`,
        ...lines,
      ].join("\n"),
    };
  }

  // 🔴 第 2.3 项接受了「跨压缩回滚回不到原样」这个代价，但必须说出来。
  if (result.historyLostToCompaction) {
    return {
      kind: "notice",
      text: [
        `${parts.join("；")}。`,
        "⚠️ 这个回滚点在一次上下文压缩之前——那段对话早就被摘要顶替了，回不到原样。",
        "代码是准的，但对话历史只能从这里重新开始。",
      ].join("\n"),
    };
  }

  return { kind: "notice", text: `${parts.join("；")}。` };
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 记忆相关的命令 —— 第 142 项 + 第 172 项
 *
 *   `/memory`         分栏面板：左列表按全局／项目／会话分组，右只读预览
 *   `/memory on|off`  会话内临时切换（第 172 项：关了就不再召回不再抽取，**文件保留**）
 *   `/flush`          手动把这段对话刷成会话日志（整理的原料）
 *
 * ## 🔴 第 142 项那条限制值得单独说：**只允许删会话日志**
 *
 * 面板上能删的只有会话日志。全局记忆和项目记忆的卡片**删不了**。
 * 理由很实在：手滑删掉攒了几个月的记忆是不可逆的，而会话日志本来就是
 * 会被整理消化掉的中间产物，删错了代价小得多。
 * 真要清库走命令行 `tide memory clear`——那条路要显式打参数，不会手滑。
 */

import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { log } from "../log/logger.ts";
import { MemoryScope, scanCards, type MemoryPaths } from "../memory/store.ts";
import type { CommandOutcome, PickerOption, SlashCommand } from "./commands.ts";

export interface MemoryCommandDeps {
  dirs: MemoryPaths;
  /** 会话内开关（第 172 项）。 */
  isEnabled(): boolean;
  setEnabled(on: boolean): void;
  /** `/flush`：把这段对话刷成会话日志。 */
  flush(): Promise<{ written: boolean; reason?: string }>;
}

interface Entry {
  value: string;
  label: string;
  hint: string;
  path: string;
  /** 🔴 只有会话日志能删。 */
  deletable: boolean;
}

export function makeMemoryCommand(deps: MemoryCommandDeps): SlashCommand {
  return {
    name: "memory",
    summary: "看记忆里都有什么；`/memory on|off` 临时开关",
    run(args) {
      // 第 172 项：会话内临时切换。关了文件保留，只是这个会话不再用。
      const arg = args.trim().toLowerCase();
      if (arg === "on" || arg === "off") {
        deps.setEnabled(arg === "on");
        return {
          kind: "notice",
          text:
            arg === "on"
              ? "记忆开了（这个会话内有效）。"
              : "记忆关了（这个会话内有效，文件都还在）。",
        };
      }
      if (arg !== "") {
        return { kind: "error", text: "只认 `/memory`、`/memory on`、`/memory off` 三种。" };
      }

      const entries = collect(deps.dirs);
      if (entries.length === 0) {
        return { kind: "notice", text: "记忆是空的。" };
      }

      const byValue = new Map(entries.map((e) => [e.value, e]));
      const options: PickerOption[] = entries.map((e) => ({
        value: e.value,
        label: e.label,
        hint: e.hint,
      }));

      return {
        kind: "picker",
        picker: {
          title: "记忆",
          subtitle: `${entries.length} 条 · 回车看操作 · 只有会话日志能删`,
          options,
          // 第 142 项：右侧只读预览。
          preview: (value) => previewOf(byValue.get(value)),
          onChoose: (value) => actionsFor(byValue.get(value), deps),
        },
      };
    },
  };
}

/** 三档分组收集：全局卡片 → 项目卡片 → 会话日志。顺序就是面板上的顺序。 */
function collect(dirs: MemoryPaths): Entry[] {
  const out: Entry[] = [];

  for (const [scope, dir, tag] of [
    [MemoryScope.Global, dirs.globalDir, "全局"],
    [MemoryScope.Project, dirs.projectDir, "项目"],
  ] as const) {
    for (const card of scanCards(dir, scope).cards) {
      out.push({
        value: card.path,
        label: `[${tag}] ${card.name}`,
        hint: card.description,
        path: card.path,
        deletable: false, // 🔴 卡片删不了
      });
    }
  }

  if (existsSync(dirs.sessionsDir)) {
    let names: string[] = [];
    try {
      names = readdirSync(dirs.sessionsDir).filter((n) => n.endsWith(".md")).sort().reverse();
    } catch {
      names = [];
    }
    for (const name of names) {
      const path = join(dirs.sessionsDir, name);
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        // 读不到大小不影响列出来。
      }
      out.push({
        value: path,
        label: `[会话] ${name.replace(/\.md$/, "")}`,
        hint: `${Math.max(1, Math.round(size / 1024))} KB · 可删`,
        path,
        deletable: true,
      });
    }
  }

  return out;
}

function previewOf(entry: Entry | undefined): string {
  if (entry === undefined) return "";
  try {
    return readFileSync(entry.path, "utf8");
  } catch {
    return "（读不出来）";
  }
}

/** 选中一条之后能做什么。卡片只能看和拷路径，会话日志多一个删。 */
function actionsFor(entry: Entry | undefined, deps: MemoryCommandDeps): CommandOutcome {
  if (entry === undefined) return { kind: "none" };

  const options: PickerOption[] = [{ value: "path", label: "显示完整路径", hint: "自己复制" }];
  if (entry.deletable) {
    options.push({ value: "delete", label: "删掉这份会话日志", hint: "要再确认一次" });
  } else {
    options.push({
      value: "why",
      label: "为什么删不了？",
      hint: "全局与项目记忆不提供删除",
    });
  }

  return {
    kind: "picker",
    picker: {
      title: entry.label,
      subtitle: "选一个动作",
      options,
      onChoose: (action) => {
        if (action === "path") return { kind: "notice", text: entry.path };
        if (action === "why") {
          return {
            kind: "notice",
            text:
              "面板上只能删会话日志。手滑删掉攒了很久的记忆是不可逆的，所以这条路直接关掉了。\n" +
              "真要清库：命令行 `tide memory clear --project|--global|--all`。",
          };
        }
        // 🔴 第 142 项：删除要二次确认。
        return confirmDelete(entry, deps);
      },
    },
  };
}

function confirmDelete(entry: Entry, deps: MemoryCommandDeps): CommandOutcome {
  return {
    kind: "picker",
    picker: {
      title: `确定删掉「${entry.label}」？`,
      subtitle: "删掉之后这份日志就没了，整理时也不会再看到它",
      options: [
        { value: "no", label: "算了", hint: "什么都不做" },
        { value: "yes", label: "确定删除" },
      ],
      onChoose: (answer) => {
        if (answer !== "yes") return { kind: "notice", text: "没删。" };
        try {
          unlinkSync(entry.path);
          log.info("memory.session_log_deleted", { path: entry.path });
          return { kind: "notice", text: `删掉了：${entry.path}` };
        } catch (err) {
          // Fail loud：删不掉就说清楚，不许假装删了。
          return {
            kind: "error",
            text: `没能删掉 ${entry.path}：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },
  };
}

/** 第 172 项：`/flush` 手动把这段对话刷成会话日志。 */
export function makeFlushCommand(deps: MemoryCommandDeps): SlashCommand {
  return {
    name: "flush",
    summary: "把这段对话浓缩成一份会话日志（整理记忆的原料）",
    async run() {
      if (!deps.isEnabled()) {
        return { kind: "error", text: "记忆现在是关着的（`/memory on` 打开）。" };
      }
      const result = await deps.flush();
      return result.written
        ? { kind: "notice", text: "刷好了，这段对话已经存成会话日志。" }
        : { kind: "notice", text: `没刷：${result.reason ?? "没有新内容"}` };
    },
  };
}

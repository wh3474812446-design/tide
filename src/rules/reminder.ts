/**
 * 会话中途发现新目录的规则 —— 第 76d 项后半
 *
 * 第 76d 项原文：「会话中途访问到范围外的目录时**动态检测**那里的规则文件」。
 *
 * ## 为什么搭在工具结果尾巴上（第 132 项那个底座）
 *
 * "访问到一个新目录"这件事只在工具跑完的那一刻能观察到——模型读了
 * `packages/web/src/App.tsx`，我们才知道它跑到 `packages/web` 里去了。
 * 顺手搭第 132 项的车，不用另开一条注入通道，和第 174 项外部改动检测是同一个位置。
 *
 * ## 🔴 和第 16 项铁律②的关系（重要，别改坏）
 *
 * 铁律②是「项目规则一旦注入**永不替换**」。这里做的是**新增**——
 * 新目录的规则以前没注入过，现在补上，**不动已经注入的任何一个字节**。
 * 所以它不违反铁律②，也不会烧掉前缀缓存（新内容拼在工具结果后面，是追加）。
 *
 * 已经加载过的目录**绝不重复注入**（`loaded` 那个集合就是干这个的）。
 * 重复注入既浪费窗口，又会让模型以为规则变了。
 */

import { existsSync, statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import type { ToolCallMessage } from "../core/message.ts";
import type { ResultReminder } from "../core/tool-registry.ts";
import { log } from "../log/logger.ts";
import { discoverRules, levelsBetween, renderRules, type RuleFile } from "./discover.ts";

/** 从工具参数里把"它碰了哪个目录"抠出来。抠不到就返回空。 */
function dirsTouchedBy(call: ToolCallMessage, workspaceRoot: string): string[] {
  let args: unknown;
  try {
    args = JSON.parse(call.argumentsJson);
  } catch {
    return [];
  }
  if (typeof args !== "object" || args === null) return [];

  const out: string[] = [];
  for (const value of Object.values(args as Record<string, unknown>)) {
    if (typeof value !== "string" || value.trim() === "") continue;
    // 只认真实存在的路径。不这么卡的话，工具参数里随便一句话都会被当成路径去查，
    // 每次工具调用都要做一堆无谓的文件系统访问。
    const abs = resolve(workspaceRoot, value);
    if (!existsSync(abs)) continue;
    try {
      out.push(statSync(abs).isDirectory() ? abs : dirname(abs));
    } catch {
      continue;
    }
  }
  return out;
}

export interface ProjectRulesReminderDeps {
  workspaceRoot: string;
  /**
   * 启动时已经加载进系统提示词的那些目录。
   * 🔴 调用方必须把初始集合放进来，否则启动就加载过的规则会被再念一遍。
   */
  loaded: Set<string>;
}

export interface ProjectRulesReminder {
  reminder: ResultReminder;
  /**
   * 到目前为止**动态加载过**的规则正文（不含启动时那批）。
   *
   * 🔴 压缩时要靠它逐字回填（第 12 项）：这些规则拼在工具结果尾巴上，
   * 压缩一来就被卷走，而上面那个 `loaded` 去重集合会让它们**再也回不来**。
   */
  loadedText(): string | undefined;
}

export function buildProjectRulesReminder(deps: ProjectRulesReminderDeps): ProjectRulesReminder {
  /** 动态加载过的规则，按加载顺序攒着。顺序即优先级，别重排。 */
  const accumulated: string[] = [];

  const reminder: ResultReminder = {
    name: "新目录的项目规则",
    produce(call: ToolCallMessage) {
      const dirs = dirsTouchedBy(call, deps.workspaceRoot);
      if (dirs.length === 0) return undefined;

      const fresh: RuleFile[] = [];
      for (const dir of dirs) {
        // 从仓库根到这个目录之间的每一级都要看——模型可能一步跳进很深的地方，
        // 中间那几级的规则同样没加载过。
        for (const level of levelsBetween(deps.workspaceRoot, dir)) {
          if (deps.loaded.has(level)) continue;
          deps.loaded.add(level);
          // 用户级那一档启动时已经读过了，这里只找工作区里的。
          const found = discoverRules({
            workspaceRoot: deps.workspaceRoot,
            currentDir: level,
            includeUser: false,
          }).filter((rule) => rule.dir === level);
          fresh.push(...found);
        }
      }

      if (fresh.length === 0) return undefined;

      const rendered = renderRules(fresh, deps.workspaceRoot);
      if (rendered === undefined) return undefined;

      log.info("rules.dynamic_loaded", {
        files: fresh.map((r) => relative(deps.workspaceRoot, r.path).split(sep).join("/")),
      });

      accumulated.push(rendered);

      const problems = fresh.flatMap((r) => r.problems);
      const tail =
        problems.length === 0
          ? ""
          : `\n\n⚠️ 这几份规则有引用没能展开：\n${problems.map((p) => `- ${p}`).join("\n")}`;

      return `你刚碰到的目录下有项目规则，**优先级高于上层规则**：\n\n${rendered}${tail}`;
    },
  };

  return {
    reminder,
    loadedText: () => (accumulated.length === 0 ? undefined : accumulated.join("\n\n")),
  };
}

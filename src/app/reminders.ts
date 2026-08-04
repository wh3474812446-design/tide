/**
 * 挂在工具结果尾巴上的提醒 —— 第 132 项那个通用底座的第一批使用者
 *
 * 第 132 项建了「结果尾巴挂提醒」的底座，本文件是往上挂东西的地方。
 * 不建那层底座的话，下面每一条都得在各自的工具里写死一份。
 */

import type { ResultReminder } from "../core/tool-registry.ts";
import { log } from "../log/logger.ts";
import { summarizeChange, type FileStateTracker } from "../tools/file-state.ts";

/**
 * 第 174 项：**外部改动感知走拉模式**——每回合把读过的文件比对一遍修改时间，
 * 变了就**只把变化的那段 diff** 注入。
 *
 * 挂在工具结果尾巴上而不是每回合开头单独跑一遍：
 * 工具刚跑完正是最可能有外部改动的时刻（比如刚跑完 `git checkout`），
 * 而且顺手搭第 132 项的车，不用另开一条注入通道。
 */
export function buildExternalChangeReminder(tracker: FileStateTracker): ResultReminder {
  return {
    name: "外部改动",
    async produce() {
      let changes;
      try {
        changes = await tracker.detectExternalChanges();
      } catch (err) {
        log.warn("reminder.external_change_failed", { error: String(err) });
        return undefined;
      }
      if (changes.length === 0) return undefined;

      // 第 174 项：只注入变化的那段，不是整个文件重发。
      const parts = changes.map((c) => summarizeChange(c.path, c.oldContent, c.newContent));
      log.info("reminder.external_changes", { count: changes.length });
      return parts.join("\n\n");
    },
  };
}

/**
 * 🔴 **`EXTERNAL_CHANGE_SOURCE` 2026-08-04 第三轮删掉了**（生产 0、测试 0 引用）。
 *
 * 它写的是「第 2.2 项：这条提醒对应的来源标签」，但**这条提醒根本不走带来源标签
 * 的注入那条路**——第 132 项定的是「结果尾巴挂提醒」，`produce()` 只回一个字符串，
 * 由 `agent-loop` 拼在工具结果后面（并过 `sealTags`）。也就是说这个常量从设计上
 * 就没有落点，不是"忘了接"。
 *
 * ⚠️ `InjectionSource.ExternalFileChange` 那个枚举成员**保留**：
 * 第 2.2 项要求读旧存档时认不出的来源归 unknown、不丢消息，删掉成员等于
 * 让历史存档里带这个标签的消息掉进兼容出口。照 `ToolKind.WebSearch` 的先例
 * （有种类没有实现，注释说清为什么）。
 */

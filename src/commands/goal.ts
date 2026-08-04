/**
 * `/goal` —— 第 183 项
 *
 * 设定「这一轮要达成什么」。设了之后这个会话进入**过堂模式**：
 * 模型每次想收工，都要先过怀疑者面板（第 43 项的验收流水线）。
 *
 * 三种用法：
 *   /goal 把登录页的报错提示改成中文    设定目标
 *   /goal                              看当前目标和验收进度
 *   /goal clear                        撤掉目标，回到不过堂的常态
 *
 * ⚠️ 第 183 项拍板时明确否掉了「批准计划＝设目标」那条路——
 * 计划模式和目标各管各的。所以这里是唯一的目标入口。
 */

import { MAX_VERIFICATIONS_PER_GOAL, type GoalTracker } from "../goal/goal.ts";
import type { CommandOutcome, SlashCommand } from "./commands.ts";

export interface GoalCommandDeps {
  goals: GoalTracker;
}

export function makeGoalCommand(deps: GoalCommandDeps): SlashCommand {
  return {
    name: "goal",
    summary: "设定本次目标，开启收工前的怀疑者验收；`/goal clear` 撤掉",
    run(args): CommandOutcome {
      const text = args.trim();

      if (text === "") {
        const goal = deps.goals.current();
        if (goal === undefined) {
          return {
            kind: "notice",
            text: [
              "现在没有设目标，收工不过堂。",
              "",
              "设一个：`/goal 把登录页的报错提示改成中文`",
              "设了之后，我每次说「做完了」都要先派几个怀疑者去读真实的代码改动，",
              "多数认为没做完就会被打回去接着干。",
            ].join("\n"),
          };
        }
        const used = goal.verifications;
        const lines = [
          `当前目标：${goal.text}`,
          `已验收 ${used}/${MAX_VERIFICATIONS_PER_GOAL} 次${used >= MAX_VERIFICATIONS_PER_GOAL ? "（已到上限，之后收工不再过堂）" : ""}`,
        ];
        if (goal.gaps.length > 0) {
          lines.push("", "上一轮怀疑者找出的缺口：", ...goal.gaps.map((g, i) => `${i + 1}. ${g}`));
        }
        lines.push("", "撤掉目标：`/goal clear`");
        return { kind: "notice", text: lines.join("\n") };
      }

      if (text.toLowerCase() === "clear") {
        if (!deps.goals.isActive()) {
          return { kind: "notice", text: "本来就没设目标。" };
        }
        deps.goals.clear();
        return { kind: "notice", text: "目标撤掉了，收工不再过堂。" };
      }

      const goal = deps.goals.set(text);
      return {
        kind: "notice",
        text: [
          `目标设好了：${goal.text}`,
          "",
          `从现在起，我每次想收工都要先过怀疑者面板：几个怀疑者各自去读真实的代码改动、`,
          `独立判断这个目标达成了没有，多数否决就打回去接着干。`,
          `最多验 ${MAX_VERIFICATIONS_PER_GOAL} 次，到了上限就放行（会明确告诉你没验）。`,
        ].join("\n"),
      };
    },
  };
}

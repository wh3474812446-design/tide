/**
 * 计划审批面板 —— 第 72 项 + 第 147 项
 *
 * 第 72 项定的是**两条能力都要**：
 *   ① **能对选中的行写评论**，模型改完再来一轮，来回迭代
 *   ② 批准计划时**顺带授予实现阶段的权限**，省掉执行期反复弹窗
 *
 * 两条各解决一个不同的问题——①解决"评审粒度太粗"（只能整体批或整体否），
 * ②解决"批完还要一路弹窗"。
 *
 * ⚠️ ②在这一版**只做到"批准后恢复进入前的权限模式"**（第 146 项那半条）。
 * 更彻底的那套「计划声明它需要哪些语义权限类别、批准时一并授予」
 * 要先有"语义权限类别"这个概念，而我们的权限规则现在是按工具名 + 参数模式匹配的
 * （第 26 项），没有类别这一层。硬塞会做出一个和已定权限体系并行的第二套东西。
 * **已在报告里点出来。**
 *
 * 第 147 项：**空计划也弹面板**——比静默放行好，至少你知道它没写出东西来。
 *
 * ## 走临时全屏（第 30 项）
 *
 * 决策原文特意重定过：原先写"要另设计一套纯行内交互，不能照搬面板"，
 * 那是方案 A 之前的约束；方案 B 下审批面板**直接走临时全屏**。
 */

import type { CommandOutcome, PickerOption, PickerRequest } from "./commands.ts";
import type { PlanApproval } from "../tools/plan-tools.ts";
import { PLAN_MAX_LINES } from "../plan/plan-file.ts";

/**
 * ⚠️ **这里原来还有一个 `editedByUser: boolean`，已删**（2026-07-31 全量 review）。
 *
 * 它撑着面板抬头那句「⚠️ 这份计划被你编辑过」，而**全项目唯一的生产者
 * `plan-tools.ts` 写死传 `false`**——那句警告一次都没显示过。
 *
 * 查了第 146 项原文：「已被用户编辑」那个标注要求的是**批准之后回注给模型**
 * 的那份文字（"模型必须知道手里这份是被改过的"），**那条是活的**
 * （`plan-tools.ts` 里 `finalPlan.editedByUser` 那行）。
 * 面板上这个警告**没有任何决策背书**，是实现自己加的，也没有可用的判据——
 * 面板刚从磁盘读完就打开，那一刻按定义还没人来得及改。
 */
export interface PlanApprovalRequest {
  text: string;
}

/** 攒着的行内评论，批准／提意见时一起交给模型。 */
interface LineComment {
  line: number;
  text: string;
}

/**
 * 搭出审批面板。
 *
 * `resolve` 只会被调用一次——面板的每条出路（批准／要改／放弃）都终结这次审批。
 */
export function buildApprovalPicker(
  request: PlanApprovalRequest,
  resolve: (answer: PlanApproval) => void,
): PickerRequest {
  const comments: LineComment[] = [];
  const lines = request.text === "" ? [] : request.text.split("\n");

  /**
   * 🔴 Esc 关面板 = 用户不决定了。**必须 resolve**，否则发起方永久挂死。
   *
   * `commands.ts` 上 `onCancel` 的注释写着「「问用户」和计划审批因此变成永久挂死」——
   * 那次修复**只落到了「问用户」，这个文件四处一处都没接**。
   * 交互模式下的后果是回合再也结束不了（`setPanelOpen(true)` 卡死），
   * `tide -p` 里是无超时挂死。**而输入框上还印着「（Esc 取消）」。**
   *
   * `settled` 是那条「`onChoose` / `onCancel` 合起来只终结一次」的实现方式：
   * 面板可以在"选行→写评论→退回面板"之间来回跳，每一跳都挂着 `onCancel`，
   * 不设这个闩的话，中途 Esc 一次、后面再 Esc 一次就 resolve 两回。
   */
  let settled = false;
  /** 正常出路统一走这里，和 `cancel` 共用那个只终结一次的闩。 */
  const finish = (answer: PlanApproval): void => {
    if (settled) return;
    settled = true;
    resolve(answer);
  };
  /**
   * 用户按 Esc 退出：**如实上报，已经写好的评论不浪费。**
   *
   * 🔴 返回 `void`，不是 `CommandOutcome`——契约就是 `onCancel?(): void`
   * （`commands.ts:88`），三个消费者（`ui/app.ts:938`／`:1017`、`headless.ts:483`）
   * **全都把返回值丢掉**。第一版在这里 `return { kind:"notice", text:"面板关了…" }`，
   * 那句话精心写完之后**从来没到过用户眼前**，还顺手引入了和
   * `ask-user-panel.ts` 不一样的第二种写法。**代码说了话、话没送出去**——
   * 正是这一轮 review 一直在修的那类毛病，在修它的过程中自己又犯了一次。
   *
   * 🔴 **评论要带出去**：面板能在"选行→写评论→退回面板"之间来回跳，
   * 而每一层都挂着这个 `cancel`。在「第 N 行的评论」输入框里按 Esc，
   * 第一版会把整次审批终结掉、`comments` 连同已经写好的几条**一个字都不提**地消失。
   * 而这批改动刚刚才把「带评论批准时评论被丢掉」当成真 bug 修掉（见下面 approve 那段）——
   * 转头在 Esc 这条路上重演了同一个形状。
   * 口径照 `ask-user-panel.ts` 的 `cancel`：`{ cancelled: true, answered: [...] }`，
   * **已经给出的东西一律带走**。
   */
  const cancel = (): void => {
    finish({
      kind: "dismissed",
      ...(comments.length === 0 ? {} : { feedback: withCommentList("", comments) }),
    });
  };

  const panel = (): PickerRequest => {
    const options: PickerOption[] = [
      {
        value: "approve",
        label: comments.length > 0 ? `✅ 带 ${comments.length} 条评论批准` : "✅ 批准，开始写代码",
        hint: comments.length > 0 ? "评论会一并交给它" : undefined,
      },
      { value: "revise", label: "✏️ 提意见让它改", hint: "计划模式不退出，可以来回改" },
      {
        value: "comment",
        label: "🗒 对某一行写评论",
        hint: lines.length === 0 ? "计划是空的，没有行可评" : `${lines.length} 行`,
      },
      { value: "abandon", label: "🗑 放弃这个计划", hint: "同时退出计划模式" },
    ];

    const header = [
      // 第 73 项：超了行数上限要显眼——数据说计划越长越不可能被批。
      lines.length > PLAN_MAX_LINES
        ? `⚠️ ${lines.length} 行，超过了 ${PLAN_MAX_LINES} 行的上限（越长越难批）`
        : `${lines.length} 行`,
      comments.length > 0 ? `已写 ${comments.length} 条行内评论` : "",
    ]
      .filter((s) => s !== "")
      .join(" · ");

    return {
      title: "过一下这个计划",
      subtitle: header,
      options,
      // 右侧只读预览就是计划全文（第 30 项那个分栏）。
      preview: () => (request.text === "" ? "（计划是空的）" : withComments(lines, comments)),
      onChoose: (value) => choose(value),
      // 🔴 Esc = 不决定。不接的话发起方那个 await 永不返回。
      onCancel: cancel,
    };
  };

  const choose = (value: string): CommandOutcome => {
    if (value === "approve") {
      if (comments.length > 0) {
        /**
         * 带评论批准：评论**真的要交给模型**，不然它不知道用户在意什么。
         *
         * 🔴 曾经这里是 `resolve({ kind: "approved" })`——评论**当场被丢掉**，
         * 而界面照样回一句「已批准（带 3 条评论）」。
         * 界面说了话、内容没送到，比根本不支持这个功能更坏。
         *
         * `withCommentList` 是现成的（revise 那条分支一直在用），只是这里没调。
         */
        finish({ kind: "approved", feedback: withCommentList("", comments) });
        return {
          kind: "notice",
          text: `计划已批准，${comments.length} 条评论一并交给它了。`,
        };
      }
      finish({ kind: "approved" });
      return { kind: "notice", text: "计划已批准。" };
    }

    if (value === "abandon") {
      finish({ kind: "abandoned" });
      return { kind: "notice", text: "放弃了这个计划，也退出了计划模式。" };
    }

    if (value === "revise") {
      return {
        kind: "input",
        input: {
          label: "要它怎么改？（Esc 取消）",
          placeholder: "比如：第 3 步太粗了，说清楚改哪个文件",
          // 标签上写着「Esc 取消」，那就真得能取消——否则这句提示是假的。
          onCancel: cancel,
          onSubmit: (feedback) => {
            finish({ kind: "revise", feedback: withCommentList(feedback, comments) });
            return { kind: "notice", text: "意见已经交给它了，等它改。" };
          },
        },
      };
    }

    // 对某一行写评论
    if (lines.length === 0) {
      return { kind: "notice", text: "计划是空的，没有行可以评论。" };
    }
    return {
      kind: "picker",
      picker: {
        title: "对哪一行写评论？",
        subtitle: "选中之后就可以打字",
        onCancel: cancel,
        options: lines.map((line, i) => ({
          value: String(i),
          label: `${String(i + 1).padStart(3)} │ ${line === "" ? "（空行）" : line}`,
        })),
        onChoose: (index) => ({
          kind: "input",
          input: {
            label: `第 ${Number(index) + 1} 行的评论（Esc 取消）`,
            onCancel: cancel,
            onSubmit: (text) => {
              comments.push({ line: Number(index), text });
              // 写完回到面板，可以接着评别的行——这就是第 72 项要的"来回迭代"。
              return { kind: "picker", picker: panel() };
            },
          },
        }),
      },
    };
  };

  return panel();
}

/** 预览里把评论贴在对应行下面，用户看得见自己写过什么。 */
function withComments(lines: readonly string[], comments: readonly LineComment[]): string {
  const byLine = new Map<number, string[]>();
  for (const c of comments) {
    const list = byLine.get(c.line) ?? [];
    list.push(c.text);
    byLine.set(c.line, list);
  }
  const out: string[] = [];
  lines.forEach((line, i) => {
    out.push(`${String(i + 1).padStart(3)} │ ${line}`);
    for (const text of byLine.get(i) ?? []) out.push(`    ↳ 💬 ${text}`);
  });
  return out.join("\n");
}

/** 把行内评论拼进给模型的反馈里，带上行号和原文，它才知道说的是哪儿。 */
function withCommentList(feedback: string, comments: readonly LineComment[]): string {
  if (comments.length === 0) return feedback;
  const lines = [feedback, "", "另外这几行有具体意见："];
  for (const c of comments) lines.push(`- 第 ${c.line + 1} 行：${c.text}`);
  return lines.join("\n");
}

/**
 * 「问用户」的选择面板 —— 第 18 项那个工具的界面这一半
 *
 * ## 为什么走选择器，而不是给界线加第 12 个口子
 *
 * 第 1.1 项把核心↔界面那道界线定成了**11 个口子**，其中"一问一答"只有两个：
 * 权限审批、计划审批。「问用户」也是一问一答，照字面看像是要加第 12 个。
 *
 * **没加。** 理由是本代码库已经有既成惯例：计划审批（第 72 项）
 * 也没走 port 上那个 `requestPlanApproval`，走的是 `openPicker` +
 * 一个 `requestApproval` 回调（见 `app/start.ts` 里装 `requestApproval` 的那处）。
 * 「核心要从用户手里拿一个结构化答案」这件事在这个项目里的做法就是**选择器**。
 * 照着办 = 惯例大于新颖，且第 1.1 项的形状一个字不用改。
 *
 * ## 这个面板认的几条约束
 *
 * - 一次最多 4 个问题，逐个问
 * - 每个问题 2–4 个选项
 * - 选项自带一句"选它会怎样"的说明
 * - 支持 `multiSelect` 多选
 * - **"其他"永远有，用户可以自己打字**
 * - 问题文字不重复、同一问题里选项标签不重复
 */

import type { CommandOutcome, PickerOption, PickerRequest } from "./commands.ts";

export interface AskOption {
  label: string;
  /** 选它意味着什么／会怎样。这一句是必填的。 */
  description: string;
  /** 选项的长预览（代码片段、界面草图这类），有的话画在右边分栏里。 */
  preview?: string;
}

export interface AskQuestion {
  question: string;
  /** 很短的标签，画在标题上（限 12 字符）。 */
  header: string;
  options: AskOption[];
  multiSelect?: boolean;
}

/** 一个问题的作答结果。 */
export interface AskAnswer {
  question: string;
  /** 用户选中的选项 label；选了"其他"就是他自己打的那句话。 */
  answers: string[];
  /** 走"其他"自己打字的标记——回给模型时要说明这不是预设选项。 */
  custom: boolean;
}

/** 用户按 Esc 中途退出。**如实上报，不许拿默认值顶替。** */
export interface AskCancelled {
  cancelled: true;
  /** 已经答完的那几个问题不浪费，一并带回去。 */
  answered: AskAnswer[];
}

export type AskResult = { cancelled: false; answers: AskAnswer[] } | AskCancelled;

/**
 * 选择器里每一项的 `value` 怎么编。
 *
 * 真实选项一律带 `opt:` 前缀，「其他」是固定串 `other`——**结构上就撞不上**，
 * 不用担心模型给的 label 正好等于哨兵值（比如真有个选项就叫「other」）。
 *
 * ⚠️ 第一版图省事，拿"一个正常 label 不可能出现的字符"当哨兵，
 * 结果往源码里写进了一个 NUL 字节，`grep` 直接把这个文件当二进制文件跳过。
 * 前缀编码没这个毛病，也不用赌。
 */
const OPTION_PREFIX = "opt:";
const OTHER = "other";

/** label → 选择器的 value。 */
function toValue(label: string): string {
  return OPTION_PREFIX + label;
}

/** 选择器的 value → label。不带选项前缀的（即「其他」）返回 undefined。 */
function toLabel(value: string): string | undefined {
  return value.startsWith(OPTION_PREFIX) ? value.slice(OPTION_PREFIX.length) : undefined;
}

/**
 * 搭出「问用户」的面板链：第 1 个问题答完接第 2 个，全答完 `resolve`。
 *
 * `resolve` 只会被调用一次——每条出路（答完、Esc 取消）都终结这次提问。
 */
export function buildAskUserPicker(
  questions: readonly AskQuestion[],
  resolve: (result: AskResult) => void,
): PickerRequest {
  const answered: AskAnswer[] = [];

  /**
   * 🔴 `resolve` 只许生效一次。
   *
   * 出路有三条（答完、面板 Esc、自己打字那一步 Esc），每条都要终结这次提问；
   * 但用户可能在很短时间里触发不止一条（比如输入框 Esc 回到面板再 Esc）。
   * 多调一次 `resolve` 在 Promise 上是空操作，可 `answered` 会被算两遍——
   * 收在这里，语义上就只终结一次。
   */
  let settled = false;
  const finish = (result: AskResult): void => {
    if (settled) return;
    settled = true;
    resolve(result);
  };

  /** 用户按 Esc 退出：**如实上报**，已答完的那几个不浪费。 */
  const cancel = (): void => {
    finish({ cancelled: true, answered: [...answered] });
  };

  /** 第 index 个问题的面板。 */
  const panel = (index: number): PickerRequest => {
    // 调用方已经校验过 questions 非空，这里兜一层是为了越界时不静默返回坏面板。
    const q = questions[index];
    if (q === undefined) {
      finish({ cancelled: false, answers: answered });
      return { title: "（没有问题了）", options: [], onChoose: () => ({ kind: "none" }) };
    }

    const options: PickerOption[] = q.options.map((o) => ({
      value: toValue(o.label),
      label: o.label,
      hint: o.description,
    }));
    // **"其他"永远在**，且永远是最后一项。
    options.push({ value: OTHER, label: "其他（自己写）", hint: "上面都不合适就选这个" });

    // 多个问题时把进度写进副标题，用户知道还剩几个。
    const progress = questions.length > 1 ? `（${index + 1}/${questions.length}）` : "";

    // 预览按选择器的 value 查（界面传进来的就是 value），所以键也要编码过。
    const previews = new Map(q.options.map((o) => [toValue(o.label), o.preview]));
    const hasPreview = q.options.some((o) => o.preview !== undefined && o.preview !== "");

    const picker: PickerRequest = {
      title: `${q.header}${progress}`,
      subtitle: q.question,
      options,
      ...(hasPreview
        ? { preview: (value: string) => previews.get(value) ?? "" }
        : {}),
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      onChoose: (value) => chooseOne(index, value),
      // 🔴 Esc 关面板 = 用户不回答了。**必须 resolve**，否则发起方永久挂死。
      onCancel: cancel,
      // 多选时走这条。"其他"混在多选里也要能自己打字。
      ...(q.multiSelect === true
        ? { onChooseMany: (values: string[]) => chooseMany(index, values) }
        : {}),
    };
    return picker;
  };

  /** 答完一个问题：收下答案，接着问下一个，或者全部答完。 */
  const advance = (index: number, answer: AskAnswer): CommandOutcome => {
    answered.push(answer);
    if (index + 1 < questions.length) {
      return { kind: "picker", picker: panel(index + 1) };
    }
    finish({ cancelled: false, answers: answered });
    return { kind: "notice", text: `已把你的${answered.length > 1 ? "几个" : ""}回答交给它。` };
  };

  const askCustom = (index: number, question: AskQuestion, alreadyPicked: string[]): CommandOutcome => ({
    kind: "input",
    input: {
      label: `${question.question}（自己写，Esc 取消）`,
      placeholder: "打一句话就行",
      // 标签上写着「Esc 取消」，那就真得能取消——否则这句提示是假的。
      onCancel: cancel,
      onSubmit: (text) => {
        const typed = text.trim();
        if (typed === "") {
          // 什么都没打就回到面板，不要把空串当成一个答案交上去。
          return { kind: "picker", picker: panel(index) };
        }
        return advance(index, {
          question: question.question,
          answers: [...alreadyPicked, typed],
          custom: true,
        });
      },
    },
  });

  const chooseOne = (index: number, value: string): CommandOutcome => {
    const q = questions[index];
    if (q === undefined) return { kind: "none" };
    const label = toLabel(value);
    // 不带选项前缀 = 选了「其他」。
    if (label === undefined) return askCustom(index, q, []);
    return advance(index, { question: q.question, answers: [label], custom: false });
  };

  const chooseMany = (index: number, values: string[]): CommandOutcome => {
    const q = questions[index];
    if (q === undefined) return { kind: "none" };
    const picked = values.map(toLabel).filter((l): l is string => l !== undefined);
    // 多选里勾了「其他」：先让他把那句话打完，再和勾中的合并。
    if (values.includes(OTHER)) return askCustom(index, q, picked);
    return advance(index, { question: q.question, answers: picked, custom: false });
  };

  return panel(0);
}

/**
 * 校验模型传来的问题（顶上那几条约束）。
 *
 * 返回错误说明，没问题返回 undefined。**Fail loud**：宁可让模型改参数重来，
 * 也不要把一个只有 1 个选项的"选择题"摆到用户面前。
 */
export function validateAskQuestions(questions: readonly AskQuestion[]): string | undefined {
  if (questions.length === 0) return "至少要问一个问题。";
  if (questions.length > 4) return `一次最多问 4 个问题，你给了 ${questions.length} 个。`;

  const seen = new Set<string>();
  for (const q of questions) {
    if (q.question.trim() === "") return "问题不能是空的。";
    if (q.header.trim() === "") return `问题「${q.question}」少了 header（一个很短的标签）。`;
    if (seen.has(q.question)) return `问题重复了：「${q.question}」。每个问题得不一样。`;
    seen.add(q.question);

    if (q.options.length < 2) {
      return `问题「${q.question}」只有 ${q.options.length} 个选项。至少要 2 个——只有一个选项的不叫选择题。`;
    }
    if (q.options.length > 4) {
      return `问题「${q.question}」有 ${q.options.length} 个选项，最多 4 个。`;
    }

    const labels = new Set<string>();
    for (const o of q.options) {
      if (o.label.trim() === "") return `问题「${q.question}」有个选项的 label 是空的。`;
      if (o.description.trim() === "") {
        return `选项「${o.label}」少了 description——要说清选它会怎样，否则用户没法比较。`;
      }
      if (labels.has(o.label)) {
        return `问题「${q.question}」里选项标签重复了：「${o.label}」。`;
      }
      labels.add(o.label);
    }
  }
  return undefined;
}

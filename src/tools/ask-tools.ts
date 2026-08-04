/**
 * 「问用户」工具 —— 第 18 项那份清单里的一个
 *
 * 模型干活干到一半发现有件事只有用户知道（要哪个方案、偏好什么、这个歧义怎么算），
 * 用这个工具摆几个选项让用户点，而不是自己猜一个继续往下做。
 *
 * ## 界面那一半在 `commands/ask-user-panel.ts`
 *
 * 这里只管：校验参数 → 请界面弹面板 → 把答案组织成一段话回给模型。
 * 为什么走选择器而不是给第 1.1 项那道界线加口子，见那个文件的文件头。
 *
 * ## 🔴 计划模式下的用法
 *
 * 这条边界要写得很硬：计划模式里用这个工具
 * **澄清需求、在几个做法之间挑一个**，但**不许**用它问"我的计划行不行""要不要继续"——
 * 那种要走「退计划模式」。理由是**用户在界面上根本还看不到计划**
 * （计划要等 `exit_plan_mode` 弹审批面板才显示），
 * 问"计划看起来怎么样"等于让他对着看不见的东西表态。
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { ErrorKind, TideError } from "../errors.ts";
import type { AskAnswer, AskQuestion, AskResult } from "../commands/ask-user-panel.ts";
import { validateAskQuestions } from "../commands/ask-user-panel.ts";
import type { ToolDefinition } from "./define.ts";

export interface AskUserToolDeps {
  /**
   * 弹面板问用户。装配层接到 `openPicker` 上（和计划审批同一条路）。
   * 没接就说明界面还没起来——工具会明确报错，不假装问过了。
   */
  ask(questions: readonly AskQuestion[]): Promise<AskResult>;
}

/** 从模型给的原始参数里把问题抠出来。形状不对就 Fail loud，让它改参数重来。 */
function parseQuestions(args: Record<string, unknown>): AskQuestion[] {
  const raw = args["questions"];
  if (!Array.isArray(raw)) {
    throw new TideError(ErrorKind.InvalidArgument, "「问用户」的 questions 要是一个数组", {
      guidance: "形状：questions: [{ question, header, options: [{ label, description }] }]",
    });
  }

  return raw.map((item, i) => {
    if (typeof item !== "object" || item === null) {
      throw new TideError(ErrorKind.InvalidArgument, `第 ${i + 1} 个问题不是对象`);
    }
    const q = item as Record<string, unknown>;
    const optionsRaw = q["options"];
    if (!Array.isArray(optionsRaw)) {
      throw new TideError(ErrorKind.InvalidArgument, `第 ${i + 1} 个问题的 options 要是一个数组`);
    }
    return {
      question: typeof q["question"] === "string" ? q["question"] : "",
      header: typeof q["header"] === "string" ? q["header"] : "",
      multiSelect: q["multiSelect"] === true,
      options: optionsRaw.map((o) => {
        const opt = (typeof o === "object" && o !== null ? o : {}) as Record<string, unknown>;
        const preview = opt["preview"];
        return {
          label: typeof opt["label"] === "string" ? opt["label"] : "",
          description: typeof opt["description"] === "string" ? opt["description"] : "",
          ...(typeof preview === "string" && preview !== "" ? { preview } : {}),
        };
      }),
    };
  });
}

/** 把答案拼成给模型看的一段话。 */
function formatAnswers(answers: readonly AskAnswer[]): string {
  return answers
    .map((a) => {
      const joined = a.answers.join("、");
      // 标出"自己写的"很要紧：模型得知道这不是它给的选项之一，
      // 不能拿它去匹配自己预设的分支。
      return a.custom
        ? `· ${a.question}\n  → ${joined}（用户自己写的，不是你给的选项）`
        : `· ${a.question}\n  → ${joined}`;
    })
    .join("\n");
}

export function makeAskUserTool(deps: AskUserToolDeps): ToolDefinition {
  return {
    kind: ToolKind.AskUser,
    name: "ask_user",
    displayName: "问用户",
    description: [
      "摆几个选项问用户，用来问清需求、消除歧义、在几种做法之间让他挑一个。",
      "",
      "一次最多 4 个问题，逐个弹给他；每个问题 2–4 个选项，每个选项要写一句",
      "`description` 说清「选它会怎样」——没这句话用户没法比较。",
      "",
      "什么时候该用：",
      "- 有件事**只有他知道**（业务口径、他的偏好、要哪个取舍）。",
      "- 他的话有两种理解，而两种理解会导出**很不一样的活**。",
      "",
      "什么时候别用（很重要）：",
      "- **读代码能得到答案的别问**——自己去读。问这种问题是在让他替你干活。",
      "- 几个相关的问题**打包一次问完**，别一个一个来回。",
      "- 有个明显的常规默认值时，直接照默认做、在回话里说一句你按什么做的就行。",
      "",
      "其它：",
      "- 用户永远可以选「其他」自己打字，所以你不用自己加一个「其他」选项。",
      "- 选项之间不互斥时，把 `multiSelect` 设成 true，他就能勾选多项。",
      "- 你推荐哪个就把它放第一个，并在 label 末尾写「（推荐）」。",
      // 🔴 第 52 项：引用**别的**工具必须套守卫。`exit_plan` 是条件注册的
      // （`createRegistry` 里 `if (env.plan)`），而 `ask_user` 看的是另一个开关
      // （`if (env.askUser)`）——只装 ask_user 不装计划工具时，
      // 这一行会让 `renderDescriptions()` 当场抛「引用了不存在的变量」。
      "${%- if tools.has.exit_plan %}",
      "- 计划模式下：可以用它澄清需求、在做法之间选，但**不要**问「我的计划行不行」",
      "  「要不要继续」——那要走 ${{ tools.by_kind.exit_plan }}。**他现在还看不到你的计划**，",
      "  计划要等你交卷才显示，问他等于让他对着看不见的东西表态。",
      "${%- endif %}",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description: "要问的问题，1–4 个",
          items: {
            type: "object",
            properties: {
              question: {
                type: "string",
                description: "完整的问题，说清楚、以问号结尾",
              },
              header: {
                type: "string",
                description: "很短的标签，画在标题上，如「鉴权方式」「用哪个库」",
              },
              multiSelect: {
                type: "boolean",
                description: "选项之间不互斥、可以多选时设 true",
              },
              options: {
                type: "array",
                description: "2–4 个选项，互相排斥（除非开了 multiSelect）",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "选项名，1–5 个词" },
                    description: {
                      type: "string",
                      description: "选它意味着什么、会怎样。用来给用户比较用",
                    },
                    preview: {
                      type: "string",
                      description:
                        "可选。要用户对着具体东西比较时给（代码片段、界面草图、配置样例），会画在右边分栏里",
                    },
                  },
                  required: ["label", "description"],
                },
              },
            },
            required: ["question", "header", "options"],
          },
        },
      },
      required: ["questions"],
    },
    // 只读：它不动任何文件。
    // 🔴 **不可并发**：两个面板同时抢终端，用户看到的会是互相盖住的两张脸。
    capabilities: { readOnly: true, concurrencySafe: false },

    async execute(args, _ctx: ToolContext) {
      const questions = parseQuestions(args);

      // Fail loud：让模型改参数重来，不要把一个畸形的选择题摆到用户面前。
      const problem = validateAskQuestions(questions);
      if (problem !== undefined) {
        throw new TideError(ErrorKind.InvalidArgument, `「问用户」的参数不对：${problem}`, {
          guidance: "按上面说的改一下参数再调一次。",
        });
      }

      const result = await deps.ask(questions);

      // 🔴 用户按 Esc 退出：如实回报。不许编一个答案，也不许当成"他没意见"——
      // 那两种都会让模型基于假的前提往下做。
      if (result.cancelled) {
        if (result.answered.length === 0) {
          return [
            "用户**没有回答**，把面板关掉了。",
            "别再问同一批问题。要么按最合理的默认做法继续（并在回话里说清你按什么做的），",
            "要么直接说你卡在哪、需要他给什么。",
          ].join("\n");
        }
        return [
          `用户答了前 ${result.answered.length} 个就把面板关掉了，剩下的没答：`,
          "",
          formatAnswers(result.answered),
          "",
          "没答的那些别再问一遍。按最合理的默认做法继续，并说清你按什么做的。",
        ].join("\n");
      }

      return ["用户的回答：", "", formatAnswers(result.answers)].join("\n");
    },
  };
}

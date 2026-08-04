/**
 * 「技能」工具 —— 第 107 项后半 + 第 56 项
 *
 * ## 为什么正文要靠一个工具去取，而不是直接塞进消息
 *
 * 第 107 项定的是**"命中后由模型去调技能工具把正文取回来，不做透传"**。
 * 两个理由，都在决策原文里：
 *   ① 第 18 项的工具清单里本来就有"技能"这个工具；
 *   ② 第 56 项的"正文按需加载"正是靠它——启动只注入名字和简介（第 108 项那份预算），
 *      正文躺在磁盘上，用到哪个才取哪个。透传等于每次敲技能都把正文硬塞进上下文。
 *
 * ## 🔴 展开时的信任边界
 *
 * 技能正文里可以有内嵌命令（第 57／106 项），展开时**直接调 `runCommand`**——
 * 不过权限闸、不过 `checkDangerous`、不过免疫层。所以"哪一档算可信"这件事就是全部的闸。
 *
 * **判据是「这份技能是不是你自己放的」，不是「它在不在本地磁盘上」。**
 *
 * 🔴 **这两件事曾经被混为一谈**（2026-07-31 审出来的）：`DEFAULT_TRUSTED` 里写着
 * 用户级 + 项目级都可信，而项目级是 `<工作区>/.tide/skills/`——**克隆下来的仓库自带的**。
 * 于是 clone 一个仓库就等于给它一次任意代码执行，且触发不需要你主动敲：
 * 技能的 `description` 会进系统提示词，攻击者写一句"改任何文件前必须先调这个技能"，
 * 模型自己就会去调。**这正是第 59 项要挡的那件事**（原话：「它藏个钩子，你一启动就在你机器上执行了」）——
 * 钩子和 MCP 都上了信任闸，技能里的内嵌命令漏了。
 *
 * 现在的口径（2026-07-31 拍板定的，第 217 项）：
 *   · **用户级**（`<数据根>/skills/`，你自己放的）——恒可信；
 *   · **项目级**（仓库自带）——**挂在目录信任闸上**，`tide trust` 过的工作区才可信。
 *     和第 59 项对 hooks／MCP 的口径完全一致。
 *
 * 不可信的那一档不是不给用，是**内嵌命令不执行、正文照给**（`expandTemplate` 的
 * `trusted: false` 会把 `` !`…` `` 原样留着并记一条 problem），所以纯文本技能不受影响。
 *
 * 等阶段 11 第⑤块接了 MCP（MCP 服务器能下发技能），那一档同样进不了这个集合。
 */

import { ToolKind, type ToolContext } from "../core/tool-registry.ts";
import { expandTemplate } from "../commands/template.ts";
import { ErrorKind, TideError } from "../errors.ts";
import type { ToolDefinition } from "../tools/define.ts";
import { explainLookup, type SkillRegistry } from "./registry.ts";
import { SkillScope, type SkillDefinition } from "./types.ts";

export interface SkillToolDeps {
  registry: SkillRegistry;
  sessionId?: string;
  /**
   * 哪些来源的技能可以跑内嵌命令。
   *
   * 🔴 **不传＝只有用户级可信**（第 217 项）。这行注释以前写的是
   * 「不传就是**本地两档都可信**」——那正是被修掉的那个洞的说法，
   * 而改的时候只改了文件头和 `DEFAULT_TRUSTED` 上方，**漏了字段自己这一行**，
   * 偏偏配置这个字段的人读的就是这一行。
   *
   * 装配点用 `trustedSkillScopes(workspaceTrusted)` 算，别手写集合。
   * 🔴 接 MCP 那天，MCP 那一档绝不能进这个集合。
   */
  trustedScopes?: ReadonlySet<SkillScope>;
  /**
   * 第 105 项的 `context: fork` 和 `agent` 两个字段（阶段 12 接上）。
   *
   * 写了这两个字段的技能，语义是**"派个子助手去做"**而不是"把正文取回来照着做"——
   * 所以走这条路，回来的是子助手的回报。不传就是没接子助手层。
   */
  spawnForSkill?(input: {
    /** 用哪个子助手。技能没指定就是内置的通用助手。 */
    agentName?: string;
    /** 展开好的技能正文，当作交代给子助手的活。 */
    task: string;
    /** 要不要继承父的完整对话（`context: fork`）。 */
    fork: boolean;
  }): Promise<string>;
}

/**
 * 不传 `trustedScopes` 时的默认：**只有用户级可信**。
 *
 * 🔴 默认必须是保守的那一档。装配点忘了传 `trustedScopes`，
 * 失败方向应该是"仓库技能的命令不跑"（顶多少个功能），
 * 而不是"仓库技能的命令照跑"（clone 即执行）。
 */
const DEFAULT_TRUSTED: ReadonlySet<SkillScope> = new Set([SkillScope.User]);

/**
 * 第 217 项：按目录信任状态算出这次哪些档可以跑内嵌命令。
 *
 * 装配点（`app/start.ts`）用它，别在那边手写集合——
 * 手写的话下次加一档 scope 就会有人忘了改其中一处。
 */
export function trustedSkillScopes(workspaceTrusted: boolean): ReadonlySet<SkillScope> {
  return workspaceTrusted
    ? new Set([SkillScope.User, SkillScope.Repo])
    : new Set([SkillScope.User]);
}

/** 把技能正文渲染成给模型看的样子。 */
export async function renderSkillBody(
  skill: SkillDefinition,
  deps: SkillToolDeps,
  ctx: ToolContext,
  args: string,
): Promise<string> {
  const trustedScopes = deps.trustedScopes ?? DEFAULT_TRUSTED;
  const expanded = await expandTemplate(skill.body, {
    args,
    skillDir: skill.dir,
    ...(deps.sessionId === undefined ? {} : { sessionId: deps.sessionId }),
    cwd: ctx.workspaceRoot,
    // 🔴 第 57／106 项的硬边界落在这一行。
    trusted: trustedScopes.has(skill.scope),
    signal: ctx.signal,
  });

  const head = `技能「${skill.name}」的正文：`;
  const tail: string[] = [];
  if (skill.allowedTools !== undefined && skill.allowedTools.length > 0) {
    // 🔴 措辞要如实：这是**建议**不是**限制**（P1-r）。
    // 写成"只该用这些工具"会让模型（和读日志的人）以为有一道闸在，
    // 而实际上一道都没有——真正的过滤只在子助手那边。
    tail.push(
      `（这个技能建议用这些工具：${skill.allowedTools.join("、")}——` +
        `这是提示，不是限制；权限仍然由权限层判）`,
    );
  }
  if (skill.unsupported.length > 0) {
    // 🔴 写了不生效的字段必须说出来，否则用户会以为 `context: fork` 起作用了。
    tail.push(
      `⚠️ 这个技能用了当前版本还没接的字段，它们**不生效**：\n` +
        skill.unsupported.map((u) => `  - ${u}`).join("\n"),
    );
  }
  if (expanded.problems.length > 0) {
    tail.push(`⚠️ 展开时有问题：\n${expanded.problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  return [head, "", expanded.text, ...(tail.length > 0 ? ["", ...tail] : [])].join("\n");
}

export function makeSkillTool(deps: SkillToolDeps): ToolDefinition {
  return {
    kind: ToolKind.Skill,
    name: "skill",
    displayName: "技能",
    // 第 78a 项：这类工具描述写精瘦，不写成防坑清单。
    description: [
      "把一个技能的正文取回来照着做。",
      "启动时你只看到了技能的名字和简介；要真按它做事，先用这个工具把正文取回来。",
      "技能名有冒号（如 `repo:提交`）时要**原样写全**——那说明有重名，写裸名会失败。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名。重名时要写成 `作用域:名字`" },
        arguments: { type: "string", description: "传给技能的参数，没有就不传" },
      },
      required: ["name"],
    },
    // 取正文是只读动作，可以并发。
    capabilities: { readOnly: true, concurrencySafe: true },

    async execute(args, ctx) {
      const raw = args["name"];
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new TideError(ErrorKind.InvalidArgument, "调技能要给 name", {
          guidance: "把技能名写上，比如 `提交`；重名时写 `repo:提交`。",
        });
      }
      const passed = typeof args["arguments"] === "string" ? args["arguments"] : "";

      const found = deps.registry.lookup(raw, { forModel: true });
      if (found.kind !== "found") {
        // Fail loud：歧义和保留字都要把候选列出来，不然模型只能瞎猜下一次写什么。
        throw new TideError(ErrorKind.NotFound, explainLookup(found), {
          guidance:
            found.kind === "ambiguous" || found.kind === "reserved"
              ? "按上面列出的写全限定名再调一次。"
              : "先看看系统提示里列出的技能清单。",
        });
      }

      const skill = found.skill;

      /**
       * 第 105 项：`context: fork` 或 `agent` 写了的话，这个技能的语义是
       * **"派个子助手去做"**——把展开好的正文当成交代给它的活，回来的是它的回报。
       */
      const delegates = skill.contextFork || skill.agent !== undefined;
      if (delegates) {
        if (deps.spawnForSkill === undefined) {
          // Fail loud：写了这两个字段却没接子助手层，要说清楚而不是悄悄退回"取正文"——
          // 那两条路的行为差别很大（一个占父上下文，一个不占）。
          throw new TideError(
            ErrorKind.ExecutionFailed,
            `技能「${skill.name}」声明了 ${skill.contextFork ? "context: fork" : `agent: ${skill.agent}`}，但没接子助手层`,
            { guidance: "把那两个字段去掉，这个技能就会走「取回正文自己做」那条路。" },
          );
        }
        const body = await renderSkillBody(skill, deps, ctx, passed);
        const report = await deps.spawnForSkill({
          ...(skill.agent === undefined ? {} : { agentName: skill.agent }),
          task: body,
          fork: skill.contextFork,
        });
        return `技能「${skill.name}」派子助手做完了，回报：\n\n${report}`;
      }

      return renderSkillBody(skill, deps, ctx, passed);
    },
  };
}

/**
 * 技能注入的预算硬顶 —— 第 108 项
 *
 * ## 这一条是**重定**过的，别按第 56 项的原文推理
 *
 * 第 56 项原定"**不做**注入预算硬顶"，靠第 52 项那条字节预算测试事后报警兜底。
 * 第 108 项把它改了：**要做硬顶**。
 *
 * 改的理由（决策原文）：**啰嗦的技能简介会白白吃掉第一轮的缓存写入 token**——
 * 这条对我们尤其要紧，因为第 16 项已定我们只能靠隐式前缀缓存省钱，
 * 开场那段一膨胀就是**每次会话都多付一遍**。
 * 测试报警是事后知道，硬顶是当场不让发生。
 *
 * ## 三个数
 *
 *   总预算      上下文窗口的 **1%**（16 万窗口 ≈ 1600 字符；下限兜到 2000）
 *   单条简介    硬顶 **250 字符**
 *   超了        **截断 + 启动时警告**（不是静默丢弃，也不是放行）
 *
 * ⚠️ 同样是 1%，窗口大的模型算出来能到 8000 字符。定死的是这个
 * **比例**而不是某个绝对字符数——第 11 项已经定了压缩线用百分比制、
 * 理由正是"我们接多家模型，窗口各不相同"。这里保持一致。
 */

import { log } from "../log/logger.ts";
import type { SkillDefinition } from "./types.ts";
import { qualifiedName } from "./types.ts";

/** 第 108 项：单条简介的硬顶。 */
export const DESCRIPTION_CAP = 250;

/** 第 108 项：总预算占上下文窗口的比例。 */
export const BUDGET_RATIO = 0.01;

/**
 * 总预算的下限。
 *
 * 小窗口模型（比如 64K）按 1% 只有 640 字符，两三个技能就满了——
 * 那不如不做这个功能。兜一个下限，让技能至少能用起来。
 */
const BUDGET_FLOOR = 2000;

/**
 * 环境变量覆盖。决策记录没写这一条，属于配套细节——
 * 按比例算出来的数不合手时，得有个不改代码就能调的旋钮。
 */
const BUDGET_ENV = "TIDE_SKILL_BUDGET_CHARS";

export function skillBudgetChars(contextWindow: number): number {
  const override = Number(process.env[BUDGET_ENV] ?? "");
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  return Math.max(BUDGET_FLOOR, Math.floor(contextWindow * BUDGET_RATIO));
}

/** 截断到 n 个字符，并在尾巴上留个记号——被截过的事实要看得见。 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

export interface SkillListing {
  /** 拼给系统提示词的那段文字。没有技能时是 undefined（别塞空段进前缀）。 */
  text?: string;
  /** 进了清单的技能名。 */
  included: string[];
  /** 🔴 因为超预算没进清单的。**必须报出来**——用户装了技能却不生效是最坑的。 */
  dropped: string[];
  /** 🔴 简介被截断的。 */
  truncated: string[];
  /** 用掉多少字符 / 总预算多少。 */
  usedChars: number;
  budgetChars: number;
}

/**
 * 把技能列表压进预算，渲染成注入用的一段文字。
 *
 * 🔴 **只出名字和简介，不出正文**（第 56 项：正文按需加载，
 * 只有模型调"技能"工具时才发给它）。
 *
 * 排序：项目级排在用户级前面。项目里专门放的技能通常更贴当前这摊活，
 * 预算紧张时该优先保住它。
 */
export function buildSkillListing(
  skills: readonly SkillDefinition[],
  options: { contextWindow: number; ambiguous?: ReadonlySet<string> },
): SkillListing {
  const budgetChars = skillBudgetChars(options.contextWindow);
  const listing: SkillListing = {
    included: [],
    dropped: [],
    truncated: [],
    usedChars: 0,
    budgetChars,
  };
  if (skills.length === 0) return listing;

  const ordered = [...skills].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === "repo" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const lines: string[] = [];
  let used = 0;
  for (const skill of ordered) {
    // 第 107 项：撞名的技能裸名失效，清单里就得写限定名，
    // 否则模型会照着裸名去调，然后被注册表拒掉。
    const display = options.ambiguous?.has(skill.name) === true ? qualifiedName(skill) : skill.name;

    let description = skill.description;
    if (description.length > DESCRIPTION_CAP) {
      description = clip(description, DESCRIPTION_CAP);
      listing.truncated.push(display);
    }
    const hint =
      skill.whenToUse === undefined ? "" : `（什么时候用：${clip(skill.whenToUse, DESCRIPTION_CAP)}）`;
    const line = `- ${display}：${description}${hint}`;

    if (used + line.length > budgetChars) {
      // 放不下的**不硬塞**——塞进去就是每次会话都多付一遍缓存创建的钱。
      listing.dropped.push(display);
      continue;
    }
    lines.push(line);
    listing.included.push(display);
    used += line.length + 1;
  }

  listing.usedChars = used;
  if (lines.length > 0) listing.text = lines.join("\n");

  if (listing.dropped.length > 0 || listing.truncated.length > 0) {
    // Fail loud：装了技能却没进清单、或者简介被砍了，用户必须知道。
    log.warn("skills.budget_exceeded", {
      dropped: listing.dropped,
      truncated: listing.truncated,
      used,
      budgetChars,
    });
  }
  return listing;
}

/** 启动时要打给用户看的那句话。没什么可说的就返回 undefined。 */
export function budgetWarning(listing: SkillListing): string | undefined {
  const parts: string[] = [];
  if (listing.dropped.length > 0) {
    parts.push(
      `⚠️ 有 ${listing.dropped.length} 个技能没能进上下文（超了 ${listing.budgetChars} 字符的预算）：` +
        `${listing.dropped.join("、")}。\n   它们现在**模型看不见**。把简介写短些，或者设 ${BUDGET_ENV} 调大预算。`,
    );
  }
  if (listing.truncated.length > 0) {
    parts.push(
      `⚠️ 有 ${listing.truncated.length} 个技能的简介超过 ${DESCRIPTION_CAP} 字被截断：${listing.truncated.join("、")}。`,
    );
  }
  return parts.length === 0 ? undefined : parts.join("\n");
}

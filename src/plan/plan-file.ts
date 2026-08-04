/**
 * 计划文件 —— 第 70 项 + 第 144 项 + 第 73 项 + 第 145 项
 *
 * ## 存哪（第 70 项）
 *
 * **会话目录里，一个会话一份。**
 * 另一条路是做全局计划库、跨会话复用，但代价是恢复会话、分叉会话这些场景
 * 都要单独补齐一套逻辑（三级恢复、fork 时换 slug 防互相覆盖，一样都少不了）。
 *
 * ## 🔴 第 144 项：只认 markdown 后缀
 *
 * 防的是"把计划文件当幌子去改别的文件"——
 * 退出计划模式的工具**从磁盘读计划**（第 80 项那条防分叉的设计），
 * 不限后缀就等于给了一个任意路径读取口。
 *
 * ## 🔴 第 73 项：硬行数上限
 *
 * 依据是产线实测数据：
 * **计划长度中位数 4906 字符，拒绝率随长度单调上升——
 * 2 千字符内被拒 20%，2 万字符以上被拒 50%。**
 * 数据本身就是结论：计划写得越长越不可能被批。
 * 上限取最激进的那档 40 行，并在提示里写明**要删就删描述性文字、别删文件路径**。
 */

// 第 225 项撤掉 `PLAN_EXTENSIONS`／`isPlanWritable`／`writePlan` 之后，
// 这几样就没人用了（2026-08-01 全量 review 查出的收尾漏项——
// tsconfig 没开 `noUnusedLocals`、仓库也没有 eslint，**没有任何工具会报**）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * ⚠️ **这里原来有 `PLAN_EXTENSIONS` / `isPlanWritable` / `writePlan` 三个符号，已删**
 * （2026-08-01）。
 *
 * 它们是第 144 项「计划文件只认 markdown 后缀」的实现，**互相引用、对外零消费者**。
 * 第 144 项防的是「把计划文件当幌子去改别的文件」——**而那个威胁在结构上已经不存在**：
 * 「退计划模式」这个工具**无入参**，计划路径由 `planFilePath(sessionDir)` 算死，
 * 模型根本没有地方指定一个路径。真正生效的闸是 `permission/engine.ts` 里
 * 计划模式那一段的**精确路径全等**（`samePath(p, this.planFile)`），
 * 比后缀白名单严得多。
 *
 * 按第 199 项的先例（查实"那个洞不存在"→ 撤掉实现、补测试锁住真正兜底的性质）：
 * 见 `plan.test.ts` 里「计划模式下只有那一个精确路径能写」。
 */

/**
 * 第 73 项那道硬上限。
 * 40 行取自实测里最激进的那档上限。
 * 改它之前先想清楚：这个数字背后是"越长越不可能被批"的产线数据，不是拍脑袋。
 */
export const PLAN_MAX_LINES = 40;

export function planFilePath(sessionDir: string): string {
  return join(sessionDir, "plan.md");
}

export interface PlanContent {
  text: string;
  lines: string[];
  /** 超了第 73 项那道上限。 */
  tooLong: boolean;
  /** 用户在审批面板里改过（第 146 项：回注时要标出来）。 */
  editedByUser: boolean;
}

/**
 * 读计划。
 *
 * 🔴 **文件不在也返回一份空的，不抛。**
 * 第 147 项：**空计划也弹面板**——比静默放行好，至少你知道它没写出东西来。
 */
export function readPlan(planPath: string, editedByUser = false): PlanContent {
  let text = "";
  if (existsSync(planPath)) {
    try {
      text = readFileSync(planPath, "utf8");
    } catch {
      text = "";
    }
  }
  const lines = text === "" ? [] : text.split("\n");
  return { text, lines, tooLong: lines.length > PLAN_MAX_LINES, editedByUser };
}

/**
 * 第 145 项那五条内容约定，写进提示词。
 *
 * 第四条尤其要紧——**「先找现成的能不能用」是防止重复造轮子最有效的一步**，
 * 也正是本项目编码规则里「先读后写、已有同功能的就直接用」那条。
 */
export const PLAN_CONTENT_RULES = [
  "计划要写清这五样，缺一不可：",
  "1. **为什么要改** —— 现在是什么问题，不是「要做什么」的复述",
  "2. **只写你推荐的那一个方案** —— 不要罗列备选让用户挑",
  "3. **关键文件路径** —— 要动哪些文件，写全路径",
  "4. **现有的哪些函数／模块可以直接用**（带路径） —— 动手前先找现成的，别重复造",
  "5. **怎么验证** —— 必须有端到端验证那一节，说清做完之后怎么确认它真的成了",
  "",
  `🔴 **计划不要超过 ${PLAN_MAX_LINES} 行。** 越长越不可能被批准（实测：2 千字符内被拒 20%，`,
  "2 万字符以上被拒 50%）。**要删就删描述性文字，别删文件路径。**",
].join("\n");


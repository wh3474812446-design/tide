/**
 * 所有提示词模板的唯一登记处 —— 第 52 项那套测试的支点
 *
 * 模板文件散在各处的话，第 52 项①那道守卫扫描就只能扫到"记得加进测试的那几份"，
 * 而漏掉的恰恰是最可能出问题的新模板。集中登记之后，测试直接遍历这张表，
 * **新加一份模板自动进扫描范围**，不需要谁记得去改测试。
 *
 * 路径都用 `import.meta.url` 解析：锚定安装目录，不看当前工作目录（第 79 项）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 🔴 **第 78c 项：会变的列表一律不许写进这里的任何一份模板。**
 *
 * 具体指子助手清单、技能清单、MCP 工具清单这类**装什么就变什么**的东西。
 * 它们要走注入通道（`InjectionSource.SkillDiscovery` 等已经备好了），不进工具描述。
 *
 * 理由是钱：第 16 项已定我们只能靠隐式前缀缓存省钱，而工具描述是前缀的一部分。
 * 动态清单写进描述，**每装一个技能就把整个前缀缓存烧一遍**。
 * 有实测数据：子助手列表这类动态清单的变动，能占到全站 10.2% 的缓存重建，
 * 所以列表必须从描述里挪走——**这条对我们尤其要紧**，因为我们连显式缓存断点都没有。
 *
 * 这条约束真正生效是在阶段 11（技能／MCP）和阶段 12（子助手）。
 * 写在这里是因为那时候要加的模板会登记到这张表上，规矩得先在门口立着。
 * ─────────────────────────────────────────────────────────────────────
 */

import { readFileSync } from "node:fs";
import type { ToolKind } from "../core/tool-registry.ts";
import {
  BRIEF_TEMPLATE,
  EXIT_TEMPLATE,
  FULL_TEMPLATE,
  REENTRY_TEMPLATE,
  VERIFY_TEMPLATE,
} from "../plan/reminders.ts";

export interface PromptTemplate {
  /** 登记名，测试失败时报出来好定位。 */
  name: string;
  /** 模板原文。 */
  source: string;
  /**
   * 这份模板是哪个工具的描述。主提示词没有归属，留空。
   *
   * 守卫扫描要用它开一个豁口：**一份工具描述只有在那个工具注册了的时候才会被渲染**，
   * 所以它引用自己的名字和自己的参数不需要再套一层 `${% if tools.has.自己 %}`。
   * 引用**别的**工具就必须套守卫——那个工具可能还没做。
   */
  owner?: ToolKind;
}

const read = (file: string): string => readFileSync(new URL(`./templates/${file}`, import.meta.url), "utf8");

export const MAIN_TEMPLATE = read("main.md");
export const SHELL_TEMPLATE = read("shell.md");
export const MEMORY_TEMPLATE = read("memory.md");

export const ALL_TEMPLATES: readonly PromptTemplate[] = [
  { name: "主系统提示词", source: MAIN_TEMPLATE },
  { name: "跑命令工具描述", source: SHELL_TEMPLATE, owner: "shell" },
  { name: "记忆指南", source: MEMORY_TEMPLATE },
  // 🔴 计划模式那五份提醒**也是模板**，此前一份都没登记——
  // 于是 `FULL_TEMPLATE` / `BRIEF_TEMPLATE` 里那两处无守卫的
  // `${{ tools.by_kind.exit_plan }}` 一直在扫描范围之外。
  // 它们不是工具描述（没有 owner），所以引用任何工具都得套守卫。
  { name: "计划模式提醒·完整版", source: FULL_TEMPLATE },
  { name: "计划模式提醒·精简版", source: BRIEF_TEMPLATE },
  { name: "计划模式提醒·重进", source: REENTRY_TEMPLATE },
  { name: "计划模式提醒·退出", source: EXIT_TEMPLATE },
  { name: "对照计划提醒", source: VERIFY_TEMPLATE },
];

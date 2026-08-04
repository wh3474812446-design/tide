/**
 * `/init` —— 第 85 项清单里那条，形态是**分叉型**（第 158 项）
 *
 * 生成项目规则文件（`TIDE.md`，第 76a 项那套）。
 *
 * ## 为什么它非得等阶段 12
 *
 * 第 158 项把它定成**分叉型**——「甩给子助手独立跑完、结果回填对话，
 * **不占主对话上下文**」。这不是随便挑的形态：生成一份规则文件要把整个项目翻一遍
 * （读 package.json、扫目录结构、看几个关键文件），那些中间过程**全是噪音**，
 * 留在主对话里只会白占窗口。
 *
 * 阶段 11 做斜杠命令时没有子助手层，做成模板型能马上用但**换了形态**，
 * 属于偏离已定决策，所以当时选了不做（记在第②块的完工记录里）。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";
import { workspaceLayout } from "../paths.ts";

export interface InitCommandDeps {
  workspaceRoot: string;
  /** 派子助手去写。回来的是它的回报。 */
  spawn(task: string): Promise<string>;
}

const INIT_TASK = [
  "给这个项目生成一份规则文件 `TIDE.md`，放在仓库根目录。",
  "",
  "规则文件是给以后的 AI 助手看的项目说明书——它每次开工都会读到这份文件。",
  "",
  "先把项目摸清楚：",
  "- 这是什么项目、用什么技术栈（看 package.json / pyproject.toml / go.mod 之类）",
  "- 怎么跑起来、怎么跑测试、怎么检查类型（看 scripts 段和 README）",
  "- 目录结构是怎么组织的，代码放哪、测试放哪",
  "- 有没有明显的既有约定（命名风格、错误处理方式、注释语言）",
  "",
  "然后写 `TIDE.md`。要求：",
  "- 只写这个项目特有的东西。通用的编程常识不要写——那是噪音，每次会话都要付一遍钱。",
  "- 命令要写具体的（`npm run test:unit` 而不是「跑测试」）。",
  "- 简短。宁可少写几条，也别堆一大篇没人看的。",
  "- 用中文写。",
  "",
  "写完回报：写了哪些内容、依据是什么。",
].join("\n");

export function makeInitCommand(deps: InitCommandDeps): SlashCommand {
  return {
    name: "init",
    summary: "扫一遍项目，生成规则文件 TIDE.md",
    // 第 158 项：分叉型——甩给子助手跑，结果回填，不占主对话上下文。
    kind: CommandKind.Fork,
    async run(): Promise<CommandOutcome> {
      const target = join(deps.workspaceRoot, workspaceLayout.rules);
      const exists = existsSync(target);

      const task = exists
        ? `${INIT_TASK}\n\n⚠️ ${workspaceLayout.rules} 已经存在了。先读它，在原有内容基础上补充和更新，不要整个覆盖掉用户已经写好的东西。`
        : INIT_TASK;

      try {
        const report = await deps.spawn(task);
        return {
          kind: "notice",
          text: [
            exists ? `更新了 ${workspaceLayout.rules}：` : `生成了 ${workspaceLayout.rules}：`,
            "",
            report,
            "",
            `⚠️ 规则文件下次启动才生效（第 16.1 项：中途改了当前会话不重读，免得烧掉前缀缓存）。`,
          ].join("\n"),
        };
      } catch (err) {
        return {
          kind: "error",
          text: `生成规则文件失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}

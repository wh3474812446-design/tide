/**
 * 终端界面 —— 第 0.2 项（方案 B）+ 第 98 / 30 / 31 / 80 / 39.1 / 39.2 项
 *
 * ══ 方案 B 的形状 ══
 *   **已完成的会话内容一次性写进终端原生滚动区** —— 上翻、复制、搜索全部交给终端自己，
 *   我们一行都不用写。落地手段是 Ink 的 `<Static>`：进去的内容渲染一次就永久留在
 *   滚动区、不再重绘，**这正是第 31 项那个「写进终端滚动区即冻结」的边界**。
 *
 *   **底部保留一块自绘的活动区** —— 正在流的文字、状态条、上下文用量、输入框。
 *   这部分每帧可重绘。
 *
 *   **弹窗和审批面板临时进全屏**（第 30 项）—— 用完退回。
 *
 * ⚠️ 一个实现约束：Node 原生跑 .ts 只做**类型剥离**，不转 JSX，也不认 `.tsx` 扩展名。
 * 为了守住第 121 项「不打包、改完立刻生效」，这里**不用 JSX**，直接 `React.createElement`
 * （下面简写成 `h`）。加构建步骤能换来 JSX，但那正是第 121 项要避免的。
 */

import React from "react";
import { JELLY, jellyColor } from "./banner.ts";
import { Box, Static, Text, useApp, useInput, usePaste, useStdout } from "ink";
import type { CoreEvent, PermissionRequest, Todo, UsageReport } from "../core/port.ts";
import type { CommandOutcome, InputRequest, PickerRequest } from "../commands/commands.ts";
import { TurnState } from "../core/port.ts";
import { COST_TICKS_PER_YUAN, UsageLedger } from "../core/usage-ledger.ts";
import { CONTEXT_WARN_THRESHOLD, DEFAULT_COMPACTION_THRESHOLD } from "../model/tokens.ts";
import { buildTheme, levelPrefix, type Theme } from "./theme.ts";
import { Markdown } from "./markdown-view.ts";
import { pastePlaceholder, stripTrailingChip, type PasteStore } from "../input/paste.ts";
import { stripTrailingImageChip } from "../input/paste-image.ts";

const h = React.createElement;

/**
 * 第 81 项的两个手段。写成具名常量而不是把裸控制字符埋进源码——
 * 裸的 BEL/ESC 在编辑器里看不见，一次误编辑就会静默失效。
 */
const BEL = String.fromCharCode(7); // BEL，终端响铃
const ESC = String.fromCharCode(27);
const setTerminalTitle = (title: string): string => `${ESC}]0;${title}${BEL}`;

// ── 会话内容块：进了 Static 就冻结（第 31 项）────────────────────────

export interface HistoryBlock {
  id: number;
  /**
   * 🔴 `banner` 是第 216 项那块启动横幅。**单独一档**而不是复用 `notice`：
   * notice 会加一个 ⚠ 前缀（`levelPrefix`），横幅顶着个警告号完全不对。
   */
  kind: "user" | "assistant" | "tool" | "notice" | "error" | "banner";
  text: string;
}

/**
 * `Static` 是泛型组件，而 `createElement` 推不出它的类型参数（不用 JSX 的代价之一）。
 * 这里给它一个绑定到 HistoryBlock 的具名别名，使用点就恢复类型安全了。
 */
const HistoryStatic = Static as unknown as React.ComponentType<{
  items: readonly HistoryBlock[];
  children: (item: HistoryBlock, index: number) => React.ReactNode;
}>;

// ── 第 80 项：底部活动区常驻的那一条 ────────────────────────────────

/**
 * 上下文用量条。第 80 项原文：走 `8.5K / 1.0M` 这个形态，
 * 🔴 **总宽度严格不变防布局抖动**——数字变化时整条的字符数必须一样，
 * 否则每次刷新旁边的东西都会跳。
 */
/** 用量条的定宽宽度。改它就要同时改单测里的断言。 */
const TOKEN_FIELD_WIDTH = 6;

/**
 * 把 token 数格式化成**恒定 6 字符**：`     0` / `  8.5K` / `128.0K` / `  1.0M`
 *
 * 🔴 定宽是第 80 项「总宽度严格不变防布局抖动」的实现点。
 *
 * ⚠️ 进位边界有坑，单测逮到过：`999999` 按 K 算是 `1000.0K`，**7 个字符**，
 * 一下子就把状态条挤宽一格。所以进位阈值要用 `999_950`（四舍五入后正好到 1000.0）
 * 而不是 `1_000_000`。最后还兜一道：万一还超宽就砍掉小数位。
 */
export function formatTokens(n: number): string {
  // 999_950 起，按 K 算会四舍五入成 1000.0K（超宽），所以这里就该进到 M。
  const useM = n >= 999_950;
  const useK = !useM && n >= 1_000;

  let text: string;
  if (useM) text = `${(n / 1_000_000).toFixed(1)}M`;
  else if (useK) text = `${(n / 1_000).toFixed(1)}K`;
  else text = String(n);

  // 兜底：极端大数（比如 999_950_000）小数位仍会超宽，砍掉小数。
  if (text.length > TOKEN_FIELD_WIDTH) {
    if (useM) text = `${Math.round(n / 1_000_000)}M`;
    else if (useK) text = `${Math.round(n / 1_000)}K`;
    else text = text.slice(0, TOKEN_FIELD_WIDTH);
  }

  return text.padStart(TOKEN_FIELD_WIDTH);
}

function formatCost(usage: UsageReport | undefined): string {
  if (!usage) return "";
  // 🔴 第 115 项：归不上账就显式标脏，不许默默显示成 0。
  if (usage.incomplete || usage.costCny === undefined) return "费用未计入";
  return `¥${usage.costCny.toFixed(4)}`;
}

/**
 * 第 80 项：**每个回合结束打一行用量与花费**。
 *
 * 形态照界面原型第 10 屏那一行逐字来：
 * `本回合 4 次调用 · 18.2K↑ 3.1K↓ · 缓存 82% · ¥0.14`
 *
 * 决策原文说明了为什么非打不可：**接多家模型时各家实际计费差异很大**，
 * 不打就永远不知道钱花在哪儿了。
 *
 * 🔴 第 115 项：**归不上账就写「费用未计入」，不许显示成 ¥0.0000**——
 * 报一个"我算不准"比报一个偏低的确切数字诚实。
 *
 * @returns 没调过模型的回合返回 `undefined`（纯斜杠命令、还没开口就取消的那种），
 *          调用方据此不打这一行——打一条"0 次调用"是噪音。
 */
export function formatTurnUsage(ledger: UsageLedger): string | undefined {
  if (ledger.modelCalls === 0) return undefined;

  // ↑ 是**送进去的全部**输入（含缓存命中那部分），缓存率再单说它占多少。
  const totalInput = ledger.inputTokens + ledger.cacheReadTokens;
  const parts = [
    `本回合 ${ledger.modelCalls} 次调用`,
    // 定宽是状态条的需要，这一行在滚动区里不需要，去掉补的空格。
    `${formatTokens(totalInput).trim()}↑ ${formatTokens(ledger.outputTokens).trim()}↓`,
  ];
  // 输入为 0 时缓存率没有意义（分母是 0），整段省掉而不是显示「缓存 0%」。
  if (totalInput > 0) {
    parts.push(`缓存 ${Math.round((ledger.cacheReadTokens / totalInput) * 100)}%`);
  }
  parts.push(
    ledger.incomplete
      ? "费用未计入"
      : // 小数位跟状态条那处对齐（4 位）：回合花费常常是几厘钱，2 位会全显示成 ¥0.00。
        `¥${(ledger.costTicks / COST_TICKS_PER_YUAN).toFixed(4)}`,
  );
  return parts.join(" · ");
}

/**
 * 第 80 项「快满时提前警告」那句话。线在 `CONTEXT_WARN_THRESHOLD`（压缩线往前 10 个点）。
 *
 * 警告要**有可执行的下一步**才有价值——只说"快满了"用户也做不了什么。
 * 所以这句话必须说清三件事：现在多少、什么时候会自动压缩、现在能干什么。
 */
export function contextWarningText(usedTokens: number, contextWindow: number): string {
  const percent = Math.round((usedTokens / contextWindow) * 100);
  const compactAt = Math.round(DEFAULT_COMPACTION_THRESHOLD * 100);
  return (
    `上下文用到 ${percent}% 了——到 ${compactAt}% 会自动压缩，` +
    `压缩会把前面的对话换成摘要，细节留不住。` +
    `想保住现在这些上下文，就趁早 /compact（可以带指令说保留什么）或者开个新会话。`
  );
}

interface StatusBarProps {
  theme: Theme;
  state: TurnState;
  /** 第 215 项：发给服务端的那个模型 id。 */
  model: string;
  /** 第 215 项：权限模式的中文名。**看不见权限模式是真会出事的。** */
  permissionMode: string;
  /** 第 215 项：项目名（工作区目录名，不是全路径——全路径会把整行挤爆）。 */
  project: string;
  detail: string | undefined;
  activeTool: string | undefined;
  usedTokens: number;
  contextWindow: number;
  usage: UsageReport | undefined;
  spinnerFrame: number;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function StatusBar(props: StatusBarProps): React.ReactElement {
  const { theme, state, detail, activeTool, usedTokens, contextWindow, usage } = props;
  const { model, permissionMode, project } = props;

  const busy =
    state === TurnState.Streaming ||
    state === TurnState.RunningTools ||
    state === TurnState.Thinking ||
    state === TurnState.Compacting ||
    state === TurnState.Retrying ||
    // 第 43 项：过怀疑者面板要好几秒，不转圈用户会以为卡死了。
    state === TurnState.Verifying;

  const spinner = busy ? SPINNER[props.spinnerFrame % SPINNER.length] ?? "⠋" : " ";

  const stateText =
    state === TurnState.Streaming
      ? "在说"
      : state === TurnState.RunningTools
        ? activeTool
          ? `在跑 ${activeTool}`
          : "在跑工具"
        : state === TurnState.Compacting
          ? "在压缩上下文"
          : state === TurnState.Verifying
            ? "在过验收"
            : state === TurnState.Retrying
            ? "在重试"
            : state === TurnState.HitTurnLimit
              ? "到回合上限了"
              : state === TurnState.Cancelled
                ? "已取消"
                : state === TurnState.Failed
                  ? "出错了"
                  : "就绪";

  const ratio = contextWindow > 0 ? usedTokens / contextWindow : 0;
  // 🔴 两档颜色跟压缩线／预警线用**同一对常量**：状态条变黄和滚动区弹警告
  // 必须是同一时刻，两处各写各的迟早对不上，而对不上在界面上看不出来。
  const usageColor =
    ratio >= DEFAULT_COMPACTION_THRESHOLD
      ? theme.danger
      : ratio >= CONTEXT_WARN_THRESHOLD
        ? theme.warn
        : theme.muted;

  /**
   * 🔴 **第 215 项那条防抖动不变式**：
   * **进度条定宽、百分比补到定宽**，否则用量每变一次整行都在跳。
   */
  const filled = Math.max(0, Math.min(METER_WIDTH, Math.round(ratio * METER_WIDTH)));
  const meter = "━".repeat(filled) + "━".repeat(METER_WIDTH - filled);
  const percent = `${Math.min(999, Math.round(ratio * 100))}`.padStart(3, " ");

  return h(
    Box,
    { flexDirection: "column" },
    /**
     * ── 第一行：[模型 ● 权限模式] │ 项目 ──
     *
     * 🔴 **这一行原来也是 `justifyContent: "space-between"`**，左边挂着状态和
     * 一段最长 60 字的 `detail`（2026-07-31 审出来的）。上下文条那一行的注释早就写明
     * 「两段加起来在 100 列的终端上就溢出了，Ink 会把内容压没」——**第一行没照着拆**。
     *
     * 实测出的样子（80 列 + 真实的重试 detail）：
     *   `⠹在重试 · 第 1 次重试（等 2 秒）：请求超时deepseek-v4-pro ● 每次确认] │ tide本体`
     * 左方括号 `[` 被挤掉、`轮` 这种末字被替换成空格**静默消失**，
     * 再长一点两栏还会折成交错的两行。
     *
     * 现在拆开：**定长的那部分（模型／模式／项目）自己一行**，
     * 长度不可控的状态和 detail 另起一行——和上下文条那一行同一个道理。
     * 现有测试固定 100 列 + 短模型名 + 无 detail，正好避开了出事那一档。
     */
    h(
      Box,
      { key: "row1" },
      h(Text, { color: theme.muted }, "["),
      h(Text, { color: theme.accent }, model),
      h(Text, { color: theme.muted }, " ● "),
      h(Text, { color: theme.accent }, permissionMode),
      h(Text, { color: theme.muted }, `] │ ${project}`),
    ),
    // ── 第二行：转圈 + 状态 + detail（长度不可控，独占一行）──
    h(
      Box,
      { key: "row-state" },
      h(Text, { color: theme.accent }, `${spinner} `),
      h(Text, { color: theme.muted }, stateText),
      detail ? h(Text, { color: theme.muted }, ` · ${detail.slice(0, 60)}`) : null,
    ),
    /**
     * ── 第三行：上下文条 + 用量 ──
     *
     * ⚠️ 编号在 2026-07-31 变过：状态条从两行拆成四行之后，这里从"第二行"变成**第三行**。
     * 下面 `key` 仍叫 `row2` 是为了不动测试选择器，**别照 key 推断它是第几行**。
     *
     * ⚠️ **快捷键提示不能跟这一行挤**：两段加起来在 100 列的终端上就溢出了，
     * Ink 会把内容压没（测试当场逮到：`8.5K / 128.0K` 整段消失）。
     * 各占一行，每行单独都放得下。
     */
    h(
      Box,
      { key: "row2" },
      h(Text, { color: theme.muted }, "上下文 "),
      // 已用那截着色、剩余那截灰——两截加起来永远是 METER_WIDTH。
      h(Text, { color: usageColor }, meter.slice(0, filled)),
      h(Text, { color: theme.frame }, meter.slice(filled)),
      h(Text, { color: usageColor }, ` ${percent}%`),
      h(
        Text,
        { color: theme.muted },
        `  ${formatTokens(usedTokens)} / ${formatTokens(contextWindow)}`,
      ),
      usage ? h(Text, { color: theme.muted }, `  ${formatCost(usage)}`) : null,
    ),
    // ── 第四行：快捷键 ──（编号同上，2026-07-31 拆行之后往后挪了一位）
    h(Text, { key: "row3", color: theme.frame }, SHORTCUT_HINT),
  );
}

/** 上下文进度条的**固定**宽度。见上面那条防抖动不变式——这个数不许按内容变。 */
const METER_WIDTH = 15;

/**
 * 第 215 项：快捷键提示。
 * 🔴 只列**真做了**的：`⇧↵`／macOS 的 `⌥↵` 换行要终端把修饰键序列发过来，
 * 但 Tide 已接住这两种输入，算做了。
 */
const SHORTCUT_HINT =
  process.platform === "darwin"
    ? "↵ 发送 · ⇧/⌥↵ 换行 · / 命令 · @ 文件 · EscEsc 回滚 · ^C 退出"
    : "↵ 发送 · ⇧↵ 换行 · / 命令 · @ 文件 · EscEsc 回滚 · ^C 退出";

// ── 第 30 项：权限弹窗（短交互画在活动区）───────────────────────────

interface PermissionPromptProps {
  theme: Theme;
  request: PermissionRequest;
  selected: number;
}

function PermissionPrompt(props: PermissionPromptProps): React.ReactElement {
  const { theme, request, selected } = props;
  // 类型化字段，不再从无类型的 `detail` 里断言取回——见 `PermissionRequest.forbidAlways`。
  const { forbidAlways, reason } = request;

  const options = forbidAlways
    ? ["这次允许", "拒绝"]
    : ["这次允许", "一直允许", "拒绝"];

  return h(
    Box,
    { flexDirection: "column", borderStyle: "round", borderColor: request.immune ? theme.danger : theme.frame, paddingX: 1 },
    h(
      Text,
      { key: "title", color: request.immune ? theme.danger : theme.accent, bold: true },
      request.immune ? "⚠ 关键路径，必须你亲自确认" : "要不要放行这个操作？",
    ),
    h(Text, { key: "summary" }, request.summary),
    reason ? h(Text, { key: "reason", color: theme.muted }, `原因：${reason}`) : null,
    forbidAlways
      ? h(
          Text,
          { key: "note", color: theme.warn },
          "（这一类不提供「一直允许」——每次都要问）",
        )
      : null,
    h(
      Box,
      { key: "options", marginTop: 1 },
      ...options.map((label, i) =>
        h(
          Text,
          { key: label, color: i === selected ? theme.accent : theme.muted, bold: i === selected },
          `${i === selected ? "❯ " : "  "}${label}   `,
        ),
      ),
    ),
    h(Text, { key: "hint", color: theme.muted }, "←→ 选，回车确认，Esc 拒绝"),
  );
}

// ── 输入框 ──────────────────────────────────────────────────────────

interface InputBoxProps {
  theme: Theme;
  value: string;
  /** 第 231 项：打成圆点（只影响显示）。 */
  mask?: boolean;
  placeholder: string;
}

function InputBox(props: InputBoxProps): React.ReactElement {
  const { theme, value, placeholder, mask } = props;
  /**
   * 🔴 第 231 项：`mask` 时打成圆点。
   *
   * **按字符数出圆点、不出定长**：定长的话你看不出自己少粘了几位，
   * 而密钥粘漏一截是很常见的事（选中范围差一点）。
   * 只动显示，`onSubmit` 拿到的是原文。
   */
  const shown = mask === true ? "•".repeat(value.length) : value;
  return h(
    Box,
    null,
    h(Text, { color: theme.accent }, "› "),
    shown === ""
      ? h(Text, { color: theme.muted, dimColor: true }, placeholder)
      : h(Text, null, shown),
  );
}

// ── 全屏选择器（第 30 项）───────────────────────────────────────────

/**
 * 第 30 项：**长列表临时进全屏，用完退回。**
 *
 * "全屏"这里的实现是**接管整个活动区**：选择器打开时不画状态条、不画输入框、
 * 不画正在流的文字，只画它自己，高度撑到终端可见行数。
 *
 * ⚠️ 没有走 alt-screen（`\x1b[?1049h` 那套）是个有意识的选择：
 * alt-screen 要跟 Ink 的重绘和 `<Static>` 抢同一个输出流，在 Windows Terminal 上
 * 出问题很难查，而且**用不着**——选择器画在活动区里，关掉时那几行本来就会被擦掉，
 * 不会污染滚动区，和 alt-screen 的实际效果一样。
 *
 * 列表长过屏幕时开一个可滚动的窗口，选中项永远在窗口里。
 */
interface PickerViewProps {
  theme: Theme;
  picker: PickerRequest;
  selected: number;
  rows: number;
  /** 多选时已勾中的 value 集合。单选时是空集。 */
  checked: ReadonlySet<string>;
  /** 行内临时提示。见 App 里 `pickerHint` 的注释——不能走滚动区。 */
  hint: string | null;
}

function PickerView(props: PickerViewProps): React.ReactElement {
  const { theme, picker, selected, rows, checked, hint } = props;

  // 留给标题、副标题、提示行和边框的行数。
  const chrome = 6;
  const visible = Math.max(3, Math.min(picker.options.length, rows - chrome));
  // 让选中项始终落在窗口里：窗口跟着选中项走，但不越界。
  const half = Math.floor(visible / 2);
  const start = Math.max(0, Math.min(selected - half, picker.options.length - visible));
  const window = picker.options.slice(start, start + visible);

  // 第 142 项：给了 preview 就画成左列表 + 右只读预览的分栏。
  const previewText = picker.preview?.(picker.options[selected]?.value ?? "");

  const list = h(
    Box,
    { flexDirection: "column", ...(previewText === undefined ? {} : { width: "40%" }) },
    h(Box, { flexDirection: "column" }, ...window.map((option, i) => {
      const index = start + i;
      const active = index === selected;
      // 多选时每项前面画一个勾选框，不然用户按了空格看不出发生了什么。
      const box = picker.multiSelect === true ? (checked.has(option.value) ? "[x] " : "[ ] ") : "";
      return h(
        Box,
        { key: option.value },
        h(
          Text,
          { color: active ? theme.accent : undefined, bold: active },
          `${active ? "❯ " : "  "}${box}${option.label}`,
        ),
        option.hint ? h(Text, { color: theme.muted, dimColor: true }, `  ${option.hint}`) : null,
      );
    })),
    picker.options.length > visible
      ? h(
          Text,
          { color: theme.muted, dimColor: true },
          `  （${selected + 1}/${picker.options.length}）`,
        )
      : null,
  );

  return h(
    Box,
    { flexDirection: "column", borderStyle: "round", borderColor: theme.accent, paddingX: 1 },
    h(Text, { bold: true, color: theme.accent }, picker.title),
    picker.subtitle ? h(Text, { color: theme.muted }, picker.subtitle) : null,
    h(
      Box,
      { marginTop: 1, flexDirection: "row" },
      list,
      previewText === undefined
        ? null
        : h(
            Box,
            { flexDirection: "column", paddingLeft: 2, flexGrow: 1 },
            // 预览是**只读**的（第 142 项）。截到窗口高度，别把列表挤没了。
            ...previewText
              .split("\n")
              .slice(0, visible)
              .map((line, i) => h(Text, { key: i, color: theme.muted }, line || " ")),
          ),
    ),
    // 行内提示画在提示行上方，用醒目色——选择器盖着活动区时这是唯一能被看见的地方。
    hint === null ? null : h(Box, { marginTop: 1 }, h(Text, { color: theme.warn }, hint)),
    h(
      Box,
      { marginTop: hint === null ? 1 : 0 },
      h(
        Text,
        { color: theme.muted },
        picker.multiSelect === true
          ? `↑↓ 移动，空格勾选，回车提交（已选 ${checked.size} 项），Esc 取消`
          : "↑↓ 选，回车确认，Esc 取消",
      ),
    ),
  );
}

// ── 主应用 ──────────────────────────────────────────────────────────

export interface AppHandle {
  /** 核心那 7 种出向事件都从这里进来（第 1.1 项）。 */
  pushEvent(event: CoreEvent): void;
  /** 一问一答之一：权限审批。 */
  askPermission(request: PermissionRequest): Promise<"allow_once" | "allow_always" | "deny">;
  /** 把一整块内容推进终端滚动区（冻结）。 */
  pushHistory(kind: HistoryBlock["kind"], text: string): void;
  /**
   * 🔴 第 215 项：权限模式变了要推过来。
   *
   * 进／退计划模式、`/mode` 切换都会改它，而状态栏上那一格**必须跟着变**——
   * 显示成"接受编辑"而实际在计划模式，比不显示更坏（坑 20）。
   */
  setPermissionMode(label: string): void;
  /**
   * 🔴 第 230 项：模型换了要推过来。
   *
   * 和上面 `setPermissionMode` **同一个形状、同一个理由**：`/model` 能在会话中途
   * 换模型，状态栏那一格必须跟着变——**显示着 pro 而实际在用 flash，
   * 比不显示更坏**（坑 20：界面给假的肯定答复）。
   *
   * ⚠️ 不做成"传个 getter 进来自己读"：React 只在重渲染时读 props，
   * 而换模型这件事本身不必然触发重渲染，**那样就成了"有时候对"**。
   */
  setModel(name: string): void;
  /**
   * 🔴 第 230 项：模型换了，**窗口大小也要跟着推**。
   *
   * 状态栏第二行那条 `上下文 ━━━ %` 的分母就是它，`/context` 也按它报百分比。
   * 不推的话：从 1M 的模型换到 128K，状态栏还按 1M 算——
   * **显示 12% 而实际已经 95%**，你会在毫无预警的情况下撞穿窗口。
   */
  setContextWindow(tokens: number): void;
  /**
   * 从外部弹一个全屏选择器。
   * 计划审批面板走这条路——它是**工具异步触发**的，不是用户敲了什么触发的，
   * 所以不能走 onInput 的返回值那条路。
   */
  openPicker(picker: PickerRequest): void;
}

/**
 * 用户敲回车之后，界面拿回来的指令。
 *
 * 界面**不认识命令**——它只管把字交出去，然后按回来的这个东西决定画什么。
 * 命令表、路由规则（第 32/33/34 项）全在 `src/commands/` 里，
 * 这样"斜杠命令怎么解析"能脱开终端单独测。
 */
export type InputAction =
  /** 已经交给模型了，界面什么都不用做。 */
  | { kind: "sent" }
  /** 命令跑完之后的四种去处，形状与 `CommandOutcome` 一致（选择器可以套选择器）。 */
  | CommandOutcome;

/**
 * 🔴 第 244 项：Ctrl+V 那条粘贴链跑完之后，**要往输入框里塞什么**。
 *
 * 定义在 `input/paste-chain.ts`（链本身在那儿，为的是能测）。这里只是转出去，
 * 免得界面的使用方还要去 `input/` 里翻一个类型。
 *
 * 两档分开是有必要的：`chip` 已经是最终形态（图片芯片），直接塞；
 * `text` 还得过第 152 项的折叠阈值和第 83 项的文件路径判据，
 * 而那两样的判据**只有 `insertPastedText` 那一处**——分不开的话，
 * 「Ctrl+V 粘的大段不折叠」这种差异会悄悄长出来。
 */
// ⚠️ `export ... from` 只转出去、不在本文件里绑名字，所以下面还要 import 一次。
export type { ClipboardPaste } from "../input/paste-chain.ts";
import type { ClipboardPaste } from "../input/paste-chain.ts";

export interface AppProps {
  contextWindow: number;
  /** 第 215 项：状态栏要显示的模型 id。 */
  model: string;
  /** 第 215 项：项目名（目录名，不是全路径）。 */
  project: string;
  /** 第 215 项：权限模式的中文名（初值；之后靠 `AppHandle.setPermissionMode` 推）。 */
  permissionMode: string;
  onInput: (text: string) => Promise<InputAction> | InputAction;
  onCancel: () => void;
  onExit: () => void;
  /**
   * 🔴 第 212 项：用户选了「接另一个会话」。
   * 界面只负责记下来然后退出；重新拉起自己是 `app/start.ts` 收摊之后的事。
   * 可选是因为程序化调用（`tide -p`）那条路根本没有这个交互。
   */
  onResume?: (sessionId: string) => void;
  /**
   * 🔴 第 254 项：用户跑了 `/reset`，配置已经备份走了，**现在得重起进首启向导**。
   *
   * 和 `onResume` 是同一个形状（界面只记一笔然后退出，拉起自己在收摊之后），
   * 区别只有一个：**不带会话 id**——配置都清空了，接上旧会话没有意义，
   * 重起之后 `needsOnboarding` 会是真，向导自己就跑起来了。
   */
  onRestart?: () => void;
  /**
   * 第 39.2 项：空输入时双击 Esc 进回滚选择。
   * 返回 undefined 表示现在没有可回滚的东西，界面就不进选择器。
   */
  onRewindShortcut?: () => Promise<InputAction> | InputAction;
  /**
   * 第 35 项：大段粘贴的暂存处。
   *
   * 🔴 **必须和 `onInput` 那一侧展开时用的是同一个实例**——界面在这里收下粘贴、
   * 发出占位符，`app/start.ts` 在路由之后拿同一个 store 把占位符换回原文。
   * 两个实例的话表现是「粘贴的东西发出去全变成了 `[粘贴内容 #1 …]` 字面量」。
   * 所以这个 prop 是必填的，不给默认值——默认值会让装配漏接变成静默失效。
   */
  pasteStore: PasteStore;
  /** 第 153 项：输入历史。界面只认下面这个窄接口，不认磁盘那一套。 */
  history: InputHistoryPort;
  /**
   * 🔴 第 83 项：Ctrl+V 按下去之后，**整条粘贴处理链**跑出来的结果。
   *
   * 界面只管"用户按了这个键"，**读剪贴板、认文件路径、存盘、造芯片都在装配点做**——
   * 这一层不该知道剪贴板长什么样，也不该知道图片存哪。
   *
   * ⚠️ **2026-08-05 从 `onPasteImage` 改名扩容**（第 244 项）。
   * 原来它只读位图，是因为**文本那一半由终端自己的粘贴送进来**（括号粘贴 → `usePaste`）。
   * 解绑 WT 的 `ctrl+v` 之后那条通道没了，Ctrl+V 必须自己走完
   * 「文件路径 → 位图 → 纯文本」整条链，否则表现是**只能粘图、粘不了字**。
   *
   * 返回 `undefined` = 剪贴板里什么都没有（装配点自己已经说过话了，界面不用再吭声）。
   */
  onPasteClipboard?: () => Promise<ClipboardPaste | undefined>;
  /**
   * 第 83 项那条链的第一支：粘进来的文本要是个图片文件路径，就按图片走。
   * 返回芯片文字表示"这段被当图片收下了"；返回 undefined 就走普通粘贴。
   */
  onPasteImagePath?: (pasted: string) => string | undefined;
  /** 让外部拿到句柄往里推事件。 */
  registerHandle: (handle: AppHandle) => void;
}

/**
 * 第 153 项：界面这一侧需要的输入历史，**只有两件事**。
 *
 * 特意收窄成这个形状，是不想让界面知道「按项目存」「内容按哈希外置」
 * 「召回时要重新登记芯片编号」这些事——那些是 `input/history.ts` 的活儿。
 * 界面只管：敲了回车记一条、按上箭头要第 N 条。
 */
export interface InputHistoryPort {
  /** 记一条。传进来的是**展开前**的文本。 */
  add(text: string): void;
  /**
   * 取倒数第 `indexFromEnd + 1` 条（0 就是最近一条）。
   * 越界返回 undefined——界面靠它判断"到头了，别再往回走"。
   */
  at(indexFromEnd: number): string | undefined;
}

export function App(props: AppProps): React.ReactElement {
  const theme = React.useMemo(() => buildTheme(), []);
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [history, setHistory] = React.useState<HistoryBlock[]>([]);
  const [streaming, setStreaming] = React.useState("");
  const [thinking, setThinking] = React.useState("");
  const [state, setState] = React.useState<TurnState>(TurnState.Idle);
  const [detail, setDetail] = React.useState<string | undefined>(undefined);
  const [activeTool, setActiveTool] = React.useState<string | undefined>(undefined);
  const [usedTokens, setUsedTokens] = React.useState(0);
  const [usage, setUsage] = React.useState<UsageReport | undefined>(undefined);
  const [todos, setTodos] = React.useState<Todo[]>([]);
  const [input, setInput] = React.useState("");
  const [spinnerFrame, setSpinnerFrame] = React.useState(0);
  const [permission, setPermission] = React.useState<{
    request: PermissionRequest;
    resolve: (answer: "allow_once" | "allow_always" | "deny") => void;
  } | null>(null);
  const [permissionChoice, setPermissionChoice] = React.useState(0);
  /** 第 30 项：全屏选择器。非 null 就接管整个可见区域。 */
  const [picker, setPicker] = React.useState<PickerRequest | null>(null);
  const [pickerIndex, setPickerIndex] = React.useState(0);
  /** 多选选择器已勾中的项。开新选择器时清空。 */
  const [pickerChecked, setPickerChecked] = React.useState<ReadonlySet<string>>(new Set());
  /**
   * 选择器里的临时提示（"还没勾选任何一项"这类）。
   *
   * 🔴 **必须画在选择器里面，不能走 `pushHistory`**——第 30 项定的是
   * 选择器打开时**接管整个活动区、其余一概不画**，所以推进滚动区的提示
   * 在选择器盖着的时候用户根本看不见，按回车的观感就是"什么都没发生"。
   * （这条是测试逼出来的：第一版走了 pushHistory，断言当场没过。）
   */
  const [pickerHint, setPickerHint] = React.useState<string | null>(null);
  /** 第 72 项：等用户打一段字（计划审批的评论、修改意见都走它）。 */
  const [capture, setCapture] = React.useState<InputRequest | null>(null);

  const nextId = React.useRef(0);
  /**
   * 第 80 项：**本回合**那本账。回合收尾时打成一行、随即清零。
   *
   * 用 ref 不用 state：它只在回合末尾读一次去拼那行字，
   * 每来一笔 usage 就重渲染一次界面是白费的。
   */
  const turnLedger = React.useRef(new UsageLedger());
  /** 第 80 项：这一轮"快满"已经警告过了。掉回线下才重新武装。 */
  const contextWarned = React.useRef(false);
  /** 第 39.1 项：空闲时连按两次 Ctrl+C 才退出。 */
  const lastCtrlC = React.useRef(0);
  /** 第 39.2 项：空输入时连按两次 Esc 进回滚选择。 */
  const lastEsc = React.useRef(0);
  /**
   * 第 153 项：翻历史翻到第几条了。`null` = 没在翻，正在编辑自己的草稿。
   * 数字是"倒数第几条"，0 就是最近一条。
   */
  const [historyIndex, setHistoryIndex] = React.useState<number | null>(null);
  /**
   * 开始往回翻之前，把手上没发出去的草稿存着。
   * 一路按回来（下箭头翻过头）时要原样还给用户——翻了一圈把人家写的字弄丢了，
   * 是这类交互最招人烦的一种坏法。
   */
  const draft = React.useRef("");

  const [permissionMode, setPermissionMode] = React.useState(props.permissionMode);
  const [model, setModel] = React.useState(props.model);
  const [contextWindow, setContextWindow] = React.useState(props.contextWindow);
  /**
   * 🔴 **同一个窗口值的第二份，专门给闭包读。**
   *
   * 下面注册句柄那个 `React.useEffect` 的依赖是 `[props, pushHistory, stdout]`，
   * 三个都恒等（`run.ts` 只 `render` 一次、`pushHistory` 是 `useCallback([])`），
   * 所以**那个 effect 一辈子只跑一次**，交出去的 `handle` 闭包捕获的是首帧的值。
   *
   * 于是第 230 项「换模型时窗口分母跟着换」只落到了状态栏（走 render 路径），
   * 而**第 80 项那条「快满提前警告」还按老窗口算**——2026-08-01 全量 review 查出：
   * 1M 换到 128K 之后实际已经 94%，它仍按 1M 算成 12%，**那条警告永远不响**。
   * 正是第 230 项决策原文点名的那个数字。
   *
   * 同文件的 `contextWarned`／`turnLedger`／`nextId` 都是为了同一个原因用 ref，
   * 独独窗口用了 state——这一份补上。**state 那份给渲染，ref 这份给闭包。**
   */
  const contextWindowRef = React.useRef(props.contextWindow);

  const pushHistory = React.useCallback((kind: HistoryBlock["kind"], text: string) => {
    if (text.trim() === "") return;
    nextId.current += 1;
    /**
     * 🔴 **编号必须在这儿定死，不能留到状态更新函数里去读。**
     *
     * 写成 `setHistory((prev) => [...prev, { id: nextId.current, … }])` 的话，
     * `nextId.current` 是 React **flush 的时候**才读的——同一批次推两条，
     * 两次自增都已经发生完了，两个更新函数**读到同一个值**，两块的 key 撞车。
     * React 对重复 key 的原话是「内容可能被丢掉或者画两遍」，而 `<Static>` 里
     * 丢一块就是**滚动区少一段，且永远补不回来**（进去就冻结，不重绘）。
     *
     * 第 80 项把这条从"理论上可能"变成了**每个回合都走**：收尾时先推 detail、
     * 紧接着推用量行，正好是同一批。
     */
    const id = nextId.current;
    setHistory((prev) => [...prev, { id, kind, text }]);
  }, []);

  /** 把 `InputAction` 落到界面上。选择器可以套选择器（`/rewind` 是两步）。 */
  const applyAction = React.useCallback(
    (action: InputAction) => {
      switch (action.kind) {
        case "sent":
        case "none":
          setPicker(null);
          setCapture(null);
          break;
        case "input":
          // 收起选择器，把输入框交给它——两者同时在屏幕上会让人不知道该按哪儿。
          setPicker(null);
          setCapture(action.input);
          break;
        case "notice":
          setPicker(null);
          setCapture(null);
          pushHistory("notice", action.text);
          break;
        /**
         * 🔴 第 243 项：命令要往**主输入框**里塞一段字（`/paste` 的图片芯片）。
         *
         * 走的是和 Ctrl+V 那条路**一模一样的一行**（见下面 `key.ctrl && char === "v"`）——
         * 追加、不替换。共用同一个形状是有意的：芯片的退格整块删、削坏检测、
         * 提交时的展开，全都挂在"芯片就在输入框文本里"这个前提上。
         * 换个塞法（比如另存一份待插入队列）那三样都要各写一遍。
         */
        case "insert":
          setPicker(null);
          setCapture(null);
          setInput((v) => v + action.text);
          break;
        case "error":
          setPicker(null);
          setCapture(null);
          pushHistory("error", action.text);
          break;
        case "picker":
          setPicker(action.picker);
          setPickerIndex(0);
          setPickerChecked(new Set());
        setPickerHint(null);
          break;
        case "prompt":
          // 第 158 项模板型的展开结果**应该在装配层就被转成一条用户消息**送进核心，
          // 界面不该知道"模板命令"这回事（第 0.5 项那道界线）。
          // 走到这里说明装配漏了——如实报出来，别把用户的输入静默吞掉。
          setPicker(null);
          setCapture(null);
          pushHistory("error", "模板命令展开了但没能发出去（装配漏接了 prompt 分支）。");
          break;
        case "exit":
          // 核心不自己 `process.exit`——退出是界面的事（第 0.5 项那道界线）。
          props.onExit();
          exit();
          break;
        case "resume":
          /**
           * 🔴 第 212 项：**接会话 = 收拾干净再把自己重新拉起来**，
           * 所以这里走的是和 `exit` 一模一样的退出路径，只多记一个"接哪个会话"。
           * 真正拉起自己的动作在 `app/start.ts` 收摊之后——界面不该知道那件事。
           *
           * ⚠️ `onResume` 没接的话**必须说出来**，不许静默退化成"就这么退出了"：
           * 用户点了"接这个会话"，结果 Tide 直接关了，那是最糟的失败方向。
           */
          if (props.onResume === undefined) {
            pushHistory("error", "接会话这条线没接上（装配漏了 onResume），什么都没做。");
            break;
          }
          props.onResume(action.sessionId);
          exit();
          break;
        case "restart":
          /**
           * 🔴 第 254 项：`/reset` 清空配置之后重起进向导。走和 `resume` 一样的退出路径。
           *
           * ⚠️ 同样**不许静默退化成"就这么退出了"**：配置已经被备份走了，
           * 这会儿直接关掉的话，用户下次启动才会发现自己进了向导——
           * 而他此刻并不知道发生了什么。
           */
          // 🔴 先把"备份到哪儿了"写进滚动区，再退出——新进程不知道这件事，
          //    而它是"后悔了怎么找回来"的唯一线索。
          if (action.notice !== undefined) pushHistory("notice", action.notice);
          if (props.onRestart === undefined) {
            pushHistory("error", "重起这条线没接上（装配漏了 onRestart）。配置已经备份走了，自己重开一次 Tide 就会进向导。");
            break;
          }
          props.onRestart();
          exit();
          break;
      }
    },
    [pushHistory, props, exit],
  );

  // 转圈动画。
  React.useEffect(() => {
    const busy = state !== TurnState.Idle && state !== TurnState.Done;
    if (!busy) return;
    const timer = setInterval(() => setSpinnerFrame((f) => f + 1), 80);
    return () => clearInterval(timer);
  }, [state]);

  // 把句柄交给外部（核心那一侧）。
  React.useEffect(() => {
    const handle: AppHandle = {
      pushHistory,
      setPermissionMode,
      setModel,
      /**
       * 🔴 **两份一起更新，这是换模型时窗口分母的唯一入口。**
       * state 那份给状态栏（走 render，自然新鲜），ref 那份给下面
       * `pushEvent` 里第 80 项那条警告读——它在这个只跑一次的 effect 闭包里。
       */
      setContextWindow(tokens) {
        contextWindowRef.current = tokens;
        setContextWindow(tokens);
      },
      openPicker(picker) {
        setPicker(picker);
        setPickerIndex(0);
        setPickerChecked(new Set());
        setPickerHint(null);
      },
      pushEvent(event) {
        switch (event.kind) {
          case "assistant_delta":
            // 第 1.2 项：节流归界面管。React 的批量更新天然做了这件事。
            setStreaming((s) => s + event.text);
            break;
          case "thinking_delta":
            setThinking((s) => s + event.text);
            break;
          case "tool_started":
            /**
             * 🔴 第 31 项：**工具边界也是冻结边界**（决策原文：稳定部分「渐进」冻结）。
             *
             * 不在这里冻的话，顺序会**反过来**：工具结果在 `tool_finished` 里
             * 立刻 `pushHistory` 进滚动区，而模型那段话还攒在活动区、
             * 要等回合结束才冻——于是用户看到的是
             * 【文件内容】在前、【我先读一下那个文件】在后。
             *
             * 模型说完话才会调工具，所以「工具要开跑了」正是这段话已经稳定的信号。
             * 一批工具并行时这里会连着触发几次，但第一次就把 `streaming` 清空了，
             * 后面几次看到空串不会重复推。
             */
            setStreaming((s) => {
              if (s.trim() !== "") pushHistory("assistant", s);
              return "";
            });
            setActiveTool(event.toolName);
            break;
          case "tool_finished": {
            setActiveTool(undefined);
            const head = event.result.text.split("\n").slice(0, 6).join("\n");
            const more = event.result.text.split("\n").length > 6 ? "\n…" : "";
            pushHistory(event.result.isError ? "error" : "tool", `${head}${more}`);
            break;
          }
          case "turn_state":
            setState(event.state);
            setDetail(event.detail);
            if (event.state === TurnState.RolledBack) {
              // 第 8 项：撤回——把本轮已显示的内容清掉。
              setStreaming("");
              setThinking("");
            }
            if (
              event.state === TurnState.Done ||
              event.state === TurnState.Cancelled ||
              event.state === TurnState.Failed ||
              event.state === TurnState.HitTurnLimit
            ) {
              // 回合收尾：把流式内容冻结进滚动区（第 31 项的冻结边界）。
              setStreaming((s) => {
                if (s.trim() !== "") pushHistory("assistant", s);
                return "";
              });
              setThinking("");
              /**
               * 🔴 **`Done` 的 detail 也要显示**（P1-l）。
               *
               * 曾经这里写着 `event.state !== TurnState.Done`——把收工时那句话排除掉了。
               * 而「这次收工**没经过验收**」恰恰只在收工时说：撞验收次数上限、
               * 拿不到 git 证据、怀疑者全挂，三种都是"放行了，但你得知道"。
               * 排除掉之后它只进对话数组，**用户在终端上一个字都看不到**——
               * `goal/pipeline.ts:27` 自己写着这是最坏的失败方式。
               */
              if (event.detail) {
                pushHistory(event.state === TurnState.Failed ? "error" : "notice", event.detail);
              }
              /**
               * 🔴 第 80 项：**每个回合结束打一行用量与花费**。
               *
               * 四种收场都要打，不只 `Done`——**取消和失败一样花了钱**。
               * 只在成功时结算，等于告诉用户"这次没花钱"，那是假的。
               *
               * 打完立刻换一本新账：回合是它的边界，不清零下一回合就会把上一回合的
               * 数字一起报出来，而那种错看起来完全正常（数字只会偏大，不会长得奇怪）。
               */
              const usageLine = formatTurnUsage(turnLedger.current);
              if (usageLine !== undefined) pushHistory("notice", usageLine);
              turnLedger.current = new UsageLedger();
              // 第 81 项：长任务跑完**一律通知**，不做终端焦点检测。
              // 手段：响铃 + 写终端标题（Windows Terminal 两样都稳定支持）。
              // 已知代价并已接受：坐在屏幕前也会响。
              stdout?.write(BEL); // BEL 响铃
              stdout?.write(setTerminalTitle("Tide · 干完了")); // OSC 0 设窗口标题
            }
            break;
          case "usage": {
            setUsage(event.usage);
            // 第 80 项：这一笔进本回合的账，回合收尾时一起打出来。
            turnLedger.current.add(event.usage);
            if (event.usage.totalTokens > 0) setUsedTokens(event.usage.totalTokens);

            /**
             * 第 80 项「快满时提前警告」。
             *
             * 🔴 **一次越线只警告一次**。不设这道闸的话，越线之后每次模型调用
             * 都会再打一遍——一个跑二十次工具的回合能刷出二十条一模一样的警告，
             * 那比不警告更糟：真正重要的那条会被自己淹掉。
             *
             * 掉回线下（压缩完就会）才重新武装，所以压缩之后再涨上来还会再警告一次。
             */
            // 🔴 读 ref 不读 state：这个闭包是首帧那一份，state 在这儿永远是旧的
            //（第 230 项换模型之后，1M→128K 会把 94% 算成 12%，警告永不响）。
            const window = contextWindowRef.current;
            if (window > 0 && event.usage.totalTokens > 0) {
              const ratio = event.usage.totalTokens / window;
              if (ratio >= CONTEXT_WARN_THRESHOLD) {
                if (!contextWarned.current) {
                  contextWarned.current = true;
                  pushHistory("notice", contextWarningText(event.usage.totalTokens, window));
                }
              } else {
                contextWarned.current = false;
              }
            }
            break;
          }
          case "todos_changed":
            setTodos(event.todos);
            break;
        }
      },
      askPermission(request) {
        return new Promise((resolve) => {
          setPermissionChoice(0);
          setPermission({ request, resolve });
        });
      },
    };
    props.registerHandle(handle);
  }, [props, pushHistory, stdout]);

  // ── 粘贴（第 35 + 152 项）──
  //
  // Ink v7 自带括号粘贴（`\x1b[?2004h`），并且把粘贴走**单独一条事件通道**——
  // `usePaste` 挂上之后，整段粘贴一次性到手，不会被 `useInput` 当成一串按键。
  // 这正是第 35 项需要的：**在它变成一串按键之前**就把它换成占位符。
  /**
   * 🔴 **一段粘进来的文本落到输入框**——第 35／152／83 项那三条规矩的唯一落点。
   *
   * ⚠️ **2026-08-05 抽成具名函数**（第 244 项）。原来它是 `usePaste` 的匿名回调，
   * 而 Ctrl+V 那条路只会读位图；解绑 WT 的 `ctrl+v` 之后**括号粘贴那条通道就没了**，
   * Ctrl+V 必须自己走完整条链——两条路要是各写一遍，表现会是
   * 「Ctrl+Shift+V 粘的大段会折叠、Ctrl+V 粘的不会」这种只在一条入口上出现的差异。
   * 第 18 项那句「两份装配 = 两份会走样的真相」，这里是第三次撞上。
   */
  const insertPastedText = React.useCallback(
    (pasted: string): void => {
      /**
       * 🔴 第 83 项那条链的**第一支**：「文本里有文件路径就按拖拽文件走」。
       *
       * 判据交给装配点（它才知道什么算图片、存哪）——界面只负责把
       * 「粘进来的这段文本」递过去问一句。
       */
      if (props.onPasteImagePath !== undefined) {
        const chip = props.onPasteImagePath(pasted);
        if (chip !== undefined) {
          setInput((v) => v + chip);
          return;
        }
      }

      // 第 152 项：不够阈值的原样进输入框，够了才折叠。判据只有 store 里那一处。
      const entry = props.pasteStore.capture(pasted);
      if (entry === undefined) {
        setInput((v) => v + pasted);
        return;
      }
      setInput((v) => v + pastePlaceholder(entry));
    },
    [props],
  );

  usePaste((pasted) => {
    // 弹窗/选择器开着时键盘归它们，粘贴同理——这时候往输入框里塞字是错的。
    if (permission || picker) return;
    insertPastedText(pasted);
  });

  // ── 键盘（第 38 / 39.1 / 39.2 项）──
  useInput((char, key) => {
    // 权限弹窗打开时，键盘归它。
    if (permission) {
      const { forbidAlways } = permission.request;
      const count = forbidAlways ? 2 : 3;
      if (key.leftArrow) setPermissionChoice((c) => (c - 1 + count) % count);
      else if (key.rightArrow) setPermissionChoice((c) => (c + 1) % count);
      else if (key.escape) {
        permission.resolve("deny");
        setPermission(null);
      } else if (key.return) {
        const answer =
          forbidAlways
            ? permissionChoice === 0
              ? "allow_once"
              : "deny"
            : permissionChoice === 0
              ? "allow_once"
              : permissionChoice === 1
                ? "allow_always"
                : "deny";
        permission.resolve(answer);
        setPermission(null);
      }
      return;
    }

    // 第 30 项：全屏选择器打开时，键盘归它。
    if (picker) {
      // 用户又动了，上一条行内提示就过期了——留着会让人以为还在那个状态。
      if (pickerHint !== null) setPickerHint(null);
      if (key.upArrow) {
        setPickerIndex((i) => (i - 1 + picker.options.length) % picker.options.length);
      } else if (key.downArrow) {
        setPickerIndex((i) => (i + 1) % picker.options.length);
      } else if (key.escape) {
        setPicker(null);
        // 🔴 **先通知发起方，再说"取消了"。**
        // 曾经这里只清界面：发起方那个 await 永远不返回，工具永久挂死。
        picker.onCancel?.();
        pushHistory("notice", "取消了。");
      } else if (picker.multiSelect === true && char === " ") {
        // 多选：空格切换当前项的勾选状态。
        const option = picker.options[pickerIndex];
        if (option) {
          setPickerChecked((prev) => {
            const next = new Set(prev);
            if (next.has(option.value)) next.delete(option.value);
            else next.add(option.value);
            return next;
          });
        }
      } else if (key.return) {
        // 先收起来：选完这一步可能要跑一会儿（回滚要读写文件），
        // 让选择器留在屏幕上会让人以为没反应。
        const settle = (outcome: Promise<CommandOutcome> | CommandOutcome) => {
          setPicker(null);
          void Promise.resolve(outcome).then(applyAction, (err: unknown) => {
            applyAction({ kind: "error", text: err instanceof Error ? err.message : String(err) });
          });
        };

        if (picker.multiSelect === true) {
          // 🔴 Fail loud：开了多选却没给多选回调，是装配漏接。
          // 静默退回单选只会交出一个答案，用户看不出丢了东西。
          // 这一条把面板收起来（它已经没用了），所以错误进滚动区是对的。
          if (picker.onChooseMany === undefined) {
            setPicker(null);
            pushHistory("error", "这个多选面板没接多选回调（装配漏了 onChooseMany），没法提交。");
            return;
          }
          // 一项都没勾就提交是无意义的。提示走**行内**——面板还开着，
          // 推进滚动区的话它正好被面板盖住，用户会以为回车没反应。
          if (pickerChecked.size === 0) {
            setPickerHint("还没勾选任何一项——用空格勾选，或按 Esc 取消。");
            return;
          }
          // 按选项本身的顺序交出去，不用 Set 的插入顺序：
          // 用户看到的是列表顺序，回给模型的顺序跟它一致才不会对不上。
          const values = picker.options
            .map((o) => o.value)
            .filter((value) => pickerChecked.has(value));
          settle(picker.onChooseMany(values));
          return;
        }

        const chosen = picker.options[pickerIndex];
        if (chosen) settle(picker.onChoose(chosen.value));
      }
      return;
    }

    // 第 39.1 项：干活时 Ctrl+C 只停当前回合，程序不退；空闲时连按两次才退。
    if (key.ctrl && char === "c") {
      const busy = state !== TurnState.Idle && state !== TurnState.Done;
      if (busy) {
        props.onCancel();
        pushHistory("notice", "已中断这一回合（程序还在）。");
        return;
      }
      const now = Date.now();
      if (now - lastCtrlC.current < 1500) {
        props.onExit();
        exit();
        return;
      }
      lastCtrlC.current = now;
      pushHistory("notice", "再按一次 Ctrl+C 退出。");
      return;
    }

    // 第 39.2 项：**空输入时**连按两次 Esc 进回滚选择。
    // 限定"空输入"是为了不跟"按 Esc 清掉正在打的字"打架。
    if (key.escape) {
      if (capture) {
        setCapture(null);
        setInput("");
        // 🔴 同选择器：不通知发起方就是让它永久挂着（见 `InputRequest.onCancel`）。
        capture.onCancel?.();
        pushHistory("notice", "取消了。");
        return;
      }
      if (input !== "") {
        setInput("");
        return;
      }
      const now = Date.now();
      if (now - lastEsc.current < 800 && props.onRewindShortcut) {
        lastEsc.current = 0;
        void Promise.resolve(props.onRewindShortcut()).then(applyAction, (err: unknown) => {
          applyAction({ kind: "error", text: err instanceof Error ? err.message : String(err) });
        });
        return;
      }
      lastEsc.current = now;
      return;
    }

    // ── 第 153 项：上下箭头翻输入历史 ──
    //
    // ⚠️ 这段必须排在选择器那一段**后面**：选择器开着的时候上下键是选项目，
    // 那一段已经 return 了，所以走到这里就一定是"没有面板挡着"的状态。
    //
    // 🔴 等用户打字时（第 72 项的 capture）不翻历史：那会儿问的是
    // "你对这个计划有什么意见"，翻出上一条聊天记录填进去只会添乱。
    if ((key.upArrow || key.downArrow) && !capture) {
      if (key.upArrow) {
        const next = historyIndex === null ? 0 : historyIndex + 1;
        const text = props.history.at(next);
        // 翻到头了就停住，不绕回去——绕回去会让人以为历史被清空了。
        if (text === undefined) return;
        if (historyIndex === null) draft.current = input;
        setHistoryIndex(next);
        setInput(text);
        return;
      }
      // 下箭头：往回走。没在翻历史的时候它什么也不该做。
      if (historyIndex === null) return;
      if (historyIndex === 0) {
        setHistoryIndex(null);
        setInput(draft.current); // 把草稿还给用户
        return;
      }
      const next = historyIndex - 1;
      setHistoryIndex(next);
      setInput(props.history.at(next) ?? draft.current);
      return;
    }

    /**
     * macOS 终端上 Shift+Enter 往往不会发一个单独的按键：
     * iTerm2/kitty 等可把它配成 CSI-u 序列（Ink 解析成 shift+return），
     * Terminal.app / iTerm2 的 Option+Enter 常发 ESC+CR（Ink 解析成 meta+return）。
     * 两种都应插入换行，而不是当成提交。普通 Enter 仍走下面原路提交。
     */
    if (key.return && (key.shift || key.meta)) {
      setInput((v) => v + "\n");
      return;
    }

    if (key.return) {
      const text = input.trim();
      if (text === "") return;
      setInput("");
      // 发出去了就不在翻历史的状态里了，草稿也作废。
      setHistoryIndex(null);
      draft.current = "";

      // 第 72 项：正在等用户打字，这一行交给发起方，不进模型。
      if (capture) {
        const request = capture;
        setCapture(null);
        void Promise.resolve(request.onSubmit(text)).then(applyAction, (err: unknown) => {
          applyAction({ kind: "error", text: err instanceof Error ? err.message : String(err) });
        });
        return;
      }

      // 第 153 项：记一条。**记的是展开前的文本**（大段粘贴还是占位符）——
      // 存展开后的全文，一按上箭头输入框里就糊上几千行，那不叫历史。
      props.history.add(text);
      pushHistory("user", text);
      void Promise.resolve(props.onInput(text)).then(applyAction, (err: unknown) => {
        applyAction({ kind: "error", text: err instanceof Error ? err.message : String(err) });
      });
      return;
    }

    if (key.backspace || key.delete) {
      // 🔴 N-7：结尾是一个粘贴芯片就**整块删**。
      // 一个字符一个字符地削，削掉 `]` 之后芯片就再也匹配不上了，
      // 展开时那几百行内容会静默不发——而用户只看到输入框里少了个括号。
      // 图片芯片同理（第 83 项）：削掉 `]` 之后那张图就静默不发了。
      setInput((v) => stripTrailingChip(v) ?? stripTrailingImageChip(v) ?? v.slice(0, -1));
      return;
    }

    /**
     * 🔴 第 83 项：**Ctrl+V 粘贴**（拍板：粘贴必须是 Ctrl+V）。
     *
     * ⚠️ **能不能收到这个按键，取决于终端让不让**。Windows Terminal 会把 Ctrl+V
     * 绑成它自己的「粘贴」动作，那样事件根本到不了我们手里——2026-08-04 实测过。
     * 让出来之后（第 244 项：项目主人 把 WT 那条绑定解掉了）这一支才收得到。
     *
     * 🔴 **收到之后必须走完整条链，不能只读位图。**
     * 终端把键让出来，也就同时不再送括号粘贴了——`usePaste` 那条通道在 Ctrl+V 上
     * **不再触发**。这时候只读位图的表现是「能粘图、粘不了字」，
     * 而粘字比粘图常用得多。所以装配点那边跑的是完整的
     * 「文件路径 → 位图 → 纯文本」，回来的 `text` 档在这里**交回 `insertPastedText`**，
     * 和终端粘贴走同一段代码。
     */
    if (key.ctrl && char?.toLowerCase() === "v" && props.onPasteClipboard) {
      void props.onPasteClipboard().then((result) => {
        // 剪贴板里什么都没有就不做事——那不是错误，而且装配点已经说过话了。
        if (result === undefined) return;
        if (result.kind === "chip") {
          setInput((v) => v + result.text);
          return;
        }
        // 🔴 纯文本这一档**必须**回到 `insertPastedText`：
        // 第 152 项的折叠阈值和第 83 项的文件路径判据都只有那一处。
        insertPastedText(result.text);
      });
      return;
    }

    if (char && !key.ctrl && !key.meta) {
      setInput((v) => v + char);
    }
  });

  /**
   * 待办面板里要显示的：还没做完的 + **被取消的**。
   *
   * 🔴 取消的要留在面板上（第 148 项：不许装死）。它以前被折成"已完成"直接消失了，
   * 用户看不到"这条我不做了、因为 X"这件事发生过。
   */
  const pendingTodos = todos.filter((t) => t.status !== "completed");
  /** 待办前面那个符号。取消要和"没做"分得开——不然又变成装死了。 */
  const todoMark = (status: string): string =>
    status === "in_progress" ? "▸" : status === "cancelled" ? "⊘" : "○";
  /** 回合在跑没有。第 189 项要靠它决定输入框那行提示说什么。 */
  const busy = state !== TurnState.Idle && state !== TurnState.Done;

  return h(
    Box,
    { flexDirection: "column" },

    // ══ 已完成内容：进 Static 就永久写进终端滚动区，不再重绘 ══
    // 上翻、复制、搜索全部归终端自己管（方案 B 的核心收益）。
    // Static 的渲染函数走 children 这个 prop（不用 JSX 时要显式传）。
    h(HistoryStatic, {
      key: "history",
      items: history,
      children: (block: HistoryBlock) =>
        h(
          Box,
          { key: block.id, flexDirection: "column", marginBottom: 1 },
          block.kind === "banner"
            ? // 第 216 项：水母在左、信息在右并排。整块写进滚动区，往上翻永远看得到。
              h(
                Box,
                { key: "banner" },
                h(
                  Box,
                  { key: "jelly", flexDirection: "column", marginRight: 2 },
                  ...JELLY.map((row, i) =>
                    h(
                      Text,
                      { key: i },
                      ...row.map((seg, j) =>
                        h(Text, { key: j, color: jellyColor(seg.tone, theme) }, seg.text),
                      ),
                    ),
                  ),
                ),
                h(
                  Box,
                  { key: "info", flexDirection: "column" },
                  ...block.text.split("\n").map((line, i) =>
                    h(
                      Text,
                      {
                        key: i,
                        bold: i === 0,
                        color: i === 0 ? theme.accent : line === "" ? undefined : theme.muted,
                      },
                      line,
                    ),
                  ),
                ),
              )
            : block.kind === "user"
            ? h(Text, { color: theme.user }, `› ${block.text}`)
            : block.kind === "tool"
              ? h(Text, { color: theme.muted }, block.text)
              : block.kind === "error"
                ? h(Text, { color: theme.danger }, `${levelPrefix(theme, "danger")}${block.text}`)
                : block.kind === "notice"
                  ? h(Text, { color: theme.warn }, `${levelPrefix(theme, "warn")}${block.text}`)
                  // 第 149 项：模型说的话按 markdown 渲染。
                  // 只对**已完成**的内容做——正在流的那半截随时可能是没写完的
                  // 代码围栏或半个加粗，边流边解析会闪。
                  : h(Markdown, { text: block.text, theme }),
        ),
    }),

    // ══ 活动区：可重绘 ══
    /**
     * 第 30 项：选择器打开时它**接管整个活动区**，其余一概不画。
     *
     * 🔴 **但权限弹窗排在选择器前面**（2026-07-31 审出来的真 bug，第 220 项）。
     *
     * 这两处的优先级曾经是**反的**：渲染归选择器（`picker ? … : …`），
     * 键盘归权限弹窗（`useInput` 里 `if (permission)` 排在 `if (picker)` 前面）。
     * 于是两个同时开着的时候——回合还在跑时敲一下 `/memory`，
     * 紧接着模型撞上权限闸——**屏幕上只有记忆面板，而回车打到了看不见的弹窗上**，
     * `permissionChoice` 默认 0 就是「这次允许」。
     * 你以为在选记忆，实际批准了一条从没看见过的命令，面板还纹丝不动
     * （看起来像回车没反应）。
     *
     * 往"权限抢占"这边同：**安全决策绝不能发生在看不见的地方**；
     * 选择器被盖住只是打断体验，而且它的状态（`picker` 那个 state）原样留着，
     * 批完弹窗一消失，下一次渲染它自己就回来了。
     *
     * ⚠️ 落法是**让选择器让位**，而不是给权限弹窗另画一层浮层：
     * 下面那个 `live` 盒子里除了权限弹窗，还装着流式正文、待办和**状态条**——
     * 拿浮层把整个盒子替掉的话，弹窗一出来状态条就没了。
     * 权限弹窗本来就在那个盒子里（见下面「权限弹窗」那段），让选择器闪开就够了。
     */
    picker !== null && permission === null
      ? h(PickerView, {
          key: "picker",
          theme,
          picker,
          selected: pickerIndex,
          rows: stdout?.rows ?? 24,
          checked: pickerChecked,
          hint: pickerHint,
        })
      : h(
      Box,
      { key: "live", flexDirection: "column" },

      // 正在流的思考（暗色，收尾时丢弃）
      thinking !== ""
        ? h(
            Text,
            { color: theme.muted, dimColor: true },
            thinking.split("\n").slice(-3).join("\n"),
          )
        : null,

      // 正在流的正文
      streaming !== "" ? h(Text, null, streaming) : null,

      // 待办（第 82 项：显示进行时短语）
      pendingTodos.length > 0
        ? h(
            Box,
            { flexDirection: "column", marginTop: 1 },
            ...pendingTodos.slice(0, 5).map((t) =>
              h(
                Text,
                { key: t.id, color: t.status === "in_progress" ? theme.accent : theme.muted },
                // 🔴 取消用 `⊘`，和"没做"（○）、"在做"（▸）一眼分得开。
                // 标题里已经带上了取消原因（见 `TodoStore.forUi`）。
                `  ${todoMark(t.status)} ${t.status === "in_progress" && t.activeForm ? t.activeForm : t.title}`,
              ),
            ),
          )
        : null,

      // 权限弹窗（第 30 项：短交互画在活动区）
      permission
        ? h(PermissionPrompt, {
            theme,
            request: permission.request,
            selected: permissionChoice,
          })
        : null,

      // 状态条（第 80 项）
      h(Box, { marginTop: 1 }, h(StatusBar, {
        theme,
        state,
        detail,
        activeTool,
        usedTokens,
        contextWindow,
        usage,
        spinnerFrame,
        // 🔴 第 230 项：用 state 里那份，不是 props ——`/model` 换模型靠 `setModel` 推。
        model,
        project: props.project,
        permissionMode,
      })),

      // 输入框
      permission
        ? null
        : h(
            Box,
            { flexDirection: "column" },
            capture ? h(Text, { color: theme.accent }, capture.label) : null,
            h(InputBox, {
              theme,
              value: input,
              // 🔴 第 231 项：`/key` 输密钥时打成圆点。只影响显示。
              ...(capture?.mask === true ? { mask: true } : {}),
              placeholder:
                capture?.placeholder ??
                // 🔴 第 189 项的连带要求：「当前工具跑完就递」这一档现在是**隐式**的，
                // 界面必须把它说出来。不说的话用户干活时敲了一句话、看不到任何反应，
                // 只会以为石沉大海——而它其实正排在队里等这个工具跑完。
                (busy
                  ? "干活中…这句话会在当前工具跑完后递进去（要立刻打断按 Ctrl+C）"
                  // 🔴 第 157 项：`!` 直通得让人知道有这个敲法，否则等于没做。
                  //    「不触发模型」是它最值钱的地方（省一次调用），也一起说了。
                  : "说点什么…（/ 命令，! 直接跑一条命令不惊动模型，Ctrl+C 中断）"),
            }),
          ),
    ),
  );
}

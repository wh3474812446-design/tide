/**
 * 斜杠命令 —— 第 33 / 34 / 32 项
 *
 * ## 第 33 项：只认句首
 *
 * 一句话里只有**开头**的斜杠才可能是命令，句中的斜杠一律是普通字符。
 * 反过来的做法是全文扫描，一条消息能同时触发多个技能，
 * 但代价是提到 `/etc/hosts`、`/usr/local` 这类路径时容易误触发。
 * 我们要的是行为完全可预测。
 *
 * ## 第 34 项：打错命令怎么办——两头都占
 *
 * ⚠️ 这里**不是二选一**：早期把它当成单选题是错的。
 * 两个目标可以同时拿到，判断顺序是：
 *
 *   1. 先查这个词**是不是真实存在的文件路径** → 是就放行，当普通文字给模型
 *   2. 再看字符集**像不像命令名**（只含字母数字、冒号、横线、下划线）
 *      → 像 ⇒ 回「未知命令」，**不进模型**，参数保留下来方便改一改重发
 *   3. 不像（比如 `/var/tmp/x`）→ 放行，当普通文字给模型
 *
 * 这样既省掉手滑那一次模型调用（不进模型 = 不花钱不等待），
 * 又不会误伤 `/etc/hosts` 这种正常文本。
 *
 * ## 第 32 项：内置名是保留字
 *
 * 这里有两种相反的哲学——保护系统命令，或让用户技能覆盖一切。我们选前者。
 * 保留字的价值是：`/rewind` 永远是你以为的那个，装个技能不会不声不响把它面掉。
 *
 * 🔴 **现在只有内置命令**。技能命令、撞名自动改名留到阶段 11——
 * 那时才有技能可测，现在建那套机制只能靠假数据验，不划算（2026-07-27 拍板）。
 * 这里先把门立住：`register` 撞名直接抛，`isReserved` 供阶段 11 查。
 */

import { existsSync } from "node:fs";
import { ErrorKind, TideError } from "../errors.ts";
// 🔴 中文句读那一份字符集**只此一份**：`input/mentions.ts` 早就为
// 「中文标点后面不加空格」这件事排过它，命令路由这边共用，不再各写各的。
import { CJK_SENTENCE_PUNCTUATION } from "../input/mentions.ts";
import type { ToolKind } from "../core/tool-registry.ts";

/** 选择器里的一项。 */
export interface PickerOption {
  value: string;
  label: string;
  /** 右侧的补充说明，可选。 */
  hint?: string;
}

/**
 * 第 30 项：**长列表临时进全屏**。
 * 命令返回这个，界面就把全屏选择器支起来；选完调 `onChoose`，
 * 它可以再返回一个选择器（`/rewind` 就是两步：先选点、再选回什么）。
 */
export interface PickerRequest {
  title: string;
  /** 副标题，讲清楚这一步在选什么。 */
  subtitle?: string;
  options: PickerOption[];
  /**
   * 第 142 项：**右侧的只读预览**。给了这个，选择器就画成左列表 + 右预览的分栏。
   * 传进来的是当前选中项的 value，返回要显示的文字。
   */
  preview?(value: string): string;
  /**
   * **多选**（第 18 项「问用户」那个工具要用：选项之间不互斥时开它）。
   *
   * 开了之后：空格切换勾选，回车提交所有勾中的。
   * 🔴 开了就**必须**给 `onChooseMany`，否则界面当场报错——
   * 静默退回单选会让"多选一堆再回车"只交出一个答案，用户根本看不出丢了东西。
   */
  multiSelect?: boolean;
  onChoose(value: string): Promise<CommandOutcome> | CommandOutcome;
  /** 多选时的提交回调。`multiSelect` 为真时必须给。 */
  onChooseMany?(values: string[]): Promise<CommandOutcome> | CommandOutcome;
  /**
   * 🔴 **面板被关掉了（Esc）／根本没人能看**。发起方必须收到这一声。
   *
   * 曾经这个回调不存在：Esc 只把界面清掉，**发起方那个 `await` 永远不返回**。
   * 「问用户」和计划审批因此变成永久挂死，而唯一的出路是杀进程——
   * 偏偏 Ctrl+C 当时也被 ink 吞了（P0-10），于是连杀都不好杀。
   *
   * `AskCancelled` 那个类型早就定义好了、注释写着"如实上报不许拿默认值顶替"，
   * 但**全项目从没被产生过**——就是因为缺这个口子。
   *
   * 实现方要保证：`onChoose` / `onChooseMany` / `onCancel` **合起来只终结一次**。
   */
  onCancel?(): void;
}

/**
 * 第 72 项：让用户**打一段字**再继续。
 *
 * 计划审批要能"对着某一行写评论""提整体修改意见"，都需要输入。
 * 做成一个通用出口而不是审批面板专用：以后别的命令要问一句话也走它。
 */
export interface InputRequest {
  /** 输入框上方的提示，讲清在输入什么。 */
  label: string;
  /** 输入框里的占位提示。 */
  placeholder?: string;
  /**
   * 🔴 **把输入打成圆点**（第 231 项：`/key` 要用）。
   *
   * ⚠️ 第 207 项那句「掩码还没做」说的是**首启向导**——那条路走 Node 的
   * `readline`，`output` 是 `process.stdout`，要覆盖 `_writeToOutput` 才藏得住。
   * 而这里是 Tide **自己画的** Ink 输入框，值就是一个 React prop，
   * 打成圆点是几行的事。两条路不是一回事，别把那条结论套过来。
   *
   * 只影响**显示**：`onSubmit` 拿到的仍然是原文。
   */
  mask?: boolean;
  onSubmit(text: string): Promise<CommandOutcome> | CommandOutcome;
  /** 🔴 同 `PickerRequest.onCancel`：Esc 关掉输入框时发起方必须收到一声。 */
  onCancel?(): void;
}

export type CommandOutcome =
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string }
  | { kind: "picker"; picker: PickerRequest }
  | { kind: "input"; input: InputRequest }
  /**
   * 第 158 项模板型的产物：展开好的一段文字，**当用户消息发给模型**。
   * 和 `notice` 的区别是它要进模型，不是只给人看一眼。
   */
  | { kind: "prompt"; text: string }
  /**
   * 🔴 **把一段文字追加进主输入框**（第 243 项：`/paste` 要用）。
   *
   * 和 `prompt` 的区别是**不发出去**：文字进的是输入框，用户还能接着打字、
   * 退格删掉、或者干脆 Ctrl+C 不要了。`/paste` 插的是一个图片芯片
   * （`[图片 #1 ＋42KB]`），你总得能在图后面写一句"这张图里的报错是什么意思"。
   *
   * ⚠️ **是追加不是替换**：输入框里已经打了半句话时，`/paste`
   * 不许把那半句吃掉。界面那边就是 `setInput(v => v + text)`——
   * 和 Ctrl+V 那条路**同一行代码形状**，不是另写一套。
   */
  | { kind: "insert"; text: string }
  /** `/exit`：收拾干净然后退出程序。界面收到它才动手——核心不该自己 `process.exit`。 */
  | { kind: "exit" }
  /**
   * 🔴 `/resume <id>`：**收拾干净，然后把自己重新拉起来接上那个会话**（第 212 项）。
   *
   * 和 `exit` 走同一条收摊路径（那是有意的）：会话作用域的东西**不止对话**，
   * 还有计划文件、计划模式状态、目标、检查点、待办快照、`AgentLoop` 手里那个
   * `SessionStore`、图片目录……全是在装配时按 `sessionDir` 算死的。
   * **只换对话不换这些 = 看起来接上了、实际错位**，而重新起一次
   * 每一处都会按新会话重算一遍——**漏不了，因为根本没人去"切"**。
   *
   * 界面收到它只负责退出；真正拉起自己的动作在 `app/start.ts` 收摊之后。
   */
  | { kind: "resume"; sessionId: string }
  /**
   * 🔴 第 254 项 `/reset`：**配置已经备份走了，把自己重起进首启向导**。
   *
   * 和 `resume` 同一条路（收摊 → re-exec），区别只在**不带会话 id**：
   * 配置都清空了，接上旧会话没有意义；重起之后 `needsOnboarding` 为真，
   * 向导自己就跑起来了。
   *
   * ⚠️ 为什么非得重起、不能在进程里跑向导：向导走的是 Node 的 `readline`
   * （`app/onboarding.ts`），而这会儿 stdin 归 Ink 管。两个都要原始模式的东西
   * 抢同一个 stdin，表现是按键被吞或者回显错乱。
   */
  | {
      kind: "restart";
      /**
       * 🔴 退出**之前**要先说的话（备份到哪儿去了）。
       *
       * 不能等重起之后再说：新进程是全新的一份，它压根不知道刚才备份了什么。
       * 而这句话恰恰是"后悔了怎么找回来"的唯一线索。
       */
      notice?: string;
    }
  | { kind: "none" };

/**
 * 第 158 项：命令的三种执行形态。
 */
export const CommandKind = {
  /** 本地执行：纯界面动作，就地做完（`/clear`、`/help`）。 */
  Local: "local",
  /**
   * 模板型：展开成一条消息发给模型。
   * 展开时支持内嵌执行（第 57 项）——先跑命令、把输出填进去再发。
   */
  Template: "template",
  /**
   * 分叉型：甩给子助手独立跑完、结果回填对话，不占主对话上下文。
   *
   * 🔴 **子助手层在阶段 12，所以现在一条分叉型命令都没有。**
   * 形态先立在这里，是为了阶段 12 接的时候不用回头改契约。
   */
  Fork: "fork",
} as const;
export type CommandKind = (typeof CommandKind)[keyof typeof CommandKind];

export interface SlashCommand {
  /** 不带斜杠。 */
  name: string;
  /** 一句话说明，补全菜单和 `/help` 用。 */
  summary: string;
  /**
   * 这条命令是哪来的。**只有能整组换掉的来源才需要标**（第 56 项技能热加载）。
   * 内置命令不标——它们一辈子不换。
   */
  group?: string;
  /** 第 158 项：执行形态。不写按本地型算。 */
  kind?: CommandKind;
  /**
   * 🔴 第 159 项门①·**硬隐藏**：返回 false 就当这条命令**完全不存在**——
   * 补全里没有，敲全了也认不出（会当成"未知命令"）。
   *
   * ⚠️ 这不是"补全里不显示但输全了还能跑"的半隐藏——那一档第 159 项**明确砍掉了**
   * （对单人自用没意义）。别好心把它加回来。
   *
   * 用途：一项能力还没做／没开时，对应命令不该存在。防的是第 87 项那个教训的变体——
   * 命令列在那里，一敲就报错。
   */
  available?(): boolean;
  /**
   * 第 159 项门②·**工具集门**：这些工具种类没注册的话就藏起来。
   * 防的是"用户提交了一条模型根本跑不了的命令"。
   */
  requiredTools?: readonly ToolKind[];
  run(args: string): Promise<CommandOutcome> | CommandOutcome;
}

/** 输入被路由成三种去处之一。 */
export type InputRoute =
  /** 命中了一条命令。**不进模型。** */
  | { kind: "command"; command: SlashCommand; args: string }
  /** 像命令名但没这条命令（第 34 项）。**不进模型**，参数留着方便重发。 */
  | { kind: "unknown"; name: string; args: string }
  /**
   * 🔴 第 157 项：`!` 直通命令。**直接跑，结果只入历史、不触发模型**。
   *
   * `!` 只是**敲法**——路由到这里之后它就没了，命令原文走 `command` 这个字段。
   * 决策原文：「这条不影响你怎么敲——界面上仍然是敲 `!`，
   * 只是转成消息时用字段而不是留个前缀」。
   */
  | { kind: "passthrough"; command: string }
  /** 当普通文字交给模型。 */
  | { kind: "prompt"; text: string };

/**
 * 🔴 **这里曾经只有一个正则，同时干两件不同的事——那就是 bug 的根。**
 *
 * 两个问题长得像，但答案不一样：
 *   ①「这个名字能不能**注册**成一条命令」——要能收中文，否则 `/提交` 根本没法存在
 *   ②「用户敲的这串没注册过的东西**像不像**命令名」——第 34 项的启发式，收中文会误伤
 *
 * 共用一个 ASCII 正则的后果：`.tide/skills/提交/` 让 `register()` 抛错、
 * **整个 Tide 起不来**（而文档示例用的正是 `/提交`）。拆成两个，各答各的。
 */

/**
 * ① 能不能注册。
 *
 * 🔴 **必须覆盖 `normalizeSkillName` 的全部产出**（`skills/types.ts`）——
 * 那边用 `\p{L}` 保中文，这边收不下就等于「技能加载成功但注册时炸」。
 * 改一处必须改另一处。
 */
const REGISTRABLE_NAME_SHAPE = /^[\p{L}\p{N}:_-]+$/u;

/**
 * ② 第 34 项那条启发式：**只对没注册过的输入生效**。
 *
 * 保持 ASCII 不动，理由是第 34 项原文的立场——宁可放行也不误伤正常文本。
 * 中文没有分词，`/看看这个文件` 整串会被当成一个命令名；判它「不像命令名、
 * 当普通话发给模型」比回一句"未知命令 /看看这个文件"有用得多。
 *
 * ⚠️ 已注册的命令**不走这条**（见 `routeInput`），所以 `/提交` 照常能敲出来。
 */
const LOOKS_LIKE_COMMAND_NAME = /^[A-Za-z0-9:_-]+$/;

export interface CommandRegistryOptions {
  /**
   * 第 159 项门②要问的那一句：这个工具种类注册了没有。
   * 不传就当"什么工具都在"——测试和还没接工具层的场景。
   */
  hasTool?(kind: ToolKind): boolean;
}

export class CommandRegistry {
  private readonly byName = new Map<string, SlashCommand>();
  private readonly hasTool: (kind: ToolKind) => boolean;

  constructor(options: CommandRegistryOptions = {}) {
    this.hasTool = options.hasTool ?? (() => true);
  }

  /**
   * 第 159 项那两道门。**两道都是"当它不存在"**，不是"能看见但不给跑"。
   */
  private visible(command: SlashCommand): boolean {
    if (command.available !== undefined && !command.available()) return false;
    if (command.requiredTools?.some((kind) => !this.hasTool(kind))) return false;
    return true;
  }

  /**
   * 第 56 项热加载：把某个来源的命令**整组摘掉**。
   *
   * 🔴 **重造之前必须先摘干净，顺序不能反。**
   *
   * 技能命令的名字要过第 32 项那道保留字门，而 `isReserved` 查的是
   * **已注册的全部名字**。先造后摘的话，一个技能会**把上一轮的自己**
   * 看成保留字，于是裸名当场失效、只剩限定名——**每热加载一次就退化一次**，
   * 而且表现出来只像"这个技能今天忽然要写全名了"，根本不像顺序反了。
   *
   * @returns 摘掉了几条。调用方要能把"摘了旧的却没造出新的"看出来。
   */
  removeGroup(group: string): number {
    let removed = 0;
    for (const [name, command] of [...this.byName]) {
      if (command.group === group) {
        this.byName.delete(name);
        removed += 1;
      }
    }
    return removed;
  }

  register(command: SlashCommand): this {
    if (!REGISTRABLE_NAME_SHAPE.test(command.name)) {
      // Fail loud：名字不合规的命令永远匹配不上，注册时就该炸，别等用户敲了才发现。
      throw new TideError(
        ErrorKind.Internal,
        `命令名「${command.name}」不合法：只能含文字（含中文）、数字、冒号、横线、下划线`,
      );
    }
    if (this.byName.has(command.name)) {
      throw new TideError(ErrorKind.Internal, `命令名重复注册：/${command.name}`);
    }
    this.byName.set(command.name, command);
    return this;
  }

  /** 🔴 第 159 项：被门挡住的当作不存在。 */
  get(name: string): SlashCommand | undefined {
    const command = this.byName.get(name);
    if (command === undefined || !this.visible(command)) return undefined;
    return command;
  }

  /** 按注册顺序列出**可见的**。补全菜单和 `/help` 用。 */
  list(): SlashCommand[] {
    return [...this.byName.values()].filter((c) => this.visible(c));
  }

  /**
   * 🔴 第 32 项的门：这个名字是不是内置保留字。
   * 阶段 11 注册技能命令之前必须问一遍——撞上了要自动改名成「作用域:名字」，
   * 不许顶掉内置命令。
   *
   * ⚠️ 这里看的是**全部已注册的名字，包括被第 159 项两道门藏起来的**。
   * 保留字是名字层面的约定：`/mcp` 现在藏着（MCP 还没做），但不能让一个技能占掉这个名字——
   * 等 MCP 做出来那天就撞车了。
   */
  isReserved(name: string): boolean {
    return this.byName.has(name);
  }

  route(text: string): InputRoute {
    return routeInput(text, this);
  }
}

/**
 * 把用户敲的一行字路由到该去的地方。
 *
 * 抽成自由函数是为了能脱开注册表单独测——第 34 项那套判断顺序是这里最容易写错的部分。
 */
export function routeInput(text: string, registry: CommandRegistry): InputRoute {
  /**
   * ── 🔴 第 157 项：`!` 直通命令 ──
   *
   * 和斜杠命令一样**只认句首**（第 33 项）：开头有空格就不算。
   *
   * 🔴 **`!` 在这里就被吃掉了，绝不留在文本里往下传。**
   * 决策原文定的是「是不是直通走**消息的元数据字段**，文本通道里不存在 `!` 约定」，
   * 好处很实在：不会跟正文里以感叹号开头的句子打架，
   * 第 37 项那个插话队列重放时也能精确识别。
   *
   * 只认半角 `!`：全角 `！` 是中文标点，`！这也太离谱了` 是一句正常的话。
   */
  if (text.startsWith("!")) {
    const command = text.slice(1).trim();
    // 光敲一个 `!`（或者后面全是空白）没有可跑的东西——当普通文字，别报一个空命令。
    if (command === "") return { kind: "prompt", text };
    return { kind: "passthrough", command };
  }

  // 第 33 项：**只认句首**。开头有空格就不算命令了——
  // "看看 /etc/hosts 这个文件" 里的斜杠永远是普通字符。
  if (!text.startsWith("/")) return { kind: "prompt", text };

  const match = /^\/(\S*)(?:\s+([\s\S]*))?$/.exec(text);
  if (match === null) return { kind: "prompt", text };

  const name = match[1] ?? "";
  const args = (match[2] ?? "").trim();
  if (name === "") return { kind: "prompt", text };

  /**
   * ── 第 0 步：**注册表里真有这一条** → 直接走它 ──
   *
   * 🔴 这一步必须排在**所有**启发式之前，包括第 34 项第 1 步那个路径检查。
   *
   * 两个理由：
   *   ① `/提交` 这类中文命令名不合第 34 项那条 ASCII 字符集启发式，
   *      排在它后面就会被判成"不像命令名"、当普通话发给模型——技能注册了却敲不出来。
   *   ② **Windows 上 `/model` 会被 `C:\model` 这个目录顶掉**：`existsSync("/model")`
   *      在 Windows 下解析成当前盘的根目录、而且大小写不敏感。
   *      `model`／`init`／`plan`／`clear` 全是常见的顶层目录名——
   *      仓库里恰好有一个同名文件夹，对应的命令就**安静地敲不出来了**。
   *
   * "注册表里真有这一条" 是比"磁盘上有个同名东西"更硬的证据：
   * 前者是用户／技能显式注册的，后者只是碰巧撞名。
   */
  const exact = registry.get(name);
  if (exact !== undefined) return { kind: "command", command: exact, args };

  /**
   * ── 第 0.5 步：中文标点紧跟命令名 ──
   *
   * 🔴 `/compact，然后继续` 曾经**整句掉进模型**：`\S*` 把
   * `compact，然后继续` 整个当成命令名，匹配不上任何命令，也不合 ASCII 字符集，
   * 于是当普通文字发出去——用户以为压缩了，其实一次都没压。
   *
   * 中文没有"标点后面加空格"的习惯，这个形态在中文使用里是常态。
   * `input/mentions.ts` 早就为同一件事排过全角字符集，这里**共用那一份**，
   * 不再各写各的（审查点名的"同一问题两种处理"）。
   *
   * ⚠️ 只在**截短之后真的命中一条命令**时才改判——不然会把
   * `/一段普通的中文话，里面带斜杠` 误判成命令。宁可不认，不许乱认。
   */
  const cut = name.search(new RegExp(`[${CJK_SENTENCE_PUNCTUATION}]`));
  if (cut > 0) {
    const shortName = name.slice(0, cut);
    const shortCommand = registry.get(shortName);
    if (shortCommand !== undefined) {
      const tail = name.slice(cut);
      const merged = args === "" ? tail : `${tail} ${args}`;
      return { kind: "command", command: shortCommand, args: merged.trim() };
    }
  }

  // ── 第 34 项第 1 步：真实存在的文件路径 → 放行 ──
  // 放在这里是有道理的：路径长什么样是没法穷举的，
  // "它真的在磁盘上" 是比任何**字符集**规则都硬的证据。
  // （但比不过上面那条"注册表里真有"，见第 0 步。）
  if (looksLikeExistingPath(`/${name}`)) return { kind: "prompt", text };

  // ── 第 34 项第 2 步：像不像命令名（**只管没注册过的**） ──
  if (!LOOKS_LIKE_COMMAND_NAME.test(name)) {
    // 第 3 步：不像（含斜杠、点、中文之类）→ 当普通文字给模型。
    return { kind: "prompt", text };
  }

  const command = registry.get(name);
  if (command === undefined) {
    // 像命令名但没这条 → 报未知命令，**不进模型**，参数留着方便改一改重发。
    return { kind: "unknown", name, args };
  }
  return { kind: "command", command, args };
}

function looksLikeExistingPath(candidate: string): boolean {
  try {
    return existsSync(candidate);
  } catch {
    // 路径判断失败不该把输入卡住——当它不是路径，走后面的字符集判断。
    return false;
  }
}

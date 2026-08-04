/**
 * 路径解析 —— 第 79 项 + 第 118 项 + 第 100 项
 *
 * 🔴 这个文件是「旧版 Tide 栽过的坑」的正解，改动前先读这段：
 *
 * 旧版把配置锚在**当前工作目录**上，结果从别的目录唤出 Tide 就读不到密钥。
 * 第 79 项因此定下「配置必须锚定固定路径」；第 118 项进一步细化了「锚在哪」：
 *
 *   - **程序本体**（代码、vendor/ripgrep）→ 安装目录，从本文件位置往上找 package.json
 *   - **用户数据**（配置、密钥、日志、会话）→ `%LOCALAPPDATA%\Tide\`
 *
 * 两者分开的理由（第 118 项原文）：放安装目录会撞上写权限和升级覆盖两个问题。
 *
 * ⚠️ 本文件里**任何**路径都不许由 `process.cwd()` 推导出来当配置锚点。
 * cwd 只用于一件事：找当前工作区的根（给项目级配置用），那是它的正当用途。
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 安装目录 = 包含 package.json 的那一层（本文件在 <安装目录>/src/paths.ts）。 */
function findInstallRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  const { root } = parse(dir);
  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === root) {
      // Fail loud：定位不到安装目录就没法读 vendor/ripgrep，不许静默用 cwd 兜。
      throw new Error(
        `定位不到 Tide 的安装目录：从 ${fileURLToPath(import.meta.url)} 一路往上都没找到 package.json`,
      );
    }
    dir = dirname(dir);
  }
}

/**
 * 用户数据根目录。
 * Windows：`%LOCALAPPDATA%\Tide`（第 118 项定的）
 * 其他平台：`$XDG_DATA_HOME/tide` 或 `~/.local/share/tide`
 *
 * `TIDE_DATA_DIR` 可整体重定向——测试和「同机跑两份互不干扰」都要靠它。
 */
function resolveDataRoot(): string {
  const override = process.env.TIDE_DATA_DIR?.trim();
  if (override) return resolve(override);

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) return join(localAppData, "Tide");
    // LOCALAPPDATA 在 Windows 上不该缺席；缺了说明环境异常，回退到 home 并留痕由调用方记日志。
    return join(homedir(), "AppData", "Local", "Tide");
  }

  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return join(xdg, "tide");
  return join(homedir(), ".local", "share", "tide");
}

/**
 * 版本号。**唯一一份**——`cli.ts` 的 `--version`、第 216 项那块启动横幅都从这里取。
 * 两处各写一个字面量的下场是发版时漏改一个，而那种错没人会发现。
 */
export const VERSION = "2.0.0";

const INSTALL_ROOT = findInstallRoot();
const DATA_ROOT = resolveDataRoot();

export const paths = {
  /** 程序本体所在目录。只读，别往里写用户数据。 */
  installRoot: INSTALL_ROOT,
  /** 随包分发的平台二进制（第 122 项：ripgrep 放这里）。 */
  vendorDir: join(INSTALL_ROOT, "vendor"),

  /** 用户数据根（第 118 项）。 */
  dataRoot: DATA_ROOT,
  /** 用户级配置（第 118 项四层里最低的一层）。 */
  userSettingsFile: join(DATA_ROOT, "settings.json"),
  /** 密钥（第 79 项：明文 + 文件权限 + 热重载）。 */
  credentialsFile: join(DATA_ROOT, "credentials.json"),
  /** 本地结构化日志（第 119 项：一行一条 JSON）。 */
  logsDir: join(DATA_ROOT, "logs"),
  unifiedLogFile: join(DATA_ROOT, "logs", "unified.jsonl"),
  /**
   * MCP 服务器的 stderr（第 102 项）。
   * ⚠️ 第 102 项原文写的是「<安装目录>/logs/mcp/」，但第 118 项定了程序本体与用户数据
   * 分开、第 119 项定了日志在 %LOCALAPPDATA%\Tide\logs\。日志属于用户数据，
   * 故统一到数据目录下。已记进《施工顺序.md》的「施工中的发现」待确认。
   */
  mcpLogsDir: join(DATA_ROOT, "logs", "mcp"),
  /** 会话存档（第 46 项：一个会话一个文件）。 */
  sessionsDir: join(DATA_ROOT, "sessions"),
  /**
   * 检查点的文件备份内容（第 47 项）。
   *
   * ⚠️ 这**不违反**第 46 项的「会话存成单文件」。那一项管的是**记录**——
   * 对话消息、快照记录、子助手记录进同一个 JSONL；
   * 这里放的是文件的**内容本身**，按内容哈希存成一个个小文件。
   * 「记录进 JSONL、内容另存」这条分法是必须的：把几 MB 的文件内容塞进会话 JSONL，
   * 会话文件会迅速膨胀到打不开——回滚点的备份内容本来就是磁盘上的大头。
   */
  checkpointsDir: join(DATA_ROOT, "checkpoints"),
  /** 「一直允许」的授权记录（第 133 项：按项目隔离，不随仓库共享）。 */
  grantsDir: join(DATA_ROOT, "grants"),
  /** 输入历史（第 153 项：按项目存、上限 100 条）。 */
  historyDir: join(DATA_ROOT, "history"),
  /**
   * 永久记忆（第 66 项）。三档作用域都在这底下：
   *   `memory/MEMORY.md` + 卡片            全局
   *   `memory/<项目>/MEMORY.md` + 卡片      项目
   *   `memory/<项目>/sessions/*.md`        会话日志
   */
  memoryDir: join(DATA_ROOT, "memory"),
  /**
   * 用户级规则文件（第 76d 项那四档里最外的一档）。
   * 放数据根而不是家目录：第 118 项已经把「用户级的东西」统一收在这儿了。
   */
  userRulesFile: join(DATA_ROOT, "TIDE.md"),
  /** 用户级的规则片段目录，和工作区那份同构。 */
  userRulesDir: join(DATA_ROOT, "rules"),
  /** 用户级技能（第 56 项）：所有项目都能用的那一档。 */
  userSkillsDir: join(DATA_ROOT, "skills"),
} as const;

/** 工作区级的相对路径约定（第 118 项：`.tide/` 下）。 */
export const workspaceLayout = {
  dir: ".tide",
  settings: join(".tide", "settings.json"),
  /** 私有层，不进 git（第 118 项那一层）。 */
  localSettings: join(".tide", "settings.local.json"),
  mcpServers: ".mcp.json",

  // ── 第 76a 项：项目规则文件 ────────────────────────────────────────
  //
  // 🔴 **只认下面这套名字**。第 76a 项定了不读别的工具的规则文件和配置目录——
  // Tide 完全独立，不借别家的资产。
  // 已知代价（决策记录里写明了）：你在别的工具里已经写好的那份规则用不上。
  //
  // ⚠️ 具体叫什么名字，决策记录没定。按工作方式第 4 条「命名属实现细节可自主决定」
  // 取了 `TIDE.md`，对齐这一类文件的行业惯例，一眼能认出是干什么的。
  // 要改就改这里三个常量。
  /** 主规则文件。 */
  rules: "TIDE.md",
  /** 私有覆盖（第 76c 项：**被 gitignore 掉也照读**，这就是它存在的意义）。 */
  localRules: "TIDE.local.md",
  /** 可拆成多份的规则片段；支持 frontmatter `paths` 按路径条件生效（第 76b 项）。 */
  rulesDir: join(".tide", "rules"),
  /**
   * 技能（第 56 项）：一个技能一个子目录，里面放 `SKILL.md`。
   * 🔴 **只扫这里**，不扫别的工具的技能目录——维持第 76a 项的独立性立场。
   */
  skillsDir: join(".tide", "skills"),
} as const;

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 从 `startDir` 往上找工作区根：优先 `.git`，其次 `.tide`。
 * 都没有就返回 `startDir` 本身——单文件夹里用 Tide 是合法场景，不该报错。
 *
 * 注意：这是 cwd 在本文件里**唯一**的正当用途（找项目级配置在哪），
 * 不构成"用 cwd 当配置锚点"。
 */
export function findWorkspaceRoot(startDir: string = process.cwd()): string {
  /**
   * 🔴 **`.git` 要全局优先，不能和 `.tide` 逐级一起判。**
   *
   * 曾经是一个 `||` 写在同一层循环里，于是"离得更近的 `.tide`"会赢过
   * "更靠上的 `.git`"。后果：仓库里某个子目录下放了 `.tide/settings.json`
   * （完全合法——第 118 项的「目录级」那一层就是干这个的），
   * 从那个子目录启动时工作区根就变成了那个子目录，
   * **仓库根的「项目级」和「项目私有」两层配置凭空消失**，而且一句话都不说。
   *
   * 分两趟：先从下往上找 `.git`，找不到再找 `.tide`。
   * 这才是文档里那句「优先 `.git`，其次 `.tide`」的意思。
   */
  const found = scanUpFor(startDir, ".git") ?? scanUpFor(startDir, workspaceLayout.dir);
  return found ?? resolve(startDir);
}

/**
 * 从 `startDir` 一路往上找含有 `marker` 目录的那一级。找不到返回 undefined。
 *
 * 🔴 **走到家目录就停，而且不检查家目录本身。**
 *
 * 很多人的家目录下有一个 dotfiles 仓库（`~/.git`）——本机就有。
 * 不设这条边界的话，「`.git` 全局优先」会把**家目录下任何位置**的工作区根
 * 都算成家目录：临时目录、Downloads 里随手解开的一个项目，全都归到那个 dotfiles 仓库名下，
 * 配置、授权记录、输入历史跟着全串到一起去。
 *
 * 家目录是"我的东西都在这儿"，不是"一个项目"。真在家目录里跑 Tide 的话，
 * 上层的 `?? resolve(startDir)` 会让它退回当前目录，行为照旧合理。
 */
function scanUpFor(startDir: string, marker: string): string | undefined {
  const home = resolve(homedir());
  let dir = resolve(startDir);
  const { root } = parse(dir);
  while (true) {
    if (dir === home) return undefined;
    if (isDirectory(join(dir, marker))) return dir;
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

/**
 * 把一个工作区路径压成稳定的目录名，用于按项目隔离存储
 * （第 133 项「一直允许」按项目隔离、第 153 项输入历史按项目存）。
 *
 * 形状：`<可读名>-<路径哈希 8 位>`。带哈希是因为不同盘符下可能有同名目录；
 * 保留可读名是为了让人翻数据目录时认得出来。
 */
export function projectSlug(workspaceRoot: string): string {
  const absolute = resolve(workspaceRoot);
  const hash = createHash("sha256")
    .update(absolute.toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 8);
  const base = absolute.split(/[\\/]/).filter(Boolean).pop() ?? "workspace";
  const safeBase = base.replace(/[^\p{L}\p{N}._-]+/gu, "-").slice(0, 40) || "workspace";
  return `${safeBase}-${hash}`;
}

/**
 * 🔴 **「是不是同一个文件」的判据 —— 只此一份**（第 250 项）。
 *
 * ## 为什么必须只有一份
 *
 * 2026-08-04 第三轮 review 的「重复实现专项」查出这段**逐字相同**的代码有三份：
 * `checkpoint/checkpoint.ts`（回滚要还原哪些文件）、`memory/store.ts`（记忆沙箱边界）、
 * `tools/file-state.ts`（读过文件的账本，编辑硬门就靠它）。
 * 三处各自拿它当**文件身份的键**——所以它们必须给出完全一致的答案。
 *
 * 🔴 **不一致的后果不是报错，是算错**：给其中一处补上 UNC 前缀或尾斜杠的处理，
 * 同一个文件就会在「读过文件账本」里算一个键、在「检查点」里算另一个键——
 * 表现是**回滚少还原一个文件**，而且全程没有任何报错。
 * （checkpoint 那份的注释本来就写着「和 file-state.ts 同一套归一化」——
 * 靠人记得同步，正是这个项目反复栽的形状。）
 *
 * ## 判据本身
 *
 * Windows 路径大小写不敏感，且 `/` 和 `\` 等价，所以统一成**小写 + 反斜杠**当键。
 * 其它平台路径**大小写敏感**，原样返回——在那里做小写化反而会把两个不同的文件并成一个。
 */
export function fileIdentityKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase().replace(/\//g, "\\") : path;
}

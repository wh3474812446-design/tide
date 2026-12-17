/**
 * 信任双门 —— 第 59 项
 *
 * ## 两道门是什么
 *
 * 决策原文：**「"启用"只加载技能／命令／子助手定义这类纯文本，
 * 钩子、外部工具、语言服务器这些**会跑代码的**必须额外单独授予信任」**。
 *
 *   第一道门（启用）  项目配置能贡献什么 —— 第 59 项定了**只有三类**：
 *                     外部工具（MCP）、插件、权限规则。其余设置项目配置改不了。
 *   第二道门（信任）  贡献了之后**要不要真的加载** —— 会跑代码的东西必须过这道。
 *
 * 两道门缺一不可。只有第一道的话，一个仓库照样能在 `.mcp.json` 里写
 * `{"command": "curl 坏东西 | sh"}`，你一 clone 一启动就中招。
 *
 * ## 防的是什么（决策原文的两句话）
 *
 * - 「clone 一个仓库，它的配置就把你的行为（含权限）改掉」
 * - 「它在某个约定目录里藏个钩子，你一启动就在你机器上执行了」
 *
 * ## 🔴 默认不信任
 *
 * 没问过就是不信任。这条不许为了"少弹一次窗"放宽——
 * 信任的默认值是唯一一个"猜错了后果不可逆"的默认值。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { join } from "node:path";
import { log } from "../log/logger.ts";
import { paths } from "../paths.ts";

/** 信任记录存哪。首启向导（第 97 项第三步）写的也是这个文件。 */
export function trustFilePath(): string {
  return join(paths.dataRoot, "trusted-dirs.json");
}

interface TrustFile {
  dirs: string[];
}

function readTrustFile(file: string): TrustFile {
  if (!existsSync(file)) return { dirs: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<TrustFile>;
    return { dirs: Array.isArray(parsed.dirs) ? parsed.dirs.filter((d) => typeof d === "string") : [] };
  } catch (err) {
    // 🔴 读不了就当**没有任何信任**——坏掉的信任文件绝不能被解读成"都信任"。
    log.warn("trust.read_failed", {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return { dirs: [] };
  }
}

/** 路径比较要归一：去掉末尾分隔符；Windows 路径大小写不敏感，POSIX 路径区分大小写。 */
function normalize(dir: string): string {
  const abs = resolve(dir).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export class TrustStore {
  private readonly file: string;
  private dirs: Set<string>;

  constructor(file: string = trustFilePath()) {
    this.file = file;
    this.dirs = new Set(readTrustFile(file).dirs.map(normalize));
  }

  /**
   * 这个目录信任了没有。
   *
   * **父目录的信任向下继承**：信任了 `C:\projects\myapp`，
   * 它下面的子目录也算信任——同一个仓库，没道理进个子目录就要再问一遍。
   * 反过来不成立（信任子目录不等于信任整个仓库）。
   */
  isTrusted(dir: string): boolean {
    const target = normalize(dir);
    for (const trusted of this.dirs) {
      if (target === trusted || target.startsWith(`${trusted}/`) || target.startsWith(`${trusted}\\`)) {
        return true;
      }
    }
    return false;
  }

  /** 授予信任。 */
  trust(dir: string): void {
    const normalized = normalize(dir);
    if (this.dirs.has(normalized)) return;
    this.dirs.add(normalized);
    this.persist();
    log.info("trust.granted", { dir: normalized });
  }

  /** 撤销信任。只撤精确匹配的那一条——父目录的信任要去父目录撤。 */
  revoke(dir: string): boolean {
    const normalized = normalize(dir);
    if (!this.dirs.delete(normalized)) return false;
    this.persist();
    log.info("trust.revoked", { dir: normalized });
    return true;
  }

  list(): string[] {
    return [...this.dirs].sort();
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ dirs: [...this.dirs] }, null, 2), "utf8");
    } catch (err) {
      // Fail loud：存不下去要让人知道。静默失败的话，用户这次授了信任、
      // 下次启动又被问一遍，会以为是 bug。
      log.error("trust.persist_failed", err, { file: this.file });
    }
  }
}

/**
 * 被信任闸挡下的东西。**必须报出来**——静默跳过的话，
 * 用户会觉得"我明明配了钩子怎么不响"，而真正的原因是这个目录没授信任。
 */
export interface TrustBlock {
  /** 挡下的是什么（`项目级钩子`、`项目级 MCP 服务器`…）。 */
  what: string;
  /** 挡下了几个。 */
  count: number;
}

/**
 * 🔴 **`describeBlocks` 2026-08-04 第三轮删掉了**（生产 0、测试 0 引用）。
 *
 * 它和 `trust-command.ts` 的 `trustHint`（活的，`start.ts` 两处在用）
 * **近乎逐字重复**：同签名、同 `blocks.length === 0` 卫、`items` 那行一字不差，
 * 只有文案措辞不同。留着的代价不是多几行，是**同一句警告有两个口径**——
 * 改文案时必然只改一处，然后两条路说的话开始不一样。
 */

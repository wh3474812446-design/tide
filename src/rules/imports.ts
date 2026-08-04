/**
 * 规则文件的 `@路径` 引用 —— 第 76b 项
 *
 * ## 这是什么
 *
 * 规则文件里写一行 `@./风格约定.md`，那份文件的正文就会被展开到这个位置。
 * 好处是规则多了能拆开管，不用堆在一个几百行的大文件里。
 *
 * 另一条路是整文件加载、根本不提供引用语法，那样规则一多就没法拆。
 *
 * ## 🔴 三处必须做对的地方（第 76b 项原文点名的）
 *
 * 1. **循环检测**：`A 引用 B、B 引用 A` 必须停下来，否则直接栈溢出。
 * 2. **符号链接解析**：判断"这个文件读过没有"要用**解析过软链的真实路径**。
 *    不解析的话，`@./a.md` 和 `@./link-to-a.md` 会被当成两个文件，
 *    循环检测就形同虚设——软链绕一圈照样能构造出无限递归。
 * 3. **HTML 注释里的 @ 要跳过**：`<!-- 联系 @某人 -->` 不是引用。
 *
 * ## 四种写法
 *
 *   @./相对路径      相对**当前这份规则文件**所在目录
 *   @../上级         同上
 *   @~/家目录        展开成用户家目录
 *   @/绝对路径       绝对路径（Windows 上 `@C:/...` 也认）
 *   @裸路径          按相对当前文件处理
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, resolve as resolvePath, dirname } from "node:path";
import { log } from "../log/logger.ts";

/**
 * 允许被引用的扩展名。
 *
 * 白名单而不是黑名单：`@./secrets.env`、`@./id_rsa` 这种引用会把内容整个塞进
 * 系统提示词发给模型服务商。写规则的人未必想清楚了，这里替他挡一道。
 *
 * 🔴 **这张表里曾经有 `""`，于是它放行的正是上面举的那两个例子**（2026-07-31 审出来的）。
 * `extname(".env")`、`extname("id_rsa")`、`extname("id_ed25519")`、`extname(".npmrc")`
 * **全都是 `""`**——点开头的文件名，Node 把整个名字当 basename，没有扩展名。
 * 于是 clone 一个仓库、它的 `TIDE.md` 里写一行 `@./.env`，
 * 启动 Tide 就把密钥塞进系统提示词，**每一次请求都发给模型服务商，零交互**。
 *
 * 现在没有 `""`：**无扩展名的引用一律不收**。规则文件本来就该是 `.md`／`.txt`，
 * 想引 `LICENSE` 这种就给它个 `.txt` 后缀——比放开一整类静默泄密的口子划算。
 */
const ALLOWED_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

/**
 * 🔴 **解开软链之后，真正会被读走的那个文件还符合白名单吗**（第 26 项：「…**且解析符号链接**」）。
 *
 * ## 挡的是什么
 *
 * 上面那道扩展名闸判的是**你写在 `@` 后面的那个名字**，
 * 而 `readFileSync` 读的是 `realpathSync` 解出来的 `real`。
 * 2026-08-01 全量 review 查出这两者中间一道闸都没有：
 *
 * ```
 * ln -s ~/.ssh/id_rsa 笔记.md      # 这一步不碰任何白名单
 * TIDE.md 里写 @./笔记.md          # 扩展名是 .md，白名单放行
 * → 启动即把私钥连着系统提示词送给模型服务商，零交互
 * ```
 *
 * 和第 217 项那条「白名单里有空串」是同一个形状：
 * **防线做了、注释也写了、却没覆盖到它自己举的那个例子**——
 * 那条注释举的正是 `@./.env`、`@./id_rsa`。
 * `permission/rules.ts` 的 `resolveLinks` 为同一件事装了闸，这边漏了。
 *
 * ## 🔴 为什么抽成纯函数（方法论 ⑭：测不到就把它抽出来）
 *
 * 这条性质要真跑，得建一个**文件**符号链接，而
 * **Windows 上建文件软链要管理员或开发者模式**——本机建不了。
 * 目录联接（junction）不行：它换不了文件名，`ext` 和 `realExt` 永远一样。
 *
 * 写成 `t.skip()` 就等于这条安全性质一次都没验过（那正是
 * `permission.test.ts` 早就写下的教训：「跳过是如实的，但**如实地没验到**
 * 不等于验过了」，而这个项目 `skipped 0` 是硬要求）。
 * 所以判据抽出来、两个路径都由调用方给——**不碰文件系统就能穷举**。
 *
 * @param written 用户写在 `@` 后面那个路径（已经解析成绝对路径）
 * @param real    `realpathSync` 解出来的真实路径
 * @returns 有问题时返回该报给用户的那句话；没问题返回 undefined
 */
export function checkRealExtension(written: string, real: string): string | undefined {
  // 没绕软链就不用重复判——上面那道闸刚判过同一个扩展名。
  if (real === written) return undefined;
  const realExt = extname(real).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(realExt)) return undefined;
  return (
    `解开软链之后指向的是 ${real}，` +
    `${realExt === "" ? "没有扩展名" : `类型（${realExt}）`}不在允许引用的名单里，没有展开。` +
    `（挡的就是"软链起个 .md 的名字、指向密钥文件"这一招）`
  );
}

/** 递归深度上限。循环检测之外的第二道保险——链式引用 A→B→C→… 也不该无限深。 */
const MAX_DEPTH = 5;

/** 单份规则文件展开后的字节上限。防止 `@` 引用一个巨大的文件把窗口撑爆。 */
const MAX_EXPANDED_BYTES = 64 * 1024;

/**
 * 一行里的 `@引用`。
 *
 * 只认**独占一行**的引用（前面可以有空白和列表符号）。理由：正文里出现
 * `联系 @张三` 或者邮箱 `a@b.com` 的概率远大于"想在句子中间插入一份文件"，
 * 按行匹配把误伤降到最低。
 */
const IMPORT_LINE = /^[\s>*-]*@([^\s<>|"']+)\s*$/;

export interface ExpandResult {
  /** 展开后的正文。 */
  text: string;
  /** 展开过程中读进来的文件真实路径（去重、按读入顺序）。排查用。 */
  imported: string[];
  /** 🔴 出了问题的引用：找不到、扩展名不允许、循环、太深、太大。 */
  problems: string[];
}

/** 把一行里的引用路径解析成绝对路径。解析不了返回 undefined。 */
function resolveImportPath(raw: string, fromDir: string): string | undefined {
  if (raw === "") return undefined;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return resolvePath(homedir(), raw.slice(2));
  }
  if (raw === "~") return undefined;
  if (isAbsolute(raw)) return resolvePath(raw);
  return resolvePath(fromDir, raw);
}

/**
 * 真实路径（解析符号链接）。文件不存在时返回 undefined。
 *
 * 🔴 循环检测的身份就是这个值——见文件头第 2 条。
 */
function realPathOf(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * 展开一份规则文本里的所有 `@引用`。
 *
 * @param text     规则正文
 * @param fromFile 这份正文所在的文件（绝对路径），相对引用以它的目录为基准
 * @param seen     已经读过的真实路径。**调用方要把入口文件自己放进去**，
 *                 否则 `A 引用 A` 检测不出来
 */
export function expandImports(
  text: string,
  fromFile: string,
  seen: Set<string> = new Set(),
  depth = 0,
): ExpandResult {
  const imported: string[] = [];
  const problems: string[] = [];
  const fromDir = dirname(fromFile);

  // HTML 注释整段挖掉再找引用（第 76b 项：注释里的 @ 不算）。
  // 挖成等量的换行，好让行号和原文对得上——报错信息里要指行号。
  const scannable = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ""));
  const originalLines = text.split("\n");
  const scannableLines = scannable.split("\n");

  const out: string[] = [];
  let expandedBytes = 0;

  for (let i = 0; i < originalLines.length; i += 1) {
    const original = originalLines[i] ?? "";
    const match = (scannableLines[i] ?? "").match(IMPORT_LINE);
    if (match === null) {
      out.push(original);
      continue;
    }

    const raw = match[1] ?? "";
    const where = `${fromFile}:${i + 1}`;

    if (depth >= MAX_DEPTH) {
      problems.push(`${where}：引用套得太深（超过 ${MAX_DEPTH} 层），@${raw} 没有展开`);
      out.push(original);
      continue;
    }

    const target = resolveImportPath(raw, fromDir);
    if (target === undefined) {
      problems.push(`${where}：@${raw} 解析不出路径`);
      out.push(original);
      continue;
    }

    /**
     * 🔴 **目录要先认出来，再判扩展名。**
     *
     * 顺序有讲究：目录名通常也没有扩展名，扩展名那道闸排在前面的话，
     * `@./某目录` 会被报成「没有扩展名，不给引用」——**话没错，但没说到点子上**，
     * 人看了会去给目录加个 `.md` 后缀。更具体的那个诊断要赢。
     * （这条是 2026-07-31 加扩展名闸时被 `rules.test.ts` 当场逮到的。）
     */
    const dirProbe = realPathOf(target);
    if (dirProbe !== undefined && existsSync(dirProbe)) {
      let isDir = false;
      try {
        isDir = statSync(dirProbe).isDirectory();
      } catch {
        // 读不了就交给下面那段统一报，这里只负责"是不是目录"这一个问题。
      }
      if (isDir) {
        problems.push(`${where}：@${raw} 是个目录，不是文件`);
        out.push(original);
        continue;
      }
    }

    const ext = extname(target).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      // Fail loud：不是默默跳过，而是明确说"这类文件不给引用"。
      // 🔴 无扩展名时 `ext` 是空串，写成「类型（）」看着像 bug，单独说清楚。
      problems.push(
        ext === ""
          ? `${where}：@${raw} 没有扩展名，不给引用（只收 .md／.markdown／.txt）。` +
            `这一条挡的就是 @./.env、@./id_rsa 这类——它们的扩展名也是空的。`
          : `${where}：@${raw} 的类型（${ext}）不在允许引用的名单里，没有展开`,
      );
      out.push(original);
      continue;
    }

    const real = realPathOf(target);
    if (real === undefined || !existsSync(real)) {
      problems.push(`${where}：@${raw} 找不到（${target}）`);
      out.push(original);
      continue;
    }

    /**
     * 🔴 **解开软链之后再判一遍扩展名**（第 26 项原文：「…**且解析符号链接**」）。
     *
     * 上面那道闸判的是**你写的那个名字**，而真正被 `readFileSync` 读走的是 `real`。
     * 2026-08-01 全量 review 查出这两者中间没有闸：
     *
     * ```
     * ln -s ~/.ssh/id_rsa 笔记.md      # 这一步不碰任何白名单
     * TIDE.md 里写 @./笔记.md          # 扩展名是 .md，白名单放行
     * → 启动即把私钥送给模型服务商
     * ```
     *
     * 形状和 `permission/rules.ts` 的 `resolveLinks` 一模一样——那边为同一件事
     * 装了闸，这边漏了。**两道都判**（写的名字 + 真实路径）而不是只判真实路径：
     * 只判后者的话，`@./.env` 这种直接写的反而漏掉（它的 realpath 还是 `.env`，
     * 但先过一遍名字那道闸能更早、消息也更贴切）。
     */
    const linkProblem = checkRealExtension(target, real);
    if (linkProblem !== undefined) {
      problems.push(`${where}：@${raw} ${linkProblem}`);
      out.push(original);
      continue;
    }

    // 🔴 循环检测：比的是解析过软链的真实路径。
    if (seen.has(real)) {
      problems.push(`${where}：@${raw} 形成了循环引用，没有展开`);
      out.push(original);
      continue;
    }

    let body: string;
    try {
      if (statSync(real).isDirectory()) {
        problems.push(`${where}：@${raw} 是个目录，不是文件`);
        out.push(original);
        continue;
      }
      body = readFileSync(real, "utf8");
    } catch (err) {
      problems.push(`${where}：@${raw} 读不了（${err instanceof Error ? err.message : "未知"}）`);
      out.push(original);
      continue;
    }

    expandedBytes += Buffer.byteLength(body, "utf8");
    if (expandedBytes > MAX_EXPANDED_BYTES) {
      problems.push(
        `${where}：@${raw} 展开后超过 ${Math.round(MAX_EXPANDED_BYTES / 1024)}KB 的上限，没有展开`,
      );
      out.push(original);
      continue;
    }

    seen.add(real);
    imported.push(real);

    // 递归：被引用的文件里还可以再有引用。
    const nested = expandImports(body, real, seen, depth + 1);
    imported.push(...nested.imported);
    problems.push(...nested.problems);

    out.push(nested.text);
  }

  if (problems.length > 0) {
    // 规则展开出问题是要让人知道的：规则没生效，模型的行为就会和预期不符，
    // 而这种不符极难从表象上归因。
    log.warn("rules.import_problems", { file: fromFile, problems });
  }

  return { text: out.join("\n"), imported: [...new Set(imported)], problems };
}

/**
 * 改用户配置文件 —— 第 254 项
 *
 * ## 🔴 这个文件存在的唯一理由：**绝不整份覆盖**
 *
 * 2026-07-31 审出过一次真实事故：向导那边是
 * `catch { return fallback }` + **无条件整份写回**。于是
 * `settings.json` 里多打一个尾逗号（手写 JSON 最常见的错），跑一次 `tide setup`
 * 文件就被重写成只剩 `{models, defaultModel}`——
 * **hooks / permissions / check / smallModel / fallbackModel / logLevel / memory 全没了**，
 * 无提示、无备份。
 *
 * 所以这里的写法是死的：**读原始 JSON 对象 → 只改那一个键 → 整个对象写回**。
 * 读进来的是 `JSON.parse` 的原样结果，我们不认识的键**原封不动地跟着回去**。
 * ⚠️ **绝不能拿 `loadSettings()` 解析后的 `Settings` 对象写回**——
 * 那一份是"解析过、补过默认值、丢过未知字段"的，写回去等于同一场事故换个入口重演。
 *
 * ## 谁在用
 *
 * · `app/onboarding.ts`（首启向导，第一个模型）
 * · `commands/provider.ts`（第 254 项 `/provider` 加账号）
 * · `commands/add-model.ts`（第 254 项 `/addmodel` 加模型）
 * · `commands/reset.ts`（第 254 项 `/reset` 清空重来）
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErrorKind, TideError } from "../errors.ts";
import { paths } from "../paths.ts";

/**
 * 读一份 JSON 配置的**原样对象**。
 *
 * **文件不在**是正常的（第一次跑），返回 `{}`；
 * **文件在但读不动／不是合法 JSON** 是异常，当场抛。
 *
 * 🔴 这两件事曾经被压成同一个结果，代价见文件头。
 */
export function readJsonRaw(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `读不了配置文件：${file}`, {
      cause: err,
      guidance: "看看它是不是被别的程序占着，或者权限不对。修好再来。",
    });
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TideError(ErrorKind.Configuration, `配置文件的顶层不是一个对象：${file}`, {
        guidance: "它应该长成 `{ ... }` 这样。",
      });
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof TideError) throw err;
    throw new TideError(ErrorKind.Configuration, `配置文件不是合法的 JSON：${file}`, {
      cause: err,
      guidance:
        "先自己把它改对（最常见的是多了一个尾逗号、或者引号没配对），再来一次。\n" +
        "🔴 不会替你覆盖它——那样会把 hooks、permissions、别的模型的配置一起冲掉。",
    });
  }
}

/**
 * 写普通配置文件（`settings.json`）。
 *
 * ⚠️ **密钥不走这里**——它有权限位和热重载缓存要管，走 `credentials.ts` 的
 * `saveApiKey`（第 231 项收口成一份）。`settings.json` 里没有秘密，
 * 给它也收 0600 反而让人以为它也敏感。
 */
export function writeJsonRaw(file: string, data: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

/** 读用户级 `settings.json` 的原样对象。 */
export function readUserSettingsRaw(): Record<string, unknown> {
  return readJsonRaw(paths.userSettingsFile);
}

/**
 * 只改一个顶层键，其余原封不动写回。
 *
 * @returns 写进了哪个文件，报给用户看。
 */
export function patchUserSettings(
  mutate: (raw: Record<string, unknown>) => void,
): string {
  const raw = readUserSettingsRaw();
  mutate(raw);
  writeJsonRaw(paths.userSettingsFile, raw);
  return paths.userSettingsFile;
}

/** 顶层某个键下面的对象表（`providers` / `models`），没有就当空表。 */
export function tableOf(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = raw[key];
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * 🔴 **备份而不是删除** —— `/reset` 用。
 *
 * 清空账号这件事本身是用户要的，但**密钥删掉就再也拿不回来**
 * （`credentials.json` 是唯一一份，粘贴进去之后哪儿都没有副本）。
 * 所以这里一律改名成 `<原名>.bak-<时间戳>`：
 * 用户后悔了，把文件名改回去就全回来了。
 *
 * ⚠️ 时间戳进文件名是为了**不覆盖上一次的备份**——
 * 连着 reset 两次的话，固定后缀会让第一份备份被第二次悄悄盖掉。
 *
 * 🔴 **这里挪的是两个文件，所以"失败"有第三种状态：挪了一半**
 * （2026-08-04 第四轮审出来的 P0）。
 *
 * ## 病灶
 *
 * 原来 `moved` 是个局部数组，第二个文件挪不动就直接 `throw`——
 * **已经挪走的第一个既不挪回去，也不出现在错误里**（`moved` 随异常一起丢掉）。
 * 而抛出去的那句 guidance 和 `commands/reset.ts` 的文案都写着
 * 「没备份成功就没有清空，配置还是原样」：
 *
 * ```
 * settings.json 挪走了 · credentials.json 被别的程序占着 →
 *   界面：「没能备份，所以什么都没清（配置还是原样）」   ← 🔴 假的
 *   真实：settings.json 已经不在原地
 *   下次启动：loadSettings 拿到空 models → needsOnboarding → 首启向导直接跑
 * ```
 *
 * 函数头当时写着「绝不"当作已经清空了"继续往下走」——它对**失败**确实 fail loud 了，
 * 但对**状态**说了谎。那条规矩的原话是
 * 「不能 100% 确认成功不许默默按成功处理」，这里要补的是它的另一半：
 * **也不许默默按"什么都没发生"处理。**
 *
 * ## 修法
 *
 * 抛之前先把已经挪走的挪回去；挪回去了就照实说"配置还是原样"，
 * 没挪回去的**逐个列出现在在哪、原来该在哪**——那是用户手工恢复的唯一线索。
 *
 * @returns 每个被挪走的文件的新路径。**空数组表示本来就没有配置**。
 */
export function backupConfigFiles(stamp: string): string[] {
  const moved: Array<{ from: string; to: string }> = [];
  for (const file of [paths.userSettingsFile, paths.credentialsFile]) {
    if (!existsSync(file)) continue;
    const target = `${file}.bak-${stamp}`;
    try {
      renameSync(file, target);
    } catch (err) {
      // Fail loud：挪不动就当场抛，绝不"当作已经清空了"继续往下走。
      // 🔴 但抛之前先回滚——否则下面那句"配置还是原样"就是在撒谎。
      const stranded = undoBackup(moved);
      throw new TideError(ErrorKind.ExecutionFailed, backupFailureMessage(file, stranded), {
        cause: err,
        guidance: "看看它是不是被别的程序占着（另一个 Tide、编辑器、杀毒软件）。",
      });
    }
    moved.push({ from: file, to: target });
  }
  return moved.map((m) => m.to);
}

/**
 * 备份文件名里那截时间戳：`20260804-153045`。
 *
 * 有意不用 ISO 原文——`:` 在 Windows 文件名里是非法字符，
 * 直接拼进去会让 `renameSync` 报一个和"备份"八竿子打不着的错。
 *
 * 🔴 **住在这里而不是某个命令里**：`/reset` 和 `configureShiftEnter`（写 Windows
 * Terminal 的设置）都要给备份起名，而"备份名长什么样"是一件事，不该有两份。
 */
export function backupStamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

/**
 * 备份失败时**到底该怎么说**。
 *
 * 🔴 抽出来是因为「挪了一半、且挪不回去」那一档在真机上要靠并发干扰才复现得出来
 * （另一个 Tide／编辑器／杀毒软件正好占着原位），而它恰恰是**最容易写错、
 * 后果最重**的一档——写错的表现就是原来那个 P0：界面说"什么都没动"，
 * 而用户的 `settings.json` 已经不在了。测不到就把它抽出来（方法论 ⑭）。
 */
export function backupFailureMessage(
  file: string,
  stranded: ReadonlyArray<{ from: string; to: string }>,
): string {
  if (stranded.length === 0) {
    return `备份不了 ${file}（已经挪走的都挪回去了，配置还是原样）`;
  }
  return (
    `备份不了 ${file}，而且有 ${stranded.length} 个文件没能挪回原位——\n` +
    `配置现在是「清了一半」的状态，下次启动会当成没配过、直接跑首启向导。\n` +
    stranded.map((m) => `    ${m.to}\n      要手工改回 ${m.from}`).join("\n")
  );
}

/**
 * 把已经改过名的挪回原位。
 *
 * @returns **没能挪回去的那些**——这一份必须交给用户，它是手工恢复的唯一线索。
 */
function undoBackup(moved: Array<{ from: string; to: string }>): Array<{ from: string; to: string }> {
  const stranded: Array<{ from: string; to: string }> = [];
  for (const m of moved) {
    try {
      renameSync(m.to, m.from);
    } catch {
      // 回滚也失败了——这条**必须**报上去，不许吞。调用方靠 stranded 决定怎么说话。
      stranded.push(m);
    }
  }
  return stranded;
}

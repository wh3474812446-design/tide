/**
 * 密钥 —— 第 79 项
 *
 * 第 79 项定的三件事：
 *   1. **存明文配置文件 + 配文件权限**。Windows 上没有更好的选择——走系统钥匙串
 *      是 macOS 专属的路子，在 Windows 上本质上都是明文，
 *      只能靠文件权限和全盘加密兜底。
 *   2. **热重载**：外部改了密钥，下一次请求直接生效，不用重启。
 *   3. **支持跑一个外部脚本拿 key**（stdout 就是 key）。
 *
 * 优先级（第 79 项原文）：模型级配置 > 会话 > 环境变量。
 *
 * 位置在 `%LOCALAPPDATA%\Tide\credentials.json`（第 118 项细化了第 79 项的"固定路径"——
 * 放安装目录会撞上写权限和升级覆盖两个问题）。
 *
 * Windows 上的权限说明：`%LOCALAPPDATA%` 本身就是当前用户私有目录，其他标准用户
 * 访问不到；`mode: 0o600` 在 Windows 上基本是空操作，留着是为了非 Windows 平台。
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { dirname } from "node:path";
import { paths } from "../paths.ts";
import type { ModelConfig } from "./settings.ts";

interface CredentialsFile {
  /**
   * 密钥表。
   *
   * 🔴 **键是「密钥归谁」，不是模型别名**（2026-08-04 第四轮更正的措辞）。
   * 第 229 项之后一把密钥可以挂多个模型：挂了账号的按**账号名**存，
   * 没挂账号的扁平写法才按模型别名存。三处生产调用点传的都是 `resolved.keyOwner`。
   * 这行注释原来写着「按模型别名存」——照它去 `credentials.json` 里找条目会找错地方，
   * 而找错的表现是 401，没人会联想到是键名的问题。
   */
  apiKeys?: Record<string, string>;
  /**
   * 外部取 key 脚本（第 79 项第三条）。
   * 约定：**stdout 只打 key**，stderr 给人看，退出码非 0 视为失败。
   */
  apiKeyHelper?: {
    command: string;
    args?: string[];
    /** 只给这些模型别名用；不写就是全局兜底。 */
    models?: string[];
    /** 结果缓存多少秒，避免每次请求都拉起一个进程。默认 300。 */
    cacheSeconds?: number;
  };
}

/** 文件缓存：记住上次读的时间戳和内容，时间戳没变就不重读。 */
let cached: { mtimeMs: number; data: CredentialsFile } | undefined;
/** 外部脚本结果的缓存。 */
const helperCache = new Map<string, { value: string; expiresAt: number }>();

/**
 * 按文件时间戳决定要不要重读。用"拉"而不是文件监听，理由同第 174 项——
 * 省一个常驻监听器，比对一次 stat 的成本可以忽略。
 *
 * 🔴 **第 204 项：第 79 项那条「热重载（改了下一次请求直接生效）」正式不做。**
 * 别被这个函数骗了——它确实每次调用都查时间戳，**但生产上没人在请求时调它**：
 * 密钥只在启动装配时解析一次（`app/start.ts` 的 `buildProvider`），
 * 之后就烤进 provider 的只读字段了。**改了密钥文件必须重启 Tide。**
 *
 * 撤销的理由：真要"下一次请求直接生效"，得让 6 个 provider 持有点
 * （主／备用／小模型 ×3／解说员）都能换 key，是一次跨三层的改造；
 * 而单人自用场景下改文件 + 重启只要几秒。这一条**明说不做，不留半拉子**。
 */
function readCredentials(): CredentialsFile {
  if (!existsSync(paths.credentialsFile)) {
    cached = undefined;
    return {};
  }

  let mtimeMs: number;
  try {
    mtimeMs = statSync(paths.credentialsFile).mtimeMs;
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `读不到密钥文件：${paths.credentialsFile}`, {
      cause: err,
    });
  }

  if (cached && cached.mtimeMs === mtimeMs) return cached.data;

  let raw: string;
  try {
    raw = readFileSync(paths.credentialsFile, "utf8");
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `读不了密钥文件：${paths.credentialsFile}`, {
      cause: err,
    });
  }

  if (raw.trim() === "") {
    cached = { mtimeMs, data: {} };
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Fail loud：密钥文件坏了必须报，静默当空会表现成"莫名其妙没有密钥"。
    throw new TideError(ErrorKind.Configuration, `密钥文件不是合法 JSON：${paths.credentialsFile}`, {
      cause: err,
      guidance: "修好它的 JSON 语法。",
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TideError(
      ErrorKind.Configuration,
      `密钥文件的最外层必须是一个 JSON 对象：${paths.credentialsFile}`,
    );
  }

  const data = parsed as CredentialsFile;
  cached = { mtimeMs, data };
  log.debug("credentials.reloaded", { file: paths.credentialsFile });
  return data;
}

function runApiKeyHelper(helper: NonNullable<CredentialsFile["apiKeyHelper"]>): string {
  const cacheKey = `${helper.command} ${(helper.args ?? []).join(" ")}`;
  const hit = helperCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  let stdout: string;
  try {
    stdout = execFileSync(helper.command, helper.args ?? [], {
      encoding: "utf8",
      // stdin 关掉：取 key 的脚本不该是交互式的。stderr 直通给人看（第 79 项的约定）。
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 30_000,
      windowsHide: true,
    });
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `取密钥的脚本跑失败了：${helper.command}`, {
      cause: err,
      guidance: "自己手跑一遍那条命令看看，或者改成直接在 credentials.json 里写死密钥。",
    });
  }

  const value = stdout.trim();
  if (value === "") {
    throw new TideError(
      ErrorKind.Configuration,
      `取密钥的脚本没有输出任何内容：${helper.command}`,
      { guidance: "这个脚本的 stdout 必须只打印密钥本身。" },
    );
  }

  const ttl = (helper.cacheSeconds ?? 300) * 1000;
  helperCache.set(cacheKey, { value, expiresAt: Date.now() + ttl });
  return value;
}

/**
 * 按第 79 项的优先级解析出一个模型该用的密钥。
 *
 * 顺序：模型级配置 → 密钥文件 → 外部脚本 → 环境变量。
 *
 * 🔴 **第 204 项：原文里「会话」那一档已撤销。** 它是转述时造出来的——
 * 那说的其实是**登录后落盘的 session token**（浏览器 OAuth／OIDC 拿到再写进磁盘），
 * 不是"会话内临时设一个不落盘的密钥"。Tide 不接 OAuth、只接 API key，
 * **这一档在源头就没有对应物**。要补密钥跑 `tide setup` 重走首启向导。
 *
 * 🔴 一个都拿不到就抛错（Fail loud）：静默用空 key 发请求，
 * 得到的会是一个语焉不详的 401，排查起来绕远路。
 */
export function resolveApiKey(keyOwner: string, config: ModelConfig): string {
  if (config.apiKey && config.apiKey.trim() !== "") return config.apiKey.trim();

  const creds = readCredentials();
  const fromFile = creds.apiKeys?.[keyOwner];
  if (fromFile && fromFile.trim() !== "") return fromFile.trim();

  const helper = creds.apiKeyHelper;
  if (helper && (helper.models === undefined || helper.models.includes(keyOwner))) {
    return runApiKeyHelper(helper);
  }

  if (config.apiKeyEnv) {
    const fromEnv = process.env[config.apiKeyEnv]?.trim();
    if (fromEnv) return fromEnv;
  }

  // 🔴 措辞要说「账号」不说「模型」：挂了账号时这里的名字是账号名，
  //    照着"模型"去找条目会找错地方，而找错的表现是 401。
  throw new TideError(ErrorKind.Configuration, `「${keyOwner}」名下没有可用的密钥`, {
    guidance:
      `在 ${paths.credentialsFile} 的 apiKeys 里按这个名字配一个，` +
      `或者在模型配置里写 apiKey / apiKeyEnv。` +
      `（挂了账号的模型，密钥按账号名找；没挂账号的按模型别名找。）`,
    context: { keyOwner, credentialsFile: paths.credentialsFile },
  });
}

/** 供首启向导和 `tide doctor` 检查密钥是否已就位，不抛错。参数同 `resolveApiKey`。 */
export function hasApiKey(keyOwner: string, config: ModelConfig): boolean {
  try {
    resolveApiKey(keyOwner, config);
    return true;
  } catch {
    return false;
  }
}

/**
 * 🔴 **写密钥文件的唯一一处**（第 231 项，2026-08-01）。
 *
 * 首启向导和 `/key` 都走这里。之前那份 0600 的写盘逻辑是
 * `app/onboarding.ts` 的模块内私有函数，`/key` 要用就得抄第二份——
 * 而这个文件的**文件头本来就声称管文件权限**，逻辑该在这儿。
 * 两份的话，改权限位时改一处漏一处，漏掉的那处**静默**留着 0644。
 *
 * ⚠️ `writeFileSync` 的 `mode` **只在文件不存在时生效**（Node 只在 O_CREAT 那一路
 * 用它），所以对已存在的那份补一次 `chmodSync`——否则第一次装完之后
 * 每一次写入都留着旧权限。
 *
 * @param owner 密钥归谁。第 229 项之后：走账号就是**账号名**（同账号的模型共用一把），
 *   老的扁平写法就是模型别名。判据在 `resolveModel` 的 `keyOwner` 上，别在这里重判。
 */
export function saveApiKey(owner: string, key: string): void {
  const file = paths.credentialsFile;
  /**
   * 🔴 **在已有内容上改一个键，不是整份覆盖**。
   * 整份覆盖会把别的账号的密钥、`apiKeyHelper` 一起抹掉——
   * 而那种丢失是**静默**的，你要到下次用那个账号才发现。
   */
  const existing = readCredentials();
  const next: CredentialsFile = {
    ...existing,
    apiKeys: { ...(existing.apiKeys ?? {}), [owner]: key },
  };

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch (err) {
    // 收不紧不该让密钥写不进去，但要留痕——它是一道安全控制，静默失效最坏。
    log.warn("credentials.chmod_failed", {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  /**
   * 🔴 **写完把缓存作废**——防的是「改完密钥，这一次请求还用老的」。
   *
   * `readCredentials` 按 mtime 缓存：写盘之后 mtime 若**没变**，
   * 下一次读会判定缓存命中、拿回旧密钥。热重载（第 79 项②）本来就是
   * 这个文件的职责，自己写盘更要负责。
   *
   * ⚠️ **这一行没有测试锁着，如实说明**：本机是 NTFS，mtime 精度足够细，
   * 两次写几乎总能拿到不同的时间戳，**构造不出缓存误命中的场景**——
   * 实测把这一行删掉，全部测试照样绿。它是给**时间戳粒度粗的文件系统**
   * （某些网络盘、旧 ext3 的秒级粒度）留的防御，不是已验证的行为。
   * 别因为"测试没变红"就把它删了。
   */
  cached = undefined;
  log.info("credentials.saved", { owner });
}

/** 已经配了密钥的那些名字（账号名或模型别名）。`/key` 要标出哪些配过。 */
export function configuredKeyOwners(): string[] {
  return Object.keys(readCredentials().apiKeys ?? {});
}

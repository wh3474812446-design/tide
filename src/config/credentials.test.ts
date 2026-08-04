/**
 * 密钥解析的测试 —— 第 79 项
 *
 * 🔴 **T-9：这个文件此前零加载**——`config/credentials.ts` 从没被任何测试 import 过。
 * 它管的是 API 密钥：优先级搞错会用错账号的钱，Fail loud 失效会把
 * "没配密钥"变成一个语焉不详的 401。
 *
 * 第 79 项（经第 204 项修订后）这里逐条验：
 *   1. 优先级：模型级配置 → 密钥文件 → 外部脚本 → 环境变量
 *      （原文里的「会话」那一档已撤销，是把登录态 token 误当成临时密钥造出来的）
 *   2. 文件缓存按 mtime 失效（原文的「热重载」已撤销，见下面那组的注释）
 *   3. 外部脚本取 key：stdout 就是 key
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-cred-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { resolveApiKey, hasApiKey } = await import("./credentials.ts");
const { TideError, ErrorKind } = await import("../errors.ts");
const { paths } = await import("../paths.ts");

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不该让测试挂掉。
  }
});

/** 模型配置的最小形状。 */
function model(extra: Record<string, unknown> = {}): never {
  return {
    model: "m",
    baseUrl: "https://example.com/v1",
    contextWindow: 128_000,
    ...extra,
  } as never;
}

/**
 * 写密钥文件。
 *
 * 🔴 **显式推进 mtime**，不靠 `sleep`：热重载判据是「文件时间戳变没变」，
 * 而两次写入可能落在同一毫秒里——那样缓存不失效，测试会**假过**。
 * 用 `utimesSync` 把时间戳往前推是确定性的，也不浪费墙上时间。
 */
let stamp = Math.floor(Date.now() / 1000);
function writeCreds(data: unknown): void {
  writeFileSync(paths.credentialsFile, JSON.stringify(data), "utf8");
  stamp += 10;
  utimesSync(paths.credentialsFile, stamp, stamp);
}

/** 一个真的能跑、把指定文字打到 stdout 的命令（跨平台用 node 自己）。 */
function echoCommand(text: string): { command: string; args: string[] } {
  return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(text)})`] };
}

// ── 第 79 项：优先级 ────────────────────────────────────────────────

// 🔴 第 204 项：原来这里还有一档「会话」，已撤销——它是把登录后落盘的 session token
// 误读成内存里的临时密钥造出来的，实际并不存在这样一档。
// 对应的「会话压过文件和环境变量」那条测试一并删掉。
describe("第 79 项 · 密钥优先级：模型级 → 文件 → 外部脚本 → 环境变量", () => {
  test("🔴 模型级配置压过其它所有档", () => {
    writeCreds({ apiKeys: { 甲: "来自文件" } });
    process.env["TEST_KEY_甲"] = "来自环境变量";

    assert.equal(resolveApiKey("甲", model({ apiKey: "来自模型级", apiKeyEnv: "TEST_KEY_甲" })), "来自模型级");
  });

  test("🔴 文件压过环境变量", () => {
    writeCreds({ apiKeys: { 丙: "来自文件" } });
    process.env["TEST_KEY_丙"] = "来自环境变量";

    assert.equal(resolveApiKey("丙", model({ apiKeyEnv: "TEST_KEY_丙" })), "来自文件");
  });

  test("前面几档都没有时才落到环境变量", () => {
    writeCreds({ apiKeys: {} });
    process.env["TEST_KEY_丁"] = "来自环境变量";

    assert.equal(resolveApiKey("丁", model({ apiKeyEnv: "TEST_KEY_丁" })), "来自环境变量");
  });

  test("🔴 只有空白的密钥不算数，要继续往下找", () => {
    // 配置里留一个 `apiKey: "  "` 是很容易发生的（复制粘贴、占位没删）。
    // 当成有效值的话，发出去的请求会带着一个空 key，回来是语焉不详的 401。
    writeCreds({ apiKeys: { 戊: "   " } });
    process.env["TEST_KEY_戊"] = "来自环境变量";

    assert.equal(resolveApiKey("戊", model({ apiKey: "   ", apiKeyEnv: "TEST_KEY_戊" })), "来自环境变量");
  });

  test("取到的密钥两头的空白要剥掉", () => {
    writeCreds({ apiKeys: { 己: "  sk-带空白  " } });
    assert.equal(resolveApiKey("己", model()), "sk-带空白");
  });
});

// ── Fail loud ──────────────────────────────────────────────────────

describe("🔴 第 79 项 · 一个都拿不到就当场报错，不拿空 key 去发请求", () => {
  test("抛 TideError，分类是「配置问题」，且指了路", () => {
    writeCreds({ apiKeys: {} });
    delete process.env["TEST_KEY_庚"];

    assert.throws(
      () => resolveApiKey("庚", model({ apiKeyEnv: "TEST_KEY_庚" })),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.equal(err.kind, ErrorKind.Configuration);
        assert.match(err.message, /庚/, "要说清是哪个模型没密钥");
        assert.match(err.guidance ?? "", /apiKeys|apiKey/, "要告诉人去哪儿配");
        return true;
      },
    );
  });

  test("hasApiKey 只回真假，不抛错（向导和 /model 要靠它）", () => {
    writeCreds({ apiKeys: { 辛: "有" } });
    delete process.env["TEST_KEY_壬"];

    assert.equal(hasApiKey("辛", model()), true);
    assert.equal(hasApiKey("壬", model()), false, "没密钥时回 false 而不是抛");
  });
});

// ── 文件缓存按 mtime 失效 ──────────────────────────────────────────
//
// 🔴 **第 204 项：这一组原来叫「第 79 项 · 热重载」，标题是假的。**
// 它测的是 `resolveApiKey` **这个函数**每次调用都会查时间戳、变了就重读——这是真的。
// 但**生产上没人在请求时调它**：密钥只在启动装配时解析一次，之后烤进 provider 的只读字段。
// 所以"改了密钥不用重启"在应用层**不成立**，第 79 项那条已按第 204 项撤销。
// 测试保留（`tide setup`／`doctor` 走的是这条路，缓存失效必须正确），但标题得说实话。

describe("密钥文件的缓存按 mtime 失效", () => {
  test("文件时间戳变了，下一次调用 resolveApiKey 就读到新值", () => {
    writeCreds({ apiKeys: { 癸: "旧密钥" } });
    assert.equal(resolveApiKey("癸", model()), "旧密钥");

    writeCreds({ apiKeys: { 癸: "新密钥" } });
    assert.equal(resolveApiKey("癸", model()), "新密钥", "🔴 时间戳变了就该重读，否则缓存会钉死旧值");
  });

  test("文件被删掉之后不该还拿着旧缓存不放", () => {
    writeCreds({ apiKeys: { 子: "存在过" } });
    assert.equal(resolveApiKey("子", model()), "存在过");

    rmSync(paths.credentialsFile, { force: true });
    assert.equal(existsSync(paths.credentialsFile), false);
    assert.equal(hasApiKey("子", model()), false, "文件没了就该当没有，不能吃旧缓存");
  });
});

// ── 第 79 项：外部脚本取 key ────────────────────────────────────────

describe("第 79 项 · 跑外部脚本拿密钥", () => {
  test("stdout 就是密钥，两头空白剥掉", () => {
    writeCreds({ apiKeys: {}, apiKeyHelper: { ...echoCommand("  sk-脚本给的\n") } });
    assert.equal(resolveApiKey("丑", model()), "sk-脚本给的");
  });

  test("🔴 models 限定了就只给那几个模型用，别的模型不该被它兜底", () => {
    writeCreds({
      apiKeys: {},
      apiKeyHelper: { ...echoCommand("只给寅用"), models: ["寅"] },
    });

    assert.equal(resolveApiKey("寅", model()), "只给寅用");
    // 卯 不在名单里 → 脚本不该被调用，应当一路落到"没有密钥"。
    assert.equal(hasApiKey("卯", model()), false, "🔴 限定了模型的脚本不该给别的模型兜底");
  });

  test("🔴 脚本什么都没输出 → 报错，不把空字符串当密钥", () => {
    writeCreds({ apiKeys: {}, apiKeyHelper: { ...echoCommand("   ") } });

    assert.throws(
      () => resolveApiKey("辰", model()),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.equal(err.kind, ErrorKind.Configuration);
        assert.match(err.message, /没有输出/);
        return true;
      },
    );
  });

  test("🔴 脚本跑失败 → 报错并带上是哪条命令，不静默降级", () => {
    writeCreds({
      apiKeys: {},
      apiKeyHelper: { command: process.execPath, args: ["-e", "process.exit(3)"] },
    });

    assert.throws(
      () => resolveApiKey("巳", model()),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.equal(err.kind, ErrorKind.Configuration);
        assert.match(err.guidance ?? "", /手跑一遍|写死密钥/, "要给出下一步怎么办");
        return true;
      },
    );
  });

  test("🔴 结果有缓存——不能每次请求都拉起一个进程", () => {
    // 用一个"每次跑结果都不同"的脚本：拿两次若相同，说明第二次没真跑。
    const cmd = {
      command: process.execPath,
      args: ["-e", "process.stdout.write('k' + process.hrtime.bigint())"],
    };
    writeCreds({ apiKeys: {}, apiKeyHelper: { ...cmd, cacheSeconds: 300 } });

    const first = resolveApiKey("午", model());
    const second = resolveApiKey("午", model());
    assert.equal(second, first, "🔴 第二次该走缓存，否则每次请求都要 spawn 一个进程");
  });
});

/**
 * 改配置文件的测试 —— 第 254 项
 *
 * 🔴 **这个文件里最要紧的是第一条：改一个键，别的键必须原封不动。**
 *
 * 2026-07-31 审出过真实事故：向导那边整份覆盖写回，于是
 * `hooks / permissions / check / smallModel / fallbackModel / logLevel / memory`
 * 一次全没，无提示无备份。那条教训现在只由这里的断言守着。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-cfgwrite-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const {
  readJsonRaw,
  patchUserSettings,
  readUserSettingsRaw,
  tableOf,
  backupConfigFiles,
  backupFailureMessage,
} = await import("./settings-write.ts");
const { paths } = await import("../paths.ts");
const { TideError } = await import("../errors.ts");

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

/** 往真实的用户配置路径上写一份原始内容。 */
function seed(text: string): void {
  writeFileSync(paths.userSettingsFile, text, "utf8");
}

describe("🔴 第 254 项 · 改配置绝不整份覆盖", () => {
  test("🔴 只改 models，hooks / permissions / smallModel 一个都不许丢", () => {
    seed(
      JSON.stringify({
        models: { 甲: { model: "m", baseUrl: "https://a", contextWindow: 1000 } },
        defaultModel: "甲",
        smallModel: "小",
        fallbackModel: "备",
        hooks: [{ event: "SessionEnd", command: "echo bye" }],
        permissions: { allow: ["read_file(*)"] },
        logLevel: "debug",
        // 🔴 连我们**不认识**的键也要留着——配置文件是用户的，不是我们的。
        未来才有的字段: { 随便: 1 },
      }),
    );

    patchUserSettings((raw) => {
      raw["models"] = { ...tableOf(raw, "models"), 乙: { model: "n", contextWindow: 2000 } };
    });

    const after = JSON.parse(readFileSync(paths.userSettingsFile, "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(tableOf(after, "models")).sort(), ["乙", "甲"]);
    assert.equal(after["smallModel"], "小", "🔴 smallModel 没了——这正是那场事故");
    assert.equal(after["fallbackModel"], "备");
    assert.equal(after["logLevel"], "debug");
    assert.deepEqual(after["permissions"], { allow: ["read_file(*)"] });
    assert.equal((after["hooks"] as unknown[]).length, 1);
    assert.deepEqual(after["未来才有的字段"], { 随便: 1 }, "🔴 不认识的键也得留着");
  });

  test("🔴 JSON 坏了当场抛，**绝不**当成空配置覆盖掉", () => {
    seed('{ "models": {}, }'); // 尾逗号——手写 JSON 最常见的错

    assert.throws(
      () => patchUserSettings(() => {}),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, /不是合法的 JSON/);
        return true;
      },
    );
    // 🔴 文件必须原样还在。
    assert.equal(readFileSync(paths.userSettingsFile, "utf8"), '{ "models": {}, }');
  });

  test("🔴 顶层是数组也算坏——它不是一份配置", () => {
    seed('["不是对象"]');
    assert.throws(() => readUserSettingsRaw(), /顶层不是一个对象/);
  });

  test("文件不在是正常的（第一次跑），当空配置", () => {
    rmSync(paths.userSettingsFile, { force: true });
    assert.deepEqual(readUserSettingsRaw(), {});
  });

  test("readJsonRaw 对不存在的文件返回空对象，不抛", () => {
    assert.deepEqual(readJsonRaw(join(dataRoot, "根本没有这个文件.json")), {});
  });

  test("tableOf：不是对象的键当空表，不抛也不污染", () => {
    assert.deepEqual(tableOf({ models: "字符串" }, "models"), {});
    assert.deepEqual(tableOf({ models: ["数组"] }, "models"), {});
    assert.deepEqual(tableOf({}, "models"), {});
    assert.deepEqual(tableOf({ models: { a: 1 } }, "models"), { a: 1 });
  });
});

describe("🔴 第 254 项 · /reset 是备份，不是删除", () => {
  test("🔴 两个文件都改名走，内容一个字节不少", () => {
    seed('{"models":{"甲":{}}}');
    writeFileSync(paths.credentialsFile, '{"apiKeys":{"甲":"sk-秘密"}}', "utf8");

    const moved = backupConfigFiles("20260804-153045");

    assert.equal(moved.length, 2, "两个文件都该被挪走");
    assert.ok(!existsSync(paths.userSettingsFile), "原位置不该还在");
    assert.ok(!existsSync(paths.credentialsFile), "原位置不该还在");

    // 🔴 最要紧的一条：密钥还在，只是换了个名字。
    const creds = moved.find((f) => f.includes("credentials"));
    assert.ok(creds !== undefined);
    assert.match(readFileSync(creds, "utf8"), /sk-秘密/, "🔴 密钥被删了就再也找不回来了");
    assert.match(creds, /\.bak-20260804-153045$/, "备份名要带时间戳");
  });

  test("🔴 时间戳进文件名，是为了连着 reset 两次不互相覆盖", () => {
    seed('{"models":{"第一次":{}}}');
    const first = backupConfigFiles("20260804-100000");
    seed('{"models":{"第二次":{}}}');
    const second = backupConfigFiles("20260804-200000");

    assert.notEqual(first[0], second[0], "🔴 同名的话第一份备份会被悄悄盖掉");
    assert.match(readFileSync(first[0] as string, "utf8"), /第一次/);
    assert.match(readFileSync(second[0] as string, "utf8"), /第二次/);
  });

  test("本来就没有配置时返回空数组，不假装挪走了什么", () => {
    rmSync(paths.userSettingsFile, { force: true });
    rmSync(paths.credentialsFile, { force: true });
    assert.deepEqual(backupConfigFiles("20260804-000000"), []);
  });

  /**
   * 🔴 第四轮 P0 · **挪了一半是第三种状态，不许说成"什么都没动"。**
   *
   * `settings.json` 挪走了、`credentials.json` 挪不动时，原来的代码
   * 既不回滚也不上报（`moved` 随异常丢掉），而界面照打
   * 「没能备份，所以什么都没清（配置还是原样）」——
   * 而此时 `settings.json` 已经不在原地，下次启动会当成没配过、直接跑首启向导。
   *
   * ⚠️ 这里**必须验文件系统的真实状态**，不能只验错误文案：
   * 只验文案的话，哪天回滚坏了而文案没改，测试照样绿。
   */
  test("🔴 第二个文件挪不动 → 第一个必须挪回去，且文案不许撒谎", () => {
    seed('{"models":{"甲":{}}}');
    writeFileSync(paths.credentialsFile, '{"apiKeys":{"甲":"sk-秘密"}}', "utf8");
    const settingsBefore = readFileSync(paths.userSettingsFile, "utf8");

    // 让 credentials 的备份目标位被一个**非空目录**占住 → renameSync 必失败。
    const stamp = "20260804-999999";
    const blocked = `${paths.credentialsFile}.bak-${stamp}`;
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "占位"), "x", "utf8");

    assert.throws(
      () => backupConfigFiles(stamp),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, /备份不了/);
        // 回滚成功的这一档，才允许说"配置还是原样"。
        assert.match(err.message, /配置还是原样/);
        return true;
      },
    );

    // 🔴 真实状态：两个文件都必须在原位，内容一个字节不少。
    assert.ok(existsSync(paths.userSettingsFile), "🔴 settings.json 被挪走了却说什么都没动");
    assert.equal(readFileSync(paths.userSettingsFile, "utf8"), settingsBefore);
    assert.ok(existsSync(paths.credentialsFile), "credentials.json 本来就没挪成");
    assert.match(readFileSync(paths.credentialsFile, "utf8"), /sk-秘密/);
    // 半路留下的备份也不该存在。
    assert.ok(
      !existsSync(`${paths.userSettingsFile}.bak-${stamp}`),
      "🔴 回滚之后不该还留着那份半途的备份",
    );

    rmSync(blocked, { recursive: true, force: true });
  });

  /**
   * 🔴 **连回滚都失败那一档：绝不许说"配置还是原样"。**
   *
   * 这一档在真机上要靠并发干扰才复现（另一个 Tide／编辑器正好占着原位），
   * 所以措辞逻辑抽成了 `backupFailureMessage`，在这里直接钉。
   * 写错的表现就是原来那个 P0：界面说"什么都没动"、而文件已经不在了。
   */
  test("🔴 回滚也失败时，要说清是「清了一半」并逐个给出恢复路径", () => {
    const stranded = [
      { from: "C:\\d\\settings.json", to: "C:\\d\\settings.json.bak-x" },
      { from: "C:\\d\\credentials.json", to: "C:\\d\\credentials.json.bak-x" },
    ];
    const msg = backupFailureMessage("C:\\d\\credentials.json", stranded);

    assert.doesNotMatch(msg, /配置还是原样/, "🔴 文件已经不在原位了，这句话是假的");
    assert.match(msg, /清了一半/);
    assert.match(msg, /首启向导/, "要说清后果，否则用户不知道下次启动会发生什么");
    for (const m of stranded) {
      assert.ok(msg.includes(m.to), `要说清 ${m.to} 现在在哪`);
      assert.ok(msg.includes(m.from), `要说清 ${m.from} 原来该在哪`);
    }
  });

  test("回滚成功那一档才允许说「配置还是原样」", () => {
    const msg = backupFailureMessage("C:\\d\\credentials.json", []);
    assert.match(msg, /配置还是原样/);
    assert.doesNotMatch(msg, /清了一半/);
  });
});

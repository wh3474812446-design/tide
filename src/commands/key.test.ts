/**
 * `/key` 的测试 —— 第 231 项
 *
 * 🔴 最要紧的两条：
 *   ① **掩码**——屏幕上不许出现原文（这是它存在的一半理由）；
 *   ② **一个账号一把密钥，底下的模型一起生效**（第 229 项那层的兑现）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-key-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { makeKeyCommand } = await import("./key.ts");
const { paths } = await import("../paths.ts");
const { resolveApiKey } = await import("../config/credentials.ts");

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

const SETTINGS = {
  providers: { deepseek: { baseUrl: "https://api.deepseek.com" } },
  models: {
    pro: { provider: "deepseek", model: "deepseek-v4-pro", contextWindow: 1_000_000 },
    flash: { provider: "deepseek", model: "deepseek-v4-flash", contextWindow: 128_000 },
    老写法: { model: "legacy", baseUrl: "https://old.example.com", contextWindow: 200_000 },
  },
} as never;

type Outcome = { kind: string; text?: string; picker?: never; input?: never };

function harness(settings: unknown = SETTINGS, rebuiltCurrent = true) {
  const rebuilt: string[] = [];
  const cmd = makeKeyCommand({
    settings: settings as never,
    afterSave: (owner) => {
      rebuilt.push(owner);
      // 返回"当前模型是不是真换过去了"——`/key` 那句提示要照这个说话。
      return rebuiltCurrent;
    },
  });
  return { cmd, rebuilt };
}

/** `SlashCommand.run` 返回联合类型，这里收口一次。 */
function run(cmd: ReturnType<typeof makeKeyCommand>, args: string) {
  const out = cmd.run(args);
  assert.ok(!(out instanceof Promise), "/key 是同步的");
  return out;
}

describe("🔴 第 231 项 · /key 的掩码与生效范围", () => {
  test("🔴 输入框必须标了掩码——这是这条命令一半的理由", () => {
    const { cmd } = harness();
    const out = run(cmd, "deepseek");
    assert.equal(out.kind, "input");
    if (out.kind !== "input") return;
    assert.equal(out.input.mask, true, "🔴 不掩码 = 密钥明晃晃打在屏幕上，旁边有人就完了");
    assert.match(out.input.label, /deepseek/);
    assert.match(out.input.label, /pro|flash/, "要说清影响哪几个模型 —— 改错了得知道波及谁");
  });

  test("🔴 存进去的是原文，不是圆点（掩码只影响显示）", async () => {
    const { cmd } = harness();
    const asked = run(cmd, "deepseek");
    assert.equal(asked.kind, "input");
    if (asked.kind !== "input") return;

    const done = await asked.input.onSubmit("sk-真密钥-12345");
    assert.equal(done.kind, "notice");

    const raw = JSON.parse(readFileSync(paths.credentialsFile, "utf8")) as {
      apiKeys: Record<string, string>;
    };
    assert.equal(raw.apiKeys["deepseek"], "sk-真密钥-12345", "🔴 存成圆点就彻底废了");
    assert.ok(!JSON.stringify(raw).includes("•"), "文件里不该有圆点");
  });

  test("🔴 一把密钥，账号底下的模型都能解析到它（第 229 项那层的兑现）", async () => {
    const { cmd } = harness();
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    await asked.input.onSubmit("sk-共用的");

    // 两个模型都挂在 deepseek 账号下，keyOwner 都是 "deepseek"。
    assert.equal(resolveApiKey("deepseek", { model: "x", contextWindow: 1 } as never), "sk-共用的");
  });

  test("🔴 只改这一个键，别的账号的密钥不许被抹掉", async () => {
    mkdirSync(join(paths.credentialsFile, ".."), { recursive: true });
    writeFileSync(
      paths.credentialsFile,
      JSON.stringify({ apiKeys: { 别的账号: "sk-别动我" }, apiKeyHelper: { command: "x" } }),
      "utf8",
    );

    const { cmd } = harness();
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    await asked.input.onSubmit("sk-新的");

    const raw = JSON.parse(readFileSync(paths.credentialsFile, "utf8")) as Record<string, never>;
    assert.equal((raw["apiKeys"] as never as Record<string, string>)["别的账号"], "sk-别动我");
    assert.ok(raw["apiKeyHelper"], "🔴 整份覆盖会把 apiKeyHelper 一起抹掉，而且是静默的");
  });

  test("🔴 当前模型用着这把密钥 → 要重建；用别的 → 不必白折腾", async () => {
    const { cmd, rebuilt } = harness();
    const a = run(cmd, "deepseek");
    if (a.kind !== "input") return assert.fail("该弹输入框");
    await a.input.onSubmit("sk-x");
    assert.deepEqual(rebuilt, ["deepseek"], "🔴 不重建 = 说存好了但这次会话还在用老密钥");
  });

  test("🔴 空输入不许写下去——那会把原来那把好的覆盖掉", async () => {
    const { cmd, rebuilt } = harness();
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    const out = (await asked.input.onSubmit("   ")) as Outcome;
    assert.equal(out.kind, "error");
    assert.deepEqual(rebuilt, [], "没写盘就不该重建");
  });

  test("🔴 存下了但会话没切过去 → 两件事要分开说", async () => {
    const cmd = makeKeyCommand({
      settings: SETTINGS,
      afterSave: () => {
        throw new Error("模型配置坏了");
      },
    });
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    const out = (await asked.input.onSubmit("sk-y")) as Outcome;

    assert.equal(out.kind, "error");
    assert.match(out.text ?? "", /已经写进/, "🔴 含糊成「失败了」= 他会以为要重输，而文件里已经是新的");
    assert.match(out.text ?? "", /重启/, "要给出下一步");
  });
});

describe("第 231 项 · /key 的选择与边界", () => {
  test("多个归属 → 选择器；账号和老写法都列出来", () => {
    const { cmd } = harness();
    const out = run(cmd, "");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    const values = out.picker.options.map((o) => o.value).sort();
    assert.deepEqual(values, ["deepseek", "老写法"].sort(), "账号算一档，没挂账号的模型各算一档");
    const acc = out.picker.options.find((o) => o.value === "deepseek");
    assert.match(acc?.hint ?? "", /2 个模型/, "选之前要看得见这把密钥管着谁");
  });

  test("只有一个归属时直接进输入框，不多问一次", () => {
    const { cmd } = harness({
      providers: { only: { baseUrl: "https://x" } },
      models: { m: { provider: "only", model: "m", contextWindow: 1 } },
    });
    const out = run(cmd, "");
    assert.equal(out.kind, "input", "只有一个还让人选一次是纯打扰");
  });

  test("🔴 指名道姓找不到 → 报错并列出可选的，不退回去列全部", () => {
    const { cmd } = harness();
    const out = run(cmd, "打错了");
    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /deepseek/);
  });

  test("一个模型都没配 → 明说去跑 setup", () => {
    const { cmd } = harness({ models: {} });
    const out = run(cmd, "");
    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /setup/);
  });

  test("🔴 面板和输入框都写着 Esc 取消，那就真得能取消（第 220 项③）", () => {
    const { cmd } = harness();
    const picker = run(cmd, "");
    if (picker.kind === "picker") {
      assert.equal(typeof picker.picker.onCancel, "function");
    }
    const input = run(cmd, "deepseek");
    if (input.kind === "input") {
      assert.equal(typeof input.input.onCancel, "function");
    }
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：那句「都用新密钥了」说宽了。
 *
 * 第 231 项原文承诺的只有「**当前模型**带新密钥重建」。而备用模型和几个
 * 小模型辅助位是**启动时**一次性建的，本次会话一直握着旧密钥——
 * 真实路径是「密钥过期 → /key 换新 → 主模型好了 → 一连过载切到备用 → 还是 401」。
 *
 * 坑 20：界面主动给假的肯定答复，比静默忽略更坏。
 */
describe("🔴 第三轮 review · /key 的提示不许说宽", () => {
  test("🔴 当前模型没换过去时，不许说得像全生效了", async () => {
    // afterSave 返回 false = 换的是别的账号的密钥，当前模型不受影响。
    const { cmd } = harness(SETTINGS, false);
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    const done = (await asked.input.onSubmit("sk-新的")) as Outcome;
    assert.equal(done.kind, "notice");
    const text = done.text ?? "";
    assert.match(text, /当前模型用的不是这一把/, "🔴 当前模型压根没重建，不许说它生效了");
    assert.doesNotMatch(text, /当前模型这就用上/, "🔴 说反了");
  });

  test("🔴 必须点出「备用模型和小模型辅助位这次会话还是旧密钥」", async () => {
    const { cmd } = harness();
    const asked = run(cmd, "deepseek");
    if (asked.kind !== "input") return assert.fail("该弹输入框");
    const done = (await asked.input.onSubmit("sk-新的")) as Outcome;
    const text = done.text ?? "";
    assert.match(text, /当前模型这就用上新密钥了/, "当前模型确实换了，要说");
    assert.match(
      text,
      /备用模型.*旧密钥|旧密钥.*备用模型/,
      "🔴 不说这一句，用户切到备用模型撞 401 时会去别处找原因",
    );
    assert.match(text, /重启/, "要给出让它们也生效的办法");
    assert.doesNotMatch(
      text,
      /都用新密钥了/,
      "🔴 「都」是假的——这正是这一轮要修掉的那句话",
    );
  });
});

/**
 * 🔴 第 254 项落地当天暴露的一条：**刚建好、还没挂模型的账号，`/key` 里必须看得见。**
 *
 * `keyOwners` 原来只遍历 `modelsByProvider(settings)`，而那张表是按 **`settings.models`**
 * 分组的——一个 `/provider` 刚建好、底下一个模型都没有的账号**在那张表里根本不存在**。
 *
 * 后果是最自然的那条路走不通：用户刚建完账号，来 `/key` 想把密钥贴上，**列表里没有它**。
 * 而 `/provider` 的提示当时就写着「下一步去 /key」——
 * 又一次「文档在陈述一件做不到的事」。
 */
describe("🔴 第 254 项 · 还没挂模型的账号也要能配密钥", () => {
  const 空账号 = {
    providers: {
      deepseek: { baseUrl: "https://api.deepseek.com" },
      qwen: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
    },
    models: {
      pro: { provider: "deepseek", model: "deepseek-v4-pro", contextWindow: 1_000_000 },
    },
  } as never;

  test("🔴 `/provider` 刚建的账号出现在列表里（底下没有模型也算数）", () => {
    const { cmd } = harness(空账号);
    const out = run(cmd, "") as { kind: string; picker?: { options: Array<{ value: string }> } };
    assert.equal(out.kind, "picker");
    const names = (out.picker?.options ?? []).map((o) => o.value);
    assert.ok(names.includes("qwen"), "🔴 看不见它的话，刚建完账号就没法配密钥");
    assert.ok(names.includes("deepseek"), "挂了模型的那个照样在");
  });

  test("空账号的说明不许出现「0 个模型：」后面跟一片空白", () => {
    const { cmd } = harness(空账号);
    const out = run(cmd, "") as { picker?: { options: Array<{ value: string; hint: string }> } };
    const qwen = (out.picker?.options ?? []).find((o) => o.value === "qwen");
    assert.ok(qwen !== undefined);
    assert.match(qwen.hint, /还没挂模型/, "要说清它现在的状态，并指出下一步");
    assert.ok(!/0 个模型/.test(qwen.hint));
  });

  test("直接 `/key qwen` 也认（不用先列出来选）", () => {
    const { cmd } = harness(空账号);
    const out = run(cmd, "qwen") as { kind: string; input?: { label: string } };
    assert.equal(out.kind, "input", "该直接弹掩码输入框");
    assert.match(out.input?.label ?? "", /qwen/);
    assert.match(out.input?.label ?? "", /还没挂模型/, "别显示「影响 」然后跟一片空白");
  });
});

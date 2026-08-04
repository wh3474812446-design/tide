/**
 * `/model` 的测试 —— 第 229 / 230 项
 *
 * 最要紧的是那两条**守卫**：换到一个接不住当前会话的模型，
 * 下一条请求会直接失败，而那时用户已经忘了刚才切过模型。
 * 拍板定的是**当场拒绝并把数字摆出来**，不是"警告一声照切"。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Conversation } from "../core/conversation.ts";
import { createMessage } from "../core/message.ts";
import { makeModelCommand, RENAME_OPTION } from "./model.ts";
import type { Settings } from "../config/settings.ts";
import type { CommandOutcome, SlashCommand } from "./commands.ts";
import type { ListModelsResult } from "../model/list-models.ts";

const SETTINGS = {
  providers: { deepseek: { baseUrl: "https://api.deepseek.com" } },
  models: {
    pro: { provider: "deepseek", model: "deepseek-v4-pro", contextWindow: 1_000_000 },
    flash: { provider: "deepseek", model: "deepseek-v4-flash", contextWindow: 128_000 },
    看图的: { provider: "deepseek", model: "vision-x", contextWindow: 1_000_000, vision: true },
    老写法: { model: "legacy", baseUrl: "https://old.example.com", contextWindow: 200_000 },
  },
} as unknown as Settings;

/**
 * `SlashCommand.run` 的返回类型是 `CommandOutcome | Promise<CommandOutcome>`
 * （有的命令是异步的）。`/model` 全是同步的，这里收口一次，
 * 免得每个断言前面都挂一个 cast——那样看着像"类型不对硬压过去"。
 */
function run(cmd: SlashCommand, args: string): CommandOutcome {
  const out = cmd.run(args);
  assert.ok(!(out instanceof Promise), "🔴 /model 应当是同步的：判据是纯计算，没有 IO");
  return out;
}

function harness(
  options: {
    current?: string;
    conversation?: Conversation;
    /** 第 255 项：假的「问服务商有哪些模型」。不给就当拉到两个。 */
    listed?: ListModelsResult;
    /** 拿不到接口地址／密钥的情形（没配密钥、配错了）。 */
    noEndpoint?: boolean;
  } = {},
) {
  const switched: string[] = [];
  /** 第 255 项：`/model` 里换模型名（不换别名）时收到的那个新名字。 */
  const renamed: string[] = [];
  const conversation = options.conversation ?? new Conversation();
  let current = options.current ?? "pro";
  const cmd = makeModelCommand({
    settings: SETTINGS,
    conversation,
    currentAlias: () => current,
    switchToModelName: (name) => renamed.push(name),
    currentEndpoint: () =>
      options.noEndpoint === true ? undefined : { baseUrl: "https://a", apiKey: "sk-x" },
    listModels: async () =>
      options.listed ?? { ok: true, models: ["deepseek-v4-pro", "deepseek-v4-flash"] },
    switchTo: (alias) => {
      switched.push(alias);
      current = alias;
    },
  });
  return { cmd, switched, renamed, conversation };
}

/** 走到「换模型名」那一档。 */
async function pickRename(cmd: ReturnType<typeof makeModelCommand>) {
  const out = run(cmd, "");
  assert.equal(out.kind, "picker");
  if (out.kind !== "picker") throw new Error("不是选择器");
  return await out.picker.onChoose(RENAME_OPTION);
}

/** 造一段够长的对话，撑到指定的大致 token 数。 */
function conversationOf(approxTokens: number): Conversation {
  const c = new Conversation();
  // estimateTokens 对纯 ASCII 大致是 4 字符 1 token，这里给足余量。
  c.append(createMessage.user(1, "x".repeat(approxTokens * 4)));
  return c;
}

describe("🔴 第 230 项 · /model 的两条守卫", () => {
  test("🔴 新模型窗口装不下 → 拒绝，并把两个数字都摆出来", () => {
    const { cmd, switched } = harness({ conversation: conversationOf(200_000) });
    const out = run(cmd, "flash");

    assert.equal(out.kind, "error", "🔴 切过去了 = 下一句话直接失败，而那时他已经忘了切过");
    if (out.kind !== "error") return;
    assert.match(out.text, /装不下/);
    assert.match(out.text, /128,000/, "要说清楚新窗口多大");
    assert.match(out.text, /compact/, "要给出下一步动作，不是只说不行");
    assert.deepEqual(switched, [], "🔴 一边报错一边真切过去了，那是最坏的");
  });

  test("🔴 对话里有图 + 新模型没视觉 → 拒绝，并说清是整条请求被拒", () => {
    const c = new Conversation();
    c.append(
      createMessage.toolResult(1, "c1", "read_file", "【图片】", {
        images: [{ path: "a.png", mediaType: "image/png" }],
      }),
    );
    const { cmd, switched } = harness({ conversation: c });
    const out = run(cmd, "flash");

    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /1 张图/);
    assert.match(out.text, /整条请求/, "🔴 说成「那几张图会被忽略」是错的，会让人以为无所谓");
    assert.deepEqual(switched, []);
  });

  test("🔴 两样都不满足时要一次说完，不许挤牙膏", () => {
    const c = conversationOf(200_000);
    c.append(
      createMessage.toolResult(1, "c1", "read_file", "【图片】", {
        images: [{ path: "a.png", mediaType: "image/png" }],
      }),
    );
    const { cmd } = harness({ conversation: c });
    const out = run(cmd, "flash");

    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /装不下/);
    assert.match(out.text, /看不了图/, "🔴 只报一条，他改完再来又被挡 —— 那是在挤牙膏");
  });

  test("有图但新模型能看图 → 照切", () => {
    const c = new Conversation();
    c.append(
      createMessage.user(1, "看这张", { images: [{ path: "a.png", mediaType: "image/png" }] }),
    );
    const { cmd, switched } = harness({ conversation: c });
    const out = run(cmd, "看图的");
    assert.equal(out.kind, "notice");
    assert.deepEqual(switched, ["看图的"]);
  });
});

describe("第 230 项 · /model 的基本行为", () => {
  test("带别名直接切，并说清换到了什么", () => {
    const { cmd, switched } = harness();
    const out = run(cmd, "flash");
    assert.equal(out.kind, "notice");
    if (out.kind !== "notice") return;
    assert.match(out.text, /flash/);
    assert.match(out.text, /deepseek-v4-flash/, "要说清真正发给接口的是哪个模型名");
    assert.match(out.text, /对话原样留着/, "不说的话用户会怕丢上下文而不敢切");
    assert.deepEqual(switched, ["flash"]);
  });

  test("🔴 切到当前这个 → 明说，不白折腾", () => {
    const { cmd, switched } = harness({ current: "pro" });
    const out = run(cmd, "pro");
    assert.equal(out.kind, "notice");
    assert.deepEqual(switched, []);
  });

  test("🔴 别名不存在 → 报错并列出有哪些（不许静默列全部当没事）", () => {
    const { cmd } = harness();
    const out = run(cmd, "根本没有");
    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /没有名叫/);
  });

  test("裸 /model → 选择器，按账号分组并标出当前那个", () => {
    const { cmd } = harness({ current: "pro" });
    const out = run(cmd, "");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;

    const values = out.picker.options.map((o) => o.value);
    /**
     * 🔴 **判据是「每个模型都在」，不是「列表恰好等于模型集合」**（第 255 项改的）。
     *
     * 原来这里用 `deepEqual` 钉死了整份列表，于是第 255 项加一档「换模型名」
     * 就把它撞红了——而那一档不是模型，它没少列任何东西。
     * 判据写成"恰好等于"的通病：**列表以后多一档功能项就得改一次测试**，
     * 而真正要防的（少列了某个模型）用 includes 一样防得住。
     */
    for (const alias of ["flash", "pro", "看图的", "老写法"]) {
      assert.ok(values.includes(alias), `🔴 少列了「${alias}」——他会以为自己没配过`);
    }
    assert.ok(
      values.includes(RENAME_OPTION),
      "🔴 第 255 项那一档「换模型名」也得在（不然局内换不了模型名）",
    );
    assert.equal(values.length, 5, "除了四个模型和那一档，不该再多出别的");
    const mine = out.picker.options.find((o) => o.value === "pro");
    assert.match(mine?.label ?? "", /●/, "得标出当前在用哪个");
    const other = out.picker.options.find((o) => o.value === "flash");
    assert.match(other?.hint ?? "", /deepseek/, "hint 上要能看出它挂在哪个账号下");
    assert.match(other?.hint ?? "", /128,000/, "窗口大小要能看见 —— 那是选之前最该知道的");
  });

  test("🔴 切不过去的也照样列出来，原因写在 hint 上", () => {
    /**
     * 藏起来的话，用户会以为"配置里没有这个模型"然后跑去翻配置文件；
     * 而真相是它在、只是现在切不过去。
     */
    const { cmd } = harness({ conversation: conversationOf(200_000) });
    const out = run(cmd, "");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    const flash = out.picker.options.find((o) => o.value === "flash");
    assert.ok(flash, "🔴 接不住的被藏起来了 —— 他会以为配置丢了");
    assert.match(flash.hint ?? "", /切不过去/);
    /**
     * 🔴 **报原因，不报分类**（方法论⑩）。
     *
     * 这条断言原来只有上面那句 `/切不过去/`——而 hint 当时写的是
     * 「窗口装不下**或**看不了图」，一个"或"字把两种完全不同的处置
     *（`/compact` vs 换个能看图的）糊成一句，用户还得自己猜。
     * 而 `whyNot` 早就把精确原因算好了，只是被丢掉了。
     * 弱断言让这个 bug 活了下来，所以这里改成盯**数字**。
     */
    assert.match(flash.hint ?? "", /装不下/u, "要说清楚是哪一样不满足");
    assert.match(flash.hint ?? "", /128,000/u, "🔴 要带上具体窗口——那是他决定怎么办的依据");
  });

  test("🔴 面板写着 Esc 取消，那就真得能取消（第 220 项③那条教训）", () => {
    const { cmd } = harness();
    const out = run(cmd, "");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    assert.equal(typeof out.picker.onCancel, "function");
  });

  test("🔴 switchTo 抛了要如实报，不许留下「以为换了其实没换」", () => {
    const cmd = makeModelCommand({
      settings: SETTINGS,
      conversation: new Conversation(),
      currentAlias: () => "pro",
      switchToModelName: () => {},
      currentEndpoint: () => undefined,
      switchTo: () => {
        throw new Error("密钥没配");
      },
    });
    const out = run(cmd, "flash");
    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /密钥没配/, "要把原因原样带出来");
  });

  test("配错的模型不许静默消失 —— 副标题上要报出来", () => {
    const cmd = makeModelCommand({
      settings: {
        providers: { acc: { baseUrl: "https://a" } },
        models: {
          好的: { provider: "acc", model: "m", contextWindow: 1_000_000 },
          坏的: { provider: "不存在", model: "m", contextWindow: 1_000_000 },
        },
      } as unknown as Settings,
      conversation: new Conversation(),
      currentAlias: () => "好的",
      switchTo: () => {},
      switchToModelName: () => {},
      currentEndpoint: () => undefined,
    });
    const out = run(cmd, "");
    assert.equal(out.kind, "picker");
    if (out.kind !== "picker") return;
    assert.match(out.picker.subtitle ?? "", /坏的/, "🔴 悄悄少一个 = 他会以为自己没配过");
  });
});

/**
 * 🔴 第 255 项：**局内换模型名**——不换别名、不换账号，只把发给接口的那个
 * 模型名换掉（比如 `qwen-plus` → `qwen-max`）。
 *
 * 在这之前这件事只能去手写 `settings.json`，而预设表里那个默认模型名**会过期**。
 * 这条路是**实时从接口拉**的，永远最新。
 */
describe("🔴 第 255 项 · /model 里换模型名", () => {
  test("拉到列表就让你挑，挑完交给装配点去换", async () => {
    const { cmd, renamed } = harness({ listed: { ok: true, models: ["m-a", "m-b"] } });
    const out = await pickRename(cmd);

    assert.equal(out.kind, "picker", "🔴 拉到了就该让人挑");
    if (out.kind !== "picker") return;
    assert.deepEqual(
      out.picker.options.map((o) => o.value),
      ["m-a", "m-b"],
      "列的得是接口给的那些，不是写死的",
    );

    await out.picker.onChoose("m-b");
    assert.deepEqual(renamed, ["m-b"], "🔴 挑完没往下传 = 界面说换了、实际没换");
  });

  test("🔴 拉不到就退回手填，不许把整条路堵死", async () => {
    const { cmd, renamed } = harness({
      listed: { ok: false, why: "这家没有提供模型列表接口（404）" },
    });
    const out = await pickRename(cmd);

    assert.equal(out.kind, "input", "🔴 拉不到不该变成错误——那是把「少个便利」变成「用不了」");
    if (out.kind !== "input") return;
    assert.match(out.input.label, /404/, "拉不到的原因要写在问句里");

    await out.input.onSubmit("我自己填的");
    assert.deepEqual(renamed, ["我自己填的"]);
  });

  test("手填空的不许换", async () => {
    const { cmd, renamed } = harness({ listed: { ok: false, why: "随便什么原因" } });
    const out = await pickRename(cmd);
    if (out.kind !== "input") throw new Error("该是输入框");
    const done = await out.input.onSubmit("   ");
    assert.equal(done.kind, "error");
    assert.deepEqual(renamed, [], "🔴 空模型名换过去，下一句话就是 400");
  });

  test("🔴 拿不到地址或密钥时说清楚，别去发一个注定失败的请求", async () => {
    const { cmd } = harness({ noEndpoint: true });
    const out = await pickRename(cmd);
    assert.equal(out.kind, "error");
    if (out.kind !== "error") return;
    assert.match(out.text, /地址|密钥/);
  });

  test("选中的就是现在这个 → 说一声就完事，不白重建一次 provider", async () => {
    // SETTINGS 里 pro 用的是 deepseek-v4-pro。
    const { cmd, renamed } = harness({
      current: "pro",
      listed: { ok: true, models: ["deepseek-v4-pro", "别的"] },
    });
    const out = await pickRename(cmd);
    if (out.kind !== "picker") throw new Error("该是选择器");
    const done = await out.picker.onChoose("deepseek-v4-pro");

    assert.equal(done.kind, "notice");
    assert.deepEqual(renamed, [], "🔴 换到自己身上还去重建一次，是白花的活");
  });
});

/**
 * `/provider`、`/addmodel`、`/reset` 的测试 —— 第 254 项
 *
 * 断言的是**值和行为**：写进配置的到底长什么样、重名拦没拦、
 * 选了「算了」是不是真的什么都没动。
 *
 * 🔴 这三条命令共同的危险是**覆盖**：
 * 重名的账号会顶掉 `baseUrl`（而密钥还挂在那个名字上 → 401，没人会往重名上想），
 * 重名的模型会顶掉整份配置（而 `defaultModel` 可能正指着它）。
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-cfgcmd-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { makeProviderCommand, checkName, checkBaseUrl } = await import("./provider.ts");
const { makeAddModelCommand, checkWindow } = await import("./add-model.ts");
const { makeResetCommand } = await import("./reset.ts");
const { backupStamp: stamp } = await import("../config/settings-write.ts");
const { MODEL_PRESETS, presetOf } = await import("../config/model-presets.ts");
const { paths } = await import("../paths.ts");
import type { CommandOutcome } from "./commands.ts";
import type { ListModelsResult } from "../model/list-models.ts";

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

beforeEach(() => {
  rmSync(paths.userSettingsFile, { force: true });
  rmSync(paths.credentialsFile, { force: true });
});

function seed(obj: unknown): void {
  writeFileSync(paths.userSettingsFile, JSON.stringify(obj), "utf8");
}
function readBack(): Record<string, unknown> {
  return JSON.parse(readFileSync(paths.userSettingsFile, "utf8")) as Record<string, unknown>;
}

/** `run()` 和各步回调都允许是同步或异步的，这里统一吃掉两种形态。 */
type Step = CommandOutcome | Promise<CommandOutcome>;

/** 顺着 input → input 这样的链走下去。 */
async function submit(step: Step, text: string): Promise<CommandOutcome> {
  const out = await step;
  assert.equal(out.kind, "input", `这一步该是输入框，实际是 ${out.kind}`);
  return await (out as { input: { onSubmit(t: string): Step } }).input.onSubmit(text);
}
/**
 * 收尾那一步是个**选择器**（第四轮把它从 notice 改成了选择器：
 * 原来那句「重起一次：`/resume <当前会话id>`」是一条做不到的命令）。
 * 这里把标题和副标题拼起来，方便断言文案。
 */
function pickerText(out: CommandOutcome): string {
  assert.equal(out.kind, "picker", `这一步该是选择器，实际是 ${out.kind}`);
  const p = (out as { picker: { title: string; subtitle?: string } }).picker;
  return `${p.title}
${p.subtitle ?? ""}`;
}

async function choose(step: Step, value: string): Promise<CommandOutcome> {
  const out = await step;
  assert.equal(out.kind, "picker", `这一步该是选择器，实际是 ${out.kind}`);
  return await (out as { picker: { onChoose(v: string): Step } }).picker.onChoose(value);
}

describe("第 254 项 · 名字和地址的判据", () => {
  test("名字不许空、不许带空格或引号斜杠（它要被按名字引用）", () => {
    assert.ok(checkName("") !== undefined);
    assert.ok(checkName("有 空格") !== undefined);
    assert.ok(checkName('带"引号') !== undefined);
    assert.ok(checkName("带/斜杠") !== undefined);
    assert.equal(checkName("google"), undefined);
    assert.equal(checkName("公司内网"), undefined, "中文名字是合法的");
  });

  test("地址要是合法 http(s) 网址", () => {
    assert.ok(checkBaseUrl("") !== undefined);
    assert.ok(checkBaseUrl("不是网址") !== undefined);
    assert.ok(checkBaseUrl("ftp://a.com") !== undefined);
    assert.equal(checkBaseUrl("https://api.example.com/v1"), undefined);
    assert.equal(checkBaseUrl("http://127.0.0.1:8080/v1"), undefined, "本机自建服务是正当用法");
  });

  test("窗口大小：只收数字，太小要说清这是什么数", () => {
    assert.deepEqual(checkWindow("128000"), { ok: true, value: 128000 });
    assert.deepEqual(checkWindow("128_000"), { ok: true, value: 128000 }, "手打大数字容易数错零");
    assert.equal(checkWindow("abc").ok, false);
    const small = checkWindow("100");
    assert.equal(small.ok, false);
    if (!small.ok) assert.match(small.why, /上下文窗口/, "得说清这个数是什么，不然他会填最大输出");
  });
});

describe("🔴 第 254 项 · /provider 加账号", () => {
  test("两步填完，写进 providers", async () => {
    seed({ models: {}, smallModel: "小" });
    const cmd = makeProviderCommand();
    const afterUrl = await submit(cmd.run(""), "google");
    const done = await submit(afterUrl, "https://generativelanguage.googleapis.com/v1beta/openai");

    assert.equal(done.kind, "notice");
    const raw = readBack();
    assert.deepEqual(raw["providers"], {
      google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
    });
    assert.equal(raw["smallModel"], "小", "🔴 别的键不许动");
  });

  test("🔴 重名当场拦下——放过去会顶掉地址，而密钥还挂在这个名字上（表现是 401）", async () => {
    seed({ models: {}, providers: { google: { baseUrl: "https://old" } } });
    const out = await submit(makeProviderCommand().run(""), "google");
    assert.equal(out.kind, "error");
    assert.match((out as { text: string }).text, /已经有一个叫/);
    assert.deepEqual(readBack()["providers"], { google: { baseUrl: "https://old" } }, "原样不动");
  });

  test("地址不合法就报错，不写进去", async () => {
    seed({ models: {} });
    const step = await submit(makeProviderCommand().run(""), "google");
    const out = await submit(step, "不是网址");
    assert.equal(out.kind, "error");
    assert.equal(readBack()["providers"], undefined, "🔴 报错了就不许留下半截配置");
  });
});

describe("🔴 第 254 项 · /addmodel 的「自己填」那一档", () => {
  const cmd = () => makeAddModelCommand({ currentSessionId: () => "sess-1" });
  /** 第一步选「别的（自己填接口地址）」，之后才是原来那条手填链。 */
  const custom = async () => await choose(cmd().run(""), "custom");

  test("挂账号：不写 baseUrl，密钥按账号名找", async () => {
    seed({ models: {}, providers: { google: { baseUrl: "https://g" } } });

    let out = await submit(custom(), "flash"); // 别名
    out = await choose(out, "google"); // 挂哪个账号
    out = await submit(out, "gemini-2.5-flash"); // 模型名
    out = await submit(out, "1000000"); // 窗口
    out = await choose(out, "yes"); // 能看图

    assert.match(pickerText(out), /按「google」这个名字找/, "🔴 密钥归谁必须说出来");

    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    const flash = models["flash"] as Record<string, unknown>;
    assert.equal(flash["baseUrl"], undefined, "挂了账号就不该再写死地址");
    assert.deepEqual(flash, {
      provider: "google",
      model: "gemini-2.5-flash",
      contextWindow: 1000000,
      vision: true,
    });
  });

  test("不挂账号：自己填地址，密钥按别名找", async () => {
    seed({ models: {} });

    let out = await submit(custom(), "本机");
    out = await choose(out, ""); // 不挂账号
    out = await submit(out, "http://127.0.0.1:8080/v1"); // 地址
    out = await submit(out, "qwen"); // 模型名
    out = await submit(out, "32000"); // 窗口
    out = await choose(out, "no"); // 看不了图

    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["本机"]?.["baseUrl"], "http://127.0.0.1:8080/v1");
    assert.equal(models["本机"]?.["provider"], undefined);
    assert.equal(models["本机"]?.["vision"], undefined, "看不了图就不写这个键，别写 false");
    assert.match(pickerText(out), /按「本机」这个名字找/);
  });

  /**
   * 🔴 第四轮 P0 · **不许教用户去敲一条下游会拒绝的命令。**
   *
   * ## 这条测试原来在给 bug 背书
   *
   * 它原来断言的是 `assert.match(text, /\/resume sess-1/, "得给出立刻生效的那条命令")`
   * ——**断言的是"提示里印了这串字"，不是"这条命令真能重起"**。
   * 而 `resume.ts` 对「id 就是当前会话」有一条故意的早退：只回一句
   * 「你已经在会话 sess-1 里了」，根本不重起。于是提示、测试、代码三方自洽，
   * 而用户照着做完什么都没发生。**判据比意图窄，测试就会替 bug 站岗。**
   *
   * 现在验的是意图本身：**按下去要真的产生一次重起**。
   */
  const walkToFinish = async () => {
    let out = await submit(custom(), "flash");
    out = await choose(out, "");
    out = await submit(out, "https://a");
    out = await submit(out, "m");
    out = await submit(out, "8000");
    return await choose(out, "no");
  };

  test("🔴 收尾给的是一个能按的按钮，按下去真的重起并接回这个会话", async () => {
    seed({ models: {} });
    const finish = await walkToFinish();

    assert.match(pickerText(finish), /这个会话/, "🔴 不说的话他会以为 /model 里马上就有");
    // 🔴 这里不验文案里有没有某串字，验的是**按下去产生了什么**。
    const restarted = await choose(finish, "restart");
    assert.deepEqual(
      restarted,
      { kind: "resume", sessionId: "sess-1" },
      "🔴 按了「重起」却没产生重起——正是原来那条假提示的形状",
    );
  });

  test("🔴 选「设成默认模型」要真的写 defaultModel，不能只是嘴上说", async () => {
    seed({ models: {}, defaultModel: "旧的" });
    const finish = await walkToFinish();

    const restarted = await choose(finish, "default");
    assert.deepEqual(restarted, { kind: "resume", sessionId: "sess-1" });
    assert.equal(
      readBack()["defaultModel"],
      "flash",
      "🔴 不写 defaultModel 的话，重起回来用的还是旧模型",
    );
  });

  test("选「待会儿自己弄」时，给的每一步都得是真做得到的", async () => {
    seed({ models: {}, defaultModel: "旧的" });
    const finish = await walkToFinish();

    const later = await choose(finish, "later");
    assert.equal(later.kind, "notice");
    const text = (later as { text: string }).text;
    assert.match(text, /下次启动/, "得说清什么时候才看得见它");
    assert.match(text, /\/model/, "得给出切过去的那一步");
    // 🔴 这一条钉的是"不许回潮"：/resume 接自己是空操作，永远不该再出现在提示里。
    assert.doesNotMatch(text, /\/resume/, "🔴 /resume 接当前会话是空操作，不许再教这一步");
    assert.equal(readBack()["defaultModel"], "旧的", "没按「设成默认」就不许动它");
  });

  test("🔴 重名当场拦下——放过去会顶掉整份配置，而 defaultModel 可能正指着它", async () => {
    seed({ models: { flash: { model: "旧的", contextWindow: 1000 } }, defaultModel: "flash" });
    const out = await submit(custom(), "flash");
    assert.equal(out.kind, "error");
    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["flash"]?.["model"], "旧的", "原样不动");
  });

  test("窗口填错就报错，不留半截配置", async () => {
    seed({ models: {} });
    let out = await submit(custom(), "x");
    out = await choose(out, "");
    out = await submit(out, "https://a");
    out = await submit(out, "m");
    out = await submit(out, "十万"); // 不是数字
    assert.equal(out.kind, "error");
    assert.deepEqual(readBack()["models"], {}, "🔴 报错了就不许留下半截");
  });
});

/**
 * 🔴 第 255 项：**主路径 = 选一家 + 贴一把密钥。**
 *
 * 这是 明确要的形状（「把所有国内模型都配好一个直接粘 api 就能用的地方」），
 * 覆盖了第 213 项「预设只留 DeepSeek 和别的两档」。
 *
 * 这一组锁的是：**贴完就真的能用**（配置和密钥都落盘了），
 * 以及**拉不到模型列表也照样能用**——那一步是锦上添花，不该变成拦路虎。
 */
describe("🔴 第 255 项 · 预设：选一家 + 贴密钥", () => {
  const withList = (result: ListModelsResult) =>
    makeAddModelCommand({
      currentSessionId: () => "sess-1",
      listModels: async () => result,
    });

  function credsOf(): Record<string, unknown> {
    return (
      JSON.parse(readFileSync(paths.credentialsFile, "utf8")) as { apiKeys?: Record<string, unknown> }
    ).apiKeys ?? {};
  }

  test("🔴 预设表里每一条都得能直接用（地址/模型名/窗口一个都不能空）", () => {
    for (const p of MODEL_PRESETS) {
      if (p.key === "custom") continue;
      assert.ok(p.baseUrl.startsWith("http"), `${p.key} 的地址不像样：${p.baseUrl}`);
      assert.ok(p.model !== "", `${p.key} 没给默认模型名——那就不是"贴完就能用"`);
      assert.ok(p.contextWindow >= 1000, `${p.key} 的窗口太小：${p.contextWindow}`);
      assert.ok(p.hint !== "", `${p.key} 没说去哪儿拿密钥`);
    }
  });

  /**
   * 🔴 第四轮 · **半吊子的服务商不许和能直接用的并排放。**
   *
   * 摘掉豆包（模型名得换成你自己的推理接入点 ID）和 MiniMax（兼容路径没验过）
   * 就是因为这一条。拍板的口径：「要么完整照搬，要么干脆不做，中间态别放推荐位」——
   * 半吊子和完整的并排出现，第一次用的人分不出来，只会以为是自己配错了。
   *
   * ⚠️ 上面那条只验字段**非空**；一个自己在 hint 里承认"你还得改点什么"的条目
   * 照样能通过它。所以这一条验的是**措辞里有没有自认的中间态**。
   */
  test("🔴 预设的 hint 里不许出现「还得自己改点什么」这类自认", () => {
    const ADMITS = /要换|得换|多半要|大概率要|需要改|自己改|接入点 ID/;
    for (const p of MODEL_PRESETS) {
      if (p.key === "custom") continue; // 「自己填」那一档本来就是让你填的
      assert.doesNotMatch(
        p.hint,
        ADMITS,
        `🔴 ${p.key} 的 hint 自己承认贴完还要改——它不该待在"贴完就能用"这张表里，` +
          `要么验通了改对，要么摘掉走「别的（自己填接口地址）」`,
      );
    }
  });

  test("「别的（自己填）」永远垫底——它是兜底不是推荐项", () => {
    assert.equal(MODEL_PRESETS[MODEL_PRESETS.length - 1]?.key, "custom");
  });

  test("🔴 贴完密钥就落盘：账号、模型、密钥三样齐了", async () => {
    seed({ models: {}, smallModel: "小" });
    const qwen = presetOf("qwen");
    assert.ok(qwen !== undefined);

    let out = await choose(withList({ ok: true, models: ["qwen-max", "qwen-plus"] }).run(""), "qwen");
    out = await submit(out, "sk-测试密钥"); // 贴密钥 → 这一步之后配置就该齐了

    const raw = readBack();
    assert.deepEqual(raw["providers"], { qwen: { baseUrl: qwen.baseUrl } });
    const models = raw["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["qwen"]?.["provider"], "qwen");
    assert.equal(models["qwen"]?.["contextWindow"], qwen.contextWindow);
    assert.equal(credsOf()["qwen"], "sk-测试密钥", "🔴 密钥没落盘 = 贴了个寂寞");
    assert.equal(raw["smallModel"], "小", "别的键不许动");
  });

  test("🔴 拉到列表就让你挑，挑完写回配置", async () => {
    seed({ models: {} });
    let out = await choose(
      withList({ ok: true, models: ["qwen-max", "qwen-plus", "qwen-turbo"] }).run(""),
      "qwen",
    );
    out = await submit(out, "sk-x");
    assert.equal(out.kind, "picker", "🔴 拉到了就该让人挑");

    const done = await choose(out, "qwen-max");
    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["qwen"]?.["model"], "qwen-max", "选了就得写回去");
    assert.match(pickerText(done), /qwen-max/);
  });

  test("🔴 拉不到也照样能用——配置已经落盘，只是用预设那个模型名", async () => {
    seed({ models: {} });
    const qwen = presetOf("qwen");
    let out = await choose(
      withList({ ok: false, why: "这家没有提供模型列表接口（404）" }).run(""),
      "qwen",
    );
    out = await submit(out, "sk-x");

    // 🔴 拉不到不该变成错误——那会让人以为整件事失败了。收尾照旧走那个选择器。
    const text = pickerText(out);
    assert.match(text, /404/, "拉不到的原因要说出来");
    assert.match(text, /自己填/, "得指出下一步怎么办");

    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["qwen"]?.["model"], qwen?.model, "用预设那个模型名，照样能跑");
    assert.equal(credsOf()["qwen"], "sk-x", "🔴 密钥必须已经存好了");
  });

  test("🔴 Esc 跳过挑模型 = 就用预设那个，配置不受影响", async () => {
    seed({ models: {} });
    const out = await submit(
      await choose(withList({ ok: true, models: ["a", "b"] }).run(""), "qwen"),
      "sk-x",
    );
    assert.equal(out.kind, "picker");
    // 界面上写着 Esc 取消，那就真得能取消（第 220 项③）。
    (out as { picker: { onCancel?: () => void } }).picker.onCancel?.();
    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["qwen"]?.["model"], presetOf("qwen")?.model);
  });

  test("空密钥不许写下去", async () => {
    seed({ models: {} });
    const out = await submit(await choose(withList({ ok: true, models: ["a"] }).run(""), "qwen"), "   ");
    assert.equal(out.kind, "error");
    assert.equal(readBack()["providers"], undefined, "🔴 报错了就不许留下半截");
  });

  test("🔴 已经配过的不许再走一遍（那会覆盖，而 defaultModel 可能指着它）", async () => {
    seed({
      models: { qwen: { provider: "qwen", model: "我改过的", contextWindow: 9999 } },
      providers: { qwen: { baseUrl: "https://我改过的" } },
      defaultModel: "qwen",
    });
    const out = await choose(withList({ ok: true, models: ["a"] }).run(""), "qwen");

    assert.equal(out.kind, "notice");
    const text = (out as { text: string }).text;
    assert.match(text, /已经配过/);
    assert.match(text, /\/key/, "得指出换密钥走哪儿");
    assert.match(text, /\/model/, "得指出换模型名走哪儿");

    const models = readBack()["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["qwen"]?.["model"], "我改过的", "🔴 一个字都不许动");
  });
});

describe("🔴 第 254 项 · /reset 清空重来", () => {
  const cmd = () => makeResetCommand({ now: () => new Date(2026, 7, 4, 15, 30, 45) });

  test("时间戳不带冒号（Windows 文件名里冒号非法）", () => {
    assert.equal(stamp(new Date(2026, 7, 4, 15, 30, 45)), "20260804-153045");
    assert.ok(!stamp(new Date()).includes(":"));
  });

  test("🔴 先二次确认，并把要动的东西逐条列出来", async () => {
    seed({ models: { 甲: {}, 乙: {} }, providers: { google: {} } });
    writeFileSync(paths.credentialsFile, "{}", "utf8");

    const out = await cmd().run("");
    assert.equal(out.kind, "picker");
    const sub = (out as { picker: { subtitle: string } }).picker.subtitle;
    assert.match(sub, /2 个模型/);
    assert.match(sub, /1 个账号/);
    assert.match(sub, /所有密钥/, "🔴 密钥要被动这件事必须说出来");
  });

  test("🔴 选「算了」什么都不动", async () => {
    seed({ models: { 甲: {} } });
    const out = await choose(cmd().run(""), "no");
    assert.equal(out.kind, "notice");
    assert.ok(existsSync(paths.userSettingsFile), "🔴 文件必须还在");
    assert.deepEqual(readBack()["models"], { 甲: {} });
  });

  test("🔴 确认之后：文件改名走、返回 restart、备份路径写在话里", async () => {
    seed({ models: { 甲: {} } });
    writeFileSync(paths.credentialsFile, '{"apiKeys":{"甲":"sk-秘密"}}', "utf8");

    const out = await choose(cmd().run(""), "yes");

    assert.equal(out.kind, "restart", "🔴 得重起，否则向导抢不到 stdin");
    const notice = (out as { notice?: string }).notice ?? "";
    assert.match(notice, /bak-20260804-153045/, "🔴 备份路径必须说出来——那是找回来的唯一线索");
    assert.match(notice, /密钥没有被删/);

    assert.ok(!existsSync(paths.userSettingsFile));
    assert.ok(!existsSync(paths.credentialsFile));
    const bak = `${paths.credentialsFile}.bak-20260804-153045`;
    assert.match(readFileSync(bak, "utf8"), /sk-秘密/, "🔴 密钥必须还找得回来");
  });

  test("本来就没有配置：直接说清楚，不走确认也不重起", async () => {
    const out = await cmd().run("");
    assert.equal(out.kind, "notice");
    assert.match((out as { text: string }).text, /本来就没有配置/);
  });
});

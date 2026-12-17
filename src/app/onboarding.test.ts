/**
 * 首启向导的测试 —— 第 97 项 + 第 79 项 + 第 59 项 + 第 38 项
 *
 * 🔴 **T-9：`app/onboarding.ts` 此前零加载**——从没被任何测试 import 过。
 *
 * 它是**第一次打开 Tide 的必经路径**（第 97 项从阶段 13 提到 6.5 就是为这个）。
 * 这条路走不通，整个产品就用不了。四条最要紧：
 *   ① **密钥写进 `credentials.json`，绝不能落进 `settings.json`**（第 79 项分开存）
 *   ② **默认不信任这个目录**（第 59 项：不许为了少弹一次窗放宽）
 *   ③ **接口地址／模型名填空了就不写配置**，不能留下半份
 *   ④ **已有的模型配置要保留**，向导是加一个不是覆盖一切
 *
 * ## 🔴 为什么走子进程（照 `ui/highlight.test.ts` 那个成例）
 *
 * 向导用 `readline` 直接读 `process.stdin`、直接写 `process.stdout`。
 * 在本进程里换掉这两个**会和 `node --test` 自己的机制打架**——踩过一整轮：
 *   · `Readable.from([...])` 喂完就 end，readline 当场关闭，后面全抛 `ERR_USE_AFTER_CLOSE`
 *   · 改成不 end 的 `PassThrough` 一次写完，**行会在没人提问时被消费掉丢弃**，于是永远等不到答案
 *   · 接管 `process.stdout` 之后，**测试运行器自己的结果输出也被吃掉**，
 *     17 条测试只报出 2 条、汇总显示 `tests 2`，看着像测试凭空消失
 *
 * 起一个子进程、把答案从**真实 stdin** 管进去，这些问题一个都不存在，
 * 而且走的是**真实的 readline 路径**，比劫持更接近用户实际敲的那一次。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { needsOnboarding, configureShiftEnter } from "./onboarding.ts";
import { MODEL_PRESETS } from "../config/model-presets.ts";

/**
 * 「别的（自己填接口地址）」在预设列表里排第几（1 起）。
 *
 * 🔴 **算出来，不写死**：第 255 项把预设从 2 档扩到十几档，
 * 原来硬写的 `"2"` 当场指到了另一家厂商上。以后再加厂商，这里不用改。
 */
const CUSTOM = String(MODEL_PRESETS.length);

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/**
 * 子进程的环境变量。
 *
 * 🔴 **`WT_SESSION` 必须真的 `delete` 掉，不能写成 `{...process.env, WT_SESSION: undefined}`**——
 * 那样删不掉继承来的值，子进程会以为自己在 Windows Terminal 里，
 * 于是第 2 步多问一句「要现在配吗」，答案就对不上了，
 * 表现成子进程**卡在一个永远不来的答案上**（`Detected unsettled top-level await`）。
 * 这条测试本来就该和"跑在哪个终端里"无关。
 */
function childEnv(dataRoot: string, ws: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TIDE_DATA_DIR: dataRoot, TIDE_TEST_WS: ws };
  delete env["WT_SESSION"];
  return env;
}

interface Walk {
  completed: boolean;
  screen: string;
  settingsFile: string;
  credentialsFile: string;
}

/**
 * 起一个子进程跑一遍向导，答案从真实 stdin 管进去。
 *
 * 答案顺序（非 Windows Terminal 时第 2 步整段跳过）：
 *   选预设 → 起名字 → 接口地址 → 模型名 → 上下文窗口 → 密钥 → 信任这个目录吗
 */
function walkThrough(
  answers: readonly string[],
  options: { settings?: unknown; credentials?: unknown } = {},
): Promise<Walk> {
  const dataRoot = tempDir("tide-onboard-data-");
  const ws = tempDir("tide-onboard-ws-");
  mkdirSync(join(ws, ".git"), { recursive: true });

  const settingsFile = join(dataRoot, "settings.json");
  const credentialsFile = join(dataRoot, "credentials.json");
  if (options.settings !== undefined) {
    writeFileSync(settingsFile, JSON.stringify(options.settings), "utf8");
  }
  if (options.credentials !== undefined) {
    writeFileSync(credentialsFile, JSON.stringify(options.credentials), "utf8");
  }

  const script = [
    "const m = await import('./src/app/onboarding.ts');",
    "const r = await m.runOnboarding(process.env.TIDE_TEST_WS);",
    "process.stdout.write('\\n__COMPLETED__' + (r.completed ? '1' : '0') + '\\n');",
  ].join("\n");

  return new Promise<Walk>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: childEnv(dataRoot, ws),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let screen = "";
    let next = 0;

    /**
     * 🔴 **答案必须"等它问了再喂"，不能一次性灌进去。**
     *
     * 一次性灌（`execFileSync` 的 `input`、或不 end 的 `PassThrough`）都不行：
     * **readline 会把"还没人提问时"到达的行直接消费掉丢弃**，
     * 于是向导卡在第二问上永远等不到答案（`Detected unsettled top-level await`）。
     *
     * 怎么知道"它在问"：`rl.question()` 打出的提示**不以换行结尾**
     * （要在同一行敲字），而所有说明性输出都以 `\n` 收尾。
     * 用这个区分——**事件驱动**，不靠 sleep 赌时序。
     */
    child.stdout.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      screen += s;
      if (!s.endsWith("\n") && next < answers.length) {
        const answer = answers[next] as string;
        next += 1;
        child.stdin.write(`${answer}\n`);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      screen += chunk.toString("utf8");
    });

    // 🔴 坑 6：等 IO 的路径要有硬超时，别让"答案数量对不上"变成永久挂起。
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`向导卡住了：喂了 ${next}/${answers.length} 个答案还在等输入\n${screen}`));
    }, 20_000);

    child.on("close", () => {
      clearTimeout(timer);
      resolve({
        completed: screen.includes("__COMPLETED__1"),
        screen,
        settingsFile,
        credentialsFile,
      });
    });
  });
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

// ── 要不要跑向导（纯函数，本进程直接测）─────────────────────────────

describe("第 97 项 · 什么时候该跑向导", () => {
  test("一个模型都没配 → 要跑", async () => {
    assert.equal(needsOnboarding({ models: {} } as never), true);
  });

  test("🔴 配了模型但没有默认模型 → 也要跑（否则不知道该用哪个）", async () => {
    assert.equal(needsOnboarding({ models: { 甲: {} } } as never), true);
  });

  test("模型和默认模型都齐了 → 不跑", async () => {
    assert.equal(needsOnboarding({ models: { 甲: {} }, defaultModel: "甲" } as never), false);
  });
});

// ── 第 79 项：密钥和配置分开存 ─────────────────────────────────────

describe("🔴 第 79 项 · 密钥单独存，绝不落进 settings.json", () => {
  test("密钥进 credentials.json，settings.json 里连字段都不该有", async () => {
    const w = await walkThrough(["1", "sk-这是密钥别泄露", "n"]);

    assert.equal(w.completed, true);
    const creds = readJson(w.credentialsFile) as { apiKeys: Record<string, string> };
    assert.equal(creds.apiKeys["deepseek"], "sk-这是密钥别泄露");

    const raw = readFileSync(w.settingsFile, "utf8");
    assert.doesNotMatch(raw, /sk-这是密钥别泄露/, "🔴 密钥漏进 settings.json 就是泄露");
    assert.doesNotMatch(raw, /apiKey/, "settings.json 里连这个字段都不该出现");
  });

  test("🔴 没填密钥不许装作配好了——要明说去哪儿补", async () => {
    const w = await walkThrough(["1", "", "n"]);

    assert.equal(w.completed, true, "没密钥也算走完了向导，模型配置本身是有效的");
    assert.match(w.screen, /没填密钥/, "🔴 不能装没事——用户会以为已经能用了");
    assert.match(w.screen, /apiKeys\.deepseek/, "要指出具体填到哪儿");
    assert.equal(existsSync(w.credentialsFile), false, "没密钥就不该凭空造一个空文件");
  });

  /**
   * 🔴 **密钥文件要收权限位**（2026-07-31 安全审出来的）
   *
   * `config/credentials.ts` 的文件头写着「存明文配置文件 **+ 配文件权限**」，还专门
   * 解释了「`mode: 0o600` 在 Windows 上基本是空操作，**留着是为了非 Windows 平台**」——
   * 而在这条修复之前，全项目 `0o600`／`chmod`／`mode:` 在写文件处**一个都没有**。
   * 那段注释描述的是**一道不存在的控制**，非 Windows 上密钥文件是 0644，同机器上
   * 任何用户都读得到。这个形状（注释写了防线、代码没有）正是本轮 review 的头号缺陷形状。
   *
   * 🔴🔴 **这条测试在本机（Windows）验不到它的主命题。** 说清楚，别自欺：
   *   · POSIX 权限位在 Windows 上没有语义（Node 只把属主写位映射成「只读属性」），
   *     所以 `mode & 0o777 === 0o600` 那两句**只在非 Windows 上执行**。
   *     ⚠️ 按项目既有的教训（「跳过是如实的，但『如实地没验到』不等于验过了」），
   *     **这道控制在这台机器上从没被真正验证过**——它是给 mac/Linux 留的。
   *   · **本机真能验到的只有一条**：收权限不许把自己锁死。这条不是凑数——
   *     把常量写成 `0o400` 之类不含属主写位的值，Windows 上会把文件变成只读、
   *     下一次写配置直接 EPERM。**反向验证做过：改成 `0o400`，这条当场挂。**
   *
   * 两次走查覆盖两条不同的路：`writeFileSync` 的 `mode` **只在文件不存在时生效**
   * （Node 只在 O_CREAT 那一路用它），所以「第二次跑向导」那条路全靠后面补的
   * `chmodSync`——只传 mode 不补 chmod 的话，**装完 Tide 之后的每一次写入都留着 0644**。
   */
  test("🔴 密钥文件收 0600（新建与已存在两条路）；settings.json 不收", async () => {
    const 新建 = await walkThrough(["1", "sk-要收好的密钥", "n"]);
    const 已存在 = await walkThrough(["1", "sk-新密钥", "n"], {
      credentials: { apiKeys: { 旧的: "sk-旧密钥" } },
    });

    assert.equal(新建.completed, true);
    assert.equal(已存在.completed, true);
    const creds = readJson(已存在.credentialsFile) as { apiKeys: Record<string, string> };
    assert.equal(creds.apiKeys["旧的"], "sk-旧密钥", "走的确实是「文件已存在」那条路");

    if (process.platform !== "win32") {
      assert.equal(
        statSync(新建.credentialsFile).mode & 0o777,
        0o600,
        "🔴 新建的密钥文件是 0644 —— 同机器上任何用户都读得到",
      );
      assert.equal(
        statSync(已存在.credentialsFile).mode & 0o777,
        0o600,
        "🔴 已存在的那份没被收紧 —— 只传 mode 不补 chmodSync 就是这个后果",
      );
      assert.notEqual(
        statSync(新建.settingsFile).mode & 0o777,
        0o600,
        "settings.json 里没有秘密，收了反而让人以为它也敏感",
      );
    }

    // 所有平台都跑（本机唯一真验得到的一条）：收权限不许把自己锁死。
    for (const w of [新建, 已存在]) {
      assert.doesNotThrow(
        () => appendFileSync(w.credentialsFile, ""),
        "🔴 收完权限自己写不进去了 —— 下次改配置会 EPERM",
      );
    }
  });
});

// ── 预设与默认值 ───────────────────────────────────────────────────

describe("第 97 项 · 预设填好接入信息，回车即用", () => {
  test("选 1 一路回车 → 用 DeepSeek 的预设值，并设好默认模型", async () => {
    const w = await walkThrough(["1", "sk-x", "n"]);
    const s = readJson(w.settingsFile);
    const models = s["models"] as Record<string, Record<string, unknown>>;

    assert.deepEqual(Object.keys(models), ["deepseek"], "别名默认取预设的 key");
    assert.equal(models["deepseek"]?.["baseUrl"], "https://api.deepseek.com");
    // 🔴 必须是**接口认的 id**。`deepseek-chat` 是旧别名、2026/07/24 已下线，
    // 照着官网展示名填「deepseek v4 pro」更是直接 400（2026-07-31 实战踩过）。
    assert.equal(models["deepseek"]?.["model"], "deepseek-v4-pro");
    assert.doesNotMatch(
      String(models["deepseek"]?.["model"]),
      / /,
      "🔴 模型 id 里有空格 = 填成了展示名，服务端必拒",
    );
    assert.equal(models["deepseek"]?.["contextWindow"], 1_000_000, "V4 是 1M 窗口，不是 128K");
    assert.equal(s["defaultModel"], "deepseek", "🔴 不设默认模型的话，下次启动还会再跑一遍向导");
  });

  /**
   * 🔴 **第 213 项砍掉 aihubmix 之后，这条测试锁的东西比以前更要紧。**
   *
   * 那是原来唯一 `vision: true` 的预设。砍了它如果不补一问，
   * `vision` 标记就永远为假、读图那条路成了死代码，
   * 而**全套测试不会有一条变红**——正是本项目一直在猎杀的
   * 「设计写好了、没人调」形状。这条测试就是那道闸。
   *
   * ⚠️ 第 214 项之后它标的是**模型自己的 `vision`**，不再是独立的解说员位。
   *
   * 输入顺序：2=别的 / 别名 / 接口地址 / 模型名 / 窗口 / **能看图吗** / 密钥 / 信任
   */
  test("🔴 自己填的模型说能看图 → 把它的 vision 标记写进配置（第 214 项）", async () => {
    const w = await walkThrough([
      CUSTOM,
      "我的视觉模型",
      "https://例子.com/v1",
      "some-vision-model",
      "",
      "y",
      "sk-x",
      "n",
    ]);
    const s = readJson(w.settingsFile);

    const models = s["models"] as Record<string, Record<string, unknown>>;
    assert.equal(
      models["我的视觉模型"]?.["vision"],
      true,
      "🔴 不标 vision 的话，读文件工具会一律拒绝读图",
    );
    assert.equal(s["visionModel"], undefined, "第 214 项撤销了独立的解说员位，不该再写这个字段");
  });

  test("自己填的模型说不能看图 → 不标 vision", async () => {
    const w = await walkThrough([
      CUSTOM,
      "普通模型",
      "https://例子.com/v1",
      "some-model",
      "",
      "n",
      "sk-x",
      "n",
    ]);
    const models = readJson(w.settingsFile)["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["普通模型"]?.["vision"], undefined);
  });

  test("没视觉的预设不该乱标 vision（DeepSeek 看不了图）", async () => {
    const w = await walkThrough(["1", "sk-x", "n"]);
    const models = readJson(w.settingsFile)["models"] as Record<string, Record<string, unknown>>;
    assert.equal(models["deepseek"]?.["vision"], undefined);
  });

  /**
   * 🔴 **第 255 项覆盖了第 213 项。**
   *
   * 第 213 项（2026-07-31）把预设砍到只剩 DeepSeek 和「别的」两档，这条测试原来
   * 钉着那个结论。2026-08-04 要求反过来——「把所有国内模型都配好一个
   * 直接粘 api 就能用的地方」——所以钉的东西跟着变：
   * **不再验"只有两档"，改验"每一档都真的能直接用"**。
   */
  test("🔴 第 255 项：选任意一档预设，配出来的模型立刻可用（地址/模型名/窗口都齐）", async () => {
    // 选第 3 档，验的是"它是一个真选项"而不是越界回落。
    const third = MODEL_PRESETS[2];
    assert.ok(third !== undefined && third.key !== "custom", "第 3 档该是个真厂商");

    const w = await walkThrough(["3", "sk-x", "n"]);
    const models = readJson(w.settingsFile)["models"] as Record<string, Record<string, unknown>>;
    const mine = models[third.key];
    assert.ok(mine !== undefined, `🔴 选了第 3 档却没配出 ${third.key}`);
    assert.equal(mine["model"], third.model, "模型名要来自预设，不能空着等人填");
    assert.equal(mine["contextWindow"], third.contextWindow);
    assert.equal(mine["baseUrl"] ?? third.baseUrl, third.baseUrl);
  });

  test("🔴 选了预设就不再逐项追问——贴完密钥就该走完（第 255 项）", async () => {
    /**
     * 这条锁的是「配完 api 直接能用」那条要求：
     * 输入只有三答（选一档 / 密钥 / 信任），中间**不许再插问地址、模型名、窗口**。
     * 多问一步，这里就会因为答案对不上而卡住或走偏。
     */
    const w = await walkThrough(["1", "sk-x", "n"]);
    assert.equal(w.completed, true, "🔴 三答走不完 = 中间还在追问别的");
    assert.match(w.screen, /已经帮你填好/, "要让人看见帮他填了什么");
  });

  test("🔴 第 171 项：第二步先摆终端诊断，再问要不要配", async () => {
    /**
     * 决策原文：诊断出口**并入第 97 项首启向导第二步**，理由是
     * 「帮你配 Shift+Enter 之前，**得先知道终端是什么、当前能不能区分**」。
     *
     * 这是**真跑一遍向导**（子进程 + 真 readline）。`terminal-probe.test.ts`
     * 那些单测证明不了"向导里有人调它"——这一轮 P1 反复咬人的就是这个形状。
     */
    const w = await walkThrough(["1", "sk-x", "n"]);

    assert.match(w.screen, /【2\/3】多行输入/);
    assert.match(w.screen, /剪贴板/, "🔴 诊断没并进第二步");
    assert.match(w.screen, /色深/);

    // 顺序：诊断在前、"这一步跳过／要现在配吗"在后。反了就成了"先动手再告诉你现状"。
    const probeAt = w.screen.indexOf("剪贴板");
    const stepEnd = w.screen.indexOf("【3/3】");
    assert.ok(probeAt > 0 && stepEnd > probeAt, "诊断要落在第二步里面，不是别处");
  });

  test("选项越界，落回第一个预设而不是崩掉", async () => {
    const w = await walkThrough(["99", "sk-x", "n"]);
    assert.deepEqual(Object.keys(readJson(w.settingsFile)["models"] as object), ["deepseek"]);
  });

  test("🔴 窗口大小填了非数字 → 用预设值兜底，不能写成 NaN", async () => {
    // NaN 会让第 11 项那条压缩线整个失效，而且不会有任何报错。
    // 🔴 第 255 项之后**只有「别的」那一档还会问窗口**（预设档直接用预设值），
    //    所以这条走 custom：别名 / 地址 / 模型名 / 窗口 / 能看图 / 密钥 / 信任。
    const w = await walkThrough([
      CUSTOM,
      "手填的",
      "https://例子.com/v1",
      "some-model",
      "大概很大吧",
      "n",
      "sk-x",
      "n",
    ]);
    const models = readJson(w.settingsFile)["models"] as Record<string, Record<string, unknown>>;
    const custom = MODEL_PRESETS[MODEL_PRESETS.length - 1];
    assert.equal(
      models["手填的"]?.["contextWindow"],
      custom?.contextWindow,
      "兜底值 = 「别的」那档预设的窗口",
    );
  });
});

describe("🔴 必填项空着时，不许留下半份配置", () => {
  test("选「别的」却不填接口地址 → 一个字都不写，并说清要重跑", async () => {
    // 2 = custom（第 213 项砍掉两个预设厂商之后它排第二），预设的 baseUrl / model 都是空串。
    // 地址空着就在问「能看图吗」之前退出，所以这串输入里不需要那一答。
    const w = await walkThrough([CUSTOM, "自定义", "", "", "", "sk-x", "n"]);

    assert.equal(w.completed, false);
    assert.match(w.screen, /不能空/);
    assert.equal(
      existsSync(w.settingsFile),
      false,
      "🔴 半份配置比没有配置更糟——下次启动会以为已经配好了，向导也不再跑",
    );
  });
});

describe("🔴 向导是「加一个模型」，不是「覆盖一切」", () => {
  test("已有的模型配置必须留着", async () => {
    const w = await walkThrough(["1", "sk-x", "n"], {
      settings: { models: { 老模型: { model: "old", baseUrl: "u", contextWindow: 1 } } },
    });

    const models = readJson(w.settingsFile)["models"] as Record<string, unknown>;
    assert.ok(models["老模型"], "🔴 向导不该把人家已有的模型冲掉");
    assert.ok(models["deepseek"]);
  });

  test("已有的密钥也必须留着", async () => {
    const w = await walkThrough(["1", "sk-new", "n"], {
      credentials: { apiKeys: { 老模型: "sk-old" } },
    });

    const creds = readJson(w.credentialsFile) as { apiKeys: Record<string, string> };
    assert.equal(creds.apiKeys["老模型"], "sk-old", "🔴 别把人家别的密钥冲掉");
    assert.equal(creds.apiKeys["deepseek"], "sk-new");
  });
});

// ── 第 59 项：信任那一步 ───────────────────────────────────────────

describe("🔴 第 59 项 · 信任目录默认是「不」", () => {
  test("直接回车 = 不信任，并告诉他以后怎么补", async () => {
    const w = await walkThrough(["1", "sk-x", ""]);

    assert.match(w.screen, /只读纯文本配置/, "🔴 默认必须是不信任——不许为了少弹一次窗放宽");
    assert.match(w.screen, /\/trust/, "要告诉他以后怎么授信任");
  });

  test("明确答 y 才信任", async () => {
    const w = await walkThrough(["1", "sk-x", "y"]);
    assert.match(w.screen, /记下了/);
  });

  test("要说清这道闸拦的是「会跑代码的东西」，否则用户无从判断该不该信", async () => {
    const w = await walkThrough(["1", "sk-x", "n"]);

    assert.match(w.screen, /会跑代码的东西/);
    assert.match(w.screen, /clone 一个仓库/);
  });
});

// ── 第 38 项：Shift+Enter ─────────────────────────────────────────

describe("🔴 第 38 项 · 自动配 Shift+Enter 失败必须给出原因", () => {
  test("拿不到 LOCALAPPDATA 时明确报出来，不静默失败", async () => {
    const real = process.env["LOCALAPPDATA"];
    delete process.env["LOCALAPPDATA"];
    try {
      const r = configureShiftEnter();
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.error, /LOCALAPPDATA/, "要说清缺的到底是什么");
    } finally {
      if (real !== undefined) process.env["LOCALAPPDATA"] = real;
    }
  });

  /**
   * 🔴 第 248 项：**新版 Windows Terminal 把动作定义和按键绑定分成两个数组。**
   *
   * `actions` 里那条只有 `command` + `id`（**没有 `keys`**），`keys` 写在
   * `keybindings` 里。配置器原来只扫 `actions`，于是在这种设置文件上
   * **永远认为"还没配"**，每跑一次向导就往 `actions` 里追加一条重复绑定，
   * 而 `doctor` 那边（扫两个数组）一直说"已经配好了"——两个出口互相打脸。
   *
   * ⚠️ 这不是假想：本机的 WT 配置就是这个形状。
   */
  test("🔴 keys 绑在 keybindings 里（新版格式）也要认出「已经配过」，不许重复追加", () => {
    const root = mkdtempSync(join(tmpdir(), "tide-wt-cfg-"));
    temps.push(root);
    const dir = join(root, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "settings.json");

    // 新版格式：动作在 actions（无 keys），按键在 keybindings。
    const original = {
      actions: [{ command: { action: "sendInput", input: "\n" }, id: "User.sendInput.ABC" }],
      keybindings: [{ id: "User.sendInput.ABC", keys: "shift+enter" }],
    };
    writeFileSync(file, JSON.stringify(original, null, 4), "utf8");

    const real = process.env["LOCALAPPDATA"];
    process.env["LOCALAPPDATA"] = root;
    try {
      const r = configureShiftEnter();
      assert.equal(r.ok, true, "该报「已经配好了」");

      const after = JSON.parse(readFileSync(file, "utf8")) as typeof original;
      assert.equal(after.actions.length, 1, "🔴 又追加了一条 = 判据还是只扫了 actions");
      assert.deepEqual(after, original, "认出已配之后，设置文件一个字都不该动");
    } finally {
      if (real === undefined) delete process.env["LOCALAPPDATA"];
      else process.env["LOCALAPPDATA"] = real;
    }
  });

  /**
   * 🔴 第四轮 · **改别人的全局配置之前先备份。**
   *
   * `configureShiftEnter` 是剥掉 `//` 注释之后解析、再 `JSON.stringify` 整份写回，
   * 所以用户 Windows Terminal 设置里的注释和格式会**永久消失、且无备份**，
   * 而界面照打「✓ 已写进」。WT 的出厂配置自带注释，答一次 y 基本必中。
   *
   * ⚠️ 上一条测试只覆盖了「已经配好 → 不动文件」那条路，
   * **真正会写盘的那条路一次都没测过**——所以这个洞从它底下漏了过去。
   */
  test("🔴 真写盘那条路：必须先备份，且备份里注释原样还在", () => {
    const root = mkdtempSync(join(tmpdir(), "tide-wt-write-"));
    temps.push(root);
    const dir = join(root, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "settings.json");

    // WT 出厂配置就长这样：带注释。
    const original =
      "// 这份文件是 Windows Terminal 生成的\n" +
      '{\n    // 别动这行\n    "actions": [],\n    "copyOnSelect": true\n}\n';
    writeFileSync(file, original, "utf8");

    const real = process.env["LOCALAPPDATA"];
    process.env["LOCALAPPDATA"] = root;
    try {
      const r = configureShiftEnter(new Date(2026, 7, 4, 15, 30, 45));
      assert.equal(r.ok, true);
      assert.ok(r.ok && r.backup !== undefined, "🔴 写了别人的全局配置却没留备份");

      // 备份必须是**改动之前**的原文，一个字节不差——注释就靠它找回来。
      assert.equal(readFileSync(r.ok ? (r.backup as string) : "", "utf8"), original);
      assert.match(r.ok ? (r.backup as string) : "", /\.bak-20260804-153045-tide$/);

      // 绑定确实写进去了（否则上面全是白测）。
      const after = JSON.parse(readFileSync(file, "utf8")) as { actions: unknown[] };
      assert.equal(after.actions.length, 1, "该追加一条绑定");
      // 顺带钉住那个已知代价：注释确实没了——所以界面必须说出来。
      assert.doesNotMatch(readFileSync(file, "utf8"), /别动这行/);
    } finally {
      if (real === undefined) delete process.env["LOCALAPPDATA"];
      else process.env["LOCALAPPDATA"] = real;
    }
  });

  test("🔴 备份不了就不许改——拿不到退路不动别人的全局配置", () => {
    const root = mkdtempSync(join(tmpdir(), "tide-wt-nobak-"));
    temps.push(root);
    const dir = join(root, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "settings.json");
    const original = '{ "actions": [] }';
    writeFileSync(file, original, "utf8");

    // 用一个非空目录占住备份目标位 → copyFileSync 必失败。
    const now = new Date(2026, 7, 4, 15, 30, 45);
    const blocked = `${file}.bak-20260804-153045-tide`;
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "占位"), "x", "utf8");

    const real = process.env["LOCALAPPDATA"];
    process.env["LOCALAPPDATA"] = root;
    try {
      const r = configureShiftEnter(now);
      assert.equal(r.ok, false, "备份不了就该失败");
      if (!r.ok) assert.match(r.error, /备份不了/);
      // 🔴 最要紧的一条：原文件一个字都不许动。
      assert.equal(readFileSync(file, "utf8"), original);
    } finally {
      if (real === undefined) delete process.env["LOCALAPPDATA"];
      else process.env["LOCALAPPDATA"] = real;
    }
  });
});

describe("配置向导 · 输入提前关闭", () => {
  test("stdin 被关闭时给出人话并退出，不挂着也不报 unsettled top-level await", async () => {
    const dataRoot = tempDir("tide-onboard-eof-data-");
    const ws = tempDir("tide-onboard-eof-ws-");
    const child = spawn(process.execPath, ["src/cli.ts", "setup", "--cwd", ws], {
      cwd: process.cwd(),
      env: childEnv(dataRoot, ws),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 10_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve(child.exitCode);
      });
    });

    assert.notEqual(code, null, "不能挂死等一个永远不会来的回答");
    assert.notEqual(code, 0, "向导没走完就该是失败退出");
    assert.match(stdout + stderr, /需要交互输入/, "要说清是输入提前结束，不是内部错误");
    assert.doesNotMatch(stdout + stderr, /unsettled top-level await/);
  });
});

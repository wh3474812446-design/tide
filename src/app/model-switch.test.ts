/**
 * 换模型的连带动作 —— 第 230 / 231 项
 *
 * 🔴 **这两段原来是 `start.ts` 里的两个内联箭头函数**，而那一层只能靠子进程
 * 整体测——下面每一条性质此前**一条都照不到**，而它们错了**都不报错**：
 *   · 漏了重写系统提示词 → 模型一直以为自己是另一个（它据此判断能不能看图、窗口多大）
 *   · 漏了推状态栏 → 界面写着 pro 而实际在用 flash
 *   · 顺序反了（先重写后换 provider）→ 两处都还是旧值
 *   · `/key` 那个 `keyOwner` 判断两个方向都会错，见下面那一组
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

process.env["TIDE_DATA_DIR"] = mkdtempSync(join(tmpdir(), "tide-switch-"));

const { applyModelSwitch, rebuildAfterKeyChange } = await import("./model-switch.ts");
const { ActiveModel } = await import("../model/active-model.ts");
const { ScriptedProvider, testModel } = await import("../model/scripted-provider.ts");
const { Conversation } = await import("../core/conversation.ts");
const { createMessage, MessageKind } = await import("../core/message.ts");
const { buildSystemMessage } = await import("../prompt/main.ts");
const { buildPromptContext } = await import("../prompt/context.ts");
const { createRegistry } = await import("../tools/index.ts");

const ENV = { workspaceRoot: "C:\\工作区", today: "2026-08-01", model: "pro-模型" };
const built = createRegistry(ENV);
const CTX = buildPromptContext(built.registry, ENV);

const SETTINGS = {
  providers: { 甲: { baseUrl: "https://a.example.com" }, 乙: { baseUrl: "https://b.example.com" } },
  models: {
    pro: { provider: "甲", model: "pro-模型", contextWindow: 1_000_000 },
    flash: { provider: "甲", model: "flash-模型", contextWindow: 128_000 },
    别家: { provider: "乙", model: "别家-模型", contextWindow: 200_000 },
  },
} as never;

function provider(alias: string) {
  const m = (SETTINGS as unknown as { models: Record<string, { model: string; contextWindow: number }> })
    .models[alias];
  return new ScriptedProvider({
    alias,
    config: testModel({ alias, model: m?.model ?? alias, contextWindow: m?.contextWindow ?? 1 }),
    scripts: [],
  });
}

function harness(startAt = "pro") {
  const active = new ActiveModel(provider(startAt));
  const conversation = new Conversation();
  conversation.append(buildSystemMessage(CTX, {}));
  conversation.append(createMessage.user(1, "先说一句"));

  const pushed: Array<{ model: string; contextWindow: number }> = [];
  const builtFor: string[] = [];
  const deps = {
    active,
    settings: SETTINGS,
    conversation,
    promptContext: CTX,
    buildProvider: (alias: string) => {
      builtFor.push(alias);
      return provider(alias);
    },
    pushToUi: (model: string, contextWindow: number) => pushed.push({ model, contextWindow }),
    promptOptions: {},
  };
  return { deps, active, conversation, pushed, builtFor };
}

const systemText = (c: InstanceType<typeof Conversation>): string => {
  const head = c.all()[0];
  assert.ok(head?.kind === MessageKind.System);
  return head.text;
};

describe("🔴 第 230 项 · applyModelSwitch 的三件连带事", () => {
  test("🔴 ① provider 真的换了（别的两件事都靠它先发生）", () => {
    const { deps, active, builtFor } = harness();
    applyModelSwitch(deps, "flash");
    assert.deepEqual(builtFor, ["flash"], "要按新别名建一个");
    assert.equal(active.alias, "flash");
    assert.equal(active.config.contextWindow, 128_000);
  });

  test("🔴 ② 系统提示词里那句模型名跟着换（不换 = 模型一直以为自己是另一个）", () => {
    const { deps, conversation } = harness();
    assert.match(systemText(conversation), /pro-模型/, "前提：原来写的是旧模型名");

    applyModelSwitch(deps, "flash");

    assert.match(systemText(conversation), /flash-模型/);
    assert.doesNotMatch(systemText(conversation), /pro-模型/, "🔴 旧模型名还留着");
  });

  test("🔴 ③ 状态栏收到的是**新**模型名和**新**窗口（顺序反了这里就全是旧值）", () => {
    const { deps, pushed } = harness();
    applyModelSwitch(deps, "flash");
    assert.deepEqual(
      pushed,
      [{ model: "flash-模型", contextWindow: 128_000 }],
      "🔴 推的是旧值 = 界面写着 pro 而实际在用 flash；显示 12% 而实际 94%",
    );
  });

  test("对话里除了第 0 条，一条都不许动", () => {
    const { deps, conversation } = harness();
    const tailBefore = conversation.all().slice(1).map((m) => m.id);
    applyModelSwitch(deps, "flash");
    assert.deepEqual(
      conversation.all().slice(1).map((m) => m.id),
      tailBefore,
      "🔴 换个模型顺手把上下文改了",
    );
  });

  test("没有状态栏（headless）时不许炸——`pushToUi` 是可空的", () => {
    const { deps, active } = harness();
    const { pushToUi: _drop, ...headless } = deps;
    assert.doesNotThrow(() => applyModelSwitch(headless, "flash"));
    assert.equal(active.alias, "flash", "界面没有不影响真的换过去");
  });
});

describe("🔴 第 231 项 · rebuildAfterKeyChange 的那个判断（两个方向都会错）", () => {
  test("🔴 改的正是当前模型用的那把 → 要重建（不重建 = 说已生效但还在用老密钥）", () => {
    const { deps, builtFor } = harness("pro");
    // pro 挂在账号「甲」下，keyOwner 就是「甲」。
    const did = rebuildAfterKeyChange(deps, "甲");
    assert.equal(did, true);
    assert.deepEqual(builtFor, ["pro"], "要按**当前**别名重建，不是换成别的模型");
  });

  test("🔴 改的是别的账号 → 不许白重建", () => {
    const { deps, builtFor } = harness("pro");
    const did = rebuildAfterKeyChange(deps, "乙");
    assert.equal(did, false, "🔴 判反了 = 改任何账号的密钥都白重建一次");
    assert.deepEqual(builtFor, []);
  });

  test("🔴 同一个账号下的**另一个**模型改了密钥，当前这个也要重建（那是共用的一把）", () => {
    /**
     * 这一条是第 229 项那层的兑现：`flash` 和 `pro` 都挂在账号「甲」下，
     * 密钥是同一把。判据必须落在 `keyOwner` 上，
     * 落在"别名相不相等"上的话，这一条就会漏——**而漏的表现是
     * 「换了密钥，当前会话还在用老的」**。
     */
    const { deps, builtFor } = harness("flash");
    const did = rebuildAfterKeyChange(deps, "甲");
    assert.equal(did, true, "🔴 判据落在别名上了 —— 同账号共用一把密钥这件事就白做了");
    assert.deepEqual(builtFor, ["flash"]);
  });

  test("重建不动对话，也不推状态栏（密钥换了，模型没换）", () => {
    const { deps, conversation, pushed } = harness("pro");
    const before = conversation.all().map((m) => m.id);
    const text = systemText(conversation);

    rebuildAfterKeyChange(deps, "甲");

    assert.deepEqual(conversation.all().map((m) => m.id), before);
    assert.equal(systemText(conversation), text, "模型名没变，提示词不该动");
    assert.deepEqual(pushed, [], "状态栏上什么都没变，不必推");
  });
});

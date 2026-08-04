/**
 * 「问用户」的测试 —— 第 18 项那个工具
 *
 * 面板是一条链（答完一个接下一个），所以测试里手工"走"这条链：
 * 拿到 `CommandOutcome` 就按它的 kind 继续走，直到 resolve 被调用。
 * 这样验的是**真实的流转**，不是各段孤立地看一眼。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-ask-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { buildAskUserPicker, validateAskQuestions } = await import("../commands/ask-user-panel.ts");
const { makeAskUserTool } = await import("./ask-tools.ts");
const { TideError } = await import("../errors.ts");

import type { AskQuestion, AskResult } from "../commands/ask-user-panel.ts";
import type { CommandOutcome, PickerRequest } from "../commands/commands.ts";

after(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

function q(overrides: Partial<AskQuestion> = {}): AskQuestion {
  return {
    question: "用哪个库？",
    header: "选库",
    options: [
      { label: "甲库", description: "轻，但功能少" },
      { label: "乙库", description: "全，但重" },
    ],
    ...overrides,
  };
}

// ── 参数校验 ────────────────────────────────────────────────────────

describe("第 18 项 · 问用户的参数校验", () => {
  test("合法的放行", () => {
    assert.equal(validateAskQuestions([q()]), undefined);
  });

  test("一个问题都没有：拦", () => {
    assert.match(validateAskQuestions([]) ?? "", /至少要问一个/);
  });

  test("超过 4 个问题：拦", () => {
    const many = [1, 2, 3, 4, 5].map((i) => q({ question: `问题 ${i}？` }));
    assert.match(validateAskQuestions(many) ?? "", /最多问 4 个/);
  });

  test("🔴 只有 1 个选项：拦——那不叫选择题", () => {
    const bad = q({ options: [{ label: "唯一", description: "没得选" }] });
    assert.match(validateAskQuestions([bad]) ?? "", /至少要 2 个/);
  });

  test("超过 4 个选项：拦", () => {
    const bad = q({
      options: [1, 2, 3, 4, 5].map((i) => ({ label: `选项${i}`, description: "说明" })),
    });
    assert.match(validateAskQuestions([bad]) ?? "", /最多 4 个/);
  });

  test("问题文字重复：拦", () => {
    assert.match(validateAskQuestions([q(), q()]) ?? "", /问题重复/);
  });

  test("同一问题里选项标签重复：拦", () => {
    const bad = q({
      options: [
        { label: "同名", description: "甲" },
        { label: "同名", description: "乙" },
      ],
    });
    assert.match(validateAskQuestions([bad]) ?? "", /选项标签重复/);
  });

  test("🔴 选项缺 description：拦——没这句话用户没法比较", () => {
    const bad = q({
      options: [
        { label: "甲", description: "" },
        { label: "乙", description: "说明" },
      ],
    });
    assert.match(validateAskQuestions([bad]) ?? "", /description/);
  });

  test("缺 header：拦", () => {
    assert.match(validateAskQuestions([q({ header: "" })]) ?? "", /header/);
  });
});

// ── 面板流转 ────────────────────────────────────────────────────────

describe("第 18 项 · 面板流转", () => {
  test("单选：选一个就交出答案", () => {
    let result: AskResult | undefined;
    const picker = buildAskUserPicker([q()], (r) => {
      result = r;
    });

    assert.equal(picker.subtitle, "用哪个库？");
    // 「其他」永远在，且在最后。
    assert.equal(picker.options.at(-1)?.label, "其他（自己写）");
    assert.equal(picker.options.length, 3, "2 个选项 + 一个「其他」");
    // 选项说明进 hint，用户能看见"选它会怎样"。
    assert.equal(picker.options[0]?.hint, "轻，但功能少");

    picker.onChoose("opt:甲库");
    assert.ok(result, "选完应该立刻交出答案");
    assert.equal(result.cancelled, false);
    assert.deepEqual(result.cancelled === false ? result.answers : [], [
      { question: "用哪个库？", answers: ["甲库"], custom: false },
    ]);
  });

  test("多个问题：逐个问，全答完才交", async () => {
    let result: AskResult | undefined;
    const questions = [q(), q({ question: "要不要写测试？", header: "测试" })];
    let picker = buildAskUserPicker(questions, (r) => {
      result = r;
    });

    assert.match(picker.title, /1\/2/, "标题要显示进度");
    const next = await picker.onChoose("opt:甲库");
    // ⚠️ 比的是布尔值，不是 `assert.equal(result, undefined)`——后者会把 result
    // 的类型收窄成 undefined，下面那个 assert.ok 就成了 never，类型检查过不去。
    assert.equal(result === undefined, true, "第一个答完还不该交");
    assert.equal(next.kind, "picker");
    picker = (next as { kind: "picker"; picker: PickerRequest }).picker;
    assert.match(picker.title, /2\/2/);

    picker.onChoose("opt:乙库");
    assert.ok(result);
    assert.equal(result.cancelled === false && result.answers.length, 2);
  });

  test("🔴 选「其他」：走自由输入，答案标成 custom", async () => {
    let result: AskResult | undefined;
    const picker = buildAskUserPicker([q()], (r) => {
      result = r;
    });

    const outcome = await picker.onChoose("other");
    assert.equal(outcome.kind, "input", "选「其他」应该弹输入框");
    const input = (outcome as { kind: "input"; input: { onSubmit(t: string): unknown } }).input;

    await input.onSubmit("我想用丙库");
    assert.ok(result);
    assert.equal(result.cancelled, false);
    const answer = result.cancelled === false ? result.answers[0] : undefined;
    assert.deepEqual(answer?.answers, ["我想用丙库"]);
    assert.equal(answer?.custom, true, "要标成自己写的，模型才知道这不是它给的选项");
  });

  test("「其他」里什么都没打：回到面板，不交空答案", async () => {
    let result: AskResult | undefined;
    const picker = buildAskUserPicker([q()], (r) => {
      result = r;
    });
    const outcome = await picker.onChoose("other");
    const input = (outcome as { kind: "input"; input: { onSubmit(t: string): unknown } }).input;
    const back = (await input.onSubmit("   ")) as CommandOutcome;
    assert.equal(back.kind, "picker", "空输入该退回面板");
    assert.equal(result, undefined, "绝不能把空串当成一个答案交上去");
  });

  test("多选：勾几个一起交，顺序跟列表一致", async () => {
    let result: AskResult | undefined;
    const multi = q({
      question: "要开哪些功能？",
      header: "功能",
      multiSelect: true,
      options: [
        { label: "甲", description: "一" },
        { label: "乙", description: "二" },
        { label: "丙", description: "三" },
      ],
    });
    const picker = buildAskUserPicker([multi], (r) => {
      result = r;
    });

    assert.equal(picker.multiSelect, true);
    assert.ok(picker.onChooseMany, "开了多选就必须给多选回调");

    await picker.onChooseMany?.(["opt:甲", "opt:丙"]);
    assert.ok(result);
    assert.deepEqual(result.cancelled === false ? result.answers[0]?.answers : [], ["甲", "丙"]);
  });

  test("多选里勾了「其他」：先让他打字，再和勾中的合并", async () => {
    let result: AskResult | undefined;
    const multi = q({ multiSelect: true });
    const picker = buildAskUserPicker([multi], (r) => {
      result = r;
    });

    const outcome = (await picker.onChooseMany?.(["opt:甲库", "other"])) as CommandOutcome;
    assert.equal(outcome.kind, "input");
    const input = (outcome as { kind: "input"; input: { onSubmit(t: string): unknown } }).input;
    await input.onSubmit("还要丙库");

    assert.ok(result);
    assert.deepEqual(result.cancelled === false ? result.answers[0]?.answers : [], [
      "甲库",
      "还要丙库",
    ]);
  });

  test("有 preview 的选项才开分栏预览", () => {
    const withPreview = q({
      options: [
        { label: "甲", description: "一", preview: "示例代码 A" },
        { label: "乙", description: "二", preview: "示例代码 B" },
      ],
    });
    const picker = buildAskUserPicker([withPreview], () => {});
    assert.equal(picker.preview?.("opt:甲"), "示例代码 A");

    // 没给 preview 的问题不该开分栏——空白的右半屏只是噪音。
    const plain = buildAskUserPicker([q()], () => {});
    assert.equal(plain.preview, undefined);
  });
});

// ── 工具本体 ────────────────────────────────────────────────────────

describe("第 18 项 · 问用户工具", () => {
  function ctx() {
    return {
      workspaceRoot: dataRoot,
      permissionMode: "default" as const,
      signal: new AbortController().signal,
      turn: 1,
    };
  }

  test("答完之后回给模型的话里带着问题和答案", async () => {
    const tool = makeAskUserTool({
      ask: async () => ({
        cancelled: false,
        answers: [{ question: "用哪个库？", answers: ["甲库"], custom: false }],
      }),
    });
    const out = await tool.execute({ questions: [q()] }, ctx());
    assert.match(out, /用哪个库？/);
    assert.match(out, /甲库/);
  });

  test("🔴 用户自己写的答案要标出来", async () => {
    const tool = makeAskUserTool({
      ask: async () => ({
        cancelled: false,
        answers: [{ question: "用哪个库？", answers: ["丙库"], custom: true }],
      }),
    });
    const out = await tool.execute({ questions: [q()] }, ctx());
    assert.match(out, /用户自己写的/, "不标的话模型会拿它去匹配自己预设的分支");
  });

  test("🔴 用户按 Esc 一个没答：如实说没答，不许编答案", async () => {
    const tool = makeAskUserTool({
      ask: async () => ({ cancelled: true, answered: [] }),
    });
    const out = await tool.execute({ questions: [q()] }, ctx());
    assert.match(out, /没有回答/);
    assert.match(out, /别再问同一批问题/, "得防住它原地再问一遍");
    assert.doesNotMatch(out, /甲库|乙库/, "不能出现任何像是答案的东西");
  });

  test("🔴 答了一半就关掉：答到的照给，没答的说清没答", async () => {
    const tool = makeAskUserTool({
      ask: async () => ({
        cancelled: true,
        answered: [{ question: "用哪个库？", answers: ["甲库"], custom: false }],
      }),
    });
    const out = await tool.execute(
      { questions: [q(), q({ question: "要不要写测试？", header: "测试" })] },
      ctx(),
    );
    assert.match(out, /答了前 1 个/);
    assert.match(out, /甲库/, "答到的不该浪费");
    assert.match(out, /没答的那些别再问一遍/);
  });

  test("参数畸形：报参数错让模型改，不把畸形面板摆给用户", async () => {
    const tool = makeAskUserTool({
      ask: async () => {
        throw new Error("不该走到这里——参数校验就该拦住");
      },
    });
    await assert.rejects(
      () => tool.execute({ questions: [q({ options: [{ label: "只有一个", description: "x" }] })] }, ctx()),
      (err: unknown) => {
        assert.ok(err instanceof TideError);
        assert.match(err.message, /至少要 2 个/);
        return true;
      },
    );
    await assert.rejects(() => tool.execute({ questions: "不是数组" }, ctx()), /数组/);
  });

  test("🔴 P0-12：工具侧收到 cancelled 会如实告诉模型（下游早就写好了，缺的只是上游）", async () => {
    const tool = makeAskUserTool({ ask: async () => ({ cancelled: true, answered: [] }) });
    const out = await tool.execute({ questions: [q()] }, ctx());
    assert.match(out, /没有回答/);
  });

  test("🔴 能力位：只读、**不可并发**（两个面板会互相盖住）", () => {
    const tool = makeAskUserTool({ ask: async () => ({ cancelled: false, answers: [] }) });
    assert.equal(tool.capabilities?.readOnly, true);
    assert.equal(tool.capabilities?.concurrencySafe, false);
  });

  test("描述里写着计划模式的用法边界（那段硬约束）", () => {
    const tool = makeAskUserTool({ ask: async () => ({ cancelled: false, answers: [] }) });
    assert.match(tool.description, /计划模式/);
    assert.match(tool.description, /还看不到你的计划/, "得说清为什么不能问「计划行不行」");
    assert.match(tool.description, /读代码能得到答案的别问/);
  });
});

// ── P0-12：Esc 取消曾经不通知发起方，工具永久挂死 ───────────────────

describe("P0-12 · 面板被关掉必须通知发起方（AskCancelled 从没被产生过）", () => {
  test("🔴 面板给了 onCancel——没有它，Esc 之后发起方永远等不到答案", () => {
    const picker = buildAskUserPicker([q()], () => {});
    assert.equal(
      typeof picker.onCancel,
      "function",
      "🔴 没有取消回调 = 用户一按 Esc，那个 await 就再也不返回",
    );
  });

  test("🔴 调 onCancel 真的 resolve 成 AskCancelled", () => {
    let result: AskResult | undefined;
    const picker = buildAskUserPicker([q()], (r) => {
      result = r;
    });

    picker.onCancel?.();

    assert.ok(result, "🔴 onCancel 之后必须有结果，不许把发起方晾着");
    assert.equal(result.cancelled, true);
  });

  test("🔴 已经答完的问题不浪费，一并带回去", async () => {
    let result: AskResult | undefined;
    const questions = [q(), q({ question: "要不要写测试？", header: "测试" })];
    const first = buildAskUserPicker(questions, (r) => {
      result = r;
    });

    const next = await first.onChoose("opt:甲库");
    const second = (next as { kind: "picker"; picker: PickerRequest }).picker;
    second.onCancel?.();

    assert.ok(result);
    assert.equal(result.cancelled, true);
    assert.equal(result.cancelled === true && result.answered.length, 1, "答过的那一个要带回去");
  });

  test("🔴 「其他」那个输入框的 Esc 也要通知（标签上写着「Esc 取消」）", async () => {
    let result: AskResult | undefined;
    const picker = buildAskUserPicker([q()], (r) => {
      result = r;
    });

    const outcome = await picker.onChoose("other");
    assert.equal(outcome.kind, "input");
    const input = (outcome as { kind: "input"; input: { onCancel?: () => void; label: string } })
      .input;
    assert.match(input.label, /Esc 取消/, "标签这么写了就得真能取消");
    assert.equal(typeof input.onCancel, "function");

    input.onCancel?.();
    assert.ok(result);
    assert.equal(result.cancelled, true);
  });

  test("取消只终结一次：答完之后再 onCancel 不会把结果改掉", () => {
    const seen: AskResult[] = [];
    const picker = buildAskUserPicker([q()], (r) => seen.push(r));

    picker.onChoose("opt:甲库");
    picker.onCancel?.();

    assert.equal(seen.length, 1, "resolve 只许生效一次");
    assert.equal(seen[0]?.cancelled, false, "已经答完了就不该被后来的取消翻案");
  });

});

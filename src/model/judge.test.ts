/**
 * 小模型判卷契约的测试 —— 第 247 项
 *
 * 🔴 **这个文件存在的理由，就是第一条测试。**
 *
 * 契约（`JUDGE_OUTPUT_CONTRACT`，塞进提示词）和解析器（`parseJudgeVerdict`）
 * 必须配套。它们分开住在两个常量里，靠"人记得同步"是靠不住的——
 * 这个项目三轮 review 的 P0 主线正是「防线做了、注释也写了、
 * **却覆盖不到它自己举的那个例子**」。
 *
 * 所以第一条测试**直接从契约文本里把示例抠出来**喂给解析器：
 * 谁改了措辞而没改解析，它当场红。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { JUDGE_OUTPUT_CONTRACT, parseJudgeVerdict } from "./judge.ts";

describe("🔴 第 247 项 · 判卷契约和解析器必须配套", () => {
  /** 把契约里反引号包着的示例抠出来，比如 `PASS`、`FAIL: <一句话说明哪里不对>`。 */
  function examplesInContract(): string[] {
    return [...JUDGE_OUTPUT_CONTRACT.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
  }

  test("🔴 契约里举的例子，解析器一个不漏地认得（改措辞不改解析 = 这条红）", () => {
    const examples = examplesInContract();
    assert.ok(examples.length >= 2, `契约里该有至少两个示例，实际 ${examples.length} 个`);

    const passExample = examples.find((e) => !/^FAIL/i.test(e));
    const failExample = examples.find((e) => /^FAIL/i.test(e));
    assert.ok(passExample, "🔴 契约里找不到「通过」的示例了");
    assert.ok(failExample, "🔴 契约里找不到「不通过」的示例了");

    assert.equal(parseJudgeVerdict(passExample).passed, true, `🔴 「${passExample}」该判通过`);
    assert.equal(parseJudgeVerdict(failExample).passed, false, `🔴 「${failExample}」该判拦下`);
  });

  test("契约自己也要说清「不确定就放行」——那是 fail-open 的依据", () => {
    assert.match(JUDGE_OUTPUT_CONTRACT, /不确定/, "🔴 这句没了的话，fail-open 就成了没来由的默认值");
  });
});

describe("第 247 项 · 解析判卷输出", () => {
  test("FAIL 开头算拦下，说明要剥掉前缀", () => {
    const v = parseJudgeVerdict("FAIL: 少写了一个测试");
    assert.equal(v.passed, false);
    assert.equal(v.report, "少写了一个测试");
  });

  test("PASS 开头算放行，前缀同样剥掉", () => {
    const v = parseJudgeVerdict("PASS");
    assert.equal(v.passed, true);
    assert.equal(v.report, "");
  });

  test("大小写不敏感（模型不一定全大写）", () => {
    assert.equal(parseJudgeVerdict("fail: 不行").passed, false);
    assert.equal(parseJudgeVerdict("  Fail: 不行").passed, false, "前面有空白也要认");
  });

  test("🔴 只看开头，不全文搜——说明里提到 FAIL 不算拦下", () => {
    const v = parseJudgeVerdict("PASS，顺带一句：想避免 FAIL 的话建议补个测试");
    assert.equal(v.passed, true, "🔴 全文搜的话这句会被当成拦截，模型越话多越容易误拦");
  });

  test("🔴 认不出来的输出算放行——fail-open 是有意的，不是漏了", () => {
    for (const reply of ["", "   ", "不通过：这里不对", '{"verdict":"fail"}', "我觉得还行吧"]) {
      assert.equal(
        parseJudgeVerdict(reply).passed,
        true,
        `🔴 「${reply}」该按放行处理（拦错了比放过更烦人，见 judge.ts 文件头）`,
      );
    }
  });
});

/**
 * 问服务商要模型列表 —— 第 255 项
 *
 * ## ⚠️ 这里只测**解析**，没测真发请求那一段
 *
 * `listModels` 里真正发 HTTP 的那几行要 mock 全局 `fetch` 才测得到，
 * 而那种 mock 的代价（污染全局、和别的测试抢同一个 `globalThis.fetch`）
 * 大于它能锁住的东西。
 *
 * **那一段的行为由调用方那侧的注入测试覆盖**：
 * `/addmodel` 和 `/model` 都开了 `listModels` 的注入口，
 * 「拉到了要让人选」「拉不到也要能用」两条主性质在那儿钉着。
 *
 * 🔴 如实记下来：**「拉不到」的那几种分支（401 / 404 / 超时）本身没有测试。**
 * 它们只有各自一句给人看的话，写错了不会有任何东西报警。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { listFailureNotice, parseModelList } from "./list-models.ts";

describe("第 255 项 · 从各家的响应里认出模型名", () => {
  test("OpenAI 标准形状：{ data: [{ id }] }", () => {
    assert.deepEqual(
      parseModelList({ data: [{ id: "gpt-4" }, { id: "gpt-3.5" }] }),
      ["gpt-3.5", "gpt-4"],
      "顺带排了序——各家返回的顺序没个准",
    );
  });

  test("有的家用 models 而不是 data，也认", () => {
    assert.deepEqual(parseModelList({ models: [{ id: "qwen-plus" }] }), ["qwen-plus"]);
  });

  test("直接给字符串数组的也认", () => {
    assert.deepEqual(parseModelList({ data: ["a", "b"] }), ["a", "b"]);
  });

  test("没有 id 就退而认 name", () => {
    assert.deepEqual(parseModelList({ data: [{ name: "某模型" }] }), ["某模型"]);
  });

  test("🔴 重复的只留一个（有的家会把同一个模型列两遍）", () => {
    assert.deepEqual(parseModelList({ data: [{ id: "a" }, { id: "a" }, { id: "b" }] }), ["a", "b"]);
  });

  test("🔴 认不出来就返回空数组，不许瞎编一个出来", () => {
    for (const junk of [null, undefined, 42, "字符串", {}, { data: "不是数组" }, { data: [{}] }]) {
      assert.deepEqual(parseModelList(junk), [], `🔴 ${JSON.stringify(junk)} 不该认出东西来`);
    }
  });

  test("混着垃圾的时候，认得出的留下、认不出的丢掉", () => {
    assert.deepEqual(parseModelList({ data: [{ id: "好的" }, {}, null, 7, { id: "" }] }), ["好的"]);
  });
});

describe("第 255 项 · 拉不到时那句话", () => {
  test("🔴 要带上原因，还要给下一步——光说「失败了」等于把人丢在原地", () => {
    const text = listFailureNotice("这家没有提供模型列表接口（404）");
    assert.match(text, /404/, "原因要在");
    assert.match(text, /自己填/, "下一步要在");
  });
});

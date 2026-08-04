/**
 * 钩子的 matcher 语法 —— 第 170 项
 *
 * ## 三段式
 *
 *   `*` 或留空   全匹配
 *   `A|B`        多选**精确**匹配（不是正则的或，是"就这几个名字之一"）
 *   其余         整串按**正则**编译
 *
 * 为什么不干脆全用正则：三段式比纯正则**好写也好读**。
 * 九成场景是"就匹配这两个工具"，写 `read_file|write_file` 比
 * 写 `^(read_file|write_file)$` 顺手得多，也不容易漏掉锚点写成部分匹配。
 *
 * ## 🔴 `A|B` 是精确匹配这件事很容易写错
 *
 * 如果按正则处理，`read|write` 会匹配上 `read_file`（部分匹配）——
 * 那和用户想的"就这两个"完全是两回事。所以这一档**单独拆出来**先判。
 *
 * ## MCP 工具的名字（第 170 项）
 *
 * 经 MCP 来的工具以 `服务器名__工具名`（`server__tool`）参与匹配。
 * 这里不做特殊处理——调用方把这个拼好的名字传进来就行。
 */

import { ErrorKind, TideError } from "../errors.ts";

/** 编译好的 matcher。`undefined` 表示全匹配。 */
export type CompiledMatcher = ((subject: string) => boolean) | undefined;

/**
 * 编译一条 matcher。
 *
 * @throws 正则写坏了当场抛——配置错误要在加载时炸，不能等到事件真发生时才发现
 *         （那时候钩子静默不触发，用户只会觉得"我的钩子怎么不响"）。
 */
export function compileMatcher(raw: string | undefined, where: string): CompiledMatcher {
  const pattern = raw?.trim() ?? "";
  // ① 全匹配
  if (pattern === "" || pattern === "*") return undefined;

  // ② `A|B` 多选精确匹配。
  //    判据：只含"名字字符"和竖线。含别的（`.`、`*`、`^`、括号…）就按正则走。
  if (/^[A-Za-z0-9_:-]+(?:\|[A-Za-z0-9_:-]+)*$/.test(pattern)) {
    const names = new Set(pattern.split("|"));
    return (subject) => names.has(subject);
  }

  // ③ 整串按正则。
  let regexp: RegExp;
  try {
    regexp = new RegExp(pattern);
  } catch (err) {
    throw new TideError(ErrorKind.Configuration, `钩子的 matcher 正则写坏了：${pattern}`, {
      cause: err instanceof Error ? err : undefined,
      context: { where },
      guidance: "要么写成 `工具名A|工具名B` 这种精确列举，要么写一个能编译的正则。",
    });
  }
  return (subject) => regexp.test(subject);
}

/** 匹配。`undefined` 的 matcher 恒真。 */
export function matches(matcher: CompiledMatcher, subject: string): boolean {
  return matcher === undefined || matcher(subject);
}

/**
 * 问一家服务商「你这儿有哪些模型」 —— 第 255 项
 *
 * ## 为什么要有这条路
 *
 * `config/model-presets.ts` 里那张表**必然会过期**——模型名换代、下线是常事
 * （2026-07-31 就踩过一次：`deepseek-chat` 早就下线了，服务端回 400 `Model Not Exist`）。
 *
 * 而 OpenAI 兼容协议本来就有一个标准端点 `GET /models`。
 * **从那儿拉到的永远是最新的**，不用等谁来改预设表。
 *
 * 所以分工是：
 * · **预设表**负责「接上就能先跑起来」——给一个多半能用的默认模型名
 * · **这条路**负责「换成这家真正有的那个」——实时、不过期
 *
 * ## 🔴 它和第 231 项「不预先验证」不冲突
 *
 * 第 231 项拍板 `/key` **不预先验证密钥**，理由是那要**真发一次推理请求**，
 * 属于花钱操作，不该每换一次密钥就默默花一次。
 *
 * `GET /models` 是**元数据查询，不是推理**——不产生 token 费用。
 * 而且它只在用户**主动要换模型名**时才发，不是每次换密钥都发。
 * 两件事的代价完全不同，别把那条结论套过来。
 *
 * ## ⚠️ 拉不到是常态，不是错误
 *
 * 有些服务商没实现这个端点，有些要特殊权限。**拉不到就让用户自己填**，
 * 不许把整条"换模型名"的路堵死——那会把一个「少一个便利」变成「功能不可用」。
 */

// 🔴 **有意不 import TideError**：这个模块一条都不抛（见 `listModels` 上的注释）——
// 拉不到模型列表是常态，调用方要能退回到"自己填"，不该被异常打断整条流程。
import { log } from "../log/logger.ts";

/** 一次拉取的结果。 */
export type ListModelsResult =
  | { ok: true; models: string[] }
  /** 拉不到。`why` 是给人看的一句话，**必须能指导下一步**。 */
  | { ok: false; why: string };

/** 别让它挂太久——这是交互路径上的一步，用户在等着选。 */
export const LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * 从 OpenAI 兼容响应里把模型 id 抠出来。
 *
 * 标准形状是 `{ data: [{ id: "gpt-4" }, …] }`，但各家多少有出入，
 * 所以**认得出多少算多少**，一个都认不出再报错。
 */
export function parseModelList(body: unknown): string[] {
  const root = body as { data?: unknown; models?: unknown } | null;
  if (root === null || typeof root !== "object") return [];
  // 标准是 `data`；有的家用 `models`，顺手也认。
  const raw = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : [];
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      ids.push(item);
      continue;
    }
    if (typeof item === "object" && item !== null) {
      const id = (item as { id?: unknown; name?: unknown }).id;
      const name = (item as { id?: unknown; name?: unknown }).name;
      if (typeof id === "string" && id !== "") ids.push(id);
      else if (typeof name === "string" && name !== "") ids.push(name);
    }
  }
  // 去重并排序——各家返回的顺序没个准，排一下好找。
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/**
 * 问一家服务商有哪些模型。
 *
 * 🔴 **不抛**。拉不到返回 `{ ok: false, why }`——调用方要能退回到"自己填"，
 * 而不是被一个异常打断整条流程。
 */
export async function listModels(options: {
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ListModelsResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/models`;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LIST_MODELS_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${options.apiKey}` },
      signal,
    });
  } catch (err) {
    if (timeout.aborted) {
      return { ok: false, why: `问 ${url} 超过 ${(options.timeoutMs ?? LIST_MODELS_TIMEOUT_MS) / 1000} 秒没回。` };
    }
    log.debug("models.list_failed", { url, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, why: `连不上 ${url}——检查网络，或者确认接口地址填对了。` };
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    /**
     * 🔴 **401 要单独说**：那是密钥的问题，不是"这家没有这个端点"。
     * 混成一句「拉不到」的话，用户会去改地址，而真正错的是密钥。
     */
    if (response.status === 401 || response.status === 403) {
      return { ok: false, why: `密钥被拒（HTTP ${response.status}）——先确认这把密钥对不对。` };
    }
    if (response.status === 404) {
      return { ok: false, why: "这家没有提供模型列表接口（404），模型名得自己填。" };
    }
    return {
      ok: false,
      why: `问模型列表时服务端回了 HTTP ${response.status}${text === "" ? "" : `：${text.slice(0, 120)}`}`,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, why: "服务端回的不是合法 JSON，认不出模型列表。" };
  }

  const models = parseModelList(body);
  if (models.length === 0) {
    // Fail loud：接口通了但一个都没认出来，如实说，别让人以为"这家没模型"。
    return { ok: false, why: "接口通了，但返回里一个模型名都没认出来（格式和 OpenAI 那套不一样）。" };
  }
  log.debug("models.listed", { url, count: models.length });
  return { ok: true, models };
}

/** 把拉不到时那句话包成一条能直接显示的提示。 */
export function listFailureNotice(why: string): string {
  return `拉不到模型列表：${why}\n自己填一个模型名也是一样的——服务商文档里那个 id。`;
}

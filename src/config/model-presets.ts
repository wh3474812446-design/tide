/**
 * 服务商预设 —— 第 255 项（**覆盖第 213 项**）
 *
 * ## 这一份是干什么的
 *
 * 让接一家服务商变成**「选一个厂商 + 粘一把密钥」**，地址、默认模型名、
 * 窗口大小全都预置好，粘完就能用。
 *
 * 首启向导（`app/onboarding.ts`）和 `/addmodel`（`commands/add-model.ts`）
 * **共用这一份**——两处各写一遍的话，向导里能选的厂商和会话里能加的厂商会慢慢分叉。
 *
 * ## 🔴 它覆盖了第 213 项，这里记清楚为什么
 *
 * 第 213 项（2026-07-31，拍板原话）把预设砍到只剩 DeepSeek 和「别的」两档。
 * 2026-08-04 明确要求反过来：**「把所有国内模型都配好一个直接粘 api
 * 就能用的地方」**。理由是当时砍掉的代价在真用起来的时候露出来了——
 * 接一家新厂商要自己去翻文档找地址、找模型名，那不是"自用工具"该有的样子。
 *
 * ⚠️ **第 0.3 项仍然没变**：接口走 OpenAI 兼容协议，一套接口通吃多家。
 * 变的只是**预置哪几家**，别家照样能接（走「别的」自己填地址）。
 *
 * ## 🔴🔴 这张表会过期，而且过期的表现很难认
 *
 * 2026-07-31 踩过一次：`deepseek-chat` 是**旧别名、当年 7/24 已下线**，
 * 而且窗口从 1M 写成了 128K（等于白白早压缩）。
 *
 * **过期长什么样：**
 * · 地址过期 → 连不上 / 404
 * · 模型名过期 → 服务端回 **400 `Model Not Exist`**（DeepSeek 的原话）
 * · 窗口写小了 → 不报错，只是**压缩来得比该来的早**（最难发现的一种）
 *
 * 🔴 **撞上前两种，八成就是这张表过期了，来改这个文件。**
 * 而「换成这家的另一个模型」不用等我改——`/model` 里那条
 * **实时从 `/models` 接口拉列表**的路（第 255 项）永远是最新的。
 *
 * ## ⚠️ 默认模型名一律挑「便宜够用」那一档
 *
 * 预设是给"刚接上、先跑通"用的。挑贵的那档意味着用户第一次试就在烧钱，
 * 而他这会儿还不知道自己接对没接对。想换强的走 `/model` → 换模型名。
 *
 * ## 🔴🔴 进这张表的硬门槛：**贴完密钥就能用，一步都不用再做**
 *
 * 2026-08-04 第四轮 review 之后 拍板，摘掉了两家：
 *
 * · **豆包（火山方舟）** —— 它的模型名常常是控制台里创建的「推理接入点 ID」
 *   （形如 `ep-2026...`），不是通用模型名。原来那条预设自己的注释就写着
 *   「这里给的默认值大概率要改」、hint 写着「模型名多半要换成你的推理接入点 ID」——
 *   **也就是这一家贴完密钥不能直接用**，却和能直接用的几家并排列在选择器里。
 * · **MiniMax** —— `baseUrl` 原来填 `https://api.minimax.chat/v1`，
 *   而 provider 一律拼 `/chat/completions`，这家的兼容路径未必是这个。
 *   **没验过**（发真请求要花钱），而没验过的条目放在"贴完就能用"的清单里，
 *   本身就是那个中间态。
 *
 * 🔴 **判据是那条一贯的口径：「要么完整照搬，要么干脆不做，中间态别放推荐位」。**
 * 半吊子支持的服务商和完整支持的并排出现，第一次用的人根本分不出来——
 * 他会以为是自己配错了。
 *
 * **要加回来（或者新加一家），先满足这两条**：
 *   ① `baseUrl` + `/chat/completions` 真的通（联网发一次最小请求验过）
 *   ② `model` 是这家**通用**的模型名，贴完密钥不用再改一个字
 * 满足不了就走「别的（自己填接口地址）」那一档——那是它该待的地方。
 */

export interface ModelPreset {
  /** 预设 id，也用作默认的账号名和模型别名。 */
  key: string;
  /** 选择器里显示的名字。 */
  label: string;
  /** OpenAI 兼容的接口地址。空串 = 让用户自己填。 */
  baseUrl: string;
  /**
   * 🔴 **填的是接口认的 id，不是官网展示名。**
   *
   * 2026-07-31 实战踩过：照着官网展示名填成「deepseek v4 pro」（带空格），
   * 服务端回 400 `Model Not Exist`。
   */
  model: string;
  /** 上下文窗口。宁可保守——写大了会压不住，写小了只是早压。 */
  contextWindow: number;
  /**
   * 这个默认模型能不能看图。
   *
   * 🔴 第 214 项：这是**唯一判据**，标了才把图递给模型。
   * 标错的代价不对称：标成能看而其实不能 → 读一张图**整条请求被服务端拒掉**。
   * 所以这里一律标默认模型的实际能力，**拿不准就填 false**。
   */
  vision: boolean;
  /** 去哪儿拿密钥，一句话。 */
  hint: string;
  /** 要不要当场问「这个模型能看图吗」。只有「自己填」那档需要。 */
  askVision?: boolean;
}

/**
 * 🔴 **地址和模型名截至 2026-08-04**。改这张表的时候，把日期一起改了。
 *
 * 排序：实际在用的排前面，其余按名字。「别的」永远垫底。
 */
export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    key: "deepseek",
    label: "DeepSeek（深度求索）",
    baseUrl: "https://api.deepseek.com",
    // v1 真机验证过能调通（2026-07-31）。
    model: "deepseek-v4-pro",
    contextWindow: 1_000_000,
    vision: false,
    hint: "密钥在 platform.deepseek.com 拿",
  },
  {
    key: "qwen",
    label: "通义千问（阿里云百炼）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    contextWindow: 131_072,
    vision: false,
    hint: "密钥在 bailian.console.aliyun.com 拿。要看图换成 qwen-vl-plus",
  },
  {
    key: "kimi",
    label: "Kimi（月之暗面）",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-32k",
    contextWindow: 32_768,
    vision: false,
    hint: "密钥在 platform.moonshot.cn 拿",
  },
  {
    key: "glm",
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
    contextWindow: 128_000,
    vision: false,
    hint: "密钥在 bigmodel.cn 拿。glm-4-flash 免费额度大，适合先跑通",
  },
  {
    key: "siliconflow",
    label: "硅基流动（SiliconFlow）",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-7B-Instruct",
    contextWindow: 32_768,
    vision: false,
    hint: "密钥在 cloud.siliconflow.cn 拿。这家聚合了很多开源模型，模型名带斜杠",
  },
  {
    key: "stepfun",
    label: "阶跃星辰（StepFun）",
    baseUrl: "https://api.stepfun.com/v1",
    model: "step-1-8k",
    contextWindow: 8_192,
    vision: false,
    hint: "密钥在 platform.stepfun.com 拿",
  },
  {
    key: "hunyuan",
    label: "腾讯混元",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    model: "hunyuan-turbo",
    contextWindow: 32_768,
    vision: false,
    hint: "密钥在腾讯云控制台的混元大模型页拿",
  },
  {
    key: "baichuan",
    label: "百川智能",
    baseUrl: "https://api.baichuan-ai.com/v1",
    model: "Baichuan4-Turbo",
    contextWindow: 32_768,
    vision: false,
    hint: "密钥在 platform.baichuan-ai.com 拿",
  },
  {
    key: "custom",
    label: "别的（自己填接口地址）",
    baseUrl: "",
    model: "",
    contextWindow: 128_000,
    vision: false,
    askVision: true,
    hint: "任何 OpenAI 兼容的接口都行，包括本机自建的",
  },
];

/** 按 id 找预设。找不到返回 undefined。 */
export function presetOf(key: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((p) => p.key === key);
}

/** 「自己填」那一档的 id。判断走不走手填流程用它，别在别处硬写字符串。 */
export const CUSTOM_PRESET_KEY = "custom";

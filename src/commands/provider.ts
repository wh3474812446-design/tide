/**
 * `/provider` —— 加一个账号（第 254 项）
 *
 * ## 为什么需要它
 *
 * 第 229 项引入了「账号」：**一把密钥挂多个模型**，密钥在 `credentials.json` 里
 * 按账号名存。但当时没做**新增**的入口——账号只能手写进 `settings.json`。
 *
 * 于是 2026-08-04 实际使用中撞上了：`/key` 只列出一个 DeepSeek，
 * 「好像只能切 deepseek 的，没法接别的厂商」。**那不是写死了，是配置里只有一个**；
 * 而想加第二个，全部命令里没有任何入口。
 *
 * ## 收哪两样，为什么只收两样
 *
 * 账号本身只有 `baseUrl` 一个字段（见 `ProviderConfig`），加上账号名就够了。
 * **密钥不在这里收**——它走 `/key`（第 231 项那条路有掩码，而且写盘要管权限位 0600）。
 * 这里做完会直接告诉你下一步敲什么，不让人自己猜。
 *
 * ## ⚠️ 加完要重启才生效，但**重启不在这条命令里**
 *
 * `settings` 是装配时读死的一个对象，进程内改文件不会让它变。
 *
 * 🔴 **这段话 2026-08-04 第四轮更正过**：它原来写着「这条命令写完盘会重启 Tide
 * 并接上当前会话」——**没有**。这条命令返回的是一个 `notice`，一行重启代码都没有，
 * 而底下 `makeProviderCommand` 的注释写的又是「这条命令不需要重启」。
 * 同一个文件两处相反，正是第 244 项那条教训（**文档里的事实断言没有任何东西在验它**）
 * 在注释里的复发。
 *
 * 真实形态：账号写完盘 → 接着 `/addmodel` 挂模型（不用重起）→
 * **`/addmodel` 收尾那一步会给一个「现在重起」的按钮**，按下去接回这个会话。
 * 也就是说整条链只重起一次，而且那一下在 `/addmodel` 里。
 */

import { paths } from "../paths.ts";
import { patchUserSettings, readUserSettingsRaw, tableOf } from "../config/settings-write.ts";
import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";

/**
 * 账号名的判据。
 *
 * 🔴 **它会变成 `credentials.json` 里的一个键，也会被别的模型用 `provider` 引用**，
 * 所以不许有空白和引号这类会让人写错引用的字符。
 * 卡得松一点没关系（中文账号名是合法的，`公司内网` 就很好用），
 * 卡的是**看不见的字符**和会破坏引用的字符。
 */
export function checkName(name: string): string | undefined {
  if (name === "") return "名字不能是空的。";
  if (/\s/.test(name)) return "名字里不能有空格——它要被别的地方按名字引用。";
  if (/["'\\/]/.test(name)) return "名字里不能有引号或斜杠。";
  return undefined;
}

/**
 * `baseUrl` 的判据。**只挡明显错的**，不去联网试。
 *
 * 🔴 不预先验证是照第 231 项 `/key` 那条已拍板的口径：
 * 真发一次请求是**花钱操作**，不该为了填一个地址就默默花一次。
 * 填错了下一句话会拿到很明确的连接错误。
 */
export function checkBaseUrl(url: string): string | undefined {
  if (url === "") return "接口地址不能是空的。";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "这不是一个合法的网址（要带 https:// 开头）。";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "只认 http/https。";
  }
  // 🔴 密钥会随每一次请求发到这个地址上。明文 http 要说一声，但不拦——
  // 本机自建的推理服务（http://127.0.0.1:xxxx）是正当用法。
  return undefined;
}

/**
 * ⚠️ **这条命令自己不重启**，所以没有 deps。
 *
 * 加完账号还得 `/addmodel` 挂模型、`/key` 配密钥才用得上，
 * 中间重启纯属打断——**真正让新配置生效的那一下在 `/addmodel` 的收尾步**
 * （它有 `currentSessionId`，按下去返回 `kind: "resume"`）。
 * 文件头那段把这条链写全了。
 */
export function makeProviderCommand(): SlashCommand {
  const askBaseUrl = (name: string): CommandOutcome => ({
    kind: "input",
    input: {
      label: `账号「${name}」的接口地址（OpenAI 兼容的那个 baseUrl）`,
      placeholder: "https://api.example.com/v1",
      onSubmit: (typed: string): CommandOutcome => {
        const url = typed.trim();
        const bad = checkBaseUrl(url);
        if (bad !== undefined) return { kind: "error", text: bad };

        try {
          patchUserSettings((raw) => {
            raw["providers"] = { ...tableOf(raw, "providers"), [name]: { baseUrl: url } };
          });
        } catch (err) {
          return {
            kind: "error",
            text: `没能写进配置：${err instanceof Error ? err.message : String(err)}`,
          };
        }

        /**
         * 🔴 **不在这里顺手把密钥也收了。** 两个理由：
         * ① 写密钥有权限位（0600）和热重载缓存要管，那一份在 `/key`（第 231 项收口过）；
         * ② 这条命令做完要**重启**才生效，而重启会把没写盘的东西丢掉。
         * 所以明确告诉他下一步敲什么，不让他猜。
         */
        /**
         * 🔴 **这几句话必须和真实做得到的事对得上**（第 254 项落地当天改过一次）。
         *
         * 原来写的是「1. 先 /key 配密钥 2. 再 /addmodel 挂模型」，**两处都不对**：
         * ① `/key` 和 `/model` 用的是**装配时读死的那个 `settings` 对象**，
         *    刚写进文件的账号**这次会话里根本看不到**——不说重启的话，
         *    用户会去 `/key` 里找一个不存在的条目；
         * ② 顺序也反了：先挂模型再重启，只需要重起**一次**。
         *
         * 坑 20：界面主动给假的肯定答复，比静默忽略更坏。
         */
        return {
          kind: "notice",
          text: [
            `✅ 账号「${name}」已写进 ${paths.userSettingsFile}。`,
            "",
            /**
             * 🔴 **第 2 步 2026-08-04 第四轮改过**：原来写的是
             * 「重起一次：`/resume` 接回这个会话」——**那条命令做不到这件事**。
             * `resume.ts` 对「选中的就是当前会话」有一条故意的早退，
             * 只回一句「你已经在会话 X 里了」，不重起（敲 id 和走选择器都一样）。
             * 现在指向真正做得到的那个入口：`/addmodel` 收尾那一步的按钮。
             */
            "⚠️ 这一次会话还看不到它——配置是启动时读死的。按这个顺序走，只用重起一次：",
            `  1. \`/addmodel\` 给它挂一个模型（现在就能做，不用重起）`,
            `  2. \`/addmodel\` 最后会问你「现在让它生效？」——按下去就重起并接回这个会话`,
            `  3. 回来之后 \`/key\` 选「${name}」把密钥粘进去（那里有掩码）`,
            "",
            "ℹ️ 账号本身不会出现在 `/model` 里——`/model` 列的是模型。",
          ].join("\n"),
        };
      },
      onCancel: () => {},
    },
  });

  return {
    name: "provider",
    summary: "加一个账号（一把密钥挂多个模型）",
    kind: CommandKind.Local,
    run(): CommandOutcome {
      const existing = Object.keys(tableOf(readUserSettingsRaw(), "providers"));

      return {
        kind: "input",
        input: {
          label: "新账号叫什么（你自己起，比如 google、公司内网）",
          placeholder: existing.length > 0 ? `已有：${existing.join("、")}` : "google",
          onSubmit: (typed: string): CommandOutcome => {
            const name = typed.trim();
            const bad = checkName(name);
            if (bad !== undefined) return { kind: "error", text: bad };
            /**
             * 🔴 **重名当场拦下**。
             * 放过去的话它会**覆盖**已有账号的 `baseUrl`，
             * 而那把密钥还挂在这个名字上——表现是"另一个厂商用着上一家的密钥"，
             * 报出来的错会是 401，没人会联想到是重名覆盖。
             */
            if (existing.includes(name)) {
              return {
                kind: "error",
                text: `已经有一个叫「${name}」的账号了。换个名字，或者直接用 \`/key\` 改它的密钥。`,
              };
            }
            return askBaseUrl(name);
          },
          onCancel: () => {},
        },
      };
    },
  };
}

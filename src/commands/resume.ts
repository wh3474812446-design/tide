/**
 * `/resume` —— 第 85 项的命令清单里那一条 + 第 163 项的三个旗标
 *
 * ## 它做什么、不做什么
 *
 * **做**：列出这个项目下已存档的会话（最近聊过的排最前），**给一个选择器**，
 * 选中哪个就把自己带着 `--resume <id>` 重新拉起来。
 *
 * ⚠️ 这句原来写的是「并给出接上它的**确切命令**」——那是第 227 项之前那一版
 * （只打印一条命令让用户自己敲）。现在是选择器 + 自动 re-exec，
 * **一条命令都不打印**（2026-08-01 全量 review 查出这里和代码脱节）。
 *
 * 🔴 **接会话 = 把自己重新拉起来**（第 212 项，2026-08-01 拍板）。
 *
 * **不是「在当前进程里换掉对话」**，理由是硬的：
 * 会话作用域的东西**不止对话**，下面这些全是装配时按 `sessionDir` 算死的——
 *   · 计划文件和计划模式状态（`<会话 id>/plan-mode.json`，第 70 项一个会话一份）
 *   · 目标（第 183 项，同样按会话目录）
 *   · 检查点（第 47 项，落进会话存档）
 *   · 待办快照（第 44 项，同上）
 *   · `AgentLoop` 手里那个 `SessionStore`（新消息往哪个文件追加）
 *   · 图片目录、best-of-n 的候选目录
 * 只换对话不换这些，表现是**"接上了旧会话，但计划文件不见了、新说的话写进了旧存档"**——
 * 一个看起来成功、实际错位的状态，正是这个项目最不许出现的那类失败。
 *
 * **另一条路（把这些绑定全做成可切换）被否掉了**：列着就已经 7 处，
 * 而且以后每加一个会话作用域的东西都要记得接上，**漏一处就是一个静默错位**。
 *
 * 所以这里返回 `{ kind: "resume" }`：界面照 `/exit` 那条路收摊，
 * 收完之后 `app/start.ts` 的 `reexecForResume` 把自己重新拉起来并带上 `--resume <id>`。
 * **每一处绑定都会重算一遍——漏不了，因为根本没人去"切"。**
 */

import { CommandKind, type CommandOutcome, type SlashCommand } from "./commands.ts";
import { SessionStore } from "../core/session-store.ts";

/** 列表最多显示几条。再多就该用 `--resume <id>` 直接指名了。 */
const MAX_LISTED = 15;

function ago(modifiedAt: number, now: number): string {
  const mins = Math.max(0, Math.round((now - modifiedAt) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function makeResumeCommand(deps: {
  workspaceRoot: string;
  /** 当前会话的 id，列表里标一下"你在这儿"。 */
  currentId: string;
  /** 现在时间。测试里换掉。 */
  now?: () => number;
}): SlashCommand {
  return {
    name: "resume",
    summary: "看这个项目下的会话，以及怎么接着聊",
    kind: CommandKind.Local,
    run(args: string): CommandOutcome {
      const wanted = args.trim();
      const { list: sessions, unreadable } = SessionStore.listFor(deps.workspaceRoot);
      /**
       * 🔴 读不了的存档要说出来（Fail loud：跳过数进输出，不许只进日志）。
       * 它可能正是用户要找的那个，悄悄少一行等于让他以为"没这个会话"。
       */
      const unreadableLine =
        unreadable.length === 0
          ? []
          : ["", `⚠️ 另有 ${unreadable.length} 个存档文件读不了：${unreadable.join("、")}`];

      if (sessions.length === 0) {
        return {
          kind: "notice",
          text: ["这个项目下还没有存档会话。", ...unreadableLine].join("\n"),
        };
      }

      // 敲了 id：只回它那一条，省得在一堆里找。
      if (wanted !== "") {
        /**
         * 🔴 **前缀撞了要列出来让人自己挑，不许静默取第一个**（第 222 项）。
         *
         * 同一个代码库里 `SkillRegistry.lookup` 对撞名的做法是
         * 「裸名主动失效 + 列出候选」，文件头还专门论证过为什么不许静默挑一个。
         * 这里原来是 `find(...)`——两个 id 都以 `a` 开头时只回其中一个，
         * 而且不提还有别的。口径不一致，且错的那一边正是"悄悄替你选"。
         */
        const exact = sessions.find((s) => s.id === wanted);
        const prefixed = sessions.filter((s) => s.id.startsWith(wanted));
        if (exact === undefined && prefixed.length > 1) {
          return {
            kind: "error",
            text: [
              `以「${wanted}」开头的会话有 ${prefixed.length} 个，不知道你要哪个：`,
              "",
              ...prefixed.map((s) => `  ${s.id}   ${ago(s.modifiedAt, deps.now?.() ?? Date.now())}`),
              "",
              "多敲几位把它区分开。",
            ].join("\n"),
          };
        }
        const hit = exact ?? prefixed[0];
        if (hit === undefined) {
          // Fail loud：指名道姓找不到就说找不到，不要退回去列全部让人以为找到了。
          return {
            kind: "error",
            text: `这个项目下没有 id 以「${wanted}」开头的会话。敲 /resume 看全部。`,
          };
        }
        if (hit.id === deps.currentId) {
          // 已经在这个会话里了。重起一次只会白折腾，还可能丢掉没落盘的东西。
          return { kind: "notice", text: `你已经在会话 ${hit.id} 里了。` };
        }
        return { kind: "resume", sessionId: hit.id };
      }

      const now = deps.now?.() ?? Date.now();
      const shown = sessions.slice(0, MAX_LISTED);
      // ⚠️ 这里原来还拼一份 `lines`（给"列会话 + 给出命令"那一版用的纯文本清单）。
      // 第 227 项改成选择器 + 自动 re-exec 之后它就没人用了，2026-08-01 清掉。

      /**
       * 🔴 **截断了必须说、读不了的存档也必须说**——前者会让用户以为一共就这么多，
       * 后者可能正是他要找的那个。选择器里只有副标题能说话，所以挂在那儿。
       */
      const notes = [
        sessions.length > shown.length
          ? `只列最近 ${shown.length} 个，还有 ${sessions.length - shown.length} 个更早的（用 /resume <id> 指名）`
          : "",
        unreadable.length === 0
          ? ""
          : `⚠️ 另有 ${unreadable.length} 个存档读不了：${unreadable.join("、")}`,
      ].filter((t) => t !== "");

      return {
        kind: "picker",
        picker: {
          title: `这个项目下有 ${sessions.length} 个会话`,
          subtitle: [
            "选一个接着聊。Tide 会先收拾干净，再重新起一次来接它——",
            "计划文件、检查点、目标都按会话分，只换对话会让它们错位（看起来成功、实际接错）。",
            ...notes,
          ].join("\n"),
          options: shown.map((s) => ({
            value: s.id,
            label: s.id === deps.currentId ? `${s.id}（你现在在这个）` : s.id,
            hint: ago(s.modifiedAt, now),
          })),
          onChoose: (value: string): CommandOutcome => {
            if (value === deps.currentId) {
              return { kind: "notice", text: `你已经在会话 ${value} 里了。` };
            }
            return { kind: "resume", sessionId: value };
          },
          // 界面上写着「Esc 取消」，那就真得能取消——否则那句提示是假的（第 220 项③的教训）。
          onCancel: () => {},
        },
      };
    },
  };
}

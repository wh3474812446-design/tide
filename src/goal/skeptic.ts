/**
 * 怀疑者面板 —— 第 43 项 + 第 162 项 + 第 184 项
 *
 * ## 这一层在解决什么
 *
 * 模型说"我做完了"不算数。第 43 项要的是
 * **"把模型自己说做完了变成过堂"**：并行派几个独立的「怀疑者」，
 * 每个自己去读**真实的代码改动**，独立下裁决，**多数否决**。
 *
 * ## 三条硬约束（第 162 项）
 *
 * 1. **证据是补丁文件**——git diff 截 256KB 写成文件，怀疑者用读文件工具自己去读。
 *    不把 diff 塞进提示词：塞进去就成了"我告诉你我改了什么"，
 *    而过堂的要害恰恰是**怀疑者自己去核**。
 * 2. **不走常规子助手工具池，父对话记录保持干净**——怀疑者是彻底的旁路调用，
 *    自己一套注册表、自己一套消息，一个字都不进主对话。
 *    （所以这一块不依赖阶段 12 的子助手层，它是自带的一条窄通路。）
 * 3. **每个目标最多 10 次验收**——上限在 `goal.ts`，这里只管跑一次。
 *
 * ## 第 184 项：用主模型
 *
 * 怀疑者干的是"读真实改动、判断有没有真做完"，判断力要求高。
 * 小模型两头出错：要么看不出缺口直接放行（那这条流水线就白做了），
 * 要么乱否决把人烦死。成本闸是第 162 项那个 10 次上限，不是降档位。
 *
 * ## 🔴 一个都没跑成 ≠ 通过
 *
 * 怀疑者全挂（模型接口炸了、全都吐不出合法裁决）时，返回 `inconclusive`。
 * 调用方**必须把这件事说出来**，绝不能当成通过——那是最坏的一种假绿：
 * 用户以为过了堂，其实一次都没验。
 */

import { createMessage, type Message } from "../core/message.ts";
import { PermissionMode } from "../core/port.ts";
import type { ToolContext } from "../core/tool-registry.ts";
import { log } from "../log/logger.ts";
import type { ModelProvider } from "../model/provider.ts";
import { StreamEventKind } from "../model/provider.ts";
import { buildPromptContext, type PromptEnvironment } from "../prompt/context.ts";
import { Registry } from "../tools/define.ts";
import { FileStateTracker } from "../tools/file-state.ts";
import { makeReadFileTool } from "../tools/file-tools.ts";

/** 派几个怀疑者。三个是「多数否决」有意义的最小值。 */
export const DEFAULT_SKEPTIC_COUNT = 3;

/** 一个怀疑者最多来回几轮工具调用。读几个文件足够了，多了是在烧钱。 */
const MAX_SKEPTIC_ROUNDS = 6;

export interface SkepticVerdict {
  /** 这个怀疑者认为目标达成了没有。 */
  passed: boolean;
  /** 它找出的缺口。通过时通常是空的。 */
  gaps: string[];
}

export interface PanelOutcome {
  /** 面板的最终结论：放行还是打回。 */
  passed: boolean;
  /** 有效裁决数（成功跑完并给出合法裁决的怀疑者个数）。 */
  votes: number;
  /** 其中投否决的有几个。 */
  vetoes: number;
  /** 第 43 项：合并后的缺口，要每轮重新注入直到补完。 */
  gaps: string[];
  /** 🔴 挂掉的怀疑者及原因。Fail loud：这个数字必须能被报出来。 */
  failures: string[];
  /** 🔴 一个有效裁决都没有——**没验成**，不是通过。 */
  inconclusive: boolean;
}

const SKEPTIC_PROMPT = [
  "你是一名**怀疑者**。有人声称他完成了一个目标，你的任务是去核实，并且**默认他没做完**。",
  "",
  "你要做的事：",
  "1. 先用读文件工具读那份**证据补丁**（路径在下面），看清楚到底改了什么。",
  "2. 补丁里提到的新建文件、以及任何你觉得该看的文件，都可以直接读来核实。",
  "3. 对照目标，逐条检查：**目标里要求的每一件事，都在改动里有对应的落实吗？**",
  "",
  "判断准则：",
  "- **证据不足就否决。** 你看不到的东西不算做完了；"
    + "「大概改了吧」「看起来没问题」不是通过的理由。",
  "- 改动为空、或者只改了无关紧要的部分（只加注释、只改格式），一律否决。",
  "- 目标里有多个要求时，**漏掉任何一个都要否决**，并在缺口里逐条写清漏了什么。",
  "- 但也**不要挑无关的刺**：代码风格、你个人偏好的写法、目标没要求的改进，都不是缺口。",
  "  你判的是「这个目标达成了没有」，不是「这段代码好不好」。",
  "",
  "输出格式——**只输出一个 JSON 对象，前后不要有任何别的文字**：",
  '{"passed": true 或 false, "gaps": ["还差什么，一条一句话", "..."]}',
  "",
  "通过时 gaps 写空数组。否决时 gaps **必须非空**，而且每一条都要具体到"
    + "「哪个文件／哪个行为还差什么」，让干活的人看完就知道下一步改哪里。",
].join("\n");

/**
 * 怀疑者的工具池：**只有读文件**。
 *
 * 独立的 `FileStateTracker`——怀疑者读了什么不该进主循环那份记录，
 * 否则主循环的「文件被外部改过」检测会被怀疑者的读操作搅浑（第 41 项那套）。
 */
function createSkepticRegistry(env: PromptEnvironment): Registry {
  const registry = new Registry();
  registry.register(makeReadFileTool(new FileStateTracker()));
  // 🔴 必须渲染，否则描述里的 `${{ params.read.offset }}` 会原样发给模型。
  registry.renderDescriptions(buildPromptContext(registry, env));
  return registry;
}

/**
 * 从模型回复里抠出裁决 JSON。
 *
 * 模型很爱把 JSON 包在 ```json 围栏里、或者前面加一句"好的，我的判断是："，
 * 所以不能直接 `JSON.parse`。抠不出来就返回 undefined——**由调用方当成"这个怀疑者废了"**，
 * 不猜、不给默认值（猜一个 passed:true 就是在放水）。
 */
export function parseVerdict(reply: string): SkepticVerdict | undefined {
  const candidates: string[] = [];
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1] !== undefined) candidates.push(fenced[1]);
  const braced = reply.match(/\{[\s\S]*\}/);
  if (braced?.[0] !== undefined) candidates.push(braced[0]);
  candidates.push(reply);

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw.trim()) as { passed?: unknown; gaps?: unknown };
      if (typeof parsed.passed !== "boolean") continue;
      const gaps = Array.isArray(parsed.gaps)
        ? parsed.gaps.filter((g): g is string => typeof g === "string" && g.trim() !== "")
        : [];
      // 否决却说不出缺口，等于没给出可执行的信息。当成废票——
      // 放它过去会让干活的模型收到"你没做完，但我不告诉你差什么"。
      if (!parsed.passed && gaps.length === 0) continue;
      return { passed: parsed.passed, gaps };
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface SkepticDeps {
  provider: ModelProvider;
  env: PromptEnvironment;
  workspaceRoot: string;
  signal: AbortSignal;
}

/** 跑一个怀疑者。失败就抛——由面板统一收集成 `failures`。 */
async function runOneSkeptic(
  deps: SkepticDeps,
  registry: Registry,
  goalText: string,
  patchPath: string,
  index: number,
): Promise<SkepticVerdict> {
  const messages: Message[] = [
    createMessage.system(0, SKEPTIC_PROMPT),
    createMessage.user(
      0,
      [
        `目标（声称已完成）：`,
        goalText,
        ``,
        `证据补丁文件：${patchPath}`,
        `工作区根目录：${deps.workspaceRoot}`,
        ``,
        `先读补丁，再下裁决。`,
      ].join("\n"),
    ),
  ];

  // 怀疑者跑在只读模式下：它只该核实，不该改任何东西。
  const ctx: ToolContext = {
    workspaceRoot: deps.workspaceRoot,
    permissionMode: PermissionMode.Plan,
    signal: deps.signal,
    turn: 0,
  };
  const tools = registry.schemas(PermissionMode.Plan);

  for (let round = 0; round < MAX_SKEPTIC_ROUNDS; round += 1) {
    let text = "";
    const calls: Array<{ callId: string; toolName: string; argumentsJson: string }> = [];
    let rolledBack = false;

    for await (const event of deps.provider.stream({ messages, tools }, deps.signal)) {
      if (event.kind === StreamEventKind.TextDelta) text += event.text;
      else if (event.kind === StreamEventKind.ToolCall) {
        calls.push({
          callId: event.callId,
          toolName: event.toolName,
          argumentsJson: event.argumentsJson,
        });
      } else if (event.kind === StreamEventKind.Rollback) {
        // 第 8 项：吐半截失败，本轮作废。旁路调用不做重发——当成这个怀疑者废了。
        rolledBack = true;
      }
    }
    if (rolledBack) throw new Error(`怀疑者 ${index + 1} 的回复中断了`);

    if (calls.length === 0) {
      const verdict = parseVerdict(text);
      if (verdict === undefined) {
        throw new Error(`怀疑者 ${index + 1} 没给出能解析的裁决：${text.slice(0, 120)}`);
      }
      return verdict;
    }

    if (text.trim() !== "") messages.push(createMessage.assistant(0, text));
    for (const call of calls) {
      const callMsg = createMessage.toolCall(0, call.callId, call.toolName, call.argumentsJson);
      messages.push(callMsg);
      try {
        const result = await registry.execute(callMsg, ctx);
        messages.push(result);
      } catch (err) {
        // 读失败不该整个怀疑者报废——把错误回灌，让它换个文件读。
        messages.push(
          createMessage.toolResult(
            0,
            call.callId,
            call.toolName,
            err instanceof Error ? err.message : String(err),
            { isError: true },
          ),
        );
      }
    }
  }

  throw new Error(`怀疑者 ${index + 1} 来回 ${MAX_SKEPTIC_ROUNDS} 轮还没下裁决`);
}

/**
 * 派一整面板的怀疑者，多数否决。
 *
 * 「多数否决」的精确含义：**否决票超过有效票的一半**就打回。
 * 三个怀疑者全跑通时，两票否决才打回；有人挂掉时按剩下的有效票算。
 */
export async function runSkepticPanel(options: {
  deps: SkepticDeps;
  goalText: string;
  patchPath: string;
  count?: number;
}): Promise<PanelOutcome> {
  const count = options.count ?? DEFAULT_SKEPTIC_COUNT;
  const registry = createSkepticRegistry(options.deps.env);

  const settled = await Promise.allSettled(
    Array.from({ length: count }, (_, i) =>
      runOneSkeptic(options.deps, registry, options.goalText, options.patchPath, i),
    ),
  );

  const verdicts: SkepticVerdict[] = [];
  const failures: string[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled") verdicts.push(item.value);
    else failures.push(item.reason instanceof Error ? item.reason.message : String(item.reason));
  }

  const votes = verdicts.length;
  const vetoes = verdicts.filter((v) => !v.passed).length;
  // 缺口按原文去重：几个怀疑者常会指出同一处，重复注入是在浪费窗口。
  const gaps = [...new Set(verdicts.flatMap((v) => v.gaps).map((g) => g.trim()))];

  const inconclusive = votes === 0;
  const passed = !inconclusive && vetoes * 2 <= votes;

  log.info("goal.panel_done", { count, votes, vetoes, failures: failures.length, passed });
  if (failures.length > 0) {
    // Fail loud：挂了几个、为什么挂，都要留痕，不能只体现在票数上。
    log.warn("goal.panel_failures", { failures });
  }

  return { passed, votes, vetoes, gaps, failures, inconclusive };
}

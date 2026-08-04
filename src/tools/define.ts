/**
 * 工具的定义形状与注册表 —— 第 131 / 128 / 130 / 25 项
 *
 * 第 131 项：**内部标识符与暴露给模型的工具名解耦**（注册时可改名）。
 *
 * ⚠️ 一个实现决策（记进《施工顺序.md》）：
 *   **给模型的名字用英文 snake_case，给人看的名字用中文。**
 *   理由是硬约束不是偏好——OpenAI 兼容协议里 function name 普遍限制
 *   `^[a-zA-Z0-9_-]{1,64}$`，中文名会被服务端直接拒掉。
 *   第 131 项那道解耦正好用上：界面、日志、权限规则里都显示中文，只有发给模型时用英文。
 *
 * 第 128 项：能力位**默认取保守值**（会写文件、不可并发）。
 * 第 130 项：工具抛 TideError，由主循环转成「分类 + 怎么修」给模型；因果链只进日志。
 * 第 25 项：被禁用的工具**从清单里摘掉**，发给模型前就移除。
 */

import type { ImageRef, ToolCallMessage, ToolResultMessage } from "../core/message.ts";
import { createMessage } from "../core/message.ts";
import { ErrorKind, TideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import type { PermissionMode } from "../core/port.ts";
import type { ToolSchema } from "../model/provider.ts";
import { render, renderSchemaDescriptions, type PromptContextTree } from "../prompt/engine.ts";
import {
  CONSERVATIVE_CAPABILITIES,
  MULTI_INSTANCE_KINDS,
  ToolKind,
  type ToolCapabilities,
  type ToolContext,
  type ToolRegistry,
} from "../core/tool-registry.ts";

export interface ToolDefinition<A = Record<string, unknown>> {
  /** 内部标识符，永不变。提示词模板靠它引用本工具（第 51 项）。 */
  kind: ToolKind;
  /** 发给模型的名字。**必须是 ASCII**，见文件头。 */
  name: string;
  /** 给人看的中文名：界面、日志、权限弹窗都用它。 */
  displayName: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 不写就取保守值（第 128 项）。 */
  capabilities?: Partial<ToolCapabilities>;
  /**
   * 这个工具在某些权限模式下不该出现（第 25 项：发给模型前就摘掉）。
   * 比如计划模式下不给写文件工具。
   */
  availableIn?: (mode: PermissionMode) => boolean;
  /** 参数校验 + 执行。返回给模型看的文本。 */
  execute(args: A, ctx: ToolContext): Promise<string>;
}

/**
 * 第 86 项：程序化调用的工具白名单／黑名单。
 *
 * 语义和第 62 项子助手那套**故意保持一致**（`subagent/runner.ts:116-134`）：
 * **先按白名单收窄，再按黑名单剔除**。两处不一致的话，
 * 同一份名单在主会话和子助手里效果不同，排查起来极其难受。
 */
export interface ToolFilter {
  allow?: readonly string[];
  deny?: readonly string[];
}

/** 哪些种类的工具算"改完文件"（第 40 项的触发面）。 */
const EDITING_KINDS: ReadonlySet<ToolKind> = new Set([ToolKind.Edit, ToolKind.Write]);

export class Registry implements ToolRegistry {
  private readonly byName = new Map<string, ToolDefinition<never>>();
  /** 第 51 项：种类 → 发给模型的名字。一种只能有一个工具。 */
  private readonly byKind = new Map<ToolKind, string>();

  /** 注册时留的描述原文（未渲染）。只给 `rawDescriptions()` 用。 */
  private readonly rawSources = new Map<string, { kind: ToolKind; source: string }>();
  /** 第 86 项那份名单。undefined = 不限制。 */
  private filter: ToolFilter | undefined;
  /**
   * 🔴 第 40 项：编辑落盘后同步跑检查，输出拼在**同一条** tool_result 后面。
   *
   * 挂在**注册表这一层**而不是各个编辑工具里面，因为它本来就是个
   * "跨工具的提醒机制"。好处很实：
   * 以后再加一个编辑类工具，它**自动**就带上检查，不用记得去接一遍。
   */
  private afterEdit: ((cwd: string, signal: AbortSignal) => Promise<string | undefined>) | undefined;

  /** 第 40 项：装上编辑后检查。不装就没有这一步。 */
  setAfterEdit(hook: (cwd: string, signal: AbortSignal) => Promise<string | undefined>): void {
    this.afterEdit = hook;
  }

  register<A>(def: ToolDefinition<A>): this {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(def.name)) {
      // Fail loud：这种错要在启动时炸，不能等发请求时被服务端拒。
      throw new TideError(
        ErrorKind.Internal,
        `工具名「${def.name}」不合法：发给模型的名字必须是 ASCII 字母数字下划线短横，1–64 字符`,
      );
    }
    if (this.byName.has(def.name)) {
      throw new TideError(ErrorKind.Internal, `工具名重复注册：${def.name}`);
    }
    // 🔴 多实例种类（目前只有 MCP 工具）跳过唯一性检查、也不进 `byKind`：
    // 接一个服务器就多出一批工具，它们共用一个 kind，模板里
    // `${{ tools.by_kind.mcp_tool }}` 本来就没有意义（指哪一个？）。
    if (!MULTI_INSTANCE_KINDS.has(def.kind)) {
      const taken = this.byKind.get(def.kind);
      if (taken !== undefined) {
        // Fail loud：一个种类被两个工具占了，模板里 `${{ tools.by_kind.x }}` 就成了掷骰子。
        throw new TideError(
          ErrorKind.Internal,
          `工具种类「${def.kind}」被重复占用：${taken} 和 ${def.name}`,
        );
      }
      this.byKind.set(def.kind, def.name);
    }
    this.byName.set(def.name, def as unknown as ToolDefinition<never>);
    // 🔴 第 52 项①：留一份描述原文的底，给守卫扫描当输入。见 `rawDescriptions()`。
    this.rawSources.set(def.name, {
      kind: def.kind,
      source: `${def.description}\n${JSON.stringify(def.parameters)}`,
    });
    return this;
  }

  /**
   * 每个已注册工具的**描述原文**（注册当时留的底，没过模板引擎）。
   *
   * 🔴 **第 52 项①那道守卫扫描靠它才看得见工具描述。**
   *
   * 两个原因逼出这个方法：
   * ① `renderDescriptions()` 是**就地覆盖**——渲染完 `def.description` 已经是结果，
   *    原文没了，扫描无从下手；
   * ② `ALL_TEMPLATES` 只登记 `.md` 模板，而**十几个工具里只有「跑命令」一个**
   *    的描述写在 `.md` 里，其余全是 `.ts` 里的内联字符串——
   *    扫描此前**完全看不见它们**，于是 `ask_user` 描述里那句无守卫的
   *    `${{ tools.by_kind.exit_plan }}` 一直没人抓（`exit_plan` 是条件注册的，
   *    只装 `ask_user` 不装计划工具就当场炸）。
   *
   * 参数描述一并拼进来：`params.<种类>.<参数名>` 同样是模板变量，同样会漏。
   */
  rawDescriptions(): Array<{ name: string; kind: ToolKind; source: string }> {
    return [...this.rawSources].map(([name, entry]) => ({ name, ...entry }));
  }

  nameOfKind(kind: ToolKind): string | undefined {
    return this.byKind.get(kind);
  }

  /** 第 51 项：模板要拿参数名做变量（`params.<种类>.<参数名>`）。 */
  parametersOf(toolName: string): Record<string, unknown> | undefined {
    return this.byName.get(toolName)?.parameters;
  }

  /**
   * 第 51 项：把已注册工具的描述和参数描述过一遍模板引擎。
   *
   * 🔴 **必须在所有工具注册完之后调用一次**——描述里会互相引用
   * （"别用这个，用 ${{ tools.by_kind.search }}"），先渲染就会引用到还没注册的种类。
   * 组装点 `createRegistry()` 负责保证这个顺序。
   */
  renderDescriptions(ctx: PromptContextTree): void {
    for (const def of this.byName.values()) {
      def.description = render(def.description, ctx);
      def.parameters = renderSchemaDescriptions(def.parameters, ctx);
    }
  }

  /**
   * 第 86 项：装上工具白／黑名单。传 undefined 解除限制。
   *
   * ⚠️ 名单里写了不存在的工具名**不报错**：程序化调用的名单常常是写死在脚本里的，
   * 一个拼错的名字不该让整次调用起不来。真正的保护在 `execute` 那道闸上。
   * 调用方要检查拼写就自己比对 `has()`——`app/headless.ts` 会把认不出的名字提示出来。
   */
  setToolFilter(filter: ToolFilter | undefined): void {
    this.filter = filter;
  }

  /** 这个工具在当前名单下允许不允许。 */
  private allowedByFilter(name: string): boolean {
    if (this.filter === undefined) return true;
    // 顺序即语义：先白名单收窄，再黑名单剔除（与第 62 项一致）。
    if (this.filter.allow !== undefined && !this.filter.allow.includes(name)) return false;
    if (this.filter.deny !== undefined && this.filter.deny.includes(name)) return false;
    return true;
  }

  /** 第 25 项：被禁用的直接不出现在清单里。第 86 项：名单外的也不出现。 */
  schemas(mode: PermissionMode): ToolSchema[] {
    const out: ToolSchema[] = [];
    for (const def of this.byName.values()) {
      if (def.availableIn && !def.availableIn(mode)) continue;
      if (!this.allowedByFilter(def.name)) continue;
      out.push({ name: def.name, description: def.description, parameters: def.parameters });
    }
    return out;
  }

  capabilities(toolName: string): ToolCapabilities {
    const def = this.byName.get(toolName);
    // 第 128 项：认不出的工具也按保守值算。
    return { ...CONSERVATIVE_CAPABILITIES, ...def?.capabilities };
  }

  displayName(toolName: string): string {
    return this.byName.get(toolName)?.displayName ?? toolName;
  }

  has(toolName: string): boolean {
    return this.byName.has(toolName);
  }

  /** 已注册的工具名。报错时要能告诉人"可用的是哪些"（P1-g）。 */
  names(): string[] {
    return [...this.byName.keys()];
  }

  async execute(call: ToolCallMessage, ctx: ToolContext): Promise<ToolResultMessage> {
    const def = this.byName.get(call.toolName);
    if (def === undefined) {
      throw new TideError(ErrorKind.NotFound, `没有这个工具：${call.toolName}`, {
        guidance: `可用的工具：${[...this.byName.keys()].join("、")}`,
      });
    }
    if (def.availableIn && !def.availableIn(ctx.permissionMode)) {
      throw new TideError(
        ErrorKind.PermissionDenied,
        `当前模式下不能用「${def.displayName}」`,
        { guidance: "换个模式，或者用别的办法。" },
      );
    }
    // 🔴 第 86 项：**光从清单里摘掉不够，执行这一关也要拦。**
    // 模型可能从上下文里记住一个工具名（压缩前用过、或者提示词里提到过）然后照着调，
    // 那样白黑名单就等于没设——而设它的人以为设了。
    if (!this.allowedByFilter(def.name)) {
      throw new TideError(
        ErrorKind.PermissionDenied,
        `「${def.displayName}」被本次调用的工具名单挡住了`,
        { guidance: "这次调用限定了可用工具，用别的办法完成，或者告诉用户这件事做不了。" },
      );
    }

    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.argumentsJson) as Record<string, unknown>;
    } catch (err) {
      throw new TideError(ErrorKind.InvalidArgument, `「${def.displayName}」的参数不是合法 JSON`, {
        cause: err,
        guidance: "重新拼一遍参数。",
      });
    }

    /**
     * 🔴 **第 214 项：工具要给模型看图，就调 `ctx.attachImages()`。**
     *
     * 为什么走上下文回调而不是加宽 `execute` 的返回类型：
     * 加宽会让**每一个**调用方都要处理 `string | ToolOutput`——实测连带 99 处
     * 测试断言要改，而真正需要这个能力的只有「读文件读到图片」一处。
     * 具名回调是显式的（不是偷偷改 ctx 上的字段），且现有工具一个都不用动。
     */
    const collected: ImageRef[] = [];
    const scoped: ToolContext = {
      ...ctx,
      attachImages: (images) => {
        collected.push(...images);
      },
    };
    /**
     * 🔴 **工具输出到这里为止一个字节都不许改**——这是第 195 项档①，别再改回去。
     *
     * 2026-08-01 这里曾被加过一行 `sealTags(...)`（为了防工具输出伪造
     * `<tide-提醒>` 框）。**那是错的，已撤回**：第 195 项把容器划成三档，
     * `tool_result` 是**独立的块、边界由协议自带**，明确定为「原文一个字节不改」，
     * 而且那是 项目主人 在三个选项里亲自挑的一档，理由栏最硬的一条证据是：
     * 一旦在服务端改写了 token，模型看到的就是被清洗过的版本、它照着输出的也是清洗版，
     * 于是不得不倒回来维护一张 **17 条逆向映射表**才能还原；
     * 而**我们的改写连那条补救路都走不了**（零宽字符插进去分不清原文本来有没有）。
     * 后果很实：模型 `read_file` 读到的字节和磁盘不一致，
     * 它照抄出来的 `old_string` **永远匹配不上**，编辑工具就此失灵。
     *
     * 伪造框那件事该在**框那一侧**解，不在正文这一侧——见 `agent-loop.ts`
     * 挂提醒那一段（档②：拼进带标签的文本，只对框的正文定点处理）。
     */
    const text = await def.execute(args as never, scoped);
    const images = collected;

    /**
     * 🔴 第 40 项：改完文件**同步内联**跑检查，拼在这一条结果后面。
     *
     * 决策原文的判语：**反馈延迟低一整轮，模型当轮就看到自己改错了**。
     * 做成下一轮的注入就没有这个效果，所以第 40 项明确选了同步内联这条。
     *
     * ⚠️ **检查本身出错不许影响这次编辑的结论**：文件已经落盘了，
     * 这时候抛异常会让模型以为"改失败了"然后去重改一遍。
     * 检查跑不起来／超时这些事由 `runCheckCommand` 拼成文字说出来（它不抛）；
     * 这里再兜一道，防的是它自己意料之外的崩。
     */
    if (this.afterEdit !== undefined && EDITING_KINDS.has(def.kind)) {
      try {
        const diagnostics = await this.afterEdit(ctx.workspaceRoot, ctx.signal);
        if (diagnostics !== undefined && diagnostics !== "") {
          return createMessage.toolResult(
            ctx.turn,
            call.callId,
            call.toolName,
            `${text}\n\n${diagnostics}`,
          );
        }
      } catch (err) {
        log.warn("check.hook_failed", {
          tool: def.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return createMessage.toolResult(ctx.turn, call.callId, call.toolName, text, {
      ...(images && images.length > 0 ? { images } : {}),
    });
  }
}

// ── 参数取值的小工具（每个工具都要用，集中在这里免得各写一份）──────

export function requireString(args: Record<string, unknown>, key: string, tool: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "") {
    throw new TideError(ErrorKind.InvalidArgument, `「${tool}」缺少参数 ${key}（要一个非空字符串）`);
  }
  return value;
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === "boolean" ? value : undefined;
}

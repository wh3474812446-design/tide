/**
 * 钩子配置的形状与解析 —— 第 54 项 + 第 170 项
 *
 * ## 配置长什么样
 *
 * ```json
 * {
 *   "hooks": {
 *     "PreToolUse": [
 *       { "matcher": "run_command|write_file",
 *         "hooks": [
 *           { "type": "command", "command": "./check.sh", "if": "run_command(git *)", "timeout": 10 },
 *           { "type": "prompt", "prompt": "这次改动会不会破坏测试？$ARGUMENTS" }
 *         ] }
 *     ],
 *     "SessionStart": [
 *       { "hooks": [ { "type": "http", "url": "https://…", "allowedEnvVars": ["TOKEN"] } ] }
 *     ]
 *   }
 * }
 * ```
 *
 * 两层结构（事件 → 若干"matcher + 钩子组"）是这类配置的通用形状，
 * 好处是同一个 matcher 下能挂多个钩子而不用重复写匹配条件。
 *
 * ## 🔴 配置错误一律在**加载时**抛
 *
 * 事件名不认识、matcher 正则编译不了、生命周期事件写了 matcher、
 * 执行器类型不对——全部当场炸。理由：钩子配错了的典型症状是**它安静地不触发**，
 * 而用户会以为自己写的规则生效了。等到出事才发现，中间可能已经跑了几十次。
 */

import { ErrorKind, TideError } from "../errors.ts";
import { parseRule, RuleAction, type PermissionRule } from "../permission/rules.ts";
import { acceptsMatcher, NEVER_FIRED, resolveEventName, type HookEvent } from "./events.ts";
import { compileMatcher, type CompiledMatcher } from "./matcher.ts";

/** 第 55 项：四种执行器。 */
export const HookExecutor = {
  /** 跑一条命令。退出码有语义（见 executors.ts）。 */
  Command: "command",
  /** 单次模型判卷：拿自然语言写验收标准，用便宜小模型跑一次。 */
  Prompt: "prompt",
  /** 派子助手做完整验证。🔴 要等阶段 12。 */
  Agent: "agent",
  /** POST 事件 JSON 到一个地址。 */
  Http: "http",
} as const;
export type HookExecutor = (typeof HookExecutor)[keyof typeof HookExecutor];

export interface HookSpec {
  type: HookExecutor;
  /** `command` 用。 */
  command?: string;
  /** `command` 用：拿哪个 shell 跑。 */
  shell?: "default" | "powershell";
  /** `prompt` / `agent` 用。`$ARGUMENTS` 会被换成事件的 JSON。 */
  prompt?: string;
  /** `prompt` / `agent` 用：指定模型别名。不写就用配置里的便宜小模型。 */
  model?: string;
  /** `http` 用。 */
  url?: string;
  /**
   * `http` 用：header 里允许插值哪些环境变量。
   * 🔴 **白名单制**——不然一条 header 就能把整个环境变量表发出去。
   */
  allowedEnvVars?: string[];

  // ── 第 54 项点名要有的几个修饰字段 ──────────────────────────────
  /**
   * 预过滤：用**权限规则语法**先筛一道（如 `run_command(git *)`），
   * 不匹配连钩子进程都不启动。省的是启动开销——钩子是每次工具调用都要过的路径。
   */
  if?: string;
  /** 超时（毫秒）。各类执行器有各自的默认值，见 executors.ts。 */
  timeout?: number;
  /** 自定义等待文案，界面转圈时显示。 */
  statusMessage?: string;
  /** 执行一次之后自删。 */
  once?: boolean;
  /** 后台执行，不挡着主流程。 */
  async?: boolean;
  /** 给钩子进程的额外环境变量。🔴 四个保留名会被剥离并告警（第 170 项）。 */
  env?: Record<string, string>;
}

/** 解析好的一条钩子。 */
export interface CompiledHook {
  event: HookEvent;
  spec: HookSpec;
  matcher: CompiledMatcher;
  /** `if` 编译出来的权限规则。 */
  ifRule?: PermissionRule;
  /** 这条钩子从哪份配置来的，报错和 `/hooks` 要用。 */
  source: string;
  /** `once` 用：跑过了没有。 */
  fired: boolean;
  /** 给日志和界面用的名字。 */
  name: string;
}

function fail(message: string, guidance?: string): never {
  throw new TideError(ErrorKind.Configuration, message, guidance === undefined ? {} : { guidance });
}

function parseSpec(raw: unknown, where: string): HookSpec {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail(`${where}：钩子要写成一个对象`);
  }
  const obj = raw as Record<string, unknown>;
  const type = obj["type"];
  if (typeof type !== "string" || !(Object.values(HookExecutor) as string[]).includes(type)) {
    fail(
      `${where}：不认识的执行器类型 ${JSON.stringify(type)}`,
      `只有这四种：${Object.values(HookExecutor).join("、")}`,
    );
  }
  const spec: HookSpec = { type: type as HookExecutor };

  const str = (key: string): string | undefined => {
    const value = obj[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };

  spec.command = str("command");
  spec.prompt = str("prompt");
  spec.model = str("model");
  spec.url = str("url");
  spec.if = str("if");
  spec.statusMessage = str("statusMessage");
  const shell = str("shell");
  if (shell === "powershell" || shell === "default") spec.shell = shell;
  if (typeof obj["timeout"] === "number") spec.timeout = obj["timeout"];
  if (typeof obj["once"] === "boolean") spec.once = obj["once"];
  if (typeof obj["async"] === "boolean") spec.async = obj["async"];
  if (Array.isArray(obj["allowedEnvVars"])) {
    spec.allowedEnvVars = obj["allowedEnvVars"].filter((v): v is string => typeof v === "string");
  }
  if (typeof obj["env"] === "object" && obj["env"] !== null && !Array.isArray(obj["env"])) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj["env"] as Record<string, unknown>)) {
      if (typeof v === "string") env[k] = v;
    }
    spec.env = env;
  }

  // 每种执行器缺了必填字段就当场炸——配错了它只会安静地不响。
  switch (spec.type) {
    case HookExecutor.Command:
      if (spec.command === undefined) fail(`${where}：\`command\` 类型要写 command 字段`);
      break;
    case HookExecutor.Prompt:
    case HookExecutor.Agent:
      if (spec.prompt === undefined) fail(`${where}：\`${spec.type}\` 类型要写 prompt 字段`);
      break;
    case HookExecutor.Http:
      if (spec.url === undefined) fail(`${where}：\`http\` 类型要写 url 字段`);
      break;
  }
  return spec;
}

/**
 * 解析 `hooks` 那一段配置。
 *
 * @param source 这份配置从哪来（`用户配置`、`项目配置`、`技能 xxx`…），报错要用。
 */
export function parseHooks(raw: unknown, source: string): CompiledHook[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    fail(`${source} 的 hooks 要写成一个对象（事件名 → 钩子组）`);
  }

  const out: CompiledHook[] = [];
  for (const [rawEvent, groups] of Object.entries(raw as Record<string, unknown>)) {
    const event = resolveEventName(rawEvent);
    if (event === undefined) {
      fail(
        `${source}：不认识的钩子事件 \`${rawEvent}\``,
        "事件名要写成驼峰式，比如 PreToolUse、PostToolUse、SessionStart。",
      );
    }
    if (!Array.isArray(groups)) {
      fail(`${source} 的 ${rawEvent}：要写成一个数组`);
    }

    for (const [index, group] of groups.entries()) {
      const where = `${source} 的 ${rawEvent}[${index}]`;
      if (typeof group !== "object" || group === null || Array.isArray(group)) {
        fail(`${where}：要写成一个对象`);
      }
      const g = group as Record<string, unknown>;
      const rawMatcher = typeof g["matcher"] === "string" ? g["matcher"] : undefined;

      // 🔴 第 170 项：纯生命周期事件拒绝 matcher。
      if (rawMatcher !== undefined && rawMatcher.trim() !== "" && !acceptsMatcher(event)) {
        fail(
          `${where}：\`${event}\` 是生命周期事件，不能写 matcher`,
          "这类事件没有工具名可以匹配，写了 matcher 只会让人以为筛生效了。把 matcher 去掉。",
        );
      }
      const matcher = acceptsMatcher(event) ? compileMatcher(rawMatcher, where) : undefined;

      const specs = g["hooks"];
      if (!Array.isArray(specs)) {
        fail(`${where}：要有一个 \`hooks\` 数组`);
      }
      for (const [j, rawSpec] of specs.entries()) {
        const spec = parseSpec(rawSpec, `${where}.hooks[${j}]`);
        const hook: CompiledHook = {
          event,
          spec,
          matcher,
          source,
          fired: false,
          name: `${event}#${index}.${j}`,
        };
        if (spec.if !== undefined) {
          // `if` 用的是**权限规则语法**（第 54 项原文）——直接复用那边的解析器，
          // 不另造一套语法。用户已经会写 `run_command(git *)` 了。
          hook.ifRule = parseRule(spec.if, RuleAction.Allow, `${where} 的 if`);
        }
        out.push(hook);
      }
    }
  }
  return out;
}

/** 配好的钩子里，有哪些挂在**永远不会触发**的事件上（第 54 项那批留空的）。 */
export function neverFiredWarnings(hooks: readonly CompiledHook[]): string[] {
  const seen = new Set<HookEvent>();
  const out: string[] = [];
  for (const hook of hooks) {
    const why = NEVER_FIRED[hook.event];
    if (why === undefined || seen.has(hook.event)) continue;
    seen.add(hook.event);
    out.push(`${hook.event}：${why}`);
  }
  return out;
}

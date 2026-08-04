/**
 * 错误分层 —— 第 130 项 + 第 120 项
 *
 * 第 130 项定的是「错误分对象两层」：
 *   - 给**模型**的：分类 + 怎么修。够它自己纠正，不多给。
 *   - 给**日志**的：完整因果链（cause 链、堆栈）。**绝不发给模型**——
 *     把整条堆栈甩过去既烧 token，又容易让它跑去修不相干的地方。
 *
 * 第 120 项定的是开发期的 `--hard-fail`：默认关；开了之后**任何被记录的错误
 * 直接终止进程并打印现场**。这条和 Fail loud 那条规矩同源——
 * 开发期最怕的就是错误被吞掉、看起来一切正常。
 */

/**
 * 错误分类。给模型看的就是这个标签 + `guidance`，不是堆栈。
 * 用 as const 而不是 enum：Node 原生跑 .ts 只做类型剥离，enum 需要代码生成会直接报错
 * （tsconfig 里的 erasableSyntaxOnly 会在编辑器里提前拦住）。
 */
export const ErrorKind = {
  /** 找不到目标（文件、工具、会话…）。 */
  NotFound: "not_found",
  /** 参数不合法——模型自己拼错了，改参数重试即可。 */
  InvalidArgument: "invalid_argument",
  /** 执行失败（命令非零退出、编辑没匹配上…）。 */
  ExecutionFailed: "execution_failed",
  /** 权限被拒。⚠️ 模型不得重试同一调用（第 164 项写进提示词的规矩）。 */
  PermissionDenied: "permission_denied",
  /** 超时。 */
  Timeout: "timeout",
  /** 外部依赖坏了（MCP 服务器、模型接口、网络）。 */
  Upstream: "upstream",
  /** 配置有问题——通常要人来改，模型修不了。 */
  Configuration: "configuration",
  /** 我们自己的 bug。落日志，别让模型试图绕过去。 */
  Internal: "internal",
} as const;

export type ErrorKind = (typeof ErrorKind)[keyof typeof ErrorKind];

export interface TideErrorOptions {
  /** 给模型的一句「怎么修」。写不出有用的就留空，别写废话占 token。 */
  guidance?: string;
  /** 底层因果链。只进日志。 */
  cause?: unknown;
  /** 附加上下文，只进日志（路径、命令、退出码…）。 */
  context?: Record<string, unknown>;
  /** 这个错误是否可重试（第 7.3 项：上下文超限一类必须标 false）。 */
  retryable?: boolean;
}

export class TideError extends Error {
  readonly kind: ErrorKind;
  readonly guidance: string | undefined;
  readonly context: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(kind: ErrorKind, message: string, options: TideErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TideError";
    this.kind = kind;
    this.guidance = options.guidance;
    this.context = options.context;
    this.retryable = options.retryable ?? false;
  }

  /**
   * 给模型看的那一层（第 130 项上半）。
   * 只有分类和怎么修——**没有堆栈、没有 cause 链、没有 context**。
   */
  toModelFacing(): { kind: ErrorKind; message: string; guidance?: string } {
    return this.guidance === undefined
      ? { kind: this.kind, message: this.message }
      : { kind: this.kind, message: this.message, guidance: this.guidance };
  }
}

/** 把任意抛出物归一成 TideError；不认识的一律算 Internal。 */
export function toTideError(err: unknown): TideError {
  if (err instanceof TideError) return err;
  if (err instanceof Error) {
    return new TideError(ErrorKind.Internal, err.message, { cause: err });
  }
  return new TideError(ErrorKind.Internal, String(err), { cause: err });
}

/** 展开 cause 链，供日志记录（第 130 项下半）。只给日志用，别喂模型。 */
export function describeCauseChain(err: unknown, maxDepth = 8): string[] {
  const chain: string[] = [];
  let current: unknown = err;
  let depth = 0;
  while (current !== undefined && current !== null && depth < maxDepth) {
    if (current instanceof Error) {
      chain.push(current.stack ?? `${current.name}: ${current.message}`);
      current = (current as { cause?: unknown }).cause;
    } else {
      chain.push(String(current));
      break;
    }
    depth += 1;
  }
  return chain;
}

// ── 第 120 项：--hard-fail 开发期开关 ────────────────────────────────

let hardFailEnabled = false;

/** 由 cli 在解析完命令行后调用一次。也认 `TIDE_HARD_FAIL=1`。 */
export function configureHardFail(enabled: boolean): void {
  hardFailEnabled = enabled || process.env.TIDE_HARD_FAIL === "1";
}

// 🔴 `isHardFailEnabled()` 2026-08-04 第三轮删掉了：生产 0、测试 0 引用。
//    `hardFailEnabled` 由 `configureHardFail` 写、`hardFailIfEnabled` 读，
//    这个 getter 从来没有第三个读者。

/**
 * 第 120 项：开了硬崩就当场终止并打印现场。
 * 由日志层在记录 error 级别时调用——**这样"被记录的错误"和"硬崩"是同一个口径**，
 * 不会出现"日志里有、但硬崩没抓到"的漏网。
 */
export function hardFailIfEnabled(message: string, detail: unknown): void {
  if (!hardFailEnabled) return;
  process.stderr.write(`\n[tide --hard-fail] ${message}\n`);
  for (const frame of describeCauseChain(detail)) {
    process.stderr.write(`${frame}\n`);
  }
  process.exit(70); // EX_SOFTWARE
}

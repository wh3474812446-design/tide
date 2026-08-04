/**
 * 本地结构化日志 —— 第 119 项 + 第 96 项
 *
 * 第 96 项：**对外遥测全砍**（单人自用没有分析对象），本地结构化日志留——
 * 出问题能查是刚需。注意这与 Fail loud 不冲突：Fail loud 说的是
 * 「跳过数量和原因要出现在**输出**里而不是埋在日志」，不等于不要日志。
 *
 * 第 119 项：一份 `%LOCALAPPDATA%\Tide\logs\unified.jsonl`，**一行一条 JSON**。
 * 模型调用、工具执行、压缩、重试各记一行。一行一条是为了事后能直接用命令行
 * 过滤统计，也是第 116 项（缓存破坏归因）的落地处。
 *
 * 写入策略是**同步追加**：自用场景日志量不大，同步换来的是「崩溃前那一行也在」。
 * 真遇到性能问题再改批量异步，别提前优化。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { paths } from "../paths.ts";
import { describeCauseChain, hardFailIfEnabled } from "../errors.ts";

export const LogLevel = {
  Debug: "debug",
  Info: "info",
  Warn: "warn",
  Error: "error",
} as const;

export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogRecord {
  /** ISO 时间戳。 */
  ts: string;
  level: LogLevel;
  /** 事件类型。用稳定的蛇形名，事后好 grep。 */
  event: string;
  /** 会话 ID，没有会话时缺省。 */
  session?: string;
  [key: string]: unknown;
}

let minLevel: LogLevel = LogLevel.Info;
let sessionId: string | undefined;
let sinkReady = false;
/** 日志自身写不进去时降级为「只往 stderr 告警一次」，避免刷屏。 */
let sinkDegraded = false;

export function configureLogger(options: { minLevel?: LogLevel; sessionId?: string }): void {
  if (options.minLevel !== undefined) minLevel = options.minLevel;
  if (options.sessionId !== undefined) sessionId = options.sessionId;
}

function ensureSink(): boolean {
  if (sinkDegraded) return false;
  if (sinkReady) return true;
  try {
    mkdirSync(paths.logsDir, { recursive: true });
    sinkReady = true;
    return true;
  } catch (err) {
    degradeSink(err);
    return false;
  }
}

/**
 * 第 163.1 项那条纪律的日志侧落地：**不许静默失败**。
 * 日志写不进去不该让整个程序崩（它不是用户数据），但必须让人看见——
 * 所以往 stderr 打一条醒目告警，且只打一次。
 */
function degradeSink(err: unknown): void {
  if (sinkDegraded) return;
  sinkDegraded = true;
  const reason = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `\n⚠️  Tide 写不进日志（${paths.unifiedLogFile}）：${reason}\n` +
      `    程序继续运行，但这次的排障记录不会落盘。\n\n`,
  );
}

function write(level: LogLevel, event: string, payload: Record<string, unknown>): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;

  const record: LogRecord = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(sessionId === undefined ? {} : { session: sessionId }),
    ...payload,
  };

  if (!ensureSink()) return;
  try {
    appendFileSync(paths.unifiedLogFile, `${JSON.stringify(record)}\n`, "utf8");
  } catch (err) {
    degradeSink(err);
  }
}

export const log = {
  debug(event: string, payload: Record<string, unknown> = {}): void {
    write(LogLevel.Debug, event, payload);
  },
  info(event: string, payload: Record<string, unknown> = {}): void {
    write(LogLevel.Info, event, payload);
  },
  warn(event: string, payload: Record<string, unknown> = {}): void {
    write(LogLevel.Warn, event, payload);
  },
  /**
   * 记录错误。
   * 🔴 第 120 项在这里落地：**「被记录的错误」和「硬崩」用同一个口径**，
   * 不会出现"日志里有、硬崩却没抓到"的漏网。
   */
  error(event: string, err: unknown, payload: Record<string, unknown> = {}): void {
    write(LogLevel.Error, event, {
      ...payload,
      // 第 130 项下半：完整因果链进日志（**不发模型**）。
      error: describeCauseChain(err),
    });
    hardFailIfEnabled(`${event}`, err);
  },
} as const;

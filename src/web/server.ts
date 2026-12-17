/**
 * Tide 本地网页控制台 —— 同一套 AgentLoop 的浏览器前端。
 *
 * 设计边界：
 *   · 只监听 127.0.0.1；每个进程生成一次性访问令牌，所有 /api 请求都要带。
 *   · 网页不是第二套 agent：这里调用 startInteractive 的 uiFactory，换掉的只有前端。
 *   · 会话、权限、记忆、规则、工具都走 Tide 原来的实现，所以跟终端自然相通。
 *   · 单进程同一时间只保留一个活动会话；切换会话前先停掉旧 runtime。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings, resolveModel } from "../config/settings.ts";
import { needsOnboarding } from "../app/onboarding.ts";
import { startInteractive, type SessionStartup } from "../app/start.ts";
import { SessionStore } from "../core/session-store.ts";
import { PermissionMode, PERMISSION_MODE_LABEL, type TurnState } from "../core/port.ts";
import { ErrorKind, TideError, toTideError } from "../errors.ts";
import { log } from "../log/logger.ts";
import { findWorkspaceRoot, VERSION } from "../paths.ts";
import { toWebMessages, summaryFromMessages, type WebMessage, type WebSessionSummary } from "./session-view.ts";
import {
  WebUi,
  type WebInputRequest,
  type WebPermissionRequest,
  type WebPickerRequest,
  type WebUiEvent,
} from "./ui.ts";
import type { CommandOutcome } from "../commands/commands.ts";
import type { InputAction } from "../ui/app.ts";

const WEB_ROOT = resolve(fileURLToPath(new URL("../../web/", import.meta.url)));
const HOST = "127.0.0.1";
const BODY_LIMIT = 2 * 1024 * 1024;

export interface WebSnapshot {
  version: string;
  workspaceRoot: string;
  workspaceName: string;
  configured: boolean;
  startupError?: { message: string; guidance?: string };
  activeSessionId: string | null;
  sessions: WebSessionSummary[];
  sessionsUnreadable: number;
  messages: WebMessage[];
  busy: boolean;
  turnState: TurnState;
  model: string;
  contextWindow: number;
  permissionMode: string;
  pendingPermission?: WebPermissionRequest;
  pendingPicker?: WebPickerRequest;
  pendingInput?: WebInputRequest;
}

export type WebServerEvent =
  | WebUiEvent
  | { type: "snapshot"; snapshot: WebSnapshot }
  | { type: "error"; message: string; guidance?: string };

export interface WebServerOptions {
  cwd: string;
  port?: number;
}

export interface WebServerHandle {
  url: string;
  port: number;
  token: string;
  workspaceRoot: string;
  getSnapshot(): WebSnapshot;
  close(): Promise<void>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

class HttpProblem extends Error {
  readonly status: number;
  readonly guidance: string | undefined;
  constructor(status: number, message: string, guidance?: string) {
    super(message);
    this.name = "HttpProblem";
    this.status = status;
    this.guidance = guidance;
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > BODY_LIMIT) throw new HttpProblem(413, "请求体太大。");
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new HttpProblem(400, "请求体不是合法 JSON 对象。");
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function isActiveTurn(state: TurnState): boolean {
  return (
    state === "thinking" ||
    state === "streaming" ||
    state === "running_tools" ||
    state === "compacting" ||
    state === "verifying" ||
    state === "retrying"
  );
}

export class WebConsole implements WebServerHandle {
  readonly token = randomBytes(24).toString("hex");
  readonly workspaceRoot: string;
  private readonly cwd: string;
  private readonly options: WebServerOptions;
  private readonly server: Server;
  port = 0;
  private heartbeat: NodeJS.Timeout | undefined;
  private clients = new Set<ServerResponse>();

  private configured = false;
  private bootedOnce = false;
  private displayMeta = { model: "", contextWindow: 0 };
  private startupError: { message: string; guidance?: string } | undefined;
  private activeSessionId: string | null = null;
  private currentUi: WebUi | undefined;
  private activeRun: { generation: number; ui: WebUi; engine: Promise<void> } | undefined;
  private generation = 0;
  private submitting = false;
  private closing = false;
  private serial: Promise<void> = Promise.resolve();
  private readonly summaryCache = new Map<string, { mtimeMs: number; summary: WebSessionSummary }>();

  constructor(options: WebServerOptions) {
    this.options = options;
    // macOS 的 /tmp、/var 是符号链接；同一项目从两种写法启动必须落到同一个
    // projectSlug 上，否则网页端和终端会把同一目录当成两个会话仓库。
    this.cwd = realpathSync(resolve(options.cwd));
    this.workspaceRoot = findWorkspaceRoot(this.cwd);
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  get url(): string {
    return `http://${HOST}:${this.port}/?token=${this.token}`;
  }

  async start(): Promise<void> {
    if (this.port !== 0) return;
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(this.options.port ?? 0, HOST, () => {
        this.server.off("error", rejectListen);
        resolveListen();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("网页端监听地址异常（拿不到端口号）。");
    }
    this.port = address.port;
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        try {
          client.write(": tide\n\n");
        } catch {
          this.clients.delete(client);
        }
      }
    }, 15_000);
    this.heartbeat.unref();
    await this.withLock(() => this.initializeLocked());
  }

  /** 同一条串行队列处理「切换会话 / 新对话 / 发消息」等会改 runtime 的操作。 */
  private withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.serial.then(task, task);
    this.serial = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async initializeLocked(): Promise<void> {
    this.startupError = undefined;
    let settingsLoaded;
    try {
      settingsLoaded = loadSettings({ cwd: this.cwd });
    } catch (err) {
      const tideErr = toTideError(err);
      this.configured = false;
      this.startupError = {
        message: tideErr.message,
        ...(tideErr.guidance === undefined ? {} : { guidance: tideErr.guidance }),
      };
      this.broadcastSnapshot();
      return;
    }

    if (needsOnboarding(settingsLoaded.settings)) {
      this.configured = false;
      this.broadcastSnapshot();
      return;
    }

    this.configured = true;
    if (this.bootedOnce) {
      this.broadcastSnapshot();
      return;
    }
    this.bootedOnce = true;

    try {
      const alias = settingsLoaded.settings.defaultModel;
      if (alias !== undefined) {
        const resolved = resolveModel(alias, settingsLoaded.settings);
        this.displayMeta = { model: resolved.model, contextWindow: resolved.contextWindow };
      }
    } catch (err) {
      const tideErr = toTideError(err);
      this.startupError = {
        message: tideErr.message,
        ...(tideErr.guidance === undefined ? {} : { guidance: tideErr.guidance }),
      };
      this.broadcastSnapshot();
      return;
    }

    const latest = SessionStore.latestFor(this.workspaceRoot).latest;
    if (latest === undefined) {
      this.activeSessionId = null;
      this.broadcastSnapshot();
      return;
    }
    this.activeSessionId = latest.id;
    try {
      await this.launchLocked(latest.id, { mode: "resume", id: latest.id });
    } catch (err) {
      const tideErr = toTideError(err);
      this.startupError = {
        message: tideErr.message,
        ...(tideErr.guidance === undefined ? {} : { guidance: tideErr.guidance }),
      };
      log.warn("web.startup_failed", { error: tideErr.message });
      this.broadcastSnapshot();
    }
  }

  /**
   * 启动/接回一个会话的真实 runtime。成功返回时，AgentLoop 与工具已装配完。
   */
  private async launchLocked(sessionId: string, startup: SessionStartup): Promise<void> {
    const generation = ++this.generation;
    this.activeSessionId = sessionId;

    const created = deferred<WebUi>();
    let capturedError: unknown;
    let uiRef: WebUi | undefined;

    const engine = startInteractive({
      cwd: this.cwd,
      session: startup,
      uiFactory: (props) => {
        const ui = new WebUi(props, (event) => this.handleUiEvent(generation, event));
        uiRef = ui;
        this.currentUi = ui;
        created.resolve(ui);
        return ui;
      },
    }).then(
      () => undefined,
      (err: unknown) => {
        capturedError = err;
        if (this.currentUi === uiRef) this.currentUi = undefined;
        if (this.activeRun?.generation === generation) this.activeRun = undefined;
        if (generation === this.generation) {
          const tideErr = toTideError(err);
          this.startupError = {
            message: tideErr.message,
            ...(tideErr.guidance === undefined ? {} : { guidance: tideErr.guidance }),
          };
          log.warn("web.runtime_failed", { error: tideErr.message });
          this.broadcastSnapshot();
        }
      },
    );

    const createdResult = await Promise.race([
      created.promise.then((ui) => ({ ok: true as const, ui })),
      engine.then(() => ({ ok: false as const })),
    ]);
    if (!createdResult.ok) {
      throw capturedError ?? new TideError(ErrorKind.Internal, "Tide runtime 在就绪前退出了。");
    }
    const ui = createdResult.ui;

    const readyResult = await Promise.race([
      ui.ready.then(() => ({ ok: true as const })),
      engine.then(() => ({ ok: false as const })),
    ]);
    if (!readyResult.ok) {
      if (this.currentUi === ui) this.currentUi = undefined;
      throw capturedError ?? new TideError(ErrorKind.Internal, "Tide runtime 在装配完成前退出了。");
    }

    this.activeRun = { generation, ui, engine };
    this.startupError = undefined;
    this.broadcastSnapshot();
  }

  private async stopActiveLocked(): Promise<void> {
    const ui = this.currentUi;
    const run = this.activeRun;
    if (ui === undefined) return;

    // 旧 generation 的事件从这一刻起全部丢弃。
    this.generation += 1;
    try {
      if (ui.meta.busy) ui.cancelTurn();
      ui.close();
    } catch (err) {
      log.warn("web.ui_close_failed", { error: err instanceof Error ? err.message : String(err) });
    }
    if (run !== undefined) {
      await run.engine;
    }
    if (this.currentUi === ui) this.currentUi = undefined;
    if (run !== undefined && this.activeRun === run) this.activeRun = undefined;
  }

  private handleUiEvent(generation: number, event: WebUiEvent): void {
    if (generation !== this.generation) return;
    if (event.type === "turn_state" || event.type === "meta") {
      this.broadcast(event);
      this.broadcastSnapshot();
      return;
    }
    this.broadcast(event);
  }

  private snapshot(): WebSnapshot {
    const ui = this.currentUi;
    const meta = ui?.meta;
    const listed = this.listSessions();
    const pendingPermission = ui?.pendingPermission;
    const pendingPicker = ui?.pendingPickerRequest;
    const pendingInput = ui?.pendingInputRequest;
    const activeMessages =
      this.activeSessionId === null ? [] : this.readMessages(this.activeSessionId);

    return {
      version: VERSION,
      workspaceRoot: this.workspaceRoot,
      workspaceName: basename(this.workspaceRoot),
      configured: this.configured,
      ...(this.startupError === undefined ? {} : { startupError: this.startupError }),
      activeSessionId: this.activeSessionId,
      sessions: listed.list,
      sessionsUnreadable: listed.unreadable,
      messages: activeMessages,
      busy: (meta?.busy ?? false) || this.submitting,
      turnState: meta?.turnState ?? "idle",
      model: meta?.model ?? this.displayMeta.model,
      contextWindow: meta?.contextWindow ?? this.displayMeta.contextWindow,
      permissionMode: meta?.permissionMode ?? PERMISSION_MODE_LABEL[PermissionMode.Default],
      ...(pendingPermission === undefined ? {} : { pendingPermission }),
      ...(pendingPicker === undefined ? {} : { pendingPicker }),
      ...(pendingInput === undefined ? {} : { pendingInput }),
    };
  }

  getSnapshot(): WebSnapshot {
    return this.snapshot();
  }

  private readMessages(sessionId: string): WebMessage[] {
    try {
      const file = SessionStore.resolveId(this.workspaceRoot, sessionId);
      const loaded = SessionStore.load(file);
      return toWebMessages(loaded.conversation.all());
    } catch {
      return [];
    }
  }

  private listSessions(): { list: WebSessionSummary[]; unreadable: number } {
    const listed = SessionStore.listFor(this.workspaceRoot);
    const currentIds = new Set(listed.list.map((session) => session.id));
    for (const id of [...this.summaryCache.keys()]) {
      if (!currentIds.has(id)) this.summaryCache.delete(id);
    }
    const out: WebSessionSummary[] = [];
    for (const summary of listed.list) {
      const hit = this.summaryCache.get(summary.id);
      if (hit !== undefined && hit.mtimeMs === summary.modifiedAt) {
        out.push(hit.summary);
        continue;
      }
      try {
        const loaded = SessionStore.load(summary.file);
        const item = summaryFromMessages(summary, loaded.conversation.all(), loaded.info.createdAt);
        this.summaryCache.set(summary.id, { mtimeMs: summary.modifiedAt, summary: item });
        out.push(item);
      } catch (err) {
        log.warn("web.session_summary_failed", {
          file: summary.file,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { list: out, unreadable: listed.unreadable.length };
  }

  private broadcast(event: WebServerEvent | WebUiEvent): void {
    if (this.clients.size === 0) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(payload);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private broadcastSnapshot(): void {
    this.broadcast({ type: "snapshot", snapshot: this.snapshot() });
  }

  private authorized(req: IncomingMessage, url: URL): boolean {
    const header = req.headers["x-tide-token"];
    const supplied = typeof header === "string" ? header : url.searchParams.get("token") ?? "";
    const expected = Buffer.from(this.token);
    const actual = Buffer.from(supplied);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    try {
      if (url.pathname.startsWith("/api/")) {
        if (!this.authorized(req, url)) {
          writeJson(res, 401, { error: "unauthorized", message: "缺少或错误的 Tide Web 访问令牌。" });
          return;
        }
        await this.handleApi(req, res, url);
        return;
      }
      this.serveStatic(req, res, url.pathname);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpProblem) {
        writeJson(res, err.status, {
          error: err.message,
          ...(err.guidance === undefined ? {} : { guidance: err.guidance }),
        });
        return;
      }
      if (err instanceof TideError) {
        const status =
          err.kind === ErrorKind.NotFound
            ? 404
            : err.kind === ErrorKind.InvalidArgument
              ? 400
              : err.kind === ErrorKind.PermissionDenied
                ? 403
                : 409;
        writeJson(res, status, {
          error: err.message,
          ...(err.guidance === undefined ? {} : { guidance: err.guidance }),
        });
        return;
      }
      log.error("web.request_failed", err);
      writeJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400);
      res.end("bad path");
      return;
    }
    const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const file = resolve(WEB_ROOT, relative);
    if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + sep)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      // 浏览器的 favicon.ico 惯例请求：重定向到 Tide 自己的水母记。
      if (decoded === "/favicon.ico") {
        res.writeHead(302, { location: "/favicon.svg" });
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const body = readFileSync(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
      "content-length": body.byteLength,
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  }

  private attachSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1500\n\n");
    this.clients.add(res);
    req.on("close", () => {
      this.clients.delete(res);
    });
    res.write(`data: ${JSON.stringify({ type: "snapshot", snapshot: this.snapshot() })}\n\n`);
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (method === "GET" && path === "/api/health") {
      writeJson(res, 200, { ok: true, version: VERSION, workspaceRoot: this.workspaceRoot });
      return;
    }
    if (method === "GET" && path === "/api/snapshot") {
      writeJson(res, 200, this.snapshot());
      return;
    }
    if (method === "GET" && path === "/api/sessions") {
      const listed = this.listSessions();
      writeJson(res, 200, { sessions: listed.list, unreadable: listed.unreadable });
      return;
    }
    if (method === "GET" && path === "/api/events") {
      this.attachSse(req, res);
      return;
    }

    if (method === "POST" && path === "/api/chat") {
      const body = await readJson(req);
      const text = body["text"];
      if (typeof text !== "string" || text.trim() === "") {
        throw new HttpProblem(400, "消息不能为空。");
      }
      if (text.length > 200_000) throw new HttpProblem(400, "这条消息太长了。");
      await this.withLock(() => this.submitChatLocked(text));
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/sessions/new") {
      await this.withLock(() => this.newChatLocked());
      writeJson(res, 200, { ok: true });
      return;
    }

    const selectMatch = /^\/api\/sessions\/([^/]+)\/select$/.exec(path);
    if (method === "POST" && selectMatch !== null) {
      const id = decodeURIComponent(selectMatch[1] ?? "");
      await this.withLock(() => this.selectSessionLocked(id));
      writeJson(res, 200, { ok: true });
      return;
    }

    const historyMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (method === "GET" && historyMatch !== null) {
      const id = decodeURIComponent(historyMatch[1] ?? "");
      const file = SessionStore.resolveId(this.workspaceRoot, id);
      const loaded = SessionStore.load(file);
      writeJson(res, 200, {
        id,
        messages: toWebMessages(loaded.conversation.all()),
        title: summaryFromMessages(
          { id, file, modifiedAt: 0 },
          loaded.conversation.all(),
          loaded.info.createdAt,
        ).title,
      });
      return;
    }

    if (method === "POST" && path === "/api/cancel") {
      this.currentUi?.cancelTurn();
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/permission") {
      const body = await readJson(req);
      const id = body["id"];
      const decision = body["decision"];
      if (typeof id !== "string" || typeof decision !== "string") {
        throw new HttpProblem(400, "缺少权限请求 id 或 decision。");
      }
      if (this.currentUi?.resolvePermission(id, decision) !== true) {
        throw new HttpProblem(409, "这个权限请求已经失效，或者这档选择不允许。");
      }
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/picker") {
      const body = await readJson(req);
      const id = body["id"];
      if (typeof id !== "string") throw new HttpProblem(400, "缺少选择器 id。");
      const ui = this.currentUi;
      if (ui === undefined) throw new HttpProblem(409, "当前没有活动会话。");
      if (body["cancelled"] === true) {
        ui.cancelPicker(id);
        writeJson(res, 200, { ok: true });
        return;
      }
      const rawValues = body["values"];
      if (!Array.isArray(rawValues) || rawValues.some((v) => typeof v !== "string")) {
        throw new HttpProblem(400, "values 必须是字符串数组。");
      }
      const before = this.generation;
      const result = await ui.resolvePicker(id, rawValues as string[]);
      if (!result.ok) throw new HttpProblem(409, result.error);
      await this.applyOutcome(result.outcome, before);
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/input") {
      const body = await readJson(req);
      const id = body["id"];
      if (typeof id !== "string") throw new HttpProblem(400, "缺少输入框 id。");
      const ui = this.currentUi;
      if (ui === undefined) throw new HttpProblem(409, "当前没有活动会话。");
      if (body["cancelled"] === true) {
        ui.cancelInput(id);
        writeJson(res, 200, { ok: true });
        return;
      }
      const text = body["text"];
      if (typeof text !== "string") throw new HttpProblem(400, "缺少输入文本。");
      const before = this.generation;
      const result = await ui.resolveInput(id, text);
      if (!result.ok) throw new HttpProblem(409, result.error);
      await this.applyOutcome(result.outcome, before);
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/reload-setup") {
      await this.withLock(async () => {
        if (this.currentUi !== undefined) return;
        this.bootedOnce = false;
        this.startupError = undefined;
        await this.initializeLocked();
      });
      writeJson(res, 200, { ok: true });
      return;
    }

    throw new HttpProblem(404, `没有这个接口：${method} ${path}`);
  }

  private async submitChatLocked(text: string): Promise<void> {
    if (!this.configured) {
      throw new HttpProblem(
        409,
        "Tide 还没有配置模型。",
        "请先在终端运行 `tide setup` 填好服务商和 API key，然后回到页面点“重新检测”。",
      );
    }
    if (this.submitting) throw new HttpProblem(409, "上一条消息还在提交，请稍等一秒。");

    const current = this.currentUi;
    if (current !== undefined && isActiveTurn(current.meta.turnState)) {
      throw new HttpProblem(409, "Tide 还在处理当前回合。等它结束，或先点“停止”。");
    }

    this.submitting = true;
    try {
      if (this.currentUi === undefined) {
        const id = this.activeSessionId ?? randomUUID();
        this.activeSessionId = id;
        await this.launchLocked(id, { mode: "new", id });
      }
      const ui = this.currentUi;
      if (ui === undefined) throw new TideError(ErrorKind.Internal, "网页端 runtime 没起来。");
      const generation = this.generation;
      const outcome = await ui.submitInput(text);
      await this.applyOutcome(outcome, generation);
    } finally {
      this.submitting = false;
      // 必须在 submitting 归零之后再广播，否则 /status 这类不启动回合的命令
      // 会把「busy: true」永远留在浏览器里。
      this.broadcastSnapshot();
    }
  }

  private async newChatLocked(): Promise<void> {
    if (this.currentUi !== undefined && isActiveTurn(this.currentUi.meta.turnState)) {
      throw new HttpProblem(409, "Tide 还在处理当前回合。等它结束，或先点“停止”。");
    }
    await this.stopActiveLocked();
    this.activeSessionId = null;
    this.startupError = undefined;
    this.broadcastSnapshot();
  }

  private async selectSessionLocked(id: string): Promise<void> {
    if (this.currentUi !== undefined && isActiveTurn(this.currentUi.meta.turnState)) {
      throw new HttpProblem(409, "Tide 还在处理当前回合。等它结束，或先点“停止”。");
    }
    const file = SessionStore.resolveId(this.workspaceRoot, id);
    try {
      SessionStore.load(file);
    } catch (err) {
      throw new HttpProblem(400, `这个会话读不了：${err instanceof Error ? err.message : String(err)}`);
    }
    await this.stopActiveLocked();
    await this.launchLocked(id, { mode: "resume", id });
  }

  private async applyOutcome(
    outcome: InputAction | CommandOutcome | undefined,
    generation: number,
  ): Promise<void> {
    if (outcome === undefined) return;
    switch (outcome.kind) {
      case "notice":
        this.broadcast({ type: "notice", text: outcome.text });
        break;
      case "error":
        this.broadcast({ type: "error", message: outcome.text });
        break;
      case "picker":
        this.currentUi?.openPicker(outcome.picker);
        break;
      case "input":
        this.currentUi?.openInput(outcome.input);
        break;
      case "insert":
        this.broadcast({ type: "insert", text: outcome.text });
        break;
      case "exit":
        this.broadcast({
          type: "notice",
          text: "网页端不会退出 Tide 服务；要关闭请在运行 `tide web` 的终端按 Ctrl+C。",
        });
        break;
      case "restart":
        this.broadcast({
          type: "notice",
          text: "网页端暂不支持 `/reset` 后重启。请回到终端运行 `tide setup`，再刷新页面。",
        });
        break;
      case "resume":
        // 不在这里 await：本函数可能就是处理 /resume 的 POST 请求中的一步，
        // 再排队等 session 锁会自己等自己。
        queueMicrotask(() => {
          void this.withLock(() => this.selectSessionLocked(outcome.sessionId)).catch((err: unknown) => {
            this.broadcast({
              type: "error",
              message: err instanceof Error ? err.message : String(err),
            });
          });
        });
        break;
      case "prompt": {
        // 正常情况下 start.ts 的 onInput 已经把 prompt 吃掉；这里兜住 picker 回调的尾巴。
        queueMicrotask(() => {
          void this.withLock(async () => {
            if (generation !== this.generation) return;
            const text = outcome.text;
            const nested = await this.currentUi?.submitInput(text);
            await this.applyOutcome(nested, this.generation);
            this.broadcastSnapshot();
          }).catch((err: unknown) => {
            this.broadcast({ type: "error", message: err instanceof Error ? err.message : String(err) });
          });
        });
        break;
      }
      case "sent":
      case "none":
        break;
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        /* already gone */
      }
    }
    this.clients.clear();
    await this.withLock(async () => {
      await this.stopActiveLocked();
    });
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
  }
}

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const console = new WebConsole(options);
  await console.start();
  return console;
}

function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (command === undefined) return;
  try {
    const child = spawn(command, [url], { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // 打不开默认浏览器不算失败：用户已经拿到 URL 可以手动开。
  }
}

export interface RunWebOptions {
  cwd: string;
  port?: number;
  open?: boolean;
}

/** `tide web` 的命令实现：打印本机地址、等 Ctrl+C、收尾。 */
export async function runWebCommand(options: RunWebOptions): Promise<number> {
  let app: WebConsole;
  try {
    app = new WebConsole({ cwd: options.cwd, ...(options.port === undefined ? {} : { port: options.port }) });
    await app.start();
  } catch (err) {
    const tideErr = toTideError(err);
    process.stderr.write(`✗ 网页端启动失败：${tideErr.message}\n`);
    if (tideErr.guidance !== undefined) process.stderr.write(`  → ${tideErr.guidance}\n`);
    return 1;
  }

  process.stdout.write(
    [
      "",
      "  Tide Web —— 本地网页控制台",
      `  打开：${app.url}`,
      `  工作区：${app.workspaceRoot}`,
      "",
      "  这个地址是本机访问令牌，不要发给别人。",
      "  对话存档与终端共享：在终端 `tide --resume <会话 id>` 可以接上同一份对话。",
      app.getSnapshot().configured
        ? "  按 Ctrl+C 关闭网页端。"
        : "  还没配模型：另开一个终端运行 `tide setup`，再回页面点“重新检测”。按 Ctrl+C 关闭。",
      "",
    ].join("\n"),
  );

  if (options.open === true) openInBrowser(app.url);

  await new Promise<void>((resolveStop) => {
    let stopped = false;
    const onSignal = (): void => {
      if (stopped) return;
      stopped = true;
      process.stdout.write("\n正在关闭 Tide Web…\n");
      void app.close().then(
        () => resolveStop(),
        () => resolveStop(),
      );
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
  return 0;
}

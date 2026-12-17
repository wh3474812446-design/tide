/**
 * 网页端的 UiPort 适配层。
 *
 * 核心只认 UiPort / RunningUi——这里把核心事件变成浏览器能读的 JSON 事件，
 * 把浏览器的权限点击、选择器选项、输入框文字变回 Tide 原本的回调。
 * 不另起 AgentLoop、不复制会话：网页和终端共享的是同一套核心。
 */

import { randomUUID } from "node:crypto";
import type { CommandOutcome, InputRequest, PickerRequest } from "../commands/commands.ts";
import type {
  CoreEvent,
  PermissionDecision,
  PermissionRequest,
  Todo,
  TurnState,
  UiPort,
  UsageReport,
} from "../core/port.ts";
import type { InputAction } from "../ui/app.ts";
import type { RunningUi, RunUiOptions } from "../ui/run.ts";

export interface WebPermissionRequest {
  id: string;
  toolName: string;
  summary: string;
  detail?: Record<string, unknown>;
  rulePattern?: string;
  immune: boolean;
  forbidAlways: boolean;
  reason: string;
}

export interface WebPickerRequest {
  id: string;
  title: string;
  subtitle?: string;
  options: Array<{ value: string; label: string; hint?: string }>;
  multiSelect?: boolean;
}

export interface WebInputRequest {
  id: string;
  label: string;
  placeholder?: string;
  mask?: boolean;
}

export type WebUiEvent =
  | { type: "assistant_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_started"; callId: string; toolName: string; summary: string }
  | { type: "tool_finished"; callId: string; result: { toolName: string; text: string; isError: boolean } }
  | { type: "turn_state"; state: TurnState; detail?: string }
  | { type: "usage"; usage: UsageReport }
  | { type: "todos_changed"; todos: Todo[] }
  | { type: "meta"; model: string; contextWindow: number; permissionMode: string }
  | { type: "notice"; text: string }
  | { type: "permission_request"; request: WebPermissionRequest }
  | { type: "permission_resolved"; id: string; decision: PermissionDecision }
  | { type: "picker_request"; request: WebPickerRequest }
  | { type: "picker_resolved"; id: string }
  | { type: "input_request"; request: WebInputRequest }
  | { type: "input_resolved"; id: string }
  | { type: "insert"; text: string };

interface PendingPermission {
  id: string;
  request: PermissionRequest;
  resolve: (decision: PermissionDecision) => void;
}

interface PendingPicker {
  id: string;
  request: PickerRequest;
}

interface PendingInput {
  id: string;
  request: InputRequest;
}

const ACTIVE_TURN_STATES: ReadonlySet<TurnState> = new Set([
  "thinking",
  "streaming",
  "running_tools",
  "compacting",
  "verifying",
  "retrying",
]);

function publicPermission(id: string, request: PermissionRequest): WebPermissionRequest {
  return {
    id,
    toolName: request.toolName,
    summary: request.summary,
    ...(request.detail === undefined ? {} : { detail: request.detail }),
    ...(request.rulePattern === undefined ? {} : { rulePattern: request.rulePattern }),
    immune: request.immune,
    forbidAlways: request.forbidAlways,
    reason: request.reason,
  };
}

function publicPicker(id: string, picker: PickerRequest): WebPickerRequest {
  return {
    id,
    title: picker.title,
    ...(picker.subtitle === undefined ? {} : { subtitle: picker.subtitle }),
    options: picker.options.map((option) => ({
      value: option.value,
      label: option.label,
      ...(option.hint === undefined ? {} : { hint: option.hint }),
    })),
    ...(picker.multiSelect === undefined ? {} : { multiSelect: picker.multiSelect }),
  };
}

function publicInput(id: string, input: InputRequest): WebInputRequest {
  return {
    id,
    label: input.label,
    ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
    ...(input.mask === undefined ? {} : { mask: input.mask }),
  };
}

export interface WebUiMeta {
  model: string;
  contextWindow: number;
  permissionMode: string;
  busy: boolean;
  turnState: TurnState;
}

export class WebUi implements RunningUi {
  readonly ui: UiPort;
  readonly waitUntilExit: () => Promise<void>;
  /** startInteractive 走到等待退出的那一步后 resolve：核心（loop、工具）已装配完成。 */
  readonly ready: Promise<void>;

  private readonly props: RunUiOptions;
  private readonly publish: (event: WebUiEvent) => void;
  private readonly resolveReady: () => void;
  private readonly stop: Promise<void>;
  private resolveStop: () => void = () => {};
  private stopped = false;

  private _turnState: TurnState = "idle";
  private _model: string;
  private _contextWindow: number;
  private _permissionMode: string;

  private permissionQueue: PendingPermission[] = [];
  private currentPermission: PendingPermission | undefined;
  private pendingPicker: PendingPicker | undefined;
  private pendingInput: PendingInput | undefined;

  constructor(props: RunUiOptions, publish: (event: WebUiEvent) => void) {
    this.props = props;
    this.publish = publish;
    this._model = props.model;
    this._contextWindow = props.contextWindow;
    this._permissionMode = props.permissionMode;

    let resolveReady: () => void = () => {};
    this.ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    this.resolveReady = resolveReady;
    this.stop = new Promise<void>((resolve) => {
      this.resolveStop = resolve;
    });

    this.ui = {
      emit: (event) => this.handleCoreEvent(event),
      requestPermission: (request) => this.requestPermission(request),
    };
    this.waitUntilExit = () => {
      this.resolveReady();
      return this.stop;
    };
  }

  get meta(): WebUiMeta {
    return {
      model: this._model,
      contextWindow: this._contextWindow,
      permissionMode: this._permissionMode,
      busy: ACTIVE_TURN_STATES.has(this._turnState),
      turnState: this._turnState,
    };
  }

  get pendingPermission(): WebPermissionRequest | undefined {
    return this.currentPermission === undefined
      ? undefined
      : publicPermission(this.currentPermission.id, this.currentPermission.request);
  }

  get pendingPickerRequest(): WebPickerRequest | undefined {
    return this.pendingPicker === undefined
      ? undefined
      : publicPicker(this.pendingPicker.id, this.pendingPicker.request);
  }

  get pendingInputRequest(): WebInputRequest | undefined {
    return this.pendingInput === undefined
      ? undefined
      : publicInput(this.pendingInput.id, this.pendingInput.request);
  }

  /** 真正的用户输入入口——和 Ink 版走同一个 props.onInput（含命令路由与 @/粘贴展开）。 */
  submitInput(text: string): Promise<InputAction> | InputAction {
    return this.props.onInput(text);
  }

  cancelTurn(): void {
    this.props.onCancel();
  }

  notice(text: string): void {
    if (!this.stopped) this.publish({ type: "notice", text });
  }

  pushBanner(_text: string): void {
    // 终端横幅是给滚动区的；网页用顶栏的状态信息表达同一件事，不重复刷 ASCII 水母。
  }

  setPermissionMode(label: string): void {
    this._permissionMode = label;
    this.publishMeta();
  }

  setModel(name: string): void {
    this._model = name;
    this.publishMeta();
  }

  setContextWindow(tokens: number): void {
    this._contextWindow = tokens;
    this.publishMeta();
  }

  private publishMeta(): void {
    if (this.stopped) return;
    this.publish({
      type: "meta",
      model: this._model,
      contextWindow: this._contextWindow,
      permissionMode: this._permissionMode,
    });
  }

  private handleCoreEvent(event: CoreEvent): void {
    switch (event.kind) {
      case "assistant_delta":
        this.publish({ type: "assistant_delta", text: event.text });
        break;
      case "thinking_delta":
        this.publish({ type: "thinking_delta", text: event.text });
        break;
      case "tool_started":
        this.publish({
          type: "tool_started",
          callId: event.callId,
          toolName: event.toolName,
          summary: event.summary,
        });
        break;
      case "tool_finished":
        this.publish({
          type: "tool_finished",
          callId: event.callId,
          result: {
            toolName: event.result.toolName,
            text: event.result.text,
            isError: event.result.isError,
          },
        });
        break;
      case "turn_state":
        this._turnState = event.state;
        this.publish({
          type: "turn_state",
          state: event.state,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        });
        break;
      case "usage":
        this.publish({ type: "usage", usage: event.usage });
        break;
      case "todos_changed":
        this.publish({ type: "todos_changed", todos: event.todos });
        break;
    }
  }

  private requestPermission(request: PermissionRequest): Promise<PermissionDecision> {
    if (this.stopped) return Promise.resolve("deny");
    return new Promise<PermissionDecision>((resolve) => {
      this.permissionQueue.push({ id: randomUUID(), request, resolve });
      this.pumpPermissions();
    });
  }

  private pumpPermissions(): void {
    if (this.currentPermission !== undefined || this.stopped) return;
    const next = this.permissionQueue.shift();
    if (next === undefined) return;
    this.currentPermission = next;
    this.publish({
      type: "permission_request",
      request: publicPermission(next.id, next.request),
    });
  }

  /** 浏览器点了某档。返回 false 表示 id 对不上或该档被禁止。 */
  resolvePermission(id: string, decision: string): boolean {
    const current = this.currentPermission;
    if (current === undefined || current.id !== id) return false;
    if (decision !== "allow_once" && decision !== "allow_always" && decision !== "deny") return false;
    if (decision === "allow_always" && current.request.forbidAlways) return false;

    this.currentPermission = undefined;
    current.resolve(decision);
    this.publish({ type: "permission_resolved", id, decision });
    this.pumpPermissions();
    return true;
  }

  /**
   * 选择器的单选/多选回传。返回回调产生的 outcome，由 server 继续走命令路由；
   * 返回 undefined 表示 id 对不上或已取消。
   */
  async resolvePicker(
    id: string,
    values: readonly string[],
  ): Promise<{ ok: true; outcome: CommandOutcome | undefined } | { ok: false; error: string }> {
    const pending = this.pendingPicker;
    if (pending === undefined || pending.id !== id) return { ok: false, error: "这个选择器已经结束。" };
    this.pendingPicker = undefined;
    this.publish({ type: "picker_resolved", id });
    try {
      let outcome: CommandOutcome | Promise<CommandOutcome> | undefined;
      if (pending.request.multiSelect === true) {
        if (pending.request.onChooseMany === undefined) {
          return { ok: false, error: "这是一个多选面板，但没有接多选回调。" };
        }
        outcome = pending.request.onChooseMany([...values]);
      } else {
        outcome = pending.request.onChoose(values[0] ?? "");
      }
      return { ok: true, outcome: await outcome };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  cancelPicker(id: string): boolean {
    const pending = this.pendingPicker;
    if (pending === undefined || pending.id !== id) return false;
    this.pendingPicker = undefined;
    this.publish({ type: "picker_resolved", id });
    pending.request.onCancel?.();
    return true;
  }

  openPicker(picker: PickerRequest): void {
    if (this.stopped) {
      picker.onCancel?.();
      return;
    }
    if (this.pendingPicker !== undefined) {
      // 先到的那一个已经有人在等；不许把它的 Promise 晾死。
      picker.onCancel?.();
      return;
    }
    const id = randomUUID();
    this.pendingPicker = { id, request: picker };
    this.publish({ type: "picker_request", request: publicPicker(id, picker) });
  }

  openInput(input: InputRequest): void {
    if (this.stopped) {
      input.onCancel?.();
      return;
    }
    if (this.pendingInput !== undefined) {
      input.onCancel?.();
      return;
    }
    const id = randomUUID();
    this.pendingInput = { id, request: input };
    this.publish({ type: "input_request", request: publicInput(id, input) });
  }

  async resolveInput(
    id: string,
    text: string,
  ): Promise<{ ok: true; outcome: CommandOutcome | undefined } | { ok: false; error: string }> {
    const pending = this.pendingInput;
    if (pending === undefined || pending.id !== id) return { ok: false, error: "这个输入框已经结束。" };
    this.pendingInput = undefined;
    this.publish({ type: "input_resolved", id });
    try {
      return { ok: true, outcome: await pending.request.onSubmit(text) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  cancelInput(id: string): boolean {
    const pending = this.pendingInput;
    if (pending === undefined || pending.id !== id) return false;
    this.pendingInput = undefined;
    this.publish({ type: "input_resolved", id });
    pending.request.onCancel?.();
    return true;
  }

  /** server 停止当前引擎前调用：把等待 UI 的 Promise 全部用「拒绝/取消」放走。 */
  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.currentPermission !== undefined) {
      this.currentPermission.resolve("deny");
      this.currentPermission = undefined;
    }
    for (const pending of this.permissionQueue.splice(0)) pending.resolve("deny");
    if (this.pendingPicker !== undefined) {
      const pending = this.pendingPicker;
      this.pendingPicker = undefined;
      pending.request.onCancel?.();
    }
    if (this.pendingInput !== undefined) {
      const pending = this.pendingInput;
      this.pendingInput = undefined;
      pending.request.onCancel?.();
    }
    this.resolveStop();
  }
}

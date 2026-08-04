/**
 * 界面启动 —— 把 Ink 界面接到核心的那道界线上（第 1.1 / 0.5 项）
 *
 * 这个文件是**唯一**知道「界面是 Ink 做的」的地方。核心那边只认 `UiPort` 接口，
 * 所以以后要拆成后台常驻服务、或者换个界面实现，改这一个文件就够（第 0.5 项）。
 */

import React from "react";
import { render } from "ink";
import type {
  CoreEvent,
  PermissionDecision,
  PermissionRequest,
  UiPort,
} from "../core/port.ts";
import {
  App,
  type AppHandle,
  type ClipboardPaste,
  type InputAction,
  type InputHistoryPort,
} from "./app.ts";
import type { PickerRequest } from "../commands/commands.ts";
import type { PasteStore } from "../input/paste.ts";

export interface RunUiOptions {
  contextWindow: number;
  /**
   * 用户敲回车之后交给谁处理（斜杠命令的路由在 app 层，见 `src/commands/`）。
   *
   * 🔴 第 35 项：这里收到的文本是**展开前**的（大段粘贴还是占位符）。
   * 命令路由必须在这个形态上做，展开留到路由之后——见 `app/start.ts` 的 `onInput`。
   */
  onInput: (text: string) => Promise<InputAction> | InputAction;
  onCancel: () => void;
  onExit: () => void;
  /** 第 212 项：接另一个会话。装配点给了才有这条路，见 `App` 上的注释。 */
  onResume?: (sessionId: string) => void;
  /** 第 254 项：`/reset` 之后重起进首启向导。同上，装配点给了才有。 */
  onRestart?: () => void;
  /** 第 39.2 项：空输入时双击 Esc 进回滚选择。 */
  onRewindShortcut?: () => Promise<InputAction> | InputAction;
  /** 第 35 项：大段粘贴的暂存处。必须和展开那一侧共用同一个实例。 */
  pasteStore: PasteStore;
  /**
   * 🔴 第 83 项 + 第 244 项：Ctrl+V 按下去跑的**完整粘贴链**
   * （文件路径 → 位图 → 纯文本）。
   */
  onPasteClipboard?: () => Promise<ClipboardPaste | undefined>;
  /** 第 83 项那条链的第一支：粘进来的是图片文件路径就按图片走。 */
  onPasteImagePath?: (pasted: string) => string | undefined;
  /** 第 153 项：输入历史。窄接口，磁盘那一套在 `input/history.ts`。 */
  history: InputHistoryPort;
  /** 第 215 项：状态栏要显示的模型 id。 */
  /**
   * 状态栏那一格的模型名**初值**。
   * 🔴 第 230 项：之后靠 `AppHandle.setModel` 推——和 `permissionMode` 同一个形状。
   * 不做成 getter：React 只在重渲染时读 props，而换模型不必然触发重渲染，
   * 那样就成了"有时候对"。
   */
  model: string;
  /** 第 215 项：项目名（目录名，不是全路径）。 */
  project: string;
  /** 第 215 项：权限模式的中文名（初值）。 */
  permissionMode: string;
}

export interface RunningUi {
  ui: UiPort;
  /** 等界面退出。 */
  waitUntilExit: () => Promise<void>;
  /** 往滚动区推一条消息（启动提示、错误之类）。 */
  notice: (text: string) => void;
  /** 从外部弹全屏选择器（计划审批面板走它）。 */
  openPicker: (picker: PickerRequest) => void;
  /** 🔴 第 215 项：权限模式变了要推给状态栏，否则那一格会显示成过期的值。 */
  setPermissionMode: (label: string) => void;
  /** 🔴 第 230 项：`/model` 换了模型，状态栏那两格要跟着变。 */
  setModel: (name: string) => void;
  setContextWindow: (tokens: number) => void;
  /** 第 216 项：把启动横幅推进滚动区。 */
  pushBanner: (text: string) => void;
}

/**
 * 🔴 第 188 项：权限弹窗**串行化**。
 *
 * ## 修的是一个挂死，不是体验问题
 *
 * `ui/app.ts` 的 `askPermission` 只有**一个**状态位（`setPermission({request, resolve})`）。
 * 两个请求同时进来，后一个会把前一个覆盖掉——**前一个的 Promise 永远不 resolve**，
 * 那个工具就永久挂在那儿等一个再也不会到来的答案。
 *
 * ## 为什么以前碰不到、现在会碰到
 *
 * 以前需要权限的都是写工具，而写工具按第 128 项默认是 `concurrencySafe: false`，
 * 走的是主循环里的串行分支（`agent-loop.ts:631`）。两条路让它变可达：
 *   ① 第 187 项的网页抓取是**只读可并发**的，却需要按域名授权——
 *      模型一批抓两个没授权的域名就是两个并发弹窗。
 *   ② 第 188 项让**子助手**也走权限闸，而子助手常常是一批并行派出去的。
 *
 * ## 为什么放在这一层
 *
 * 这里是所有权限请求的**唯一出口**（主循环、子助手都经过 `UiPort.requestPermission`）。
 * 放在 `app.ts` 里要动 React 状态、还得自己管队列；放在调用方要每处都记得排队——
 * 漏一处就是一次挂死。放这里一处管全部。
 */
export function makeAskQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  // 队尾。每个新任务挂在上一个后面，形成一条链。
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    // ⚠️ `.then(task, task)`：**成功和失败都要接着跑下一个**。
    // 只写 `.then(task)` 的话，前一个请求一抛异常整条队列就永久堵住，
    // 表现是"从此再也弹不出权限窗"——比挂死一个工具更难查。
    const next = tail.then(task, task);
    tail = next.catch(() => undefined);
    return next;
  };
}

/**
 * 🔴 **生产用的 ink 渲染选项。测试必须用同一份。**
 *
 * ## `exitOnCtrlC: false` 不能省——省了第 39.1 项整段就是死代码
 *
 * ink 的 `render()` 默认 `exitOnCtrlC: true`：它在 `useInput` 之前就把 Ctrl+C
 * 吃掉并直接退出进程。于是 `app.ts` 里那段「干活时只停当前回合、空闲连按两次才退出」
 * **一次都不会执行**，输入框上那句提示是假的。
 *
 * ## 为什么抽成常量而不是就地写死
 *
 * 这个 bug 能活下来的真正原因是：**测试里显式设了 `exitOnCtrlC: false`，
 * 而生产没设**——测试测的是一个生产中不存在的配置，所以 919 个绿灯一条都没拦住。
 * 抽成一份共享常量之后，"测试配置 = 生产配置"就是结构性成立的，不再靠人记得对齐。
 */
export const INK_RENDER_OPTIONS = { exitOnCtrlC: false } as const;

export function runInkUi(options: RunUiOptions): RunningUi {
  let handle: AppHandle | undefined;
  /** 界面还没挂载好时先攒着，挂好了一次性放出去——不然启动瞬间的事件会丢。 */
  const pending: CoreEvent[] = [];
  const askQueue = makeAskQueue();

  const instance = render(
    React.createElement(App, {
      contextWindow: options.contextWindow,
      // 第 215 项：状态栏那三格。
      model: options.model,
      project: options.project,
      permissionMode: options.permissionMode,
      onInput: options.onInput,
      onCancel: options.onCancel,
      onExit: options.onExit,
      ...(options.onResume === undefined ? {} : { onResume: options.onResume }),
      ...(options.onRestart === undefined ? {} : { onRestart: options.onRestart }),
      pasteStore: options.pasteStore,
      history: options.history,
      ...(options.onRewindShortcut === undefined
        ? {}
        : { onRewindShortcut: options.onRewindShortcut }),
      // 第 83 项：粘贴图片的两个入口，装配点给什么就传什么。
      ...(options.onPasteClipboard === undefined
        ? {}
        : { onPasteClipboard: options.onPasteClipboard }),
      ...(options.onPasteImagePath === undefined
        ? {}
        : { onPasteImagePath: options.onPasteImagePath }),
      registerHandle: (h) => {
        handle = h;
        for (const event of pending.splice(0)) h.pushEvent(event);
      },
    }),
    INK_RENDER_OPTIONS,
  );

  const ui: UiPort = {
    emit(event: CoreEvent): void {
      // 第 1.2 项：节流归界面管，核心吐出来就不管——
      // React 的批量更新已经把这件事做了，这里不再加一层。
      if (handle) handle.pushEvent(event);
      else pending.push(event);
    },

    async requestPermission(request: PermissionRequest): Promise<PermissionDecision> {
      if (!handle) {
        // 界面还没起来就要问权限：只可能是启动期的内部调用。
        // 保守起见按拒绝处理，绝不默认放行。
        return "deny";
      }
      // 🔴 第 188 项：串行化。见下面 `askQueue` 的注释——这不是优化，是修一个挂死。
      return askQueue(() => handle!.askPermission(request));
    },

    /*
     * ⚠️ 这里原来有个 `requestPlanApproval`，硬返回 `{ decision: "reject" }`，
     * 注释写着「在阶段 10 接上」——**而阶段 10 早就过了，接的是另一条路**
     *（`commands/plan-approval.ts` 的选择器 + `start.ts` 的 `openApprovalPanel`）。
     * 2026-08-02 拍板连同 port 上那个方法一起清掉：
     * 一个「看起来能用、实际永远拒绝」的实现，会把下一个人引到一条不存在的路上。
     */
  };

  return {
    ui,
    waitUntilExit: async () => {
      await instance.waitUntilExit();
    },
    notice: (text: string) => handle?.pushHistory("notice", text),
    setPermissionMode: (label: string) => handle?.setPermissionMode(label),
    setModel: (name: string) => handle?.setModel(name),
    setContextWindow: (tokens: number) => handle?.setContextWindow(tokens),
    pushBanner: (text: string) => handle?.pushHistory("banner", text),
    openPicker: (picker) => handle?.openPicker(picker),
  };
}

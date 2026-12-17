// Tide web console. No framework — the server owns the real AgentLoop; this file only reads
// its JSON events and paints a calm, keyboard-friendly conversation surface.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const el = {
  app: $("#app-shell"),
  mainColumn: $(".main-column"),
  sidebar: $("#sidebar"),
  sidebarScrim: $("#sidebar-scrim"),
  sidebarClose: $("#sidebar-close"),
  openSidebar: $("#open-sidebar"),
  newChat: $("#new-chat"),
  sessionSearch: $("#session-search"),
  sessionGroups: $("#session-groups"),
  workspaceName: $("#workspace-name"),
  workspacePill: $("#workspace-pill"),
  projectName: $("#project-name"),
  modelChip: $("#model-chip"),
  modelName: $("#model-name"),
  permissionChip: $("#permission-chip"),
  permissionName: $("#permission-name"),
  connectionBanner: $("#connection-banner"),
  connectionText: $("#connection-text"),
  threadScroller: $("#thread-scroller"),
  thread: $("#thread"),
  emptyState: $("#empty-state"),
  emptyTitle: $("#empty-title"),
  emptyLead: $(".empty-state__lead"),
  suggestions: $("#suggestions"),
  messages: $("#messages"),
  liveTurn: $("#live-turn"),
  turnStatus: $("#turn-status"),
  turnStatusText: $("#turn-status-text"),
  jumpDown: $("#jump-down"),
  toastRegion: $("#toast-region"),
  composerForm: $("#composer-form"),
  composerInput: $("#composer-input"),
  composerHint: $("#composer-hint"),
  sendButton: $("#send-button"),
  stopButton: $("#stop-button"),
  setupPanel: $("#setup-panel"),
  setupTitle: $("#setup-title"),
  setupMessage: $("#setup-message"),
  setupCommand: $("#setup-command"),
  retrySetup: $("#retry-setup"),
  permissionDialog: $("#permission-dialog"),
  permissionTitle: $("#permission-title"),
  permissionSummary: $("#permission-summary"),
  permissionReason: $("#permission-reason"),
  permissionDetail: $("#permission-detail"),
  permissionScope: $("#permission-scope"),
  permissionDeny: $("#permission-deny"),
  permissionOnce: $("#permission-once"),
  permissionAlways: $("#permission-always"),
  pickerDialog: $("#picker-dialog"),
  pickerTitle: $("#picker-title"),
  pickerSubtitle: $("#picker-subtitle"),
  pickerOptions: $("#picker-options"),
  pickerCancel: $("#picker-cancel"),
  pickerConfirm: $("#picker-confirm"),
  inputDialog: $("#input-dialog"),
  inputForm: $("#input-form"),
  inputLabel: $("#input-label"),
  inputValue: $("#input-value"),
  inputCancel: $("#input-cancel"),
  inputSubmit: $("#input-submit"),
};

const scrollEl = el.threadScroller;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const ACTIVE_STATES = new Set(["thinking", "streaming", "running_tools", "compacting", "verifying", "retrying"]);

const state = {
  token: "",
  snapshot: null,
  messages: [],
  sessions: [],
  activeSessionId: null,
  busy: false,
  turnState: "idle",
  turnDetail: "",
  liveAssistant: "",
  liveThinking: "",
  toolRuntime: new Map(),
  pendingPermission: null,
  pendingPicker: null,
  pendingInput: null,
  pickerSelection: new Set(),
  inputLastId: null,
  permissionLastId: null,
  pickerLastId: null,
  connected: false,
  loading: true,
  search: "",
  openDetails: new Set(),
  optimisticUser: null,
  submitting: false,
  switching: false,
  usage: null,
  todos: [],
};

let eventSource = null;
let stickToBottom = true;
let searchTimer = 0;

// ─────────────────────────────────────────────────────────────────────
// Small utilities
// ─────────────────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function truncateText(value, max) {
  const chars = Array.from(String(value ?? "").replace(/\s+/g, " ").trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…`;
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function errorText(err) {
  const base = err instanceof Error ? err.message : String(err);
  return err && typeof err === "object" && "guidance" in err && err.guidance
    ? `${base}\n${err.guidance}`
    : base;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const scratch = document.createElement("textarea");
    scratch.value = text;
    scratch.setAttribute("readonly", "");
    scratch.style.position = "fixed";
    scratch.style.opacity = "0";
    document.body.appendChild(scratch);
    scratch.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    scratch.remove();
    return ok;
  }
}

function isActiveTurn(value) {
  return ACTIVE_STATES.has(value);
}

function currentBusy() {
  return state.busy || state.submitting;
}

// ─────────────────────────────────────────────────────────────────────
// Markdown (safe: every source character is escaped before formatting)
// ─────────────────────────────────────────────────────────────────────

function inlineMarkdown(raw) {
  return String(raw ?? "")
    .split(/(`[^`\n]+`)/g)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      let text = escapeHtml(part);
      text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
      text = text.replace(
        /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>',
      );
      return text;
    })
    .join("");
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let paragraph = [];
  let i = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${paragraph.map((line) => inlineMarkdown(line)).join("<br>")}</p>`);
    paragraph = [];
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";

    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      flushParagraph();
      const language = (fence[1] ?? "").trim();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(
        `<div class="code-block"><div class="code-block__bar"><span>${escapeHtml(language || "code")}</span>` +
          `<button class="code-copy" type="button" aria-label="复制代码">复制</button></div>` +
          `<pre><code>${escapeHtml(code.join("\n"))}</code></pre></div>`,
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = Math.min(4, Math.max(2, heading[1].length));
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM table: header row + |---| separator row.
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "") &&
      (lines[i + 1] ?? "").includes("-")
    ) {
      flushParagraph();
      const head = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitTableRow(lines[i] ?? ""));
        i += 1;
      }
      out.push(
        `<div class="table-scroll"><table><thead><tr>${head
          .map((cell) => `<th>${inlineMarkdown(cell)}</th>`)
          .join("")}</tr></thead><tbody>${rows
          .map(
            (row) =>
              `<tr>${head
                .map((_, index) => `<td>${inlineMarkdown(row[index] ?? "")}</td>`)
                .join("")}</tr>`,
          )
          .join("")}</tbody></table></div>`,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      out.push(`<ul>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+[.)]\s+/, ""));
        i += 1;
      }
      out.push(`<ol>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ol>`);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quote.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${quote.map((item) => inlineMarkdown(item)).join("<br>")}</blockquote>`);
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      i += 1;
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph();
  return out.join("");
}

// ─────────────────────────────────────────────────────────────────────
// Messages
// ─────────────────────────────────────────────────────────────────────

const TOOL_LABELS = new Map([
  ["read_file", "读取文件"],
  ["edit_file", "修改文件"],
  ["write_file", "写入文件"],
  ["run_command", "运行命令"],
  ["powershell", "PowerShell"],
  ["glob_files", "按名找文件"],
  ["search_code", "搜索代码"],
  ["todo_write", "更新待办"],
  ["enter_plan_mode", "进入计划模式"],
  ["exit_plan_mode", "退出计划模式"],
  ["web_fetch", "抓取网页"],
  ["ask_user", "询问你"],
  ["spawn_subagent", "派子助手"],
  ["skill", "加载技能"],
  ["monitor", "查看输出"],
  ["schedule_task", "定时任务"],
  ["wait_any", "等待任务"],
  ["wait_all", "等待任务"],
]);

function parseArguments(text) {
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function toolSummary(toolName, args, fallback = "") {
  if (fallback) return truncateText(fallback, 92);
  const candidate =
    args.command ??
    args.path ??
    args.file_path ??
    args.url ??
    args.pattern ??
    args.description ??
    args.question ??
    args.name ??
    "";
  if (typeof candidate === "string" && candidate.trim() !== "") return truncateText(candidate, 92);
  return truncateText(toolName, 92);
}

function toolIcon(toolName) {
  if (["read_file", "search_code", "glob_files"].includes(toolName)) return "i-search";
  if (["edit_file", "write_file"].includes(toolName)) return "i-pencil";
  return "i-terminal";
}

function thinkingDetails(text, key, extraClass = "") {
  const open = state.openDetails.has(key);
  return (
    `<details class="thinking ${extraClass}" data-detail-id="${escapeHtml(key)}"${open ? " open" : ""}>` +
    `<summary><svg class="icon thinking__chevron" aria-hidden="true"><use href="#i-chevron"></use></svg>` +
    `<span>思考过程</span></summary>` +
    `<div class="thinking__body">${escapeHtml(text)}</div></details>`
  );
}

function renderToolCard(tool) {
  const callId = tool.callId ?? "";
  const detailKey = `tool:${callId}`;
  const open = state.openDetails.has(detailKey);
  const status = tool.status ?? (tool.isError ? "error" : tool.resultText !== undefined ? "done" : "running");
  const statusText = status === "running" ? "运行中" : status === "error" ? "失败" : status === "idle" ? "无结果" : "";
  const hasResult = tool.resultText !== undefined && tool.resultText !== null;
  return (
    `<details class="tool-card" data-call-id="${escapeHtml(callId)}" data-detail-id="${escapeHtml(detailKey)}" data-status="${status}"${open ? " open" : ""}>` +
    `<summary>` +
    `<span class="tool-card__icon" aria-hidden="true"><svg class="icon"><use href="#${toolIcon(tool.toolName ?? "")}"></use></svg></span>` +
    `<span class="tool-card__label">${escapeHtml(TOOL_LABELS.get(tool.toolName ?? "") ?? tool.toolName ?? "工具")}</span>` +
    `<span class="tool-card__detail">${escapeHtml(tool.summary ?? "")}</span>` +
    (statusText ? `<span class="tool-card__status">${statusText}</span>` : "") +
    `<svg class="icon tool-card__chevron" aria-hidden="true"><use href="#i-chevron"></use></svg>` +
    `</summary>` +
    `<div class="tool-card__body">` +
    (hasResult
      ? `<pre class="tool-card__result" data-error="${tool.isError ? "true" : "false"}">${escapeHtml(tool.resultText)}</pre>`
      : `<p>${status === "running" ? "工具还在执行…" : "这次没有记录到工具输出。"}</p>`) +
    `</div></details>`
  );
}

function toolFromMessage(message) {
  const runtime = state.toolRuntime.get(message.callId ?? "");
  const args = parseArguments(message.argumentsJson);
  const base = {
    callId: message.callId ?? "",
    toolName: runtime?.toolName ?? message.toolName ?? "工具",
    summary: runtime?.summary ?? toolSummary(message.toolName ?? "", args),
    resultText: runtime?.resultText ?? message.resultText,
    isError: runtime?.isError ?? message.isError ?? false,
    status:
      runtime?.status ??
      (message.resultText !== undefined
        ? message.isError
          ? "error"
          : "done"
        : state.busy
          ? "running"
            : "idle"),
  };
  return base;
}

function renderMessage(message) {
  if (message.role === "user") {
    return (
      `<article class="message message--user">` +
      `<div class="message__user-bubble">${escapeHtml(message.text ?? "").replaceAll("\n", "<br>")}</div>` +
      `</article>`
    );
  }
  if (message.role === "assistant") {
    if ((message.text ?? "").trim() === "") return "";
    return (
      `<article class="message message--assistant" data-message-id="${escapeHtml(message.id ?? "")}">` +
      `<div class="message__avatar" aria-hidden="true"><img src="/jelly.svg" alt="" /></div>` +
      `<div class="message__body">` +
      `<div class="markdown">${renderMarkdown(message.text ?? "")}</div>` +
      `<div class="message__meta"><button class="message-copy" type="button" data-copy-message="${escapeHtml(message.id ?? "")}" aria-label="复制回复">` +
      `<svg class="icon" aria-hidden="true"><use href="#i-copy"></use></svg><span>复制</span></button></div>` +
      `</div></article>`
    );
  }
  if (message.role === "thinking") {
    if ((message.text ?? "").trim() === "") return "";
    return `<article class="message message--thinking">${thinkingDetails(message.text ?? "", `thinking:${message.id ?? ""}`)}</article>`;
  }
  if (message.role === "tool") {
    return `<div class="message message--tool"><div class="message__body">${renderToolCard(toolFromMessage(message))}</div></div>`;
  }
  return "";
}

function hasMessageForTool(callId) {
  return state.messages.some((message) => message.role === "tool" && message.callId === callId);
}

function renderLiveTurn() {
  const runtimeOnly = [...state.toolRuntime.entries()]
    .filter(([callId]) => !hasMessageForTool(callId))
    .map(([, tool]) => tool);
  const parts = [];

  if (state.liveThinking.trim() !== "") {
    parts.push(thinkingDetails(state.liveThinking, "live:thinking"));
  }
  for (const tool of runtimeOnly) {
    parts.push(renderToolCard(tool));
  }
  if (state.liveAssistant.trim() !== "") {
    parts.push(`<div class="markdown">${renderMarkdown(state.liveAssistant)}</div>`);
  }

  if (parts.length === 0) return "";
  return (
    `<article class="message message--assistant" data-live="true">` +
    `<div class="message__avatar" aria-hidden="true"><img src="/jelly.svg" alt="" /></div>` +
    `<div class="message__body">${parts.join("")}</div></article>`
  );
}

function renderMessagesFromState() {
  const all = [...state.messages];
  if (state.optimisticUser) all.push(state.optimisticUser);
  el.messages.innerHTML = all.map(renderMessage).join("");
  el.liveTurn.innerHTML = renderLiveTurn();
  updateEmptyVisibility();
}

function hasLiveContent() {
  if (state.liveAssistant.trim() !== "" || state.liveThinking.trim() !== "") return true;
  for (const callId of state.toolRuntime.keys()) {
    if (!hasMessageForTool(callId)) return true;
  }
  return false;
}

function updateEmptyVisibility() {
  const empty = state.messages.length === 0 && !state.optimisticUser && !hasLiveContent();
  el.emptyState.hidden = !empty;
  el.messages.hidden = empty;
  el.liveTurn.hidden = empty;
  if (empty) updateEmptyCopy();
}

function updateEmptyCopy() {
  if (state.loading) {
    el.emptyTitle.textContent = "正在连接本地的 Tide…";
    el.emptyLead.textContent = "正在读取这台电脑上的对话与会话状态。";
    el.suggestions.hidden = true;
    return;
  }
  el.emptyTitle.textContent = "有什么可以帮你的？";
  el.emptyLead.textContent = "Tide 可以读代码、跑命令、改文件，也能继续你在终端里的会话。";
  el.suggestions.hidden = false;
}

// ─────────────────────────────────────────────────────────────────────
// Header, sidebar, setup panel, composer
// ─────────────────────────────────────────────────────────────────────

function renderHeader() {
  const snap = state.snapshot;
  el.projectName.textContent = snap?.workspaceName || "Tide";
  el.workspaceName.textContent = snap?.workspaceName || "当前工作区";
  el.workspacePill.title = snap?.workspaceRoot || "";
  el.modelName.textContent = snap?.model || (snap ? "未配置模型" : "等待连接");
  el.permissionName.textContent = snap?.permissionMode || "每次确认";
  el.modelChip.title = snap
    ? snap.model
      ? `当前模型：${snap.model}${snap.contextWindow ? ` · 上下文 ${formatTokens(snap.contextWindow)}` : ""}`
      : "还没有可用的模型配置"
    : "当前模型";
  el.permissionChip.title = snap ? `当前权限模式：${snap.permissionMode || "每次确认"}` : "当前权限模式";
  el.permissionChip.setAttribute("aria-label", snap ? `权限模式：${snap.permissionMode || "每次确认"}` : "当前权限模式");
  document.title = snap ? `${snap.workspaceName} · Tide` : "Tide — 本地工作代理";
}

function renderSessions() {
  if (state.snapshot === null) {
    el.sessionGroups.setAttribute("aria-busy", "true");
    el.sessionGroups.innerHTML = `<p class="session-nav__loading">正在读取本地会话…</p>`;
    return;
  }
  el.sessionGroups.setAttribute("aria-busy", "false");
  const needle = state.search.trim().toLowerCase();
  const sessions = [...state.sessions].sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
  const filtered = needle
    ? sessions.filter((session) => (session.title ?? "").toLowerCase().includes(needle))
    : sessions;

  if (filtered.length === 0) {
    el.sessionGroups.innerHTML = needle
      ? `<p class="session-nav__empty">没有找到匹配的对话。</p>`
      : `<p class="session-nav__empty">还没有对话。</p>`;
    return;
  }

  const items = filtered
    .map((session) => {
      const active = session.id === state.activeSessionId;
      return (
        `<li><button class="session-item" type="button" data-session-id="${escapeHtml(session.id)}"` +
        `${active ? ' aria-current="page"' : ""} title="${escapeHtml(session.title ?? "")}">` +
        `<span class="session-item__title">${escapeHtml(session.title ?? "新对话")}</span>` +
        `</button></li>`
      );
    })
    .join("");
  el.sessionGroups.innerHTML = `<section class="session-group"><h2 class="session-group__label">${needle ? "搜索结果" : "最近"}</h2><ul class="session-list">${items}</ul></section>`;
}

function renderSetup() {
  const snap = state.snapshot;
  if (snap === null) {
    el.setupPanel.hidden = true;
    el.app.hidden = false;
    el.app.inert = false;
    return;
  }
  const blocked = !snap.configured || Boolean(snap.startupError);
  if (!blocked) {
    el.setupPanel.hidden = true;
    el.app.hidden = false;
    el.app.inert = false;
    return;
  }
  el.app.hidden = true;
  el.app.inert = true;
  el.setupPanel.hidden = false;

  if (snap.startupError) {
    el.setupTitle.textContent = "Tide 还没准备好";
    el.setupMessage.textContent = [snap.startupError.message, snap.startupError.guidance]
      .filter(Boolean)
      .join("\n");
    el.setupMessage.style.whiteSpace = "pre-line";
    el.setupCommand.hidden = true;
  } else {
    el.setupTitle.textContent = "先让 Tide 认识你的模型";
    el.setupMessage.style.whiteSpace = "";
    el.setupMessage.innerHTML =
      "网页端还没有找到可用的模型配置。请打开终端，运行 <code>tide setup</code>，把服务商和 API key 配好，然后回来点重新检测。";
    el.setupCommand.hidden = false;
  }
}

function renderConnection() {
  const show = !state.loading && !state.connected;
  el.connectionBanner.hidden = !show;
  if (show) {
    el.connectionText.textContent =
      "与本地 Tide 的连接断开了，正在重连… 如果重启过 tide web，请用终端里新打印的地址打开。";
  }
  el.modelChip.classList.toggle("is-offline", show);
}

function updateComposer() {
  const canChat = Boolean(state.snapshot?.configured) && !state.loading;
  const running = state.busy;
  const hasText = el.composerInput.value.trim() !== "";
  el.sendButton.hidden = running;
  el.stopButton.hidden = !running;
  el.sendButton.disabled = !canChat || !hasText || state.submitting;
  el.composerInput.disabled = !canChat || state.submitting;
  el.composerInput.placeholder = running
    ? "Tide 正在工作… 可以先输入下一句，等它完成再发"
    : canChat
      ? "询问 Tide"
      : "连接 Tide 后就可以开始…";
  el.composerHint.textContent = isMac
    ? "↵ 发送 · ⇧↵ 换行 · ⌘K 搜索"
    : "Enter 发送 · Shift + Enter 换行 · Ctrl+K 搜索";
  if (el.composerInput.value.trim() !== "") autosizeComposer();
}

function autosizeComposer() {
  const input = el.composerInput;
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

function renderTurnStatus() {
  const active = state.busy;
  const labels = {
    thinking: "Tide 正在理解…",
    streaming: "Tide 正在回复…",
    running_tools: "Tide 正在使用工具…",
    compacting: "Tide 正在整理上下文…",
    verifying: "Tide 正在核验结果…",
    retrying: "Tide 正在重试…",
  };
  const visible = active || (["failed", "cancelled", "hit_turn_limit"].includes(state.turnState) && state.turnDetail);
  el.turnStatus.hidden = !visible;
  if (!visible) return;
  let text;
  if (active) {
    text = labels[state.turnState] ?? "Tide 正在工作…";
    if (state.turnDetail) text = `${text}（${truncateText(state.turnDetail, 90)}）`;
  } else {
    text = state.turnDetail || "";
  }
  el.turnStatusText.textContent = text;
  el.turnStatus.querySelector("img")?.toggleAttribute("hidden", !active);
}

function updateScrollButtons() {
  const remaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  stickToBottom = remaining < 120;
  el.jumpDown.hidden = stickToBottom || state.messages.length === 0;
}

function scrollToBottom(smooth = false) {
  if (smooth) scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
  else scrollEl.scrollTop = scrollEl.scrollHeight;
  stickToBottom = true;
  el.jumpDown.hidden = true;
}

function afterContentUpdate(options = {}) {
  if (options.forceBottom) {
    stickToBottom = true;
    requestAnimationFrame(() => scrollToBottom(false));
  } else if (stickToBottom) {
    requestAnimationFrame(() => {
      if (stickToBottom) scrollEl.scrollTop = scrollEl.scrollHeight;
    });
  }
  const remaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  el.jumpDown.hidden = remaining < 120 || state.messages.length === 0;
}

function renderAll(options = {}) {
  renderSetup();
  renderHeader();
  renderSessions();
  renderMessagesFromState();
  renderTurnStatus();
  renderConnection();
  updateComposer();
  if (options.forceBottom === true) afterContentUpdate({ forceBottom: true });
  else afterContentUpdate();
}

// ─────────────────────────────────────────────────────────────────────
// Toasts
// ─────────────────────────────────────────────────────────────────────

function showToast(text, kind = "notice", timeout = 6000) {
  if (!text) return;
  const toast = document.createElement("div");
  toast.className = `toast toast--${kind}`;
  toast.textContent = text;
  toast.title = "点击关闭";
  toast.addEventListener("click", () => toast.remove());
  el.toastRegion.appendChild(toast);
  while (el.toastRegion.children.length > 4) el.toastRegion.firstElementChild?.remove();
  window.setTimeout(() => toast.remove(), timeout);
}

// ─────────────────────────────────────────────────────────────────────
// Snapshot + live events
// ─────────────────────────────────────────────────────────────────────

function applySnapshot(snapshot) {
  const previousSession = state.activeSessionId;
  const previousPickerId = state.pendingPicker?.id ?? null;

  state.snapshot = snapshot;
  state.loading = false;
  state.connected = true;
  state.messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  state.sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  state.activeSessionId = snapshot.activeSessionId ?? null;
  state.busy = Boolean(snapshot.busy);
  state.turnState = snapshot.turnState ?? "idle";
  if (state.turnState === "idle" || state.turnState === "done") state.turnDetail = "";
  state.pendingPermission = snapshot.pendingPermission ?? null;
  state.pendingPicker = snapshot.pendingPicker ?? null;
  state.pendingInput = snapshot.pendingInput ?? null;
  state.optimisticUser = null;
  state.liveAssistant = "";
  state.liveThinking = "";
  state.toolRuntime.clear();
  state.usage = null;
  if ((snapshot.pendingPicker?.id ?? null) !== previousPickerId) state.pickerSelection = new Set();

  if (previousSession !== state.activeSessionId) state.openDetails.clear();

  renderAll({ forceBottom: previousSession !== state.activeSessionId });
  syncAllDialogs();

  if (!snapshot.configured) {
    // The setup panel is a better place than a disabled composer for this state.
    state.search = el.sessionSearch.value;
    renderSessions();
  }
}

function handleEvent(event) {
  switch (event.type) {
    case "snapshot":
      applySnapshot(event.snapshot);
      break;
    case "assistant_delta":
      state.liveAssistant += event.text ?? "";
      el.liveTurn.innerHTML = renderLiveTurn();
      renderMessagesFromState();
      afterContentUpdate();
      break;
    case "thinking_delta":
      state.liveThinking += event.text ?? "";
      el.liveTurn.innerHTML = renderLiveTurn();
      renderMessagesFromState();
      afterContentUpdate();
      break;
    case "tool_started": {
      const previous = state.toolRuntime.get(event.callId) ?? {};
      state.toolRuntime.set(event.callId, {
        ...previous,
        callId: event.callId,
        toolName: event.toolName,
        summary: event.summary,
        status: "running",
      });
      renderMessagesFromState();
      afterContentUpdate();
      break;
    }
    case "tool_finished": {
      const result = event.result ?? {};
      const previous = state.toolRuntime.get(event.callId) ?? {
        callId: event.callId,
        toolName: result.toolName,
        summary: "",
      };
      state.toolRuntime.set(event.callId, {
        ...previous,
        toolName: result.toolName ?? previous.toolName,
        resultText: result.text,
        isError: Boolean(result.isError),
        status: result.isError ? "error" : "done",
      });
      renderMessagesFromState();
      afterContentUpdate();
      break;
    }
    case "turn_state": {
      state.turnState = event.state ?? "idle";
      state.turnDetail = event.detail ?? "";
      state.busy = isActiveTurn(state.turnState);
      if (state.turnState === "done") state.busy = false;
      if (state.turnState === "failed") {
        showToast(event.detail ? `这一回合失败：${event.detail}` : "这一回合失败。", "error", 9000);
      } else if (state.turnState === "cancelled") {
        showToast("已停止当前回合。", "notice");
      } else if (state.turnState === "hit_turn_limit") {
        showToast(event.detail || "已达到回合上限。", "notice", 9000);
      } else if (state.turnState === "rolled_back") {
        state.liveAssistant = "";
        state.liveThinking = "";
        state.toolRuntime.clear();
      }
      renderLiveTurnOnly();
      updateComposer();
      el.sendButton.hidden = state.busy;
      el.stopButton.hidden = !state.busy;
      renderTurnStatus();
      updateEmptyVisibility();
      break;
    }
    case "usage":
      state.usage = event.usage ?? null;
      break;
    case "todos_changed":
      state.todos = Array.isArray(event.todos) ? event.todos : [];
      break;
    case "meta":
      if (state.snapshot) {
        state.snapshot.model = event.model;
        state.snapshot.contextWindow = event.contextWindow;
        state.snapshot.permissionMode = event.permissionMode;
      }
      renderHeader();
      break;
    case "notice":
      showToast(event.text ?? "", "notice", 7000);
      break;
    case "error":
      showToast([event.message, event.guidance].filter(Boolean).join("\n"), "error", 9000);
      break;
    case "permission_request":
      state.pendingPermission = event.request;
      syncPermissionDialog();
      break;
    case "permission_resolved":
      if (state.pendingPermission?.id === event.id) state.pendingPermission = null;
      syncPermissionDialog();
      break;
    case "picker_request":
      state.pendingPicker = event.request;
      state.pickerSelection = new Set(
        event.request.multiSelect ? [] : event.request.options[0] ? [event.request.options[0].value] : [],
      );
      syncPickerDialog();
      break;
    case "picker_resolved":
      if (state.pendingPicker?.id === event.id) state.pendingPicker = null;
      syncPickerDialog();
      break;
    case "input_request":
      state.pendingInput = event.request;
      syncInputDialog();
      break;
    case "input_resolved":
      if (state.pendingInput?.id === event.id) state.pendingInput = null;
      syncInputDialog();
      break;
    case "insert": {
      const start = el.composerInput.selectionStart ?? el.composerInput.value.length;
      const end = el.composerInput.selectionEnd ?? start;
      el.composerInput.value =
        el.composerInput.value.slice(0, start) + (event.text ?? "") + el.composerInput.value.slice(end);
      el.composerInput.focus();
      autosizeComposer();
      updateComposer();
      break;
    }
    default:
      break;
  }
}

function renderLiveTurnOnly() {
  el.liveTurn.innerHTML = renderLiveTurn();
  renderMessagesFromState();
  afterContentUpdate();
}

// ─────────────────────────────────────────────────────────────────────
// Permissions, pickers, input (all native <dialog>)
// ─────────────────────────────────────────────────────────────────────

function setDialogButtons(disabled) {
  for (const button of [
    el.permissionDeny,
    el.permissionOnce,
    el.permissionAlways,
    el.pickerCancel,
    el.pickerConfirm,
    el.inputCancel,
    el.inputSubmit,
  ]) {
    if (button) button.disabled = disabled;
  }
}

function permissionPreviewBlock(label, value, truncated = false, totalLength = 0) {
  const text = typeof value === "string" ? value : "";
  const shown = text === "" ? "（空内容）" : text;
  const clipped = truncated
    ? `<span class="permission-preview__clip">已截断 · 共 ${Number(totalLength).toLocaleString("zh-CN")} 字符</span>`
    : "";
  return (
    `<section class="permission-preview"><div class="permission-preview__head">` +
    `<span class="permission-preview__label">${escapeHtml(label)}</span>${clipped}</div>` +
    `<pre class="permission-preview__code">${escapeHtml(shown)}</pre></section>`
  );
}

function permissionDetailHtml(detail) {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return "";
  if (detail.kind === "write_file") {
    return (
      `<p class="permission-detail__intro">允许后，Tide 会把下面的内容写入 <code>${escapeHtml(detail.path ?? "")}</code>。</p>` +
      permissionPreviewBlock("写入内容", detail.content, Boolean(detail.contentTruncated), detail.contentLength ?? 0)
    );
  }
  if (detail.kind === "edit_file") {
    return (
      `<p class="permission-detail__intro">允许后，Tide 会修改 <code>${escapeHtml(detail.path ?? "")}</code>` +
      `${detail.replaceAll ? "（替换所有匹配处）" : ""}。</p>` +
      permissionPreviewBlock("替换原文", detail.oldText, Boolean(detail.oldTextTruncated), detail.oldTextLength ?? 0) +
      permissionPreviewBlock("替换为", detail.newText, Boolean(detail.newTextTruncated), detail.newTextLength ?? 0)
    );
  }
  if (detail.kind === "command") {
    return (
      permissionPreviewBlock("命令", detail.command, Boolean(detail.commandTruncated), detail.commandLength ?? 0) +
      (detail.cwd
        ? `<p class="permission-detail__line"><span class="permission-detail__label">工作目录</span><code>${escapeHtml(detail.cwd)}</code></p>`
        : "")
    );
  }
  if (detail.kind === "web_fetch") {
    return `<p class="permission-detail__line"><span class="permission-detail__label">访问地址</span><code>${escapeHtml(detail.url ?? "")}</code></p>`;
  }
  return `<pre class="permission-detail__raw">${escapeHtml(JSON.stringify(detail, null, 2))}</pre>`;
}

function syncPermissionDialog() {
  const request = state.pendingPermission;
  if (!request) {
    if (el.permissionDialog.open) el.permissionDialog.close();
    state.permissionLastId = null;
    return;
  }
  if (state.permissionLastId !== request.id) {
    state.permissionLastId = request.id;
    el.permissionTitle.textContent = request.immune ? "关键路径 · 请确认" : "请确认这项操作";
    el.permissionTitle.classList.toggle("is-immune", Boolean(request.immune));
    el.permissionSummary.textContent = request.summary ?? "Tide 想调用一个工具。";
    el.permissionReason.textContent = request.reason ?? "";
    const detailKeys = request.detail && typeof request.detail === "object" ? Object.keys(request.detail) : [];
    const detailHtml = detailKeys.length === 0 ? "" : permissionDetailHtml(request.detail);
    el.permissionDetail.hidden = detailHtml === "";
    el.permissionDetail.innerHTML = detailHtml;
    if (request.forbidAlways) {
      el.permissionScope.textContent = request.immune
        ? "关键路径：每次都必须由你确认，不提供「一直允许」。"
        : "这类操作不提供「一直允许」，每次都会重新询问。";
      el.permissionScope.hidden = false;
    } else if (typeof request.rulePattern === "string" && request.rulePattern !== "") {
      el.permissionScope.innerHTML =
        `<span class="permission-scope__label">选择「一直允许」会记住</span> <code>${escapeHtml(request.rulePattern)}</code>`;
      el.permissionScope.hidden = false;
    } else {
      el.permissionScope.hidden = true;
      el.permissionScope.textContent = "";
    }
    el.permissionAlways.hidden = Boolean(request.forbidAlways);
    el.permissionAlways.disabled = Boolean(request.forbidAlways);
    el.permissionDeny.disabled = false;
    el.permissionOnce.disabled = false;
    el.permissionAlways.disabled = Boolean(request.forbidAlways);
    if (!el.permissionDialog.open) el.permissionDialog.showModal();
    el.permissionDeny.focus({ preventScroll: true });
  } else if (!el.permissionDialog.open) {
    el.permissionDialog.showModal();
  }
}

async function answerPermission(decision) {
  const request = state.pendingPermission;
  if (!request) return;
  el.permissionDeny.disabled = true;
  el.permissionOnce.disabled = true;
  el.permissionAlways.disabled = true;
  try {
    await api("/api/permission", { method: "POST", body: { id: request.id, decision } });
  } catch (err) {
    showToast(errorText(err), "error");
    el.permissionDeny.disabled = false;
    el.permissionOnce.disabled = false;
    el.permissionAlways.disabled = Boolean(request.forbidAlways);
    if (state.pendingPermission?.id === request.id) state.pendingPermission = null;
    syncPermissionDialog();
  }
}

function renderPickerOptions() {
  const request = state.pendingPicker;
  if (!request) return;
  $$(".picker-option", el.pickerOptions).forEach((button) => {
    const value = button.dataset.value ?? "";
    button.setAttribute("aria-pressed", state.pickerSelection.has(value) ? "true" : "false");
  });
}

function syncPickerDialog() {
  const request = state.pendingPicker;
  if (!request) {
    if (el.pickerDialog.open) el.pickerDialog.close();
    state.pickerLastId = null;
    return;
  }
  if (state.pickerLastId !== request.id) {
    state.pickerLastId = request.id;
    el.pickerTitle.textContent = request.title ?? "选择一个选项";
    el.pickerSubtitle.textContent = request.subtitle ?? "";
    el.pickerSubtitle.hidden = !request.subtitle;
    el.pickerOptions.innerHTML = (request.options ?? [])
      .map(
        (option) =>
          `<button class="picker-option" type="button" data-value="${escapeHtml(option.value)}" data-multi="${request.multiSelect ? "true" : "false"}" aria-pressed="false">` +
          `<span class="picker-option__mark" aria-hidden="true"><svg class="icon"><use href="#i-check"></use></svg></span>` +
          `<span class="picker-option__text"><strong>${escapeHtml(option.label)}</strong>` +
          (option.hint ? `<small>${escapeHtml(option.hint)}</small>` : "") +
          `</span></button>`,
      )
      .join("");
    el.pickerConfirm.hidden = false;
    el.pickerConfirm.disabled = false;
    el.pickerCancel.disabled = false;
    renderPickerOptions();
    if (!el.pickerDialog.open) el.pickerDialog.showModal();
    el.pickerOptions.querySelector(".picker-option")?.focus({ preventScroll: true });
  } else if (!el.pickerDialog.open) {
    el.pickerDialog.showModal();
  }
}

async function submitPicker() {
  const request = state.pendingPicker;
  if (!request) return;
  const values = [...state.pickerSelection];
  if (request.multiSelect === true && values.length === 0) {
    showToast("请先选择至少一项。", "notice");
    return;
  }
  if (request.multiSelect !== true && values.length === 0) return;
  el.pickerCancel.disabled = true;
  el.pickerConfirm.disabled = true;
  try {
    await api("/api/picker", { method: "POST", body: { id: request.id, values } });
  } catch (err) {
    showToast(errorText(err), "error");
    el.pickerCancel.disabled = false;
    el.pickerConfirm.disabled = false;
  }
}

async function cancelPicker() {
  const request = state.pendingPicker;
  if (!request) return;
  el.pickerCancel.disabled = true;
  try {
    await api("/api/picker", { method: "POST", body: { id: request.id, cancelled: true } });
  } catch (err) {
    showToast(errorText(err), "error");
    el.pickerCancel.disabled = false;
  }
}

function syncInputDialog() {
  const request = state.pendingInput;
  if (!request) {
    if (el.inputDialog.open) el.inputDialog.close();
    state.inputLastId = null;
    return;
  }
  if (state.inputLastId !== request.id) {
    state.inputLastId = request.id;
    el.inputLabel.textContent = request.label ?? "";
    el.inputLabel.hidden = !request.label;
    el.inputValue.type = request.mask ? "password" : "text";
    el.inputValue.value = "";
    el.inputValue.placeholder = request.placeholder ?? "";
    el.inputValue.autocomplete = request.mask ? "new-password" : "off";
    el.inputCancel.disabled = false;
    el.inputSubmit.disabled = false;
    if (!el.inputDialog.open) el.inputDialog.showModal();
    el.inputValue.focus();
  } else if (!el.inputDialog.open) {
    el.inputDialog.showModal();
  }
}

async function submitInput() {
  const request = state.pendingInput;
  if (!request) return;
  el.inputCancel.disabled = true;
  el.inputSubmit.disabled = true;
  try {
    await api("/api/input", { method: "POST", body: { id: request.id, text: el.inputValue.value } });
  } catch (err) {
    showToast(errorText(err), "error");
    el.inputCancel.disabled = false;
    el.inputSubmit.disabled = false;
  }
}

async function cancelInput() {
  const request = state.pendingInput;
  if (!request) return;
  el.inputCancel.disabled = true;
  try {
    await api("/api/input", { method: "POST", body: { id: request.id, cancelled: true } });
  } catch (err) {
    showToast(errorText(err), "error");
    el.inputCancel.disabled = false;
  }
}

function syncAllDialogs() {
  syncPermissionDialog();
  syncPickerDialog();
  syncInputDialog();
}

// ─────────────────────────────────────────────────────────────────────
// Network
// ─────────────────────────────────────────────────────────────────────

async function api(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (state.token) headers["x-tide-token"] = state.token;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch (err) {
    const error = new Error("连不上本机 Tide 服务。确认终端里的 tide web 还在运行。");
    error.guidance = "";
    error.cause = err;
    throw error;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload?.error ?? `请求失败（HTTP ${response.status}）`;
    const error = new Error(message);
    if (payload?.guidance) error.guidance = payload.guidance;
    error.status = response.status;
    throw error;
  }
  return payload ?? {};
}

function connectEvents() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  eventSource.onopen = () => {
    state.connected = true;
    renderConnection();
  };
  eventSource.onerror = () => {
    state.connected = false;
    renderConnection();
  };
  eventSource.onmessage = (messageEvent) => {
    let event;
    try {
      event = JSON.parse(messageEvent.data);
    } catch {
      return;
    }
    handleEvent(event);
  };
}

// ─────────────────────────────────────────────────────────────────────
// User actions
// ─────────────────────────────────────────────────────────────────────

const sidebarMedia = window.matchMedia("(max-width: 900px)");

function sidebarIsOpen() {
  return sidebarMedia.matches && document.body.classList.contains("sidebar-open");
}

/** The off-canvas sheet is either present (inert=false, aria-hidden=false) or not. */
function syncSidebarState() {
  const mobile = sidebarMedia.matches;
  const open = sidebarIsOpen();
  el.sidebar.inert = mobile && !open;
  if (mobile) el.sidebar.setAttribute("aria-hidden", open ? "false" : "true");
  else el.sidebar.removeAttribute("aria-hidden");
  el.sidebarScrim.hidden = !open;
  el.openSidebar.setAttribute("aria-expanded", String(open));
  el.mainColumn.inert = open;
}

function openSidebar() {
  if (!sidebarMedia.matches) return;
  document.body.classList.add("sidebar-open");
  syncSidebarState();
  // A touch tap must not summon the on-screen keyboard or hide the sheet behind it.
  el.sidebarClose.focus({ preventScroll: true });
}

function closeSidebar(options = {}) {
  const focusInSidebar = el.sidebar.contains(document.activeElement);
  const wasOpen = sidebarIsOpen();
  document.body.classList.remove("sidebar-open");
  syncSidebarState();
  if (wasOpen && sidebarMedia.matches && (options.restoreFocus === true || focusInSidebar)) {
    el.openSidebar.focus({ preventScroll: true });
  }
}

function focusComposer() {
  el.composerInput.focus({ preventScroll: false });
}

async function sendCurrentInput() {
  const text = el.composerInput.value.trim();
  if (text === "") return;
  if (!state.snapshot?.configured) {
    showToast("还没配置模型。先在终端运行 tide setup。", "notice");
    return;
  }
  if (currentBusy()) {
    showToast("Tide 还在处理当前回合。等它结束，或先点停止。", "notice");
    return;
  }

  state.submitting = true;
  state.optimisticUser = { id: `optimistic-${Date.now()}`, role: "user", text };
  state.liveAssistant = "";
  state.liveThinking = "";
  state.toolRuntime.clear();
  stickToBottom = true;
  el.composerInput.value = "";
  autosizeComposer();
  renderMessagesFromState();
  updateComposer();
  afterContentUpdate({ forceBottom: true });

  try {
    await api("/api/chat", { method: "POST", body: { text } });
  } catch (err) {
    state.optimisticUser = null;
    if (el.composerInput.value === "") {
      el.composerInput.value = text;
      autosizeComposer();
    }
    showToast(errorText(err), "error", 9000);
    renderMessagesFromState();
    afterContentUpdate();
  } finally {
    state.submitting = false;
    state.optimisticUser = null;
    updateComposer();
    renderMessagesFromState();
    focusComposer();
  }
}

async function createNewChat() {
  if (currentBusy()) {
    showToast("Tide 还在处理当前回合，先停止再开新对话。", "notice");
    return;
  }
  if (state.switching) return;
  state.switching = true;
  try {
    await api("/api/sessions/new", { method: "POST" });
    closeSidebar();
    focusComposer();
  } catch (err) {
    showToast(errorText(err), "error");
  } finally {
    state.switching = false;
  }
}

async function selectSession(id) {
  if (currentBusy()) {
    showToast("Tide 还在处理当前回合，先停止再切换对话。", "notice");
    return;
  }
  if (state.switching) return;
  if (id === state.activeSessionId) {
    closeSidebar();
    focusComposer();
    return;
  }
  state.switching = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}/select`, { method: "POST" });
    closeSidebar();
    focusComposer();
  } catch (err) {
    showToast(errorText(err), "error");
  } finally {
    state.switching = false;
  }
}

async function stopTurn() {
  if (!state.busy) return;
  try {
    await api("/api/cancel", { method: "POST" });
  } catch (err) {
    showToast(errorText(err), "error");
  }
}

async function reloadSetup() {
  const original = el.retrySetup.innerHTML;
  el.retrySetup.disabled = true;
  el.retrySetup.textContent = "正在检测…";
  try {
    await api("/api/reload-setup", { method: "POST" });
    window.setTimeout(() => {
      if (state.snapshot && !state.snapshot.configured) {
        showToast("还没检测到模型配置。确认终端里的 tide setup 跑完后再试。", "notice");
      }
    }, 250);
  } catch (err) {
    showToast(errorText(err), "error");
  } finally {
    el.retrySetup.disabled = false;
    el.retrySetup.innerHTML = original;
    if (state.snapshot?.configured) focusComposer();
  }
}

// ─────────────────────────────────────────────────────────────────────
// Event wiring
// ─────────────────────────────────────────────────────────────────────

el.openSidebar.addEventListener("click", openSidebar);
el.sidebarClose.addEventListener("click", () => closeSidebar({ restoreFocus: true }));
el.sidebarScrim.addEventListener("click", () => closeSidebar({ restoreFocus: true }));
el.newChat.addEventListener("click", () => void createNewChat());
el.stopButton.addEventListener("click", () => void stopTurn());
el.retrySetup.addEventListener("click", () => void reloadSetup());

el.sessionSearch.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    state.search = el.sessionSearch.value;
    renderSessions();
  }, 80);
});

el.sessionGroups.addEventListener("click", (event) => {
  const button = event.target.closest("[data-session-id]");
  if (button) void selectSession(button.dataset.sessionId ?? "");
});

el.suggestions.addEventListener("click", (event) => {
  const button = event.target.closest(".suggestion");
  if (!button) return;
  el.composerInput.value = button.dataset.prompt ?? "";
  autosizeComposer();
  updateComposer();
  focusComposer();
});

el.composerForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendCurrentInput();
});
el.composerInput.addEventListener("input", () => {
  autosizeComposer();
  updateComposer();
});
el.composerInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (currentBusy()) {
    showToast("Tide 还在处理当前回合。等它结束，或先点停止。", "notice");
    return;
  }
  el.composerForm.requestSubmit();
});

el.threadScroller.addEventListener("scroll", () => {
  const remaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  stickToBottom = remaining < 120;
  el.jumpDown.hidden = stickToBottom || state.messages.length === 0;
});
el.jumpDown.addEventListener("click", () => scrollToBottom(true));

el.thread.addEventListener(
  "toggle",
  (event) => {
    const details = event.target.closest?.("details[data-detail-id]");
    if (!details) return;
    const id = details.dataset.detailId;
    if (!id) return;
    if (details.open) state.openDetails.add(id);
    else state.openDetails.delete(id);
  },
  true,
);

el.thread.addEventListener("click", async (event) => {
  const codeButton = event.target.closest?.(".code-copy");
  if (codeButton) {
    const code = codeButton.closest(".code-block")?.querySelector("code")?.textContent ?? "";
    if (await copyText(code)) {
      codeButton.textContent = "已复制";
      window.setTimeout(() => {
        if (codeButton.isConnected) codeButton.textContent = "复制";
      }, 1200);
    } else {
      showToast("复制失败：浏览器没有给剪贴板权限。", "error");
    }
    return;
  }
  const messageButton = event.target.closest?.("[data-copy-message]");
  if (messageButton) {
    const id = messageButton.dataset.copyMessage;
    const message = state.messages.find((item) => item.id === id);
    if (message && (await copyText(message.text ?? ""))) {
      const label = messageButton.querySelector("span");
      if (label) label.textContent = "已复制";
      window.setTimeout(() => {
        if (messageButton.isConnected && label) label.textContent = "复制";
      }, 1200);
    } else {
      showToast("复制失败：没有找到这条回复。", "error");
    }
  }
});

el.permissionDeny.addEventListener("click", () => void answerPermission("deny"));
el.permissionOnce.addEventListener("click", () => void answerPermission("allow_once"));
el.permissionAlways.addEventListener("click", () => void answerPermission("allow_always"));

el.permissionDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  void answerPermission("deny");
});

el.pickerOptions.addEventListener("click", (event) => {
  const button = event.target.closest(".picker-option");
  if (!button) return;
  const value = button.dataset.value ?? "";
  if (state.pendingPicker?.multiSelect === true) {
    if (state.pickerSelection.has(value)) state.pickerSelection.delete(value);
    else state.pickerSelection.add(value);
  } else {
    state.pickerSelection = new Set([value]);
  }
  renderPickerOptions();
});
el.pickerConfirm.addEventListener("click", () => void submitPicker());
el.pickerCancel.addEventListener("click", () => void cancelPicker());
el.pickerDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  void cancelPicker();
});

el.inputForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitInput();
});
el.inputCancel.addEventListener("click", () => void cancelInput());
el.inputDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  void cancelInput();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Tab" && sidebarIsOpen()) {
    const focusable = [...el.sidebar.querySelectorAll("a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])")].filter(
      (node) => node.getClientRects().length > 0,
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first !== undefined && last !== undefined) {
      if (event.shiftKey && (document.activeElement === first || !el.sidebar.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !el.sidebar.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    if (sidebarMedia.matches) openSidebar();
    el.sessionSearch.focus();
    el.sessionSearch.select();
    return;
  }
  if (event.key === "Escape" && document.body.classList.contains("sidebar-open")) {
    closeSidebar({ restoreFocus: true });
  }
});

sidebarMedia.addEventListener("change", () => {
  if (!sidebarMedia.matches) document.body.classList.remove("sidebar-open");
  syncSidebarState();
});

// ─────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────

async function boot() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("token");
  const fromStorage = window.sessionStorage.getItem("tide-web-token");
  state.token = fromUrl || fromStorage || "";
  if (fromUrl) {
    window.sessionStorage.setItem("tide-web-token", fromUrl);
    window.history.replaceState(null, "", window.location.pathname);
  }

  syncSidebarState();
  updateComposer();
  renderSessions();
  renderHeader();
  renderConnection();
  updateEmptyCopy();

  if (!state.token) {
    el.app.hidden = true;
    el.setupPanel.hidden = false;
    el.setupTitle.textContent = "请用 Tide Web 的本机链接打开";
    el.setupMessage.textContent =
      "在终端运行 `tide web`，打开它打印的完整地址。地址里的访问令牌只属于这一次本地会话。";
    el.setupCommand.hidden = true;
    el.retrySetup.hidden = true;
    return;
  }

  connectEvents();
}

boot();

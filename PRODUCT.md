# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Existing Tide codebase: Node.js + TypeScript core, local HTTP server, plain HTML/CSS/ES modules. No new UI framework or native shell (delegated by the user's choice: "只做本地网页端").

## Users

Tide's owner: a solo builder and AI product engineer working locally on a Mac. They switch between the terminal and a browser while doing coding tasks, reviewing tool work, and continuing earlier conversations. They are not expected to be a systems programmer; the interface should make the state of a local agent legible without reading logs.

## Product Purpose

A local web console for Tide, modelled on the familiar comfort of ChatGPT, that drives the **real** Tide agent: same model configuration, memory, project rules, permissions, tools, and session files as the terminal. Success means a conversation started in one surface can be found, read, and continued in the other — with model/tool work visible and dangerous actions still gated.

## Positioning

Not a cloud chat wrapper and not a static mock: the browser is a second window onto the local Tide runtime. It has no account, no hosted database, and no separate agent loop. Everything is scoped to the project directory where `tide web` is started.

## Operating Context

- Run `tide web` in a project; open the printed `127.0.0.1` URL in the browser.
- The default workspace is the current directory, resolved by Tide's existing `findWorkspaceRoot`.
- Terminal sessions live in Tide's session store under the project slug; browser sessions use the same store.
- The user's model service and API key are configured via Tide's existing settings. Model calls can cost money.
- First visit can happen with no session yet. Empty states must show how to start, not a dead page.
- The browser cannot be assumed to be the only client: terminal sessions and their history must remain visible.

## Capabilities and Constraints

- Chat with streaming assistant text and thinking; visible tool activity with result details.
- Real permission prompts through Tide's `UiPort`: allow once, allow always when permitted, or deny. Do not bypass the immune layer or dangerous-command restrictions.
- Session history list, switching, new chat. Newest first; titles come from the first user message.
- Stop a running turn. Refresh/history must survive page reload.
- Same model, permission mode, workspace, memory, rules, skills, and MCP tools as the terminal (reuse `startInteractive` / `AgentLoop`).
- One active runtime per server; switching sessions ends the old runtime cleanly first.
- Must run behind explicit local-only binding (`127.0.0.1`) with a per-launch access token.
- No fake success or fake data: if no model is configured or a request fails, say so and show the next step.
- Not an Electron/native app. No user accounts, cloud sync, or remote access.
- Linux is not validated for this round.

### Assumptions (not separately confirmed)

- The user wants a single-user local console, not multi-user sharing.
- A ChatGPT-like information architecture is wanted: left conversation sidebar, central thread, bottom composer, restrained settings affordances.
- The user explicitly requested a white ChatGPT-like base with Tide jellyfish elements, then refined it: the jellyfish is pixel art, its Tide blue is kept, and the interface's type scale, palette and page design follow ChatGPT closely.
- The web console should start on the most recent session for the current project when one exists, otherwise a new conversation.

## Brand Commitments

- Name: Tide. Voice: calm, direct, quietly capable; Chinese-first UI, matching the terminal.
- ChatGPT light interface: `#fcfcfc` page, `#0d0d0d` ink, neutral grays, black/white controls, system sans. No violet/lavender theme.
- One pixel-art jellyfish drawn from the existing banner's Tide blues (`#5387BA`, `#8CB8E8`, `#254A6E`, `#3A6490`, plus highlight/skirt tones). The blue belongs to the jellyfish; interface chrome stays neutral.
- Reference pacing: ChatGPT's 240px sidebar, quiet 16px reading column, restrained controls and rounded composer, not a marketing landing page.

## Evidence on Hand

- Existing terminal brand assets: `src/ui/banner.ts` defines the braille jelly and seven blue tones; `src/ui/theme.ts` defines the true-colour accents.
- Existing runtime: `src/app/start.ts` assembles the real agent; `src/core/agent-loop.ts` emits the UI events; `src/core/session-store.ts` stores JSONL sessions.
- Existing UI port: `src/core/port.ts` (`UiPort`, `CoreEventKind`, permission decisions).
- No live model API key is available to this task; offline cassette `src/model/cassettes/read-file-success.json` exists for an end-to-end check.

## Product Principles

1. **The browser is a window, not a fork.** Reuse Tide's agent loop, session store, and policy; never create a parallel assistant.
2. **The conversation is the product.** The composer is always obvious; chrome and decoration stay quiet.
3. **Show real work.** Stream text as it happens and make tool use, errors, and permission consequences inspectable.
4. **Local by construction.** Bind to loopback, make workspace and shared-session facts visible, never pretend cloud sync exists.
5. **Tide with a pulse.** White space, clear type, and a small amount of jellyfish motion carry the brand, not gradient noise.

## Accessibility & Inclusion

- Keyboard-reachable controls with visible focus; semantic buttons, labels, dialogs.
- Respect `prefers-reduced-motion` (no motion-only state; streaming still updates).
- Sufficient text contrast on white and pale blue surfaces; not colour-only status.
- Responsive from a phone-width window through wide desktop. Touch targets at least 44px on touch sizes.

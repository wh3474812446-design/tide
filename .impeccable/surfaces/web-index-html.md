---
version: 1
slug: "web-index-html"
primary_target: "web/index.html"
related_targets: []
---

# Tide web console

Surface: local web app at `tide web` — one conversation thread + session sidebar. Mode: Operate. Primary job: continue the same Tide work that exists in the terminal without re-explaining context. Must preserve Tide's session files, permission gates, tool output, model config, and stop control.

## Direction contract

THESIS: Use ChatGPT's current light interface as the design system — near-white page, black ink, neutral grays, system sans, 240px sidebar, one quiet reading column and a rounded composer — while one Tide-blue pixel jellyfish carries the product's identity. Blue is allowed only inside the pixel illustration; all interactive chrome is black, white and gray.

OWN-WORLD: Page #fcfcfc with no page gradient; neutral surfaces #f7f7f7 / #f4f4f4 / #ececec; hairlines #e5e5e5 / #d9d9d9; ink #0d0d0d, secondary #5d5d5d, muted #6b6b6b, faint #8f8f8f. Black primary action with white text. System UI sans stack matching ChatGPT; 16px reading text; top bar 15px/500; sidebar section label 14px/500 faint; wordmark 20px/600 sans (no serif italic). One 28×36 crisp-edge pixel jelly, flat Tide blues: cap #5387BA, gloss #8CB8E8, highlight #B9DAF3, deep #254A6E, skirt #4A79A8, tentacle #3A6490, glint #EFF9FF. Square pixel bubbles. No smooth jelly gradients, no web fonts, no ChatGPT marks/assets.

STORY: The owner opens the local address, sees terminal sessions already in the sidebar, and continues one. They type, watch text and tool steps arrive, inspect the exact content a permission request will write, approve or deny, stop, switch or start fresh. The page is as quiet and familiar as ChatGPT; the pixel jelly is the only playful signature.

FIRST VIEWPORT: Desktop 1440×900: 240px #fcfcfc sidebar with pixel jelly + sans Tide wordmark, borderless 新对话 row, quiet search, one “最近” list, local-shared footer and borderless workspace label. Main: 52px top bar with workspace title and two low-emphasis status chips (model, permission mode); centered 760px reading column; empty state with 124×160 pixel jelly, headline “有什么可以帮你的？”, one supporting line, three neutral prompt cards; 768px white 28px-radius composer at the bottom with a black circular send button. Mobile 390×844: off-canvas sidebar behind a scrim, hamburger menu, still showing permission mode text; 26px heading, 108×139 pixel jelly, single-column cards, 44px touch targets, composer reachable.

FORM: Established-world extension with a direct user override (2026-12-17): “水母画成像素风，然后前端的自号配色和页面设计都去严格对照gpt” and “水母的蓝色保留”. The earlier blue-tinted Tide interface direction is superseded. FORM remains code-led, no comp. seed: none (pinned) — original pin “仿照chatgpt给tide做个网页端 … 在chatgpt的白色基础上加一些我们tide的水母元素”.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

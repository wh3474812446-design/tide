# Tide Web Console — screenshot provenance

Captured on 2026-12-17 (Asia/Singapore) from the local working tree of `tide`,
using the Chrome DevTools MCP connection and `take_screenshot`, with no scaling
or compositing after capture. These are the final design: ChatGPT's neutral
light palette and type scale, with Tide's original jellyfish blues kept in a
hard-edged pixel illustration.

| File | Viewport | What it is |
| --- | --- | --- |
| `desktop-empty-1440.png` | 1440 × 900 CSS px, DPR 1 | New chat empty state |
| `desktop-conversation-1440.png` | 1440 × 900 CSS px, DPR 1 | A completed local replay conversation |
| `mobile-empty-390.png` | 390 × 844 CSS px, DPR 2 (780 × 1688 image) | New chat empty state at phone width |
| `mobile-sidebar-390.png` | 390 × 844 CSS px, DPR 2 | Off-canvas session sidebar |
| `mobile-conversation-390.png` | 390 × 844 CSS px, DPR 2 | The conversation at phone width |
| `permission-dialog-1440.png` | 1440 × 900 CSS px, DPR 1 | The real `UiPort` write-file permission prompt |
| `setup-1440.png` | 1440 × 900 CSS px, DPR 1 | First-run state before a model is configured |

The page was served by `tide web` on loopback from a temporary fixture
workspace named `ws`, with temporary model settings and a placeholder key
(`setup-1440.png` was captured before those settings were added, to show the
first-run state). A "重新检测" click then moved that page from the setup panel
to the normal empty conversation.
The model side used Tide's built-in test replay cassette
`src/model/cassettes/read-file-success.json`; the tool side (`read_file`) ran
for real. For the permission image, a two-script replay cassette requested
`write_file` for `hello-web.txt`; the dialog is the same permission gate the
terminal uses. No real API call, real API key, or user conversation is shown.

These are documentation captures only. They are not loaded by the web console
and are not a substitute for the live, local runtime.

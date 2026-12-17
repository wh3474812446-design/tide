# Tide · macOS 适配记录

本仓库原先按 Windows 编写。2026-12-17 在这台 Apple Silicon Mac（macOS 27.2、Node 24.22.0）上完成第一轮适配与验证。

## 怎么装

```bash
cd ~/Desktop/tide
bash scripts/install.sh
```

安装器把 `~/.local/bin/tide` 软链到仓库的 `bin/tide.mjs`（不占系统目录、不用 sudo）。
当前这台机器的 `~/.local/bin` 已在 PATH 里，可以直接敲 `tide`。
第一次运行会进配置向导，让你选服务商、填自己的 API key。

## 修了什么

- **依赖装不上**：`@vscode/ripgrep-win32-x64` 曾是强制的 devDependency，macOS 上 `npm install` 直接 `EBADPLATFORM`。
  现在只依赖 `@vscode/ripgrep`，由它的 optionalDependencies 按平台安装，`postinstall` 自动同步
  `vendor/ripgrep/rg`（这台机器上是 Mach-O arm64）。
- **没有 POSIX 命令入口 / 安装器**：新增 `bin/tide.mjs`、`scripts/install.sh`，`package.json` 增加 `bin.tide`。
- **`doctor` 在 macOS 上完全不检查 PATH**：现在按平台使用 `:` / `;` 分隔符，并识别
  `~/.local/bin/tide` 这种指向本仓库的软链；没有入口时仍只给 ⚠，不拖累退出码。
- **macOS 临时目录导致权限误判**：`/var`、`/tmp` 是 `/private/var`、`/private/tmp` 的软链。
  权限引擎此前用字面路径比较，会出现工作区内写也弹窗、计划文件豁免失效、软链拒绝规则不命中。
  现在统一用 `canonicalizePath` 解析真实落点（不剥路径里的引号），覆盖工作区、扩展可写目录和计划文件。
- **信任记录错误地忽略大小写**：只有 Windows 路径大小写不敏感；POSIX 路径保留大小写差异。
- **macOS 上工具清单误报 PowerShell**：非 Windows 不再注册 `powershell` 工具，提示词里的能力判断和实际工具清单一致。
- **多行输入**：接住终端的 Shift+Enter（CSI-u 的 shift+return）与 Option+Enter（ESC+CR 的 meta+return），
  插入换行而不是发送；普通 Enter 仍是发送。macOS 提示也列出 `⌥↵`。
- **向导输入提前关闭**：Ctrl+D / 管道结束时不再挂着并抛 `unsettled top-level await`（退出码 13），
  而是给出「需要交互输入」的明确提示并退出。
- **剪贴板图片**：macOS 的 AppleScript 改为从 `argv` 取目标路径并用单引号转义，路径带空格、引号不再拆坏命令。
- **shell 配置免疫范围**：补上 macOS zsh 的 `.zprofile`、`.zshenv`、`.zlogin`。
- **提示词里的系统名**：`darwin` 显示为 `macOS`。
- README 增加 macOS 安装、密钥位置和 Linux 未验证的边界说明。

Windows 的 `install.cmd` / `install.ps1` / `bin/tide.ps1` / PowerShell 工具继续保留，未改动其行为。

## 本机验证（2026-12-17）

| 验证 | 结果 |
|---|---|
| 删除 `node_modules`、`vendor` 后运行 `bash scripts/install.sh` | 退出 0；安装 140 个包；ripgrep 为 Mach-O 64-bit arm64 |
| `command -v tide` → `~/.local/bin/tide` → `bin/tide.mjs`；`tide --version` | `2.0.0` |
| `npm run typecheck` | 退出 0 |
| `npm test` | 1949 tests / 1941 pass / 0 fail / 8 skipped（全是 Windows 专属：cmd 引号、PowerShell、跨盘等） |
| `node scripts/smoke.mjs` | 8 项通过 |
| 真伪终端（PTY）里跑 `tide setup` | 走完向导、退出 0；`credentials.json` 模式 `0600` |
| 向导完成后 `tide doctor` | 退出 0，入口和 ripgrep 都是 ✓ |
| 交互式界面 + `TIDE_REPLAY` 磁带 | 输入问题 → 真实 `read_file` → 输出 `9.9.9-cassette` → Ctrl+C 退出 0 |
| 交互式界面里 `!uname -s` | 真实走 `/bin/sh`，输出 `Darwin`，退出 0 |

⚠️ 本机没有可用的真实模型 API key，因此**没有做会花钱的线上模型调用**；
用内置回放磁带验证了“输入 → 工具 → 第二轮回答”的完整接线。真实使用时第一次开 `tide`，
在向导里填自己的 API key 即可。

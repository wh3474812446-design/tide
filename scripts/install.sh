#!/bin/bash
# Tide 的 macOS / POSIX 安装器。
#
# 和 scripts/install.ps1 做同一件事：检查环境 → 安装依赖 → 同步当前平台的 ripgrep
# → 放好命令入口 → 自检入口能不能跑。Windows 继续用 install.cmd / install.ps1。
#
# 不改系统目录、不请求 sudo：入口是一个用户目录里的软链 ~/.local/bin/tide。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENTRY="$ROOT/bin/tide.mjs"
LINK_DIR="$HOME/.local/bin"
LINK="$LINK_DIR/tide"
MODE="install"

for arg in "$@"; do
  case "$arg" in
    --uninstall) MODE="uninstall" ;;
    -h|--help)
      echo "用法：bash scripts/install.sh [--uninstall]"
      echo "  --uninstall  只摘掉 ~/.local/bin/tide 软链，不动依赖、配置和会话。"
      exit 0
      ;;
    *)
      echo "✗ 不认识的参数：${arg}（支持 --uninstall / --help）" >&2
      exit 64
      ;;
  esac
done

if [ ! -f "$ENTRY" ]; then
  echo "✗ 找不到入口 ${ENTRY}。请在完整仓库里运行本脚本，别单独拷出来。" >&2
  exit 70
fi

if [ "$MODE" = "uninstall" ]; then
  if [ -L "$LINK" ]; then
    current="$(node -e 'try { console.log(require("node:fs").realpathSync(process.argv[1])); } catch {}' "$LINK")"
    expected="$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]));' "$ENTRY")"
    if [ "$current" = "$expected" ]; then
      rm "$LINK"
      echo "✓ 已移除入口 ${LINK}（依赖、配置、密钥、会话都没动）"
      exit 0
    fi
    echo "! $LINK 指向的不是这个 Tide，没有动它：$current"
    exit 0
  fi
  echo "! 没有找到 ${LINK}，什么都没改。"
  exit 0
fi

echo "Tide 安装器（macOS / POSIX）"
echo "安装目录：$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "✗ 找不到 Node。Tide 需要 Node 22.18 或更新版本：https://nodejs.org/" >&2
  exit 69
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "✗ 找不到 npm（通常随 Node 一起安装）。" >&2
  exit 69
fi

if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1);'; then
  echo "✗ Node 版本太旧：$(node --version)。需要 22.18 以上（原生类型剥离直接跑 .ts）。" >&2
  exit 69
fi

echo "› 安装依赖（按当前平台选择 ripgrep）"
(cd "$ROOT" && npm install --include=dev --no-audit --no-fund)

echo "› 同步随包 ripgrep"
(cd "$ROOT" && node scripts/sync-vendor.mjs)

if [ ! -x "$ROOT/vendor/ripgrep/rg" ]; then
  echo "✗ 没有找到可执行的 vendor/ripgrep/rg，安装未完成。" >&2
  exit 1
fi

echo "› 放好 tide 命令"
mkdir -p "$LINK_DIR"

if [ -e "$LINK" ] || [ -L "$LINK" ]; then
  if [ ! -L "$LINK" ]; then
    echo "✗ $LINK 已存在且不是软链。为了不覆盖你原来的命令，安装停下。" >&2
    echo "  可以手动检查它，或者改用：node \"$ROOT/src/cli.ts\"" >&2
    exit 1
  fi
  existing="$(node -e 'try { console.log(require("node:fs").realpathSync(process.argv[1])); } catch {}' "$LINK")"
  expected="$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]));' "$ENTRY")"
  if [ "$existing" != "$expected" ]; then
    echo "✗ $LINK 已指向别的入口，没有覆盖：${existing:-（目标不存在）}" >&2
    echo "  确认后可以自己删掉这条软链，再重新跑本脚本。" >&2
    exit 1
  fi
fi
ln -sfn "$ENTRY" "$LINK"
chmod +x "$ENTRY"

echo "› 验证入口"
"$LINK" --version

case ":$PATH:" in
  *":$LINK_DIR:"*) echo "✓ $LINK_DIR 已在 PATH 里，现在就可以敲 tide" ;;
  *)
    echo "✓ 入口已建在 ${LINK}，但 $LINK_DIR 还不在当前 PATH 里。"
    echo "  把下面这一行加进 ~/.zshrc，然后新开一个终端："
    echo "    export PATH=\"$LINK_DIR:\$PATH\""
    ;;
esac

DATA_ROOT="${TIDE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/tide}"
if [ ! -f "$DATA_ROOT/settings.json" ]; then
  echo
  echo "下一步：敲 tide。第一次启动会引导你选模型服务商、填自己的 API key。"
fi

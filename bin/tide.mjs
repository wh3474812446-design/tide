#!/usr/bin/env node
// POSIX / macOS 的命令入口。Windows 继续用 bin/tide.ps1。
//
// 不在这里拼参数、不重复实现 CLI：转交给同一个 src/cli.ts。
// Node 会解析符号链接的真实路径，所以从 ~/.local/bin/tide 启动也能找到 ../src/cli.ts。
import "../src/cli.ts";

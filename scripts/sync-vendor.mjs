/**
 * 把随包分发的平台二进制同步进 vendor/ —— 第 122 项
 *
 * 第 122 项定的是「**随包**放在 vendor/ 目录里，启动时确认可执行」，
 * 而不是运行时从 node_modules 里找。理由：node_modules 随时可能被清空重装，
 * 而 vendor/ 是安装目录的一部分；且以后要放多平台二进制时，这里是唯一的地方。
 *
 * 用法：npm run sync-vendor
 * 二进制来源：@vscode/ripgrep-<platform>-<arch>（微软维护，内容是 ripgrep 官方发行版，MIT）
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const installRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
const platformPkg = `@vscode/ripgrep-${process.platform}-${process.arch}`;

// --soft：找不到二进制时只警告、不让整个 npm install 失败。
// 不是静默——`tide doctor` 会把缺失的 ripgrep 报成 ✗，Fail loud 由那一端保证。
const soft = process.argv.includes("--soft");

let source;
try {
  source = require.resolve(`${platformPkg}/bin/${binaryName}`);
} catch {
  console.error(`${soft ? "⚠" : "✗"} 找不到 ${platformPkg}。`);
  console.error(`  装它：npm install --save-dev ${platformPkg}`);
  console.error(`  然后：npm run sync-vendor`);
  process.exit(soft ? 0 : 1);
}

const targetDir = join(installRoot, "vendor", "ripgrep");
const target = join(targetDir, binaryName);

mkdirSync(targetDir, { recursive: true });
copyFileSync(source, target);
if (process.platform !== "win32") chmodSync(target, 0o755);

console.log(`✓ ripgrep → ${target}`);
console.log(`  来源：${source}`);

if (!existsSync(target)) {
  console.error("✗ 拷完之后文件却不在，检查磁盘权限。");
  process.exit(1);
}

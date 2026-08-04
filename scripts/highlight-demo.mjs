/**
 * 高亮配色的人眼验收 —— 第 192 项
 *
 * 🔴 **为什么要有这个脚本**：第 192 项只定了「class→ANSI 的映射自己写」，
 * 那张表是**自主定的**，不是逐条复刻 `cli-highlight` 那套 chalk 配色
 * （那个库卸载之后表就查不到了）。所以「配色好不好看、区分度够不够」
 * **只能人眼看**，测试测不了——测试能锁的只有客观性质：
 * 剥色逐字还原、色号在 16 色安全集内、关键 token 不撞色、NO_COLOR 关得掉。
 * 那几条已经由 `src/ui/highlight.test.ts` 锁着。
 *
 * 用法（**必须在真终端里跑**，管道里会掉进 ColorDepth.None 而不上色）：
 *
 *     node scripts\highlight-demo.mjs
 *
 * 看什么：
 *   · 关键字 / 字符串 / 注释 / 数字 / 函数名 / 类型，六类是不是一眼分得开
 *   · 注释的灰会不会太暗（深色背景下最容易翻车的一档）
 *   · diff 的加/减行是不是绿/红，一眼能认出方向
 *   · 中文正文里夹的高亮有没有串色
 */

import { highlightCode } from "../src/ui/highlight.ts";
import { detectColorDepth, ColorDepth } from "../src/ui/theme.ts";

const SAMPLES = [
  [
    "typescript",
    `// 第 192 项：这张 class→ANSI 的表是自己写的
import { readFile } from "node:fs/promises";

export class Tide {
  private turns = 42;

  async run(arg: string): Promise<void> {
    if (arg === "退出") return;
    const 结果 = await readFile(arg, "utf8");
    console.log(\`读到 \${结果.length} 个字符\`);
  }
}`,
  ],
  [
    "python",
    `# 中文注释也要能看清
import os
from typing import Optional

class Tide:
    def run(self, arg: str) -> Optional[int]:
        if arg == "退出":
            return None
        return len(os.listdir(".")) * 3.14`,
  ],
  [
    "json",
    `{
  "name": "tide",
  "version": "2.0.0",
  "dependencies": ["ink", "react", "unpdf"],
  "私有": true,
  "上游": null
}`,
  ],
  [
    "diff",
    `--- a/src/permission/engine.ts
+++ b/src/permission/engine.ts
@@ -584,7 +584,7 @@
-    const forAllow = stripEnvPrefix(argText, true);
+    const redirect = stripRedirects(argText);
+    const forAllow = stripEnvPrefix(redirect.command, true);
     if (!forAllow.sawHijackVariable) {`,
  ],
  [
    "powershell",
    `# 装全局命令（第 121 项）
$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($RawUserPath -match '%') {
    Write-Bad '你的用户 PATH 里有 %变量% 形式的条目'
    exit 70
}`,
  ],
];

const depth = detectColorDepth();
if (depth === ColorDepth.None) {
  process.stdout.write(
    "⚠️  当前拿到的色深是 None，下面不会有颜色。\n" +
      "    多半是被重定向到管道/文件了，或者设了 NO_COLOR。\n" +
      "    请在真终端里直接跑：node scripts\\highlight-demo.mjs\n\n",
  );
}

for (const [lang, code] of SAMPLES) {
  process.stdout.write(`\n[1m── ${lang} ──[0m\n\n`);
  process.stdout.write(highlightCode(code, lang) + "\n");
}

process.stdout.write(
  `\n[1m── 认不出的语言：原样返回，不瞎猜 ──[0m\n\n` +
    highlightCode("这一段没有语言标记，应该一个颜色都没有。", "") +
    "\n\n色深：" +
    depth +
    "\n",
);

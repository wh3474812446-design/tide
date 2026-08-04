/**
 * 冒烟测试：用临时数据目录和假配置真正启动一次 Tide，确认能进到界面。
 *
 * 不联网、不花钱——密钥是假的，只验证「启动 → 装配各层 → 界面挂载」这条链路通。
 * 真实模型调用要等用户自己填密钥后验收。
 *
 * 用法：node scripts/smoke.mjs
 */

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const installRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const dataRoot = mkdtempSync(join(tmpdir(), "tide-smoke-data-"));
const workRoot = mkdtempSync(join(tmpdir(), "tide-smoke-work-"));

// 假配置：模型名和地址是真的形状，密钥是假的（不会真发请求）。
mkdirSync(dataRoot, { recursive: true });
writeFileSync(
  join(dataRoot, "settings.json"),
  JSON.stringify(
    {
      models: {
        冒烟测试: {
          model: "smoke-model",
          baseUrl: "http://127.0.0.1:9/v1",
          contextWindow: 128000,
        },
      },
      defaultModel: "冒烟测试",
      logLevel: "debug",
    },
    null,
    2,
  ),
  "utf8",
);
writeFileSync(
  join(dataRoot, "credentials.json"),
  JSON.stringify({ apiKeys: { 冒烟测试: "sk-fake-for-smoke-test" } }, null, 2),
  "utf8",
);
mkdirSync(join(workRoot, ".git"), { recursive: true });

const child = spawn(process.execPath, [join(installRoot, "src", "cli.ts"), "--cwd", workRoot], {
  env: { ...process.env, TIDE_DATA_DIR: dataRoot, FORCE_COLOR: "1" },
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

let stdout = "";
let stderr = "";
child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
child.stderr.on("data", (c) => (stderr += c.toString("utf8")));

/**
 * 🔴 时限给得宽，是因为它**不该**在正常路径上响。
 *
 * 非 TTY 下 Tide 会自己退（`app/start.ts:153` 返回 65），所以这个定时器
 * 只在「它挂住了」的时候才会触发。
 *
 * 曾经给的是 **3 秒**，而空载启动实测就要 **1.9–2.1 秒**——只剩 1 秒富余。
 * 机器一忙（并行跑着别的活）就会被误杀，当场报 3 项失败，**而那三项失败是假的**。
 * 一个每次交接都要拿来当证据的工具，不能是掷骰子。
 *
 * 放宽在正常路径上**零成本**（进程早就自己退了，`close` 一到就清掉定时器），
 * 换来的是「报错就是真的错」。
 */
const TIME_LIMIT_MS = 30_000;

const exitInfo = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill();
    resolve({ killedByUs: true });
  }, TIME_LIMIT_MS);
  child.on("close", (code) => {
    clearTimeout(timer);
    resolve({ killedByUs: false, code });
  });
});

const ESC = String.fromCharCode(27);
const strip = (s) =>
  s
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;?]*[a-zA-Z]/, "")))
    .join("");

const visible = strip(stdout);
const checks = [];

// spawn 出来的 stdout 不是 TTY，Ink 本来就不做全屏渲染。
// 界面能不能画由 src/ui/ui.test.ts 用假 TTY 覆盖；
// 这里验的是**非 TTY 下要明确报错而不是静默黑屏**（那是最难受的失败方式）。
checks.push(["非 TTY 下明确报错，没有静默黑屏", /不是交互终端/.test(stderr)]);
checks.push(["报错里指了路（doctor / -p）", /doctor/.test(stderr)]);
checks.push(["没有未捕获异常", !/Error:|throw new|at Object\./.test(stderr)]);

const logFile = join(dataRoot, "logs", "unified.jsonl");
if (existsSync(logFile)) {
  const logText = readFileSync(logFile, "utf8");
  checks.push(["日志落盘了", logText.length > 0]);
  checks.push(["日志里有启动记录", /cli\.start/.test(logText)]);
} else {
  checks.push(["日志落盘了", false]);
}

// 非 TTY 下会在建会话之前就退出——不该为一次注定失败的启动留下垃圾。
checks.push(["没有为失败的启动留下会话垃圾", !existsSync(join(dataRoot, "sessions"))]);

/**
 * 🔴 挂住 = 失败，不许叫「正常」。
 *
 * 这句原来写死的是「被我们按时限杀掉，说明它一直活着——正常」，
 * 那是早期「CLI 会一直跑着等输入」时的预期。现在非 TTY 下它自己退，
 * 所以定时器一响就意味着**启动卡住了**，脚本却报「正常」——
 * 一边报失败一边说正常，正是坑 20 那类「界面主动给假的肯定答复」。
 */
checks.push(["进程自己退出了，没有挂死", !exitInfo.killedByUs]);

/**
 * 退出码要说清是**哪一种**失败。65 = EX_DATAERR，由 `app/start.ts:153`
 * 特意为「不是交互终端」返回。以前这个码只被打印、从没被断言过——
 * 改成任何别的码（比如笼统的 1）都不会有人发现。
 */
checks.push(["退出码是 65（EX_DATAERR：不是交互终端）", exitInfo.code === 65]);

console.log("\n=== Tide 冒烟测试 ===\n");
for (const [label, ok] of checks) {
  console.log(`  ${ok ? "✓" : "✗"} ${label}`);
}
const failed = checks.filter(([, ok]) => !ok);

if (failed.length > 0) {
  console.log("\n--- stdout（已剥 ANSI）---");
  console.log(visible.slice(0, 1500));
  console.log("\n--- stderr ---");
  console.log(stderr.slice(0, 1500));
}

console.log(
  `\n${failed.length === 0 ? "冒烟通过。" : `${failed.length} 项没过。`}` +
    `（${
      exitInfo.killedByUs
        ? `🔴 进程 ${TIME_LIMIT_MS / 1000} 秒都没退出，被我们杀掉了——它挂住了`
        : `进程自己退了，code=${exitInfo.code}`
    }）\n`,
);

for (const dir of [dataRoot, workRoot]) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

process.exit(failed.length === 0 ? 0 : 1);

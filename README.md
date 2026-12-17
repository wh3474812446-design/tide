# Tide

**装在终端里的编程助手。** 你下指令，它自己读代码、改代码、跑命令、汇报结果。

支持 Windows 和 macOS。要 Node 22.18 以上。**不带任何密钥 —— 用你自己的。**

```
Windows：双击 install.cmd  →  检查环境  →  装依赖  →  配模型和 API key  →  能用了
macOS：  bash scripts/install.sh  →  检查环境  →  装依赖  →  放好 tide 命令  →  能用了
```

---

## 它能干什么

- **读写代码**：读文件（支持图片、PDF 按页读）、精确编辑、跨仓库搜索（随包带 ripgrep）
- **跑命令**：前台跑、后台跑、盯着输出、定时任务
- **自己规划**：计划模式下先出方案给你批，批了才动手
- **自己验收**：说「我做完了」的时候，会派几个「怀疑者」子助手各自去读真实改动、独立裁决，多数否决就打回重做
- **记得住事**：跨会话的永久记忆，自动整理、自动召回
- **可扩展**：MCP 外部工具、技能（Skill）、子助手、钩子（27 个事件的可编程中间件）、插件
- **权限可控**：五档权限模式 + 规则语法 + 一层谁都跳不过的「免疫层」（碰 `.git`、密钥文件、shell 配置一律弹窗）

接口走 **OpenAI 兼容协议**，一套接口通吃多家。预置 8 家国内服务商，选一家贴密钥就能用；
不在表里的自己填接口地址也行。

---

## 装

### Windows

**双击 `install.cmd`。** 它会走完八步：

| 步 | 干什么 |
|---|---|
| ① 平台 | Windows 安装器只在 Windows 上继续，第一步就说清楚，不会装到一半才散架 |
| ② Node / npm | 要 Node 22.18+（靠它直接跑 TypeScript，本项目没有编译步骤） |
| ③ 依赖 + 二进制 | 装 node_modules，同步随包的 ripgrep |
| ④ PATH | 把 `bin\` 加进**用户级** PATH，不要管理员权限 |
| ⑤ 执行策略 | 被 PowerShell 的执行策略拦着的话，告诉你怎么放行 |
| ⑥ 密钥体检 | 确认这份安装包里没夹带任何人的密钥 |
| ⑦ 配环境 | 问你一句，愿意就现在选服务商 + 贴你自己的 API key |
| ⑧ 自检 | 真跑一次 `tide doctor`，它说什么就是什么 |

装完**新开一个终端**才生效（当前窗口的 PATH 是启动时读进来的）。

不想双击也行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -SkipSetup   # 不问配置，给脚本用
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall   # 反装
```

**反装只摘 PATH** —— 依赖、配置、密钥、会话存档一样不动。

### macOS

在终端进入这个仓库的目录，运行：

```bash
bash scripts/install.sh
```

它等价于 Windows 的 `install.cmd`：检查 Node / npm，安装依赖，按当前平台同步
`vendor/ripgrep/rg`，在 `~/.local/bin/tide` 建一个指向 `bin/tide.mjs` 的软链，
最后验证 `tide --version`。如果 `~/.local/bin` 不在这个终端的 PATH 里，脚本会打印
要加入 `~/.zshrc` 的那一行；装完新开一个终端，敲 `tide` 就会走首次配置向导。

只摘入口：`bash scripts/install.sh --uninstall`（依赖、配置、密钥、会话都不动）。
也可以不安装，直接 `npm install && npm run tide` 用源码跑。
本轮适配的改动和本机验证见 [`MACOS.md`](MACOS.md)。

### 🔑 密钥是你自己的

**这个仓库不含任何 API 密钥。** Windows 安装器第 ⑥ 步会当场验一遍；
macOS 安装器不询问、也不写入密钥，首次运行 `tide` 时在向导里填。

你的 key 只存在你这台机器的用户数据目录里：Windows 是
`%LOCALAPPDATA%\Tide\credentials.json`，macOS 默认是
`~/.local/share/tide/credentials.json`（都是权限 0600，实际路径以 `tide doctor` 为准），
**不在安装目录里** —— 所以反装、重装、把整个目录发给别人，都不会带上它。

去服务商官网申请一把，第一次启动时贴进去就行。

---

## 用

```bash
tide                 启动，开始干活
tide web             启动本地网页控制台，在浏览器里用同一套 Tide
tide -p "一句话"     跑一次就退，不开界面（给脚本／定时任务用）
tide setup           重配模型和密钥
tide doctor          环境自检
tide --help          全部用法
```

### 网页端

在项目目录里运行：

```bash
tide web
```

终端会打印一个 `http://127.0.0.1:端口/?token=…` 的本机地址，用浏览器打开即可。
网页端只是另一块前端：它复用同一套 AgentLoop、工具、权限弹窗、配置、记忆和会话存档。
界面沿用 ChatGPT 式的白色中性配色、系统字号层级和侧栏/对话栏布局；唯一的品牌装饰是保留 Tide 原蓝色的像素风水母。

- 终端里聊过的会话会出现在左侧栏；网页里发起的对话也可以用 `tide --resume <会话 id>` 接着聊。
- 网页默认只监听 `127.0.0.1`，每次启动有一个随机访问令牌；不要把这个带令牌的地址发给别人。
- 左侧栏可以新建对话、搜索和切换会话；正在跑回合时先点停止再切换。
- 写文件、运行命令等仍然走 Tide 原来的权限闸：需要确认时网页会弹窗，危险命令不给「一直允许」。
- `tide web --port 4317` 可固定端口，`tide web --open` 可顺手打开默认浏览器，`Ctrl+C` 关闭服务。

如果还没配模型，网页会提示先在终端运行 `tide setup`，配好之后回页面点「重新检测」。

会话里的常用命令：

```
/model      换模型（含一档「实时问接口有哪些模型」）
/key        换某个账号的密钥，掩码输入
/addmodel   接一家新服务商，选一个贴密钥就能用
/provider   手动加账号（自建服务、内网、还没进预设的厂商）
/plan       进／出计划模式
/goal       设定本次目标，从此每次收工都要过怀疑者面板
/memory     看和管永久记忆
/compact    手动压缩上下文
/resume     换一个会话接着聊
/rewind     回滚到某个时间点（文件快照一起还原）
/context    看上下文用量分布
```

一个**账号**一把密钥、底下挂多个模型，不用把同一把 key 写两遍：

```jsonc
// settings.json
"providers": { "deepseek": { "baseUrl": "https://api.deepseek.com" } },
"models": {
  "pro":   { "provider": "deepseek", "model": "deepseek-v4-pro",   "contextWindow": 1000000 },
  "flash": { "provider": "deepseek", "model": "deepseek-v4-flash", "contextWindow": 1000000 }
}
// credentials.json → apiKeys: { "deepseek": "sk-..." }   一把，不是两把
```

---

## 这个项目是怎么写的

**决策在前、代码在后。** 每个设计选择先讨论、拍板、记录，然后才写代码。
所以源码注释里到处是「第 N 项」—— 那不是装饰，是让你顺着编号回去查依据。
288 条决策的一句话摘要在 [`DECISIONS.md`](DECISIONS.md)。

注释密度远高于一般项目，而且写的多半不是"这段代码在干什么"，是**"为什么是这个数"**、
**"不这么写会出什么事"**、**"这里踩过什么坑"**。比如：

```ts
// 🔴 只动**用户级** PATH，不碰机器级：
// 改机器级要管理员权限，而且这是单人自用的工具，没有理由影响别的账户。
//
// ⚠️ 用 `[Environment]::SetEnvironmentVariable(..., 'User')` 而不是拼 `$env:Path`：
// 后者只影响当前进程，关掉窗口就没了——那正是"看起来装好了、其实没装"。
```

想改代码的话，先顺着注释里的编号去 `DECISIONS.md` 查一眼当初为什么这么定。

> ℹ️ **注释里偶尔会提到《施工顺序.md》《交接文档.md》，那两份没有随代码发布。**
> 它们是项目内部的施工记录和交接文档（踩过的坑、每一批的完工记录、还欠什么），
> 只对继续开发这个项目的人有用。**注释本身是自洽的**——提到它们的地方，
> 该说的事那句话里已经说完了，那个指针只是「这件事还有更长的记录」。
> 「第 N 项」这种编号则一律能在 `DECISIONS.md` 里查到。

### 自验证

```bash
npm run typecheck
npm test                  # 0 失败；Windows 专属用例在 macOS 上会明确 SKIP
node scripts/smoke.mjs    # 8 项冒烟
```

---

## 边界（说在前面，省得你踩）

- **系统支持**：Windows（`cmd.exe` / PowerShell）和 macOS（`/bin/sh`、`pbpaste` / `osascript`）。
  Linux 没有实机验证。
- **要 Node 22.18 以上**（本项目直接跑 `.ts`，没有编译步骤）。
- **读图要模型自己支持**：主力模型看不了图的话，得换一个有视觉能力的。
- **剪贴板位图**：Windows 走 PowerShell，macOS 走 `osascript` 读 PNG。
  终端自己的粘贴快捷键收不到时，用 `/paste` 直接读位图。
- **服务商预设会过期**：地址变了 → 连不上／404；模型名下线 → 400 `Model Not Exist`；
  窗口写小了 → **不报错，只是压缩来得比该来的早**（最难发现的一种）。
  模型名这一项不用等改表 —— `/model` 里那条是实时从接口拉的。

---

## 许可

MIT，见 [`LICENSE`](LICENSE)。

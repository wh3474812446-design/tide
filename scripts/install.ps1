#Requires -Version 5.1
<#
.SYNOPSIS
    Tide 一键安装器 —— 第 121 项（装依赖 + 入口进 PATH）+ 第 259 项（检查环境 + 配环境）

.DESCRIPTION
    第 121 项原文：「安装动作 = 装依赖 + **把入口脚本所在目录加进 PATH**」。
    第 259 项在它后面接上了「装完要能确认真的能用」和「顺手把环境配好」——
    因为「装好了」和「能用了」之间隔着好几件事，而原来这个脚本只做到前者。

    八步：
      ① 平台          只支持 Windows，别让人在别的平台上跑到一半才发现
      ② Node / npm    版本不够时报得像句人话，不是一堆语法错
      ③ 依赖 + 二进制  node_modules 和 vendor\ripgrep 都要真的在
      ④ PATH          第 121 项那一步
      ⑤ 执行策略       装好了但被策略拦着，表现是"敲 tide 一串红字"
      ⑥ 密钥体检       🔴 确认这份安装包里没有夹带任何人的密钥
      ⑦ 配环境         问一句，愿意就现在走首启向导（模型 + 你自己的密钥）
      ⑧ 自检          跑一次 tide doctor，它说什么就是什么

    🔴 **不用 `npm link`。** v1 那套是尽力而为的旁路（`tools/install.ps1` 第 103 行
    自己都标着"失败不影响"），而且它有个真问题：用便携版 Node 时那个 shim
    根本不在系统 PATH 上——v1 的脚本里也写着这句免责声明。
    第 121 项定的是 PATH，照决策走。

    🔴 第 79 项：一切路径从 `$PSScriptRoot` 往上推，**绝不用 Get-Location**。
    从别的目录跑这个脚本，装出来的也必须指向真正的安装目录。

    🔴 第 100 项／坑 3：本文件必须存成 UTF-8 **带 BOM**，否则 PowerShell 5.1
    读中文会满屏乱码。配套的 `install.cmd` 则相反——**文件名和内容都必须纯 ASCII**，且**不带** BOM，
    理由写在那个文件里。

.PARAMETER Uninstall
    反装：把入口目录从 PATH 里摘掉。**其它什么都不动**（依赖、配置、密钥、会话存档都留着）。

.PARAMETER SkipSetup
    跳过第 ⑦ 步（配模型和密钥）。给脚本化安装和 CI 用——那些场景没有人坐在键盘前。

.EXAMPLE
    双击 install.cmd
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -SkipSetup
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
#>

param(
    [switch]$Uninstall,
    [switch]$SkipSetup
)

$ErrorActionPreference = 'Stop'

# 中文输出的前提（同 bin\tide.ps1）。
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
    # 少数宿主不让改，不致命。
}

function Write-Step { param([string]$Text) Write-Host ''; Write-Host "› $Text" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Text) Write-Host "  ✓ $Text" -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host "  ! $Text" -ForegroundColor Yellow }
function Write-Bad  { param([string]$Text) Write-Host "  ✗ $Text" -ForegroundColor Red }
function Write-Note { param([string]$Text) Write-Host "    $Text" -ForegroundColor DarkGray }

# ── 定位（第 79 项：锚安装目录，不看当前工作目录）─────────────────────
$InstallRoot = Split-Path -Parent $PSScriptRoot
$BinDir      = Join-Path $InstallRoot 'bin'
$Entry       = Join-Path $BinDir 'tide.ps1'

Write-Host ''
Write-Host '  Tide —— 装在终端里的编程助手' -ForegroundColor White
Write-Host '  ============================' -ForegroundColor White
Write-Host ''
Write-Host "  安装目录：$InstallRoot"

if (-not (Test-Path -LiteralPath $Entry)) {
    # Fail loud：入口脚本不在就别往 PATH 里加一个指向空气的目录。
    Write-Bad "找不到入口脚本：$Entry"
    Write-Note '这个脚本必须待在 <安装目录>\scripts\ 下面，别单独拷出来用。'
    exit 70
}

<#
    PATH 判重用的规范化：大小写不敏感 + 去掉结尾的反斜杠。
    不规范化的话，`...\bin` 和 `...\bin\` 会被当成两条，装两次就重两条。
#>
function Get-NormalizedPath {
    param([string]$Value)
    return $Value.Trim().TrimEnd('\').ToLowerInvariant()
}

<#
    🔴 **读回来的用户 PATH 里带 %VAR% 就当场停手**（2026-07-31 全量 review 查出的隐患）。

    病灶：`[Environment]::GetEnvironmentVariable('Path','User')` 读回来的是
    **展开后**的值，而 `SetEnvironmentVariable` 写回去一律是 REG_SZ ——
    于是原本写成 `%JAVA_HOME%\bin` 的条目会被**固化成当时的字面路径**。
    以后那个变量一改，PATH 就指向了旧地方，而且**没有任何报错**。

    查过本机：用户 PATH 是 REG_SZ、没有 % 条目，**这次没造成损失**。
    换台机器就会静默毁掉别人的变量引用。

    为什么不直接修成"读原始值 + 按原类型写回"：那要绕开 .NET 直写注册表，
    还得自己广播 WM_SETTINGCHANGE（`SetEnvironmentVariable` 是自动广播的，
    直写注册表不会）。**而那条路在这台机器上没法验证** —— 验证就得真去改
    用户的 PATH。按项目的规矩，一段没验过的注册表写入比这个潜在 bug 更坏。

    所以这一版**只做检测**：碰到就停手、把该做的事原样打出来让他手动做。
    什么都不改，也绝不假装装好了。

    🔴 **2026-08-01 全量 review 修了两处**：
      ① 这段原来是**直落的脚本**，排在 `if ($Uninstall)` 和 `npm install` **之前**。
         于是反装时它也拦下来，还叫用户"把这个目录**加进** Path"——
         而他正要摘掉它。**照着做就是反效果。**
      ② 装的时候它说「依赖照样是装好的（上一步已经跑完）」，
         可 `npm install` 排在它**后面**，那句话是假的（坑 20：
         界面主动给假的肯定答复，比静默忽略更坏）。
    现在收成一个只管检测的函数，由两条路各自在**真要写 PATH 之前**调用、各说各的话。
#>
function Test-PathHasExpandableVars {
    $raw = (Get-Item 'HKCU:\Environment').GetValue(
        'Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    return [bool]($raw -match '%')
}

function Write-ExpandableVarWarning {
    param([string]$WhatToDoManually)
    Write-Bad '你的用户 PATH 里有 %变量% 形式的条目，这个脚本不敢动它。'
    Write-Note '原因：脚本写回 PATH 时会把 %VAR% 固化成当时的字面路径，'
    Write-Note '      以后那个变量一改，PATH 就悄悄指错地方，还不会报任何错。'
    Write-Host ''
    Write-Note '请手动操作「用户环境变量 → Path」：'
    Write-Note "    $WhatToDoManually"
}

$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($null -eq $UserPath) { $UserPath = '' }
$Entries  = @($UserPath -split ';' | Where-Object { $_.Trim() -ne '' })
$Target   = Get-NormalizedPath $BinDir

# ── 反装 ──────────────────────────────────────────────────────────────
if ($Uninstall) {
    Write-Step '从 PATH 里摘掉入口目录'
    $Kept = @($Entries | Where-Object { (Get-NormalizedPath $_) -ne $Target })
    if ($Kept.Count -eq $Entries.Count) {
        Write-Warn "PATH 里本来就没有 $BinDir，什么都没改。"
        exit 0
    }
    # 🔴 反装同样是**整份写回** PATH，%VAR% 会被一样固化掉。
    #    但要说的话和装的时候相反：他要**删掉**那一条，不是加。
    if (Test-PathHasExpandableVars) {
        Write-ExpandableVarWarning "把这一条从 Path 里删掉：$BinDir"
        Write-Host ''
        Write-Note '依赖、配置、会话存档都没动——反装本来就不碰它们。'
        exit 70
    }
    [Environment]::SetEnvironmentVariable('Path', ($Kept -join ';'), 'User')
    Write-Ok "已摘掉（去掉了 $($Entries.Count - $Kept.Count) 条）"
    Write-Host ''
    Write-Note '依赖、配置、会话存档都没动。新开一个终端才会生效。'
    Write-Note '🔑 你的密钥也没动，还在 %LOCALAPPDATA%\Tide\credentials.json 里。'
    exit 0
}

# ── ① 平台 ────────────────────────────────────────────────────────────
<#
    🔴 **只支持 Windows，而且要在第一步就说。**

    这不是保守：`tools/shell.ts` 的 `shellSpawnPlan` 在非 win32 上走 `/bin/sh`，
    随包的 ripgrep 只同步了当前平台那一个，`install.cmd` 本身也是 cmd 脚本。
    真跑起来会在半路上散架，而那时候用户已经改过 PATH 了。
    `tide本体 mac\` 是个空目录——它一直是空的，别当成"有 mac 版"。
#>
Write-Step '检查平台'
if ($env:OS -ne 'Windows_NT') {
    Write-Bad "Tide 目前只支持 Windows（当前：$($env:OS)）。"
    Write-Note '不是没做完，是从来没在别的平台上验过：随包的 ripgrep 只有 Windows 那一份，'
    Write-Note '起 shell 的装配也是照 cmd.exe 写的。装上去也跑不通。'
    exit 69
}
$OsCaption = try { (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).Caption } catch { 'Windows' }
Write-Ok "$OsCaption · PowerShell $($PSVersionTable.PSVersion)"

# ── ② Node / npm ──────────────────────────────────────────────────────
<#
    Node 22.18 起才默认支持类型剥离（直接跑 .ts）。低于这个版本会报一堆语法错，
    那种错完全看不出真正的原因，所以在这里说清楚。

    🔴 npm 单独查一次：只查 node 的话，缺 npm 的表现是下一步
    `npm install` 抛一个 CommandNotFoundException，堆栈里根本没有"npm 没装"这句话。
#>
Write-Step '检查 Node 和 npm'
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $NodeCmd) {
    Write-Bad '找不到 Node。'
    Write-Note 'Tide 需要 Node 22.18 或更新（要靠它原生跑 TypeScript，省掉编译步骤）。'
    Write-Note '装一个：https://nodejs.org/  （选 LTS 就行）'
    Write-Note '装完把这个窗口关掉、重新双击一次 install.cmd。'
    exit 69
}
$RawVersion = (& node --version) 2>$null
if ($RawVersion -match '^v(\d+)\.(\d+)\.') {
    $Major = [int]$Matches[1]
    $Minor = [int]$Matches[2]
    if ($Major -lt 22 -or ($Major -eq 22 -and $Minor -lt 18)) {
        Write-Bad "Node 版本太旧：$RawVersion（需要 22.18 以上）"
        Write-Note '22.18 是能直接跑 .ts 的第一个版本。低于它 Tide 起不来。'
        Write-Note '去 https://nodejs.org/ 换一个新的，然后重新跑一次安装。'
        exit 69
    }
}
Write-Ok "Node $RawVersion"

$NpmCmd = Get-Command npm -ErrorAction SilentlyContinue
if ($null -eq $NpmCmd) {
    Write-Bad '找到了 Node，却找不到 npm。'
    Write-Note '一般是装 Node 时没勾上 npm，或者 PATH 只加了 node 那一条。'
    Write-Note '重装一次 Node（官方安装包默认带 npm）最省事。'
    exit 69
}
Write-Ok "npm $((& npm --version) 2>$null)"

# ── ③ 依赖 + 随包二进制 ───────────────────────────────────────────────
<#
    🔴 **`node_modules` 在 ≠ 依赖齐了**（第 259 项补的一条）。

    原来这里是「目录在就跳过」。但装到一半断网、或者手动删过某个包时，
    目录**照样在**——于是安装器说"已在"，而真跑起来是一个找不到模块的错。
    现在拿运行时真正要 import 的那几个包当探针：缺一个就重装。

    🔴 **`vendor\ripgrep` 要单独确认**：它是 `postinstall` 同步进去的，
    而 `postinstall` 只在**真跑了 `npm install`** 时才触发。
    所以"依赖已在 → 跳过 npm install"这条路会把它整个漏掉，
    表现是搜索工具在真用起来的时候才报错（第 122 项要求随包分发）。
#>
Write-Step '检查依赖和随包二进制'
$NodeModules = Join-Path $InstallRoot 'node_modules'
$Probes = @('ink', 'react', 'highlight.js', 'unpdf', '@modelcontextprotocol/sdk')
$Missing = @($Probes | Where-Object { -not (Test-Path -LiteralPath (Join-Path $NodeModules $_)) })

if ($Missing.Count -eq 0) {
    Write-Ok "依赖齐了（抽查 $($Probes.Count) 个运行时依赖都在）"
} else {
    if (Test-Path -LiteralPath $NodeModules) {
        Write-Warn "node_modules 在，但缺 $($Missing.Count) 个：$($Missing -join '、')"
        Write-Note '（装到一半断过、或者手动删过。重装一次。）'
    } else {
        Write-Host '  node_modules 不在，装依赖中……（第一次会慢一点）'
    }
    Push-Location $InstallRoot
    try {
        & npm install
        if ($LASTEXITCODE -ne 0) {
            # Fail loud：装依赖失败就别继续往 PATH 里加——加了也跑不起来。
            Write-Bad "npm install 失败（退出码 $LASTEXITCODE）。PATH 没有改。"
            Write-Note '常见原因：没网、公司代理、npm 源不通。'
            Write-Note '换个源试试：npm config set registry https://registry.npmmirror.com'
            exit 70
        }
    } finally {
        Pop-Location
    }
    Write-Ok '依赖装好了'
}

$RgPath = Join-Path $InstallRoot 'vendor\ripgrep\rg.exe'
if (Test-Path -LiteralPath $RgPath) {
    Write-Ok 'ripgrep 已随包就位（搜索工具靠它）'
} else {
    Write-Host '  vendor\ripgrep 不在，同步中……'
    Push-Location $InstallRoot
    try {
        & npm run sync-vendor
    } finally {
        Pop-Location
    }
    if (Test-Path -LiteralPath $RgPath) {
        Write-Ok 'ripgrep 同步好了'
    } else {
        # 不致命：只有搜索类工具用它，别的都能跑。但必须说，别让人以为一切正常。
        Write-Warn 'ripgrep 还是不在——搜索类工具会用不了，别的功能不受影响。'
        Write-Note '装完跑 tide doctor 会把它报成 ✗。想补：npm run sync-vendor'
    }
}

# ── ④ 加进 PATH（第 121 项那两步之二）─────────────────────────────────
Write-Step '把入口目录加进用户 PATH'
if ($Entries | Where-Object { (Get-NormalizedPath $_) -eq $Target }) {
    Write-Ok "已经在了：$BinDir"
} else {
    <#
        🔴 只动**用户级** PATH，不碰机器级：
        改机器级要管理员权限，而且这是单人自用的工具，没有理由影响别的账户。

        ⚠️ 用 `[Environment]::SetEnvironmentVariable(..., 'User')` 而不是拼 `$env:Path`：
        后者只影响当前进程，关掉窗口就没了——那正是"看起来装好了、其实没装"。
    #>
    # 🔴 排在 `npm install` **之后**，所以下面那句「依赖已经装好了」是真的。
    #    （它原来排在最前面，那句话当时还是假的——见文件上方那段注释。）
    if (Test-PathHasExpandableVars) {
        Write-ExpandableVarWarning "把这个目录加进 Path：$BinDir"
        Write-Host ''
        Write-Note '依赖已经装好了（上一步刚跑完），只差 PATH 这一条。'
        exit 70
    }
    $NewPath = (@($Entries) + $BinDir) -join ';'
    if ($NewPath.Length -ge 2047) {
        # 用户 PATH 超长会被截断，截断的后果是**别的命令也跟着消失**，比装不上严重得多。
        Write-Bad "加完之后用户 PATH 会有 $($NewPath.Length) 字符，超过 2047 的安全线，没有改。"
        Write-Note '先清理一下 PATH 里失效的条目再跑一次。'
        exit 70
    }
    [Environment]::SetEnvironmentVariable('Path', $NewPath, 'User')
    Write-Ok "已加入：$BinDir"
}
<#
    🔴 **当前这个进程的 PATH 不会自动跟着变**。

    改的是注册表里的用户 PATH，而本进程的 `$env:Path` 是启动时读进来的快照。
    下面第 ⑦⑧ 步要真去跑 Tide——不在这儿补一下，那两步会"找不到 tide"，
    而用户刚刚才看到一句"已加入"。又是坑 20 那个形状。

    ⚠️ 这里补的是**本进程**，不写回注册表：注册表那一份上面已经写好了。
#>
if (-not ($env:Path -split ';' | Where-Object { (Get-NormalizedPath $_) -eq $Target })) {
    $env:Path = "$env:Path;$BinDir"
}

# ── ⑤ 执行策略（PATH 加好了但策略拦着，表现是"敲 tide 报一串红字"）──
Write-Step '检查执行策略'
$Policy = Get-ExecutionPolicy -Scope CurrentUser
if ($Policy -eq 'Restricted' -or $Policy -eq 'AllSigned') {
    # 不替用户改策略——那是系统级安全设置，得他自己决定。但必须说清楚。
    # 🔴 **别在双引号串里用反引号当"代码引号"**（2026-08-04 第三轮审出来的）。
    #    PowerShell 的反引号是**转义符**：`` `t `` 是制表符，于是原来那句
    #    "`tide` 这个 .ps1 入口" 印出来是 "<TAB>ide 这个 .ps1 入口"——
    #    真跑 PS 5.1 复现过。要显示反引号得写 ``，这里干脆改成中文引号。
    Write-Warn "当前用户的执行策略是 $Policy，「tide」这个 .ps1 入口会被拦下来。"
    Write-Note '要放行（只影响你自己这个账户）：'
    Write-Note '    Set-ExecutionPolicy -Scope CurrentUser RemoteSigned'
} else {
    Write-Ok "$Policy（能跑本地脚本）"
}

# ── ⑥ 密钥体检 ────────────────────────────────────────────────────────
<#
    🔴 **这一步是给"把安装包发给别人"这件事准备的**（第 259 项）。

    Tide 的密钥**从来不在安装目录里**：它住在
    `%LOCALAPPDATA%\Tide\credentials.json`（权限 0600），由首启向导或 `/key` 写。
    所以正常情况下，把整个安装目录拷给别人**不会带上任何密钥**。

    但有一种情况会：有人把自己**用户数据目录**里的文件拷进了安装目录，
    或者在安装目录里放了 `.env`。那时候密钥就跟着安装包走了，而且**没有任何提示**。
    这一步就是把它照出来——**不删**（那可能是他自己的东西），只警告。
#>
Write-Step '密钥体检'
$DataRoot = Join-Path $env:LOCALAPPDATA 'Tide'
$CredFile = Join-Path $DataRoot 'credentials.json'
$Strays = @(
    (Join-Path $InstallRoot 'credentials.json'),
    (Join-Path $InstallRoot '.env'),
    (Join-Path $InstallRoot 'src\credentials.json')
) | Where-Object { Test-Path -LiteralPath $_ }

if ($Strays.Count -gt 0) {
    Write-Bad '安装目录里发现了可能装着密钥的文件：'
    foreach ($f in $Strays) { Write-Note "  $f" }
    Write-Note '🔴 Tide 不从这些位置读密钥，但你要是把这个目录发给别人，'
    Write-Note '   这些文件会跟着一起走。发之前先确认／删掉。'
    Write-Note '   （没有替你删——那可能是你自己放的东西。）'
} else {
    Write-Ok '安装目录里没有任何密钥文件（这份安装包不含任何人的密钥）'
}
Write-Note "你自己的密钥会存到：$CredFile"
Write-Note '它不在安装目录里，反装、重装、把目录发给别人都不会带上它。'

# ── ⑦ 配环境：模型 + 你自己的密钥 ─────────────────────────────────────
<#
    🔴 **只问一句、答什么算什么，绝不替他跑。**

    向导本身是 `tide setup`（`app/onboarding.ts`，第 97 项）：选一家服务商、
    贴一把**你自己的** API key。这里不重复实现它——重复实现的下场是两套问法
    慢慢说不一样的话，而用户看的是同一件事。
#>
Write-Step '配模型和密钥'
$NeedSetup = -not (Test-Path -LiteralPath (Join-Path $DataRoot 'settings.json'))
if ($SkipSetup) {
    Write-Warn '按 -SkipSetup 跳过了。'
    Write-Note '想配的时候跑：tide setup'
} elseif (-not $NeedSetup) {
    Write-Ok '你已经配过了（找到了 settings.json），这一步跳过。'
    Write-Note '想换模型或换密钥：tide setup ／ 会话里用 /model、/key、/addmodel'
} else {
    Write-Host '  还没配过模型。首启向导会问你两件事：选哪家服务商、贴一把 API key。'
    Write-Host ''
    Write-Note '🔑 密钥是你自己的，去服务商官网申请。'
    Write-Note '   Tide 不带、也不会替你填任何密钥。'
    Write-Note "   贴进去之后只存在你这台机器的 $CredFile"
    Write-Host ''
    $answer = Read-Host '  现在就配吗？[Y/n]'
    if ($answer -match '^(n|no|N|否)$') {
        Write-Warn '跳过了。想配的时候跑：tide setup'
    } else {
        Write-Host ''
        & $Entry setup
        if ($LASTEXITCODE -ne 0) {
            # 不当成安装失败：装是装好了，只是这一步没走完。说清楚就行。
            Write-Warn "向导没正常结束（退出码 $LASTEXITCODE）。Tide 本身已经装好了。"
            Write-Note '想重来一次：tide setup'
        }
    }
}

# ── ⑧ 自检：把真实状态摆出来，不许只说"装好了" ───────────────────────
<#
    🔴 **这一步是这一版和上一版最大的区别。**

    上一版最后一句是「装好了。」——而它其实只知道"PATH 写进去了"。
    依赖对不对、二进制在不在、模型配没配，它一个都没验过。
    「界面主动给假的肯定答复，比静默忽略更坏」（坑 20）——所以这里真去跑一次
    `tide doctor`，它说什么就是什么。
#>
Write-Step '自检（tide doctor）'
Write-Host ''
& $Entry doctor
$DoctorCode = $LASTEXITCODE

Write-Host ''
Write-Host '  --------------------------------------------' -ForegroundColor DarkGray
if ($DoctorCode -eq 0) {
    Write-Host '  ✓ 装好了，自检也过了。' -ForegroundColor Green
} else {
    Write-Host '  ! 装好了，但自检有条目没过（上面 ✗ 的那几行）。' -ForegroundColor Yellow
    Write-Note '刚才要是跳过了配模型那一步，"一个模型都没配"是正常的——跑 tide setup 就好。'
}
Write-Host ''
Write-Host '  🔴 新开一个终端才生效（当前窗口的 PATH 是启动时读进来的）。'
Write-Host ''
Write-Host '  然后：'
Write-Host '     tide           启动，开始干活'
Write-Host '     tide setup     重配模型和密钥'
Write-Host '     tide doctor    再自检一次'
Write-Host '     tide --help    全部用法'
Write-Host ''
Write-Host '  不想要了（只摘 PATH，依赖、配置、密钥、会话存档都留着）：'
Write-Host '     powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall'
Write-Host ''

<#
    🔴 **安装本身成功就返回 0。**

    doctor 有条目没过（比如还没配模型）不是安装失败。把两件事压成一个退出码，
    脚本化调用方就分不清"装挂了"和"装好了但还没配"——而这两件事的处置完全不同。
#>
exit 0

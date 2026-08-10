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
      ④ PATH          第 121 项那一步（顺带清掉以前改名／挪窝留下的死条目）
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
    反装：把入口目录从 PATH 里摘掉，连同以前改名／挪窝留下的死条目一起清。
    **其它什么都不动**（依赖、配置、密钥、会话存档都留着）。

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
    ── 用户 PATH 的读和写 ────────────────────────────────────────────────

    🔴 **两个 .NET API 都不能用**，它们各有一处会**静默毁掉别人的 PATH**：

      读：`[Environment]::GetEnvironmentVariable('Path','User')` 返回的是
          **展开后**的值。原本写成 `%JAVA_HOME%\bin` 的条目读回来变成当时的
          字面路径，整份写回去就把它**固化**了——以后那个变量一改，PATH 就
          指向旧地方，而且**没有任何报错**（2026-07-31 全量 review 查出的）。

      写：`SetEnvironmentVariable` 写回去**一律是 REG_SZ**。而本机用户 PATH
          实测是 **REG_EXPAND_SZ**，用它写一次类型就被降级，从此这个 PATH 里
          的 `%VAR%` 再也不会展开——同样没有任何报错。

    🔴 **上一版的注释在这里错了两处**（2026-08-10 实机推翻）：
      ① 「查过本机：用户 PATH 是 REG_SZ、没有 % 条目，这次没造成损失」——
         `GetValueKind('Path')` 现查是 **ExpandString**。那句"没造成损失"不成立：
         降级每次装、每次反装都在发生。
      ② 「直写注册表那条路在这台机器上没法验证」——已经在本机验证过了：
         按 `GetValueKind` 读出的原类型写回 + 手动广播 WM_SETTINGCHANGE，
         写完读回确认类型没变、条目数没变、新终端能解析到 tide。

    所以这一版不再「碰到 %VAR% 就停手不装」——那让一个装了 JAVA_HOME 的
    普通用户根本装不上 Tide，而他的 PATH 其实一点问题都没有。
    改成**原样读、原类型写**：`%VAR%` 从头到尾没被碰过，也就不用拦他。
#>
function Get-RawUserPath {
    # DoNotExpandEnvironmentNames：要的就是没展开的原文，`%VAR%` 得原样留着。
    $value = (Get-Item 'HKCU:\Environment').GetValue(
        'Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $value) { return '' }
    return [string]$value
}

<#
    广播「环境变量变了」。

    `SetEnvironmentVariable` 是自动广播的，直写注册表不会——不补这一下，
    已经在跑的 Explorer 不会重读注册表，**从它启动的新终端拿到的还是旧 PATH**，
    要等重新登录才好。那正是"看起来装好了、其实没装"。

    广播失败不致命：PATH 已经在注册表里了，重登录照样生效。所以只警告、不退出。
#>
function Send-EnvironmentChange {
    try {
        if (-not ('Tide.NativeMethods' -as [type])) {
            # 写成单行普通字符串而不是 here-string：here-string 的结束符 '@ 必须顶格，
            # 在缩进的函数体里极容易被后人改坏，而改坏的表现是整个脚本解析失败。
            $Signature = '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
            Add-Type -Namespace 'Tide' -Name 'NativeMethods' -MemberDefinition $Signature
        }
        $Unused = [UIntPtr]::Zero
        # HWND_BROADCAST=0xffff  WM_SETTINGCHANGE=0x1A  SMTO_ABORTIFHUNG=0x2  超时 5 秒
        $null = [Tide.NativeMethods]::SendMessageTimeout(
            [IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 0x2, 5000, [ref]$Unused)
    } catch {
        Write-Warn '环境变更广播没发出去（PATH 本身已经写进注册表了）。'
        Write-Note '表现：新开的终端可能要等你重新登录一次才看得到新 PATH。'
    }
}

<#
    整份写回用户 PATH，**保留注册表里原来的值类型**。

    键不存在时（PATH 从没设过）默认 ExpandString——那是 Windows 自己
    建这个值时用的类型，跟着它走比跟着 REG_SZ 走安全。
#>
function Set-RawUserPath {
    param([Parameter(Mandatory = $true)][string]$Value)

    $Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    try { $Kind = (Get-Item 'HKCU:\Environment').GetValueKind('Path') } catch { }

    Set-ItemProperty -LiteralPath 'HKCU:\Environment' -Name 'Path' -Value $Value -Type $Kind
    Send-EnvironmentChange
}

<#
    一条 PATH 条目是不是指向目标目录。

    比两次：先比原文，再比**展开后**的。
    因为原始值里可能写成 `%USERPROFILE%\Tide\bin`——只比原文的话认不出来，
    结果就是重装时又加一条重复的。
#>
function Test-SamePath {
    param([string]$Entry, [string]$TargetNormalized)
    if ((Get-NormalizedPath $Entry) -eq $TargetNormalized) { return $true }
    $Expanded = [Environment]::ExpandEnvironmentVariables($Entry)
    return ((Get-NormalizedPath $Expanded) -eq $TargetNormalized)
}

<#
    找出 PATH 里「以前装过 Tide、现在指向空气」的条目。

    🔴 **为什么需要它**（2026-08-10 实机踩到的）：
    把安装目录改个名（那次是半角括号被改成全角），PATH 里那条就指向一个不存在
    的目录，`tide` 命令**静默消失**——PATH 里 23 条只有它是坏的，所以别的命令
    都好好的，看起来完全不像 PATH 的问题。
    而**重装救不回来**：判重是精确匹配，旧条目匹配不上，于是又加一条新的，
    死条目一直躺着，还离 2047 那条上限更近一点。

    🔴 判据四条**同时**成立才算，宁可漏也绝不误删别人的东西：
       ① 不是当前这次要装的那条
       ② 不含 `%`——`%TIDE_HOME%\bin` 这种没展开的条目 `Test-Path` 一定是 false，
          不排掉就会被当成死条目删掉，而它其实好好的
       ③ 规范化后以 `\bin` 结尾（Tide 加进 PATH 的只可能是入口目录）
       ④ 路径里出现过 tide 这个词，且这个目录现在真的不存在

    漏网的情况：有人把整个安装目录改名成不含 tide 的名字（比如 `我的助手\bin`），
    那条识别不出来，会留在 PATH 里。**这是故意的**——
    误删别人的 PATH 条目，比留一条死条目坏得多。
#>
function Get-StaleTideEntries {
    param([string[]]$Candidates, [string]$TargetNormalized)
    return @($Candidates | Where-Object {
        $n = Get-NormalizedPath $_
        (-not (Test-SamePath -Entry $_ -TargetNormalized $TargetNormalized)) -and
        ($n -notlike '*%*') -and
        ($n.EndsWith('\bin')) -and
        ($n -like '*tide*') -and
        (-not (Test-Path -LiteralPath $_))
    })
}

$UserPath = Get-RawUserPath
$Entries  = @($UserPath -split ';' | Where-Object { $_.Trim() -ne '' })
$Target   = Get-NormalizedPath $BinDir

# ── 反装 ──────────────────────────────────────────────────────────────
if ($Uninstall) {
    Write-Step '从 PATH 里摘掉入口目录'

    # 要走的人这里一起送走：当前这条，加上以前改名/挪窝留下的死条目。
    # 只摘当前这条的话，改过目录名的机器反装完 PATH 里还躺着 Tide 的垃圾。
    $Stale = Get-StaleTideEntries -Candidates $Entries -TargetNormalized $Target
    $Kept  = @($Entries | Where-Object {
        (-not (Test-SamePath -Entry $_ -TargetNormalized $Target)) -and ($Stale -notcontains $_)
    })
    $Removed = $Entries.Count - $Kept.Count

    if ($Removed -eq 0) {
        Write-Warn "PATH 里本来就没有 $BinDir，什么都没改。"
        exit 0
    }

    Set-RawUserPath -Value ($Kept -join ';')
    if ($Stale.Count -gt 0) {
        Write-Ok "已摘掉（$Removed 条：入口目录 1 条，指向空气的旧条目 $($Stale.Count) 条）"
        foreach ($s in $Stale) { Write-Note "  顺手清掉：$s" }
    } else {
        Write-Ok "已摘掉（去掉了 $Removed 条）"
    }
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
<#
    🔴 只动**用户级** PATH，不碰机器级：
    改机器级要管理员权限，而且这是单人自用的工具，没有理由影响别的账户。

    ⚠️ 写注册表而不是拼 `$env:Path`：后者只影响当前进程，关掉窗口就没了——
    那正是"看起来装好了、其实没装"。

    🔴 排在 `npm install` **之后**，所以出错时那句「依赖已经装好了」是真的。
#>
$Stale     = Get-StaleTideEntries -Candidates $Entries -TargetNormalized $Target
$AlreadyIn = [bool]($Entries | Where-Object { Test-SamePath -Entry $_ -TargetNormalized $Target })

if ($AlreadyIn -and $Stale.Count -eq 0) {
    Write-Ok "已经在了：$BinDir"
} else {
    # 先摘掉指向空气的旧 Tide 条目，再把当前这个加上。
    # 不摘的话，改过目录名的机器上 PATH 会一次装一条地堆下去。
    $Kept = @($Entries | Where-Object { $Stale -notcontains $_ })
    $Final = $Kept
    if (-not $AlreadyIn) { $Final = @($Kept) + $BinDir }

    $NewPath = ($Final -join ';')
    if ($NewPath.Length -ge 2047) {
        # 用户 PATH 超长会被截断，截断的后果是**别的命令也跟着消失**，比装不上严重得多。
        Write-Bad "加完之后用户 PATH 会有 $($NewPath.Length) 字符，超过 2047 的安全线，没有改。"
        Write-Note '（指向空气的旧 Tide 条目这个脚本已经会自己清，剩下的超长得你手动清。）'
        Write-Note '看一眼哪些条目已经失效：'
        Write-Note '    $env:Path -split '';'' | Where-Object { -not (Test-Path $_) }'
        exit 70
    }

    Set-RawUserPath -Value $NewPath

    <#
        🔴 **写完必须读回来确认**。

        直写注册表被组策略或权限挡下时不一定抛异常，而那种失败的表现是
        下一句「已加入」变成假话——坑 20：界面主动给假的肯定答复，
        比静默忽略更坏。所以这里不信自己写成功了，去读一次。
    #>
    # 🔴 `Get-RawUserPath` 外面这层括号不能省：不加的话 PowerShell 会把
    #    `-split ';'` 当成**传给函数的参数**（函数没有 param 块，多余参数进 $args
    #    也不报错），于是 $Verify 里躺着一整条没切开的 PATH，验证必然失败——
    #    表现是装得好好的却报「没装成」。2026-08-10 端到端跑安装器时踩到的。
    $Verify = @((Get-RawUserPath) -split ';' | Where-Object { $_.Trim() -ne '' })
    if (-not ($Verify | Where-Object { Test-SamePath -Entry $_ -TargetNormalized $Target })) {
        Write-Bad 'PATH 写进注册表了，但读回来没有这一条——没装成。'
        Write-Note '可能是组策略锁了用户环境变量。手动加也行：'
        Write-Note "    设置 → 系统 → 关于 → 高级系统设置 → 环境变量 → 用户变量 Path → 新建：$BinDir"
        exit 70
    }

    if ($Stale.Count -gt 0) {
        Write-Warn "清掉了 $($Stale.Count) 条指向空气的旧 Tide 条目："
        foreach ($s in $Stale) { Write-Note "  $s" }
        Write-Note '（安装目录改过名或挪过位置留下的。不清的话每装一次就多堆一条。）'
    }
    Write-Ok "已加入：$BinDir"
}
<#
    🔴 **当前这个进程的 PATH 不会自动跟着变**。

    改的是注册表里的用户 PATH，而本进程的 `$env:Path` 是启动时读进来的快照。
    下面第 ⑦⑧ 步要真去跑 Tide——不在这儿补一下，那两步会"找不到 tide"，
    而用户刚刚才看到一句"已加入"。又是坑 20 那个形状。

    ⚠️ 这里补的是**本进程**，不写回注册表：注册表那一份上面已经写好了。
#>
if (-not ($env:Path -split ';' | Where-Object { Test-SamePath -Entry $_ -TargetNormalized $Target })) {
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

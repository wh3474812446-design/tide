#Requires -Version 5.1
<#
.SYNOPSIS
    Tide v2 入口脚本 —— 第 100 项（PowerShell 唤出）+ 第 121 项（Node 包 + 入口脚本）

.DESCRIPTION
    这个脚本只干三件事：定位安装目录、确认 Node 够新、把参数原样转交给主程序。

    🔴 两条硬约束（《决策顺序.md》第 100 项）：
       1. 本文件必须存成 UTF-8 **带 BOM**，否则 PowerShell 5.1 读中文会乱码。
       2. 配套的 .cmd / .bat（如果以后要加）内容必须纯 ASCII。

    🔴 第 79 项那个坑：配置锚定**安装目录**，不是当前工作目录。
       所以这里用 $PSScriptRoot 往上找，绝不用 Get-Location。
#>

$ErrorActionPreference = 'Stop'

# 中文输出的前提：PowerShell 5.1 默认控制台编码不是 UTF-8，不设就是满屏乱码。
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
    # 少数宿主（某些 IDE 内嵌终端）不让改，不致命，继续跑。
}

# 安装目录 = 本脚本所在 bin\ 的上一层。不依赖当前工作目录（第 79 项）。
$InstallRoot = Split-Path -Parent $PSScriptRoot
$Entry = Join-Path $InstallRoot 'src\cli.ts'

if (-not (Test-Path -LiteralPath $Entry)) {
    Write-Host "✗ 找不到 Tide 主程序：$Entry" -ForegroundColor Red
    Write-Host "  这个脚本必须待在 <安装目录>\bin\ 下面，别单独拷出来用。"
    exit 70
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $NodeCmd) {
    Write-Host "✗ 找不到 Node。" -ForegroundColor Red
    Write-Host "  Tide 需要 Node 22.18 或更新的版本（要靠它原生跑 TypeScript，省掉编译步骤）。"
    Write-Host "  装一个：https://nodejs.org/"
    exit 69
}

# Node 22.18 起才默认支持类型剥离（直接跑 .ts）。低于这个版本会报语法错，
# 那种错很难看懂，不如在这里说清楚。
$RawVersion = (& node --version) 2>$null
if ($RawVersion -match '^v(\d+)\.(\d+)\.') {
    $Major = [int]$Matches[1]
    $Minor = [int]$Matches[2]
    if ($Major -lt 22 -or ($Major -eq 22 -and $Minor -lt 18)) {
        Write-Host "✗ Node 版本太旧：$RawVersion" -ForegroundColor Red
        Write-Host "  Tide 需要 22.18 以上（要靠原生类型剥离直接跑 .ts）。"
        exit 69
    }
}

& node $Entry @args
exit $LASTEXITCODE

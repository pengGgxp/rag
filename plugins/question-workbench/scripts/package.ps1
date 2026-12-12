#Requires -Version 5.1
<#
.SYNOPSIS
    把题库工作台插件打包成可导入知库的 Skill ZIP。

.DESCRIPTION
    - 只收集 SKILL.md、README.md、app/、tests/、scripts/、docs/；
    - 排除 data/、__pycache__、.pytest_cache、*.pyc、*.docx 等运行产物；
    - ZIP 内统一使用 question-workbench/ 作为根目录、正斜杠路径与固定时间戳，
      连续两次构建会比对 SHA256，确保打包结果可复现；
    - 构建完成后调用 scripts/verify_package.py 按平台 Skill 导入规则校验。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\package.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\package.ps1 `
        -OutputPath output\question-workbench-plugin.zip -SkipValidation
#>
param(
    [string]$OutputPath = "",
    [switch]$SkipValidation
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$SourceRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$RepoRoot = (Resolve-Path (Join-Path $SourceRoot "..\..")).Path
if ([string]::IsNullOrWhiteSpace($OutputPath)) {
    $OutputPath = Join-Path $RepoRoot "output\question-workbench-plugin.zip"
} elseif (-not [System.IO.Path]::IsPathRooted($OutputPath)) {
    $OutputPath = Join-Path $RepoRoot $OutputPath
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$OutputDir = [System.IO.Path]::GetDirectoryName($OutputPath)
if (-not (Test-Path -LiteralPath $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}

$RootName = "question-workbench"
$FixedTimestamp = [DateTimeOffset]::Parse("2026-01-01T00:00:00+00:00")
$IncludeEntries = @("SKILL.md", "README.md", "app", "tests", "scripts", "docs")
$ExcludedDirectoryNames = @("__pycache__", ".pytest_cache", ".git", ".idea", "node_modules", "data", "exports", ".venv", "venv")
$ExcludedSuffixes = @(".pyc", ".pyo", ".log", ".tmp", ".docx", ".zip")

function Test-ExcludedPath {
    param([string]$RelativePath)
    $parts = $RelativePath.Split("/")
    foreach ($part in $parts) {
        if ($ExcludedDirectoryNames -contains $part) { return $true }
    }
    foreach ($suffix in $ExcludedSuffixes) {
        if ($RelativePath.ToLowerInvariant().EndsWith($suffix)) { return $true }
    }
    if ($RelativePath -eq ".DS_Store" -or $RelativePath.EndsWith("/.DS_Store")) { return $true }
    return $false
}

$Files = New-Object System.Collections.Generic.List[object]
foreach ($entry in $IncludeEntries) {
    $full = Join-Path $SourceRoot $entry
    if (-not (Test-Path -LiteralPath $full)) { continue }
    if (Test-Path -LiteralPath $full -PathType Leaf) {
        $relative = $entry.Replace("\", "/")
        $Files.Add([PSCustomObject]@{ FullName = $full; Relative = $relative })
        continue
    }
    Get-ChildItem -LiteralPath $full -Recurse -File -Force | ForEach-Object {
        $relative = $_.FullName.Substring($SourceRoot.Length + 1).Replace("\", "/")
        if (-not (Test-ExcludedPath -RelativePath $relative)) {
            $Files.Add([PSCustomObject]@{ FullName = $_.FullName; Relative = $relative })
        }
    }
}

$SortedFiles = $Files | Sort-Object -Property Relative -CaseSensitive
if (-not $SortedFiles -or $SortedFiles.Count -eq 0) {
    throw "没有找到可打包的插件文件：$SourceRoot"
}

$Required = @(
    "SKILL.md",
    "README.md",
    "app/core.py",
    "app/journal.py",
    "app/server.py",
    "app/cli.py",
    "app/docx_export.py",
    "app/web/index.html",
    "tests/test_plugin.py",
    "scripts/package.ps1"
)
$RelativeSet = @{}
foreach ($item in $SortedFiles) { $RelativeSet[$item.Relative] = $true }
foreach ($required in $Required) {
    if (-not $RelativeSet.ContainsKey($required)) {
        throw "缺少必需文件：$required"
    }
}

function New-PluginZip {
    param(
        [string]$Path,
        [object[]]$FileList
    )
    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force }
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
    try {
        $archive = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
        try {
            foreach ($item in $FileList) {
                $name = "$RootName/$($item.Relative)"
                if ($name.Contains("\")) { throw "ZIP 条目路径不能包含反斜杠：$name" }
                $zipEntry = $archive.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
                $zipEntry.LastWriteTime = $FixedTimestamp
                $output = $zipEntry.Open()
                try {
                    $input = [System.IO.File]::OpenRead($item.FullName)
                    try { $input.CopyTo($output) } finally { $input.Dispose() }
                } finally {
                    $output.Dispose()
                }
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

$TempOne = Join-Path ([System.IO.Path]::GetTempPath()) ("qw-package-a-" + [Guid]::NewGuid().ToString("N") + ".zip")
$TempTwo = Join-Path ([System.IO.Path]::GetTempPath()) ("qw-package-b-" + [Guid]::NewGuid().ToString("N") + ".zip")
try {
    Write-Host "打包源目录：$SourceRoot"
    New-PluginZip -Path $TempOne -FileList $SortedFiles
    New-PluginZip -Path $TempTwo -FileList $SortedFiles

    $hashOne = (Get-FileHash -LiteralPath $TempOne -Algorithm SHA256).Hash
    $hashTwo = (Get-FileHash -LiteralPath $TempTwo -Algorithm SHA256).Hash
    if ($hashOne -ne $hashTwo) {
        throw "打包不可复现：两次构建 SHA256 不一致（$hashOne vs $hashTwo）"
    }

    Copy-Item -LiteralPath $TempOne -Destination $OutputPath -Force
    $hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash
    $size = (Get-Item -LiteralPath $OutputPath).Length
    Write-Host ("已生成：" + $OutputPath)
    Write-Host ("大小：" + $size + " 字节")
    Write-Host ("文件数：" + $SortedFiles.Count)
    Write-Host ("SHA256：" + $hash)
    Write-Host ("可复现：两次构建哈希一致（" + $hashOne.Substring(0, 16) + "…）")

    if (-not $SkipValidation) {
        $python = $env:QW_PYTHON
        if ([string]::IsNullOrWhiteSpace($python)) {
            $command = Get-Command python -ErrorAction SilentlyContinue
            if ($command) { $python = $command.Source }
        }
        if ([string]::IsNullOrWhiteSpace($python)) {
            $command = Get-Command py -ErrorAction SilentlyContinue
            if ($command) { $python = $command.Source }
        }
        if ([string]::IsNullOrWhiteSpace($python)) {
            throw "未找到 Python，无法运行包校验；可加 -SkipValidation 跳过"
        }
        $verifyScript = Join-Path $SourceRoot "scripts\verify_package.py"
        $verifyOutput = & $python $verifyScript --zip $OutputPath 2>&1
        $verifyExit = $LASTEXITCODE
        $verifyText = ($verifyOutput | Out-String)
        Write-Host $verifyText.Trim()
        if ($verifyExit -ne 0) {
            throw "包校验失败（退出码 $verifyExit）"
        }
        Write-Host "包校验：通过"
    }

    [PSCustomObject]@{
        ok = $true
        zip = $OutputPath
        size_bytes = $size
        sha256 = $hash
        file_count = $SortedFiles.Count
        reproducible = $true
        validated = (-not $SkipValidation)
    } | ConvertTo-Json -Compress
} finally {
    foreach ($temp in @($TempOne, $TempTwo)) {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
}

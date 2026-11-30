[CmdletBinding()]
param(
    [string]$Agencies = 'all',
    [int]$MaxPages = 3,
    [int]$MaxDocsPerAgency = 15,
    [int]$KeepLogs = 14,
    [switch]$BackfillR2
)

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $RootDir 'backend\.local_storage\logs'
$RunnerScript = Join-Path $PSScriptRoot 'run-python-bulk-crawl.ps1'

if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logPath = Join-Path $LogDir "daily-crawl-$timestamp.log"

$argsList = @(
    '-Agencies', $Agencies,
    '-MaxPages', $MaxPages,
    '-MaxDocsPerAgency', $MaxDocsPerAgency
)
if ($BackfillR2) {
    $argsList += '-BackfillR2'
}

& $RunnerScript @argsList 2>&1 | Tee-Object -FilePath $logPath
$exitCode = $LASTEXITCODE

# 최근 N개 로그만 보관해 디스크 사용량 제한
$oldLogs = Get-ChildItem -Path $LogDir -Filter 'daily-crawl-*.log' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip ([Math]::Max(1, $KeepLogs))
foreach ($oldLog in $oldLogs) {
    Remove-Item $oldLog.FullName -Force -ErrorAction SilentlyContinue
}

if ($exitCode -ne 0) {
    throw "일일 본문 수집 작업이 종료 코드 $exitCode 로 실패했습니다. 로그: $logPath"
}

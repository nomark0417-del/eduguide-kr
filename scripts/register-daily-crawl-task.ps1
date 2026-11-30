[CmdletBinding()]
param(
    [string]$TaskName = 'EduGuideKR-DailyBulkCrawl',
    [string]$Time = '08:30',
    [string]$Agencies = 'all',
    [int]$MaxPages = 2,
    [int]$MaxDocsPerAgency = 6,
    [switch]$BackfillR2,
    [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

if ($Unregister) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Windows 작업 스케줄러 작업($TaskName)을 해제했습니다." -ForegroundColor Yellow
    }
    else {
        Write-Host "해제할 작업($TaskName)이 등록되어 있지 않습니다." -ForegroundColor Gray
    }
    return
}

if ($Time -notmatch '^([01]?\d|2[0-3]):[0-5]\d$') {
    throw "시간 형식이 올바르지 않습니다: $Time (예: 08:30)"
}

$RootDir = Split-Path -Parent $PSScriptRoot
$LoggedScript = Join-Path $PSScriptRoot 'run-daily-crawl-logged.ps1'
$DevVarsPath = Join-Path $RootDir '.dev.vars'

if (-not (Test-Path $LoggedScript)) {
    throw "실행 스크립트를 찾을 수 없습니다: $LoggedScript"
}

$hasToken = $false
if (Test-Path $DevVarsPath) {
    $hasToken = (Get-Content $DevVarsPath -Encoding UTF8 | Where-Object { $_ -match '^\s*CRAWL_ADMIN_TOKEN\s*=\s*\S+' }).Count -gt 0
}
if (-not $hasToken) {
    Write-Warning '.dev.vars 파일에 CRAWL_ADMIN_TOKEN이 없습니다. 백그라운드 무인 실행 전에 .\scripts\set-cloudflare-secrets.ps1로 .dev.vars를 먼저 구성하세요.'
}

$scriptArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$LoggedScript`" -Agencies `"$Agencies`" -MaxPages $MaxPages -MaxDocsPerAgency $MaxDocsPerAgency"
if ($BackfillR2) {
    $scriptArgs += ' -BackfillR2'
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $scriptArgs -WorkingDirectory $RootDir
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "=== Windows 작업 스케줄러 매일 수집 등록 완료 ===" -ForegroundColor Cyan
Write-Host "  - 작업 이름 : $TaskName"
Write-Host "  - 실행 시각 : 매일 $Time (PC 절전 복귀/부팅 후 누락분 자동 보충 실행 활성화)"
Write-Host "  - 대상 범위 : $Agencies (게시판당 ${MaxPages}p, 기관당 ${MaxDocsPerAgency}건)"
Write-Host "  - 로그 경로 : backend\.local_storage\logs\daily-crawl-*.log"
Write-Host "  - 등록 해제 : .\scripts\register-daily-crawl-task.ps1 -Unregister"

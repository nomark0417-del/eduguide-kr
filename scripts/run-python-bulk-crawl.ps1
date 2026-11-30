[CmdletBinding()]
param(
    [string]$Agencies = 'all',
    [int]$MaxPages = 3,
    [int]$MaxDocsPerAgency = 15,
    [int]$MaxFileMb = 25,
    [int]$BatchSize = 5,
    [string]$WorkerUrl = 'https://eduguide-kr.nomark0417.workers.dev',
    [switch]$DryRun,
    [switch]$BackfillR2,
    [switch]$ForceReextract
)

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $PSScriptRoot
$PythonExe = Join-Path $RootDir 'backend\.venv\Scripts\python.exe'
$DevVarsPath = Join-Path $RootDir '.dev.vars'

if (-not (Test-Path $PythonExe)) {
    throw "Python 가상환경을 찾을 수 없습니다: $PythonExe"
}

$crawlToken = ''
if (-not $DryRun) {
    if (Test-Path $DevVarsPath) {
        foreach ($line in Get-Content $DevVarsPath -Encoding UTF8) {
            if ($line -match '^\s*CRAWL_ADMIN_TOKEN\s*=\s*(.*)$') {
                $crawlToken = ($matches[1] -replace '[\r\n]+', '').Trim()
                break
            }
        }
    }

    if ([string]::IsNullOrWhiteSpace($crawlToken)) {
        $sec = Read-Host -Prompt 'CRAWL_ADMIN_TOKEN (입력값은 표시되지 않습니다)' -AsSecureString
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try {
            $crawlToken = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        }
        finally {
            [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        $crawlToken = ($crawlToken -replace '[\r\n]+', '').Trim()
    }

    if ([string]::IsNullOrWhiteSpace($crawlToken)) {
        throw 'CRAWL_ADMIN_TOKEN이 비어 있어 D1 업로드를 실행할 수 없습니다.'
    }
}

$prevPythonPath = $env:PYTHONPATH
$prevPythonUtf8 = $env:PYTHONUTF8
$prevCrawlToken = $env:CRAWL_ADMIN_TOKEN

try {
    $env:PYTHONPATH = Join-Path $RootDir 'backend'
    $env:PYTHONUTF8 = '1'
    if (-not $DryRun) {
        $env:CRAWL_ADMIN_TOKEN = $crawlToken
    }

    $cliArgs = @(
        '-m', 'app.cli.bulk_sync_d1',
        '--worker-url', $WorkerUrl,
        '--agencies', $Agencies,
        '--max-pages', $MaxPages,
        '--max-docs-per-agency', $MaxDocsPerAgency,
        '--max-file-mb', $MaxFileMb,
        '--batch-size', $BatchSize
    )
    if ($DryRun) {
        $cliArgs += '--dry-run'
    }
    if ($BackfillR2) {
        $cliArgs += '--backfill-r2'
    }
    if ($ForceReextract) {
        $cliArgs += '--force-reextract'
    }

    & $PythonExe @cliArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Python 대량 수집 CLI가 오류 코드($LASTEXITCODE)로 종료되었습니다."
    }
}
finally {
    $crawlToken = $null
    if ($null -eq $prevCrawlToken) {
        Remove-Item Env:CRAWL_ADMIN_TOKEN -ErrorAction SilentlyContinue
    }
    else {
        $env:CRAWL_ADMIN_TOKEN = $prevCrawlToken
    }
    if ($null -eq $prevPythonPath) {
        Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue
    }
    else {
        $env:PYTHONPATH = $prevPythonPath
    }
    if ($null -eq $prevPythonUtf8) {
        Remove-Item Env:PYTHONUTF8 -ErrorAction SilentlyContinue
    }
    else {
        $env:PYTHONUTF8 = $prevPythonUtf8
    }
}

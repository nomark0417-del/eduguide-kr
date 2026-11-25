[CmdletBinding()]
param(
    [string]$WorkerUrl = 'https://eduguide-kr.nomark0417.workers.dev',
    [int]$BatchSize = 3,
    [int]$MaxDocsPerAgency = 2,
    [switch]$IncludeOpenGoKr
)

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $PSScriptRoot
$DevVarsPath = Join-Path $RootDir '.dev.vars'
$crawlToken = ''

if (Test-Path $DevVarsPath) {
    foreach ($line in Get-Content $DevVarsPath -Encoding UTF8) {
        if ($line -match '^\s*CRAWL_ADMIN_TOKEN\s*=\s*(.*)$') {
            $crawlToken = ($matches[1] -replace '[\r\n]+', '').Trim()
            break
        }
    }
}

if ([string]::IsNullOrWhiteSpace($crawlToken)) {
    $sec = Read-Host -Prompt 'CRAWL_ADMIN_TOKEN (화면에는 표시되지 않습니다)' -AsSecureString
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
    throw 'CRAWL_ADMIN_TOKEN이 비어 있어 수집을 실행할 수 없습니다.'
}

$baseUrl = $WorkerUrl.TrimEnd('/')
$agencies = Invoke-RestMethod -Method Get -Uri "$baseUrl/api/agencies" -TimeoutSec 15
$agencyIds = @($agencies | ForEach-Object { $_.id })
if ($agencyIds.Count -eq 0) {
    throw '기관 목록(/api/agencies)이 비어 있습니다.'
}

Write-Host "=== 공개 지침·매뉴얼 분할 라이브 수집 시작 (총 $($agencyIds.Count)개 기관, 배치 크기 $BatchSize) ===" -ForegroundColor Cyan

$totalDiscovered = 0
$totalIngested = 0
$totalSkipped = 0
$totalErrors = 0

for ($i = 0; $i -lt $agencyIds.Count; $i += $BatchSize) {
    $end = [Math]::Min($i + $BatchSize - 1, $agencyIds.Count - 1)
    $slice = @($agencyIds[$i..$end])
    $batchNum = [Math]::Floor($i / $BatchSize) + 1
    $payload = @{
        agencyIds        = $slice
        maxDocsPerAgency = $MaxDocsPerAgency
        dryRun           = $false
        includeOpenGoKr  = ($IncludeOpenGoKr.IsPresent -and ($i -eq 0))
    } | ConvertTo-Json -Depth 3 -Compress

    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    try {
        $resp = Invoke-RestMethod `
            -Method Post `
            -Uri "$baseUrl/api/crawl/run" `
            -Headers @{ 'X-Crawl-Token' = $crawlToken } `
            -ContentType 'application/json; charset=utf-8' `
            -Body $bytes `
            -TimeoutSec 60

        $errCount = @($resp.errors).Count
        $totalDiscovered += [int]$resp.documentsDiscovered
        $totalIngested += [int]$resp.documentsIngested
        $totalSkipped += [int]$resp.documentsSkippedDuplicate
        $totalErrors += $errCount

        Write-Host ("  [배치 #{0}] 기관=({1}) -> 발견 {2}건, 신규적재 {3}건, 중복건너뜀 {4}건, 오류 {5}건" -f `
            $batchNum, ($slice -join ','), $resp.documentsDiscovered, $resp.documentsIngested, $resp.documentsSkippedDuplicate, $errCount) -ForegroundColor Green

        if ($errCount -gt 0) {
            foreach ($err in $resp.errors) {
                Write-Host "    - 오류: $err" -ForegroundColor Yellow
            }
        }
    }
    catch {
        $totalErrors += 1
        Write-Host ("  [배치 #{0}] 기관=({1}) -> 호출 실패: {2}" -f `
            $batchNum, ($slice -join ','), $_.Exception.Message) -ForegroundColor Yellow
    }
}

$crawlToken = $null
$allDocsResp = Invoke-RestMethod -Method Get -Uri "$baseUrl/api/guidelines?activeOnly=false" -TimeoutSec 20
$allDocsCount = if ($null -eq $allDocsResp) { 0 } elseif ($allDocsResp -is [System.Array]) { $allDocsResp.Count } else { 1 }
Write-Host ''
Write-Host ("=== 분할 수집 완료: 발견 {0}건 / 신규 적재 {1}건 / 중복 {2}건 / 오류 {3}건 ===" -f `
    $totalDiscovered, $totalIngested, $totalSkipped, $totalErrors) -ForegroundColor Cyan
Write-Host "현재 D1 전체 적재 문서 수(폐지 포함): $($allDocsCount)건" -ForegroundColor Cyan

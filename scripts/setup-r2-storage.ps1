[CmdletBinding()]
param(
    [string]$BucketName = 'eduguide-files',
    [string]$WorkerUrl = 'https://eduguide-kr.nomark0417.workers.dev',
    [switch]$SkipBackfill
)

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $PSScriptRoot
$WranglerConfigPath = Join-Path $RootDir 'wrangler.jsonc'
$AccountId = '00423d3d0067ff80d32dcb897808adf4'

Write-Host '=== Cloudflare R2 원본 바이너리 캐시 스토리지 설정 ===' -ForegroundColor Cyan

# 1. R2 활성화 여부 확인
$bucketListOut = (& npx wrangler r2 bucket list 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
    Write-Host ''
    Write-Host '[조치 필요] Cloudflare 계정에서 R2 서비스가 아직 활성화되지 않았습니다.' -ForegroundColor Yellow
    Write-Host "  1) Cloudflare 대시보드 접속: https://dash.cloudflare.com/$AccountId/r2/overview"
    Write-Host '  2) R2 약관 동의 및 활성화 (월 10GB 저장 · 송신 트래픽 $0 무료)'
    Write-Host '  3) 활성화 완료 후 이 스크립트(.\scripts\setup-r2-storage.ps1)를 다시 실행하세요.'
    Write-Host ''
    Write-Host $bucketListOut.Trim() -ForegroundColor DarkGray
    exit 1
}

# 2. 버킷 생성 (이미 존재하면 통과)
if ($bucketListOut -match [regex]::Escape($BucketName)) {
    Write-Host "[1/5] R2 버킷($BucketName)이 이미 존재합니다." -ForegroundColor Green
}
else {
    Write-Host "[1/5] R2 버킷($BucketName) 생성 중..." -ForegroundColor Yellow
    & npx wrangler r2 bucket create $BucketName
    if ($LASTEXITCODE -ne 0) {
        throw "R2 버킷($BucketName) 생성에 실패했습니다."
    }
    Write-Host "  -> 버킷 생성 완료: $BucketName" -ForegroundColor Green
}

# 3. wrangler.jsonc의 r2_buckets 바인딩 활성화
Write-Host '[2/5] wrangler.jsonc에 FILES_BUCKET R2 바인딩 활성화 중...' -ForegroundColor Yellow
$wranglerText = Get-Content -Path $WranglerConfigPath -Raw -Encoding UTF8
if ($wranglerText -match '//\s*"r2_buckets":') {
    $wranglerText = [regex]::Replace(
        $wranglerText,
        '//\s*"r2_buckets":\s*\[\{\s*"binding":\s*"FILES_BUCKET",\s*"bucket_name":\s*"[^"]+"\s*\}\],',
        "`"r2_buckets`": [{ `"binding`": `"FILES_BUCKET`", `"bucket_name`": `"$BucketName`" }],"
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($WranglerConfigPath, $wranglerText, $utf8NoBom)
    Write-Host '  -> wrangler.jsonc r2_buckets 바인딩 활성화 완료' -ForegroundColor Green
}
elseif ($wranglerText -match '"r2_buckets":') {
    Write-Host '  -> wrangler.jsonc에 이미 r2_buckets가 활성화되어 있습니다.' -ForegroundColor Gray
}
else {
    throw 'wrangler.jsonc에서 r2_buckets 설정 템플릿을 찾지 못했습니다.'
}

# 4. 타입 재생성 및 Worker 재배포
Write-Host '[3/5] Cloudflare 타입 재생성 및 Worker 배포 중...' -ForegroundColor Yellow
& npm run cf:types
& npm run deploy
if ($LASTEXITCODE -ne 0) {
    throw 'Worker 배포에 실패했습니다.'
}

# 5. /health 에서 modes.r2 == live 확인
Write-Host '[4/5] 프로덕션 /health R2 상태 확인 중...' -ForegroundColor Yellow
$r2Live = $false
for ($attempt = 1; $attempt -le 5; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri "$($WorkerUrl.TrimEnd('/'))/health" -TimeoutSec 10
        if ($health.modes.r2 -eq 'live') {
            $r2Live = $true
            break
        }
    }
    catch {
        # 재시도
    }
    Start-Sleep -Seconds 2
}
if (-not $r2Live) {
    throw "/health 응답에서 modes.r2='live'를 확인하지 못했습니다."
}
Write-Host '  -> R2 스토리지 라이브 연동 확인 완료 (modes.r2 = live)' -ForegroundColor Green

# 6. 기존 D1 문서 원본 바이너리 백필
if (-not $SkipBackfill) {
    Write-Host '[5/5] 기존 수집 문서 원본 바이너리 R2 백필 실행 중...' -ForegroundColor Yellow
    & (Join-Path $PSScriptRoot 'run-python-bulk-crawl.ps1') -MaxPages 2 -MaxDocsPerAgency 6 -BackfillR2 -WorkerUrl $WorkerUrl
}
else {
    Write-Host '[5/5] -SkipBackfill 옵션으로 기존 바이너리 백필을 건너뛰었습니다.' -ForegroundColor Gray
}

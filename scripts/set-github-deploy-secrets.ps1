[CmdletBinding()]
param(
    [string]$Repo = 'nomark0417-del/eduguide-kr',
    [string]$AccountId = '00423d3d0067ff80d32dcb897808adf4',
    [switch]$OnlyCrawlToken,
    [switch]$SkipWorkflowRun
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$DevVarsPath = Join-Path $RootDir '.dev.vars'

function Convert-SecureStringToPlainText {
    param([Parameter(Mandatory = $true)][System.Security.SecureString]$SecureValue)
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    }
    finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

function Set-GitHubCrawlAdminTokenSecret {
    param(
        [Parameter(Mandatory = $true)][string]$TargetRepo,
        [Parameter(Mandatory = $true)][string]$EnvFilePath
    )

    $crawlToken = ''
    if (Test-Path $EnvFilePath) {
        foreach ($line in Get-Content $EnvFilePath -Encoding UTF8) {
            if ($line -match '^\s*CRAWL_ADMIN_TOKEN\s*=\s*(.*)$') {
                $crawlToken = ($matches[1] -replace '[\r\n]+', '').Trim()
                break
            }
        }
    }

    if ([string]::IsNullOrWhiteSpace($crawlToken)) {
        $secCrawl = Read-Host -Prompt 'CRAWL_ADMIN_TOKEN (입력값은 화면에 표시되지 않습니다)' -AsSecureString
        $crawlToken = ((Convert-SecureStringToPlainText -SecureValue $secCrawl) -replace '[\r\n]+', '').Trim()
    }
    else {
        Write-Host '  -> 로컬 .dev.vars에서 CRAWL_ADMIN_TOKEN을 감지해 안전하게 파이프 등록합니다.' -ForegroundColor Gray
    }

    if ([string]::IsNullOrWhiteSpace($crawlToken)) {
        $crawlToken = $null
        throw 'CRAWL_ADMIN_TOKEN이 비어 있습니다.'
    }

    try {
        $crawlToken | & gh secret set CRAWL_ADMIN_TOKEN --repo $TargetRepo
        if ($LASTEXITCODE -ne 0) {
            throw 'CRAWL_ADMIN_TOKEN 시크릿 등록에 실패했습니다.'
        }
        Write-Host '  -> CRAWL_ADMIN_TOKEN 등록 완료 (일일 자동 수집 워크플로 사용 가능)' -ForegroundColor Green
    }
    finally {
        $crawlToken = $null
    }
}

Write-Host '=== GitHub Actions -> Cloudflare Workers 자동 배포·수집 시크릿 등록 ===' -ForegroundColor Cyan
Write-Host "대상 저장소 : $Repo"
Write-Host "Cloudflare 계정 ID : $AccountId"
Write-Host ''

# GitHub CLI 인증 확인
& gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
    throw 'GitHub CLI(gh) 로그인이 필요합니다. 먼저 "gh auth login"을 실행해 주세요.'
}

if ($OnlyCrawlToken) {
    Write-Host '[1/1] CRAWL_ADMIN_TOKEN 시크릿 등록 중...' -ForegroundColor Yellow
    Set-GitHubCrawlAdminTokenSecret -TargetRepo $Repo -EnvFilePath $DevVarsPath
    Write-Host ''
    Write-Host '현재 GitHub 저장소에 등록된 시크릿 목록:' -ForegroundColor Cyan
    & gh secret list --repo $Repo
    return
}

# Account ID 시크릿 등록
Write-Host '[1/4] CLOUDFLARE_ACCOUNT_ID 시크릿 등록 중...' -ForegroundColor Yellow
& gh secret set CLOUDFLARE_ACCOUNT_ID --repo $Repo --body $AccountId
if ($LASTEXITCODE -ne 0) {
    throw 'CLOUDFLARE_ACCOUNT_ID 등록에 실패했습니다.'
}
Write-Host '  -> CLOUDFLARE_ACCOUNT_ID 등록 완료' -ForegroundColor Green
Write-Host ''

# Cloudflare API Token 발급 안내
Write-Host '[2/4] CLOUDFLARE_API_TOKEN 발급 및 마스킹 입력' -ForegroundColor Yellow
Write-Host 'Cloudflare 대시보드 -> My Profile -> API Tokens -> Create Custom Token에서 아래 최소 권한으로 토큰을 생성하세요:'
Write-Host '  1. Account · Workers Scripts · Edit' -ForegroundColor Gray
Write-Host '  2. Account · D1 · Edit' -ForegroundColor Gray
Write-Host '  3. Account · Account Settings · Read' -ForegroundColor Gray
Write-Host ''

$secureToken = Read-Host -Prompt 'CLOUDFLARE_API_TOKEN (입력값은 화면에 표시되지 않습니다)' -AsSecureString
$plainToken = Convert-SecureStringToPlainText -SecureValue $secureToken

$cleanToken = ($plainToken -replace '[\r\n]+', '').Trim()
if ($cleanToken.Length -ge 2 -and (($cleanToken.StartsWith('"') -and $cleanToken.EndsWith('"')) -or ($cleanToken.StartsWith("'") -and $cleanToken.EndsWith("'")))) {
    $cleanToken = $cleanToken.Substring(1, $cleanToken.Length - 2).Trim()
}
$cleanToken = ($cleanToken -replace '^(?i)bearer\s+', '').Trim()
$plainToken = $null

if ([string]::IsNullOrWhiteSpace($cleanToken) -or ($cleanToken -notmatch '^[\x21-\x7E]+$')) {
    throw 'CLOUDFLARE_API_TOKEN 형식이 올바르지 않습니다(빈 값, 공백 또는 비-ASCII 문자 포함). 토큰 원문만 다시 입력해 주세요.'
}

Write-Host '  -> Cloudflare 토큰 유효성 및 D1 권한 사전 검증 중...' -ForegroundColor Gray
$cfHeaders = @{ Authorization = "Bearer $cleanToken" }
try {
    $verifyResp = Invoke-RestMethod -Method Get -Uri 'https://api.cloudflare.com/client/v4/user/tokens/verify' -Headers $cfHeaders -TimeoutSec 10
    if (-not $verifyResp.success -or $verifyResp.result.status -ne 'active') {
        $cleanToken = $null
        throw "Cloudflare 토큰 검증에 실패했습니다 (status=$($verifyResp.result.status))."
    }
}
catch {
    $cleanToken = $null
    throw "Cloudflare 토큰(/user/tokens/verify) 검증 실패: $($_.Exception.Message)`n토큰 문자열 전체가 정확히 복사되었는지 확인해 주세요."
}

try {
    $d1Resp = Invoke-RestMethod -Method Get -Uri "https://api.cloudflare.com/client/v4/accounts/$AccountId/d1/database/839405e9-1033-4012-8491-e1d7892f24b8" -Headers $cfHeaders -TimeoutSec 10
    if (-not $d1Resp.success) {
        $cleanToken = $null
        throw 'Cloudflare 계정 D1 조회 응답이 success=false입니다.'
    }
}
catch {
    $cleanToken = $null
    throw "Cloudflare D1 권한 확인 실패 ($AccountId): $($_.Exception.Message)`n토큰에 다음 3가지 권한이 모두 포함되어 있는지 확인해 주세요:`n  - Account · Workers Scripts · Edit`n  - Account · D1 · Edit`n  - Account · Account Settings · Read"
}

& gh secret set CLOUDFLARE_API_TOKEN --repo $Repo --body $cleanToken
$tokenExitCode = $LASTEXITCODE
$cleanToken = $null
$cfHeaders = $null
if ($tokenExitCode -ne 0) {
    throw 'CLOUDFLARE_API_TOKEN 등록에 실패했습니다.'
}
Write-Host '  -> CLOUDFLARE_API_TOKEN 검증 및 등록 완료' -ForegroundColor Green
Write-Host ''

# 일일 수집용 CRAWL_ADMIN_TOKEN 시크릿 등록
Write-Host '[3/4] CRAWL_ADMIN_TOKEN 시크릿 등록 (일일 Python 자동 수집용)' -ForegroundColor Yellow
Set-GitHubCrawlAdminTokenSecret -TargetRepo $Repo -EnvFilePath $DevVarsPath
Write-Host ''

# 배포 워크플로 즉시 실행 여부 확인
if (-not $SkipWorkflowRun) {
    $trigger = Read-Host -Prompt '[4/4] 지금 바로 GitHub Actions 배포 워크플로(deploy.yml)를 실행할까요? [Y/n]'
    if ([string]::IsNullOrWhiteSpace($trigger) -or $trigger -match '^(y|yes)$') {
        Write-Host 'GitHub Actions 배포 워크플로 실행 요청 중...' -ForegroundColor Yellow
        & gh workflow run deploy.yml --repo $Repo
        if ($LASTEXITCODE -ne 0) {
            throw 'deploy.yml 워크플로 실행 요청에 실패했습니다.'
        }
        Write-Host "  -> 실행 요청 완료! 상태 확인: gh run list --repo $Repo" -ForegroundColor Green
    }
    else {
        Write-Host '워크플로 즉시 실행을 건너뛰었습니다. 이후 main 브랜치 푸시 시 자동 배포됩니다.' -ForegroundColor Gray
    }
}

Write-Host ''
Write-Host '현재 GitHub 저장소에 등록된 시크릿 목록:' -ForegroundColor Cyan
& gh secret list --repo $Repo

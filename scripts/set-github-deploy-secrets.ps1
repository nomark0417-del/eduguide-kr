[CmdletBinding()]
param(
    [string]$Repo = 'nomark0417-del/eduguide-kr',
    [string]$AccountId = '00423d3d0067ff80d32dcb897808adf4',
    [switch]$SkipWorkflowRun
)

$ErrorActionPreference = 'Stop'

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

Write-Host '=== GitHub Actions -> Cloudflare Workers 자동 배포 시크릿 등록 ===' -ForegroundColor Cyan
Write-Host "대상 저장소 : $Repo"
Write-Host "Cloudflare 계정 ID : $AccountId"
Write-Host ''

# GitHub CLI 인증 확인
& gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
    throw 'GitHub CLI(gh) 로그인이 필요합니다. 먼저 "gh auth login"을 실행해 주세요.'
}

# Account ID 시크릿 등록
Write-Host '[1/3] CLOUDFLARE_ACCOUNT_ID 시크릿 등록 중...' -ForegroundColor Yellow
& gh secret set CLOUDFLARE_ACCOUNT_ID --repo $Repo --body $AccountId
if ($LASTEXITCODE -ne 0) {
    throw 'CLOUDFLARE_ACCOUNT_ID 등록에 실패했습니다.'
}
Write-Host '  -> CLOUDFLARE_ACCOUNT_ID 등록 완료' -ForegroundColor Green
Write-Host ''

# Cloudflare API Token 발급 안내
Write-Host '[2/3] CLOUDFLARE_API_TOKEN 발급 및 마스킹 입력' -ForegroundColor Yellow
Write-Host 'Cloudflare 대시보드 -> My Profile -> API Tokens -> Create Custom Token에서 아래 최소 권한으로 토큰을 생성하세요:'
Write-Host '  1. Account · Workers Scripts · Edit' -ForegroundColor Gray
Write-Host '  2. Account · D1 · Edit' -ForegroundColor Gray
Write-Host '  3. Account · Account Settings · Read' -ForegroundColor Gray
Write-Host ''

$secureToken = Read-Host -Prompt 'CLOUDFLARE_API_TOKEN (입력값은 화면에 표시되지 않습니다)' -AsSecureString
$plainToken = Convert-SecureStringToPlainText -SecureValue $secureToken
if ([string]::IsNullOrWhiteSpace($plainToken)) {
    throw 'CLOUDFLARE_API_TOKEN 입력이 비어 있어 중단합니다.'
}

$plainToken.Trim() | & gh secret set CLOUDFLARE_API_TOKEN --repo $Repo
$tokenExitCode = $LASTEXITCODE
$plainToken = $null
if ($tokenExitCode -ne 0) {
    throw 'CLOUDFLARE_API_TOKEN 등록에 실패했습니다.'
}
Write-Host '  -> CLOUDFLARE_API_TOKEN 등록 완료' -ForegroundColor Green
Write-Host ''

# 배포 워크플로 즉시 실행 여부 확인
if (-not $SkipWorkflowRun) {
    $trigger = Read-Host -Prompt '[3/3] 지금 바로 GitHub Actions 배포 워크플로(deploy.yml)를 실행할까요? [Y/n]'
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

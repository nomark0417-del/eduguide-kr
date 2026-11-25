param(
    [ValidateSet("both", "remote", "local")]
    [string]$Target = "both",
    [string]$WorkerName = "eduguide-kr",
    [string]$WorkerUrl = ""
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$DevVarsPath = Join-Path $RootDir ".dev.vars"
$WranglerPath = Join-Path $RootDir "wrangler.jsonc"

if (-not $WorkerUrl -and (Test-Path $WranglerPath)) {
    try {
        $wranglerCfg = Get-Content $WranglerPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($wranglerCfg.vars -and $wranglerCfg.vars.WEBAPP_PUBLIC_URL) {
            $WorkerUrl = [string]$wranglerCfg.vars.WEBAPP_PUBLIC_URL
        }
    } catch {
        # Fallback below
    }
}
if (-not $WorkerUrl) {
    $WorkerUrl = "https://eduguide-kr.workers.dev"
}

$SecretSpecs = @(
    @{ Name = "GEMINI_API_KEY"; Label = "Google Gemini API 키 (AI 요약·File Search)" },
    @{ Name = "GEMINI_FILE_SEARCH_STORE_NAME"; Label = "Gemini File Search Store 이름 (선택)" },
    @{ Name = "LAW_API_OC"; Label = "국가법령정보센터(open.law.go.kr) OC ID" },
    @{ Name = "OPEN_GO_KR_API_KEY"; Label = "공공데이터포털(data.go.kr) 원문정보 API 키" },
    @{ Name = "TELEGRAM_BOT_TOKEN"; Label = "텔레그램 봇 토큰 (@BotFather 발급)" },
    @{ Name = "TELEGRAM_WEBHOOK_SECRET"; Label = "텔레그램 웹훅 시크릿 (임의 문자열)" },
    @{ Name = "CRAWL_ADMIN_TOKEN"; Label = "수집 API(/api/crawl/run) 보호 토큰 (임의 문자열)" }
)

Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host " Cloudflare Workers 시크릿 터미널 등록 ($Target)" -ForegroundColor Cyan
Write-Host " * 입력값은 화면에 마스킹되며, Enter만 누르면 기존 값을 유지/건너뜁니다." -ForegroundColor Gray
Write-Host "====================================================================" -ForegroundColor Cyan

$entered = [ordered]@{}
foreach ($spec in $SecretSpecs) {
    $sec = Read-Host -Prompt "$($spec.Name) [$($spec.Label)]" -AsSecureString
    if ($sec.Length -gt 0) {
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try {
            $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        } finally {
            [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        $clean = ($plain -replace '[\r\n]+', '').Trim()
        if ($clean.Length -ge 2 -and (($clean.StartsWith('"') -and $clean.EndsWith('"')) -or ($clean.StartsWith("'") -and $clean.EndsWith("'")))) {
            $clean = $clean.Substring(1, $clean.Length - 2).Trim()
        }
        $plain = $null
        if ($clean.Length -gt 0) {
            $entered[$spec.Name] = $clean
        }
    }
}

if ($entered.Count -eq 0) {
    Write-Host "입력된 키가 없어 종료합니다." -ForegroundColor Yellow
    exit 0
}

if ($Target -in @("both", "local")) {
    $existingMap = [ordered]@{}
    if (Test-Path $DevVarsPath) {
        foreach ($line in Get-Content $DevVarsPath -Encoding UTF8) {
            if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') {
                $existingMap[$matches[1]] = $matches[2]
            }
        }
    }
    foreach ($spec in $SecretSpecs) {
        if (-not $existingMap.Contains($spec.Name)) {
            $existingMap[$spec.Name] = ""
        }
    }
    foreach ($kv in $entered.GetEnumerator()) {
        $existingMap[$kv.Key] = $kv.Value
    }

    $outLines = @("# Cloudflare Workers 로컬 개발 시크릿 (.gitignore 보호)")
    foreach ($kv in $existingMap.GetEnumerator()) {
        $outLines += "$($kv.Key)=$($kv.Value)"
    }
    [System.IO.File]::WriteAllLines($DevVarsPath, $outLines, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "[완료] 로컬 .dev.vars에 $($entered.Count)개 키를 저장했습니다." -ForegroundColor Green
}

if ($Target -in @("both", "remote")) {
    $tmpJson = [System.IO.Path]::Combine(
        [System.IO.Path]::GetTempPath(),
        "wrangler-secrets-$([guid]::NewGuid().ToString('N')).json"
    )
    Push-Location $RootDir
    try {
        $jsonPayload = $entered | ConvertTo-Json -Depth 2
        [System.IO.File]::WriteAllText($tmpJson, $jsonPayload, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "원격 시크릿 일괄 업로드 중: $($entered.Count)개 키 -> $WorkerName" -ForegroundColor Cyan
        & npx wrangler secret bulk $tmpJson --name $WorkerName
        if ($LASTEXITCODE -ne 0) {
            throw "wrangler secret bulk 실패"
        }
        Write-Host "[완료] 원격 Cloudflare Worker($WorkerName)에 시크릿 등록을 완료했습니다." -ForegroundColor Green
    } finally {
        if (Test-Path $tmpJson) {
            Remove-Item -LiteralPath $tmpJson -Force -ErrorAction SilentlyContinue
        }
        Pop-Location
    }

    if ($entered.ContainsKey("TELEGRAM_BOT_TOKEN")) {
        $ans = Read-Host "텔레그램 웹훅($($WorkerUrl.TrimEnd('/'))/webhook/telegram)을 지금 바로 등록할까요? (y/N)"
        if ($ans -match '^(y|yes)$') {
            $webhookBody = @{
                url             = "$($WorkerUrl.TrimEnd('/'))/webhook/telegram"
                allowed_updates = @("message", "callback_query")
            }
            if ($entered.ContainsKey("TELEGRAM_WEBHOOK_SECRET")) {
                $webhookBody.secret_token = $entered["TELEGRAM_WEBHOOK_SECRET"]
            }
            $resp = Invoke-RestMethod `
                -Uri "https://api.telegram.org/bot$($entered['TELEGRAM_BOT_TOKEN'])/setWebhook" `
                -Method Post `
                -ContentType "application/json" `
                -Body ($webhookBody | ConvertTo-Json)
            Write-Host "Telegram setWebhook 결과: $($resp | ConvertTo-Json -Compress)" -ForegroundColor Green
        }
    }
}

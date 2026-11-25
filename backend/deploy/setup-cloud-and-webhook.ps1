param(
    [Parameter(Mandatory = $true)]
    [string]$ProjectId,

    [Parameter(Mandatory = $true)]
    [string]$CloudRunUrl,

    [string]$Region = "asia-northeast3",
    [string]$CrawlAdminToken = "",
    [string]$TelegramBotToken = "",
    [string]$TelegramWebhookSecret = ""
)

$ErrorActionPreference = "Stop"

Write-Host "1. Cloud Scheduler 주간 정기 수집 작업 등록 (매주 월요일 03:00 KST)..." -ForegroundColor Cyan
$crawlHeaders = "Content-Type=application/json"
if ($CrawlAdminToken) {
    $crawlHeaders += ",X-Crawl-Token=$CrawlAdminToken"
}

gcloud scheduler jobs create http eduguide-weekly-crawl `
    --project=$ProjectId `
    --location=$Region `
    --schedule="0 3 * * 1" `
    --time-zone="Asia/Seoul" `
    --uri="$($CloudRunUrl.TrimEnd('/'))/api/crawl/run" `
    --http-method=POST `
    --headers=$crawlHeaders `
    --message-body='{"dry_run": false, "max_docs_per_agency": 5}'

if ($TelegramBotToken) {
    Write-Host "2. 텔레그램 양방향 웹훅 등록 중..." -ForegroundColor Cyan
    $webhookUrl = "$($CloudRunUrl.TrimEnd('/'))/webhook/telegram"
    $body = @{
        url             = $webhookUrl
        allowed_updates = @("message", "callback_query")
    }
    if ($TelegramWebhookSecret) {
        $body.secret_token = $TelegramWebhookSecret
    }

    $resp = Invoke-RestMethod `
        -Uri "https://api.telegram.org/bot$TelegramBotToken/setWebhook" `
        -Method Post `
        -ContentType "application/json" `
        -Body ($body | ConvertTo-Json)

    Write-Host "Telegram setWebhook 응답: $($resp | ConvertTo-Json -Compress)" -ForegroundColor Green
}
else {
    Write-Host "TELEGRAM_BOT_TOKEN이 비어 있어 웹훅 등록을 건너뜁니다." -ForegroundColor Yellow
}

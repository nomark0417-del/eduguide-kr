"""D1 일괄 적재 재시도(지수 백오프·지터)와 오류 진단 로깅 검증."""

import asyncio
import json

import httpx

from app.cli.bulk_sync_d1 import (
    DEFAULT_RETRY_MAX_ATTEMPTS,
    RETRYABLE_STATUS_CODES,
    RetryPolicy,
    _request_with_retry,
    compute_retry_delay,
    describe_response_for_log,
    parse_args,
    run_bulk_sync,
)
from app.crawlers.portal_crawler import DiscoveredGuidelineFile, PortalCrawler
from tests.test_bulk_sync import _make_sample_hwpx_bytes


def _sample_hwpx_bytes() -> bytes:
    return _make_sample_hwpx_bytes("재시도 검증용 문서")


async def fake_ordinances(**kwargs):
    return []

CF_503_HTML = """<!DOCTYPE html>
<html lang="en-US"><head><title>Error 1102</title></head>
<body><h1>Error 1102</h1><p>Worker exceeded resource limits</p>
<script>var x = "noise";</script></body></html>"""


def test_retry_delay_grows_exponentially_and_is_bounded():
    policy = RetryPolicy(max_attempts=6, base_delay=2.0, max_delay=30.0, jitter_ratio=0.5)

    # rand() 고정: 지터 중앙값(±0)으로 두면 순수 지수 백오프가 보인다.
    mid = lambda: 0.5  # noqa: E731
    delays = [compute_retry_delay(attempt, policy, rand=mid) for attempt in range(1, 7)]
    assert delays == [2.0, 4.0, 8.0, 16.0, 30.0, 30.0]

    # 지터 폭: ±50% 범위 안에서만 흔들리고 상한 max_delay를 넘지 않는다.
    low = compute_retry_delay(3, policy, rand=lambda: 0.0)
    high = compute_retry_delay(3, policy, rand=lambda: 1.0)
    assert low == 4.0
    assert high == 12.0
    capped = compute_retry_delay(6, policy, rand=lambda: 1.0)
    assert capped == policy.max_delay


def test_retry_delay_honours_retry_after_header_value():
    policy = RetryPolicy(max_attempts=6, base_delay=2.0, max_delay=30.0, jitter_ratio=0.5)
    # Retry-After 12초 > 계산된 2초 → 12초 이상 기다린다.
    assert compute_retry_delay(1, policy, retry_after=12, rand=lambda: 0.5) == 12.0
    # Retry-After 가 상한을 넘으면 상한까지만 기다린다.
    assert compute_retry_delay(1, policy, retry_after=600, rand=lambda: 0.5) == 30.0


def test_describe_response_for_log_summarizes_cloudflare_html_error():
    resp = httpx.Response(
        503,
        text=CF_503_HTML,
        headers={
            "content-type": "text/html; charset=UTF-8",
            "cf-ray": "8f2c1d3e4f5a6b7c-ICN",
            "server": "cloudflare",
            "retry-after": "7",
        },
        request=httpx.Request("POST", "https://worker.test/api/admin/guidelines/bulk-upsert"),
    )
    detail = describe_response_for_log(resp)
    assert "HTTP 503" in detail
    assert "cf-ray=8f2c1d3e4f5a6b7c-ICN" in detail
    assert "server=cloudflare" in detail
    assert "CF오류코드=1102" in detail
    assert "Worker exceeded resource limits" in detail
    assert "retry-after=7s" in detail
    # HTML 태그·스크립트는 남기지 않는다.
    assert "<script>" not in detail and "<h1>" not in detail
    assert len(detail) < 600


def test_describe_response_for_log_redacts_token_like_values():
    resp = httpx.Response(
        500,
        text='{"detail":"bad","X-Crawl-Token":"super-secret-value","token=abc123"}',
        headers={"content-type": "application/json"},
        request=httpx.Request("POST", "https://worker.test/api/admin/guidelines/bulk-upsert"),
    )
    detail = describe_response_for_log(resp)
    assert "super-secret-value" not in detail
    assert "abc123" not in detail


def test_request_with_retry_retries_transient_503_then_succeeds(monkeypatch):
    sleeps = []
    calls = {"n": 0}

    async def fake_sleep(seconds):
        sleeps.append(seconds)

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(
                503,
                text=CF_503_HTML,
                headers={"content-type": "text/html", "cf-ray": "abc123-ICN"},
            )
        return httpx.Response(200, json={"upserted": 5})

    monkeypatch.setattr("app.cli.bulk_sync_d1.aio_sleep", fake_sleep)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await _request_with_retry(
                client,
                "POST",
                "https://worker.test/api/admin/guidelines/bulk-upsert",
                headers={"X-Crawl-Token": "test-secret"},
                json_body={"documents": []},
                policy=RetryPolicy(max_attempts=4, base_delay=1.0, max_delay=8.0),
                batch_label="배치 1/1",
            )

    resp = asyncio.run(_run())
    assert resp.status_code == 200
    assert calls["n"] == 3
    assert len(sleeps) == 2
    # 지수 백오프: 1번째 대기(0.5~1.5초) < 2번째 대기(1.0~3.0초)
    assert 0.5 <= sleeps[0] <= 1.5
    assert 1.0 <= sleeps[1] <= 3.0
    assert all(seconds <= 8.0 for seconds in sleeps)


def test_request_with_retry_returns_last_response_after_exhausting_attempts(monkeypatch):
    calls = {"n": 0}

    async def fake_sleep(_seconds):
        return None

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(503, text=CF_503_HTML, headers={"content-type": "text/html"})

    monkeypatch.setattr("app.cli.bulk_sync_d1.aio_sleep", fake_sleep)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await _request_with_retry(
                client,
                "POST",
                "https://worker.test/api/admin/guidelines/bulk-upsert",
                json_body={"documents": []},
                policy=RetryPolicy(max_attempts=DEFAULT_RETRY_MAX_ATTEMPTS, base_delay=0.01),
            )

    resp = asyncio.run(_run())
    assert resp.status_code == 503
    assert 503 in RETRYABLE_STATUS_CODES
    assert calls["n"] == DEFAULT_RETRY_MAX_ATTEMPTS


def test_request_with_retry_retries_network_errors(monkeypatch):
    calls = {"n": 0}

    async def fake_sleep(_seconds):
        return None

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            raise httpx.ConnectError("connection reset by peer", request=request)
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr("app.cli.bulk_sync_d1.aio_sleep", fake_sleep)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await _request_with_retry(
                client,
                "POST",
                "https://worker.test/api/admin/guidelines/bulk-upsert",
                json_body={"documents": []},
                policy=RetryPolicy(max_attempts=3, base_delay=0.01),
            )

    resp = asyncio.run(_run())
    assert resp.status_code == 200
    assert calls["n"] == 2


def test_parse_args_exposes_retry_tuning_flags():
    defaults = parse_args([])
    assert defaults.retry_max_attempts == DEFAULT_RETRY_MAX_ATTEMPTS
    assert defaults.retry_base_delay == 2.0
    assert defaults.retry_max_delay == 30.0
    assert defaults.write_start_jitter_seconds == 0.0

    custom = parse_args(
        [
            "--retry-max-attempts",
            "8",
            "--retry-base-delay",
            "1.5",
            "--retry-max-delay",
            "45",
            "--write-start-jitter-seconds",
            "25",
        ]
    )
    assert custom.retry_max_attempts == 8
    assert custom.retry_base_delay == 1.5
    assert custom.retry_max_delay == 45
    assert custom.write_start_jitter_seconds == 25


def test_run_bulk_sync_keeps_going_after_one_failed_batch_and_exits_nonzero(monkeypatch):
    """한 배치가 재시도를 모두 소진해도 나머지 배치는 적재하고, 종료 코드로 실패를 알린다."""

    hwpx_bytes = _sample_hwpx_bytes()
    items = [
        DiscoveredGuidelineFile(
            agency_id="moe",
            board_url="https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316",
            board_name="교육부 공개 자료실",
            title=f"신규 문서 {idx}",
            file_url=f"https://www.moe.go.kr/upload/new_{idx}.hwpx",
            file_format="hwpx",
            file_name=f"new_{idx}.hwpx",
        )
        for idx in range(1, 5)
    ]

    attempts = {"batch1": 0, "batch2": 0}
    accepted_docs = []

    async def fake_discover(self, **kwargs):
        return items, [], []

    async def fake_download(self, file_url, fallback_format="", max_file_bytes=0, referer="", client=None):
        idx = file_url.rsplit("_", 1)[-1].split(".")[0]
        return hwpx_bytes, f"sha000{idx}", f"new_{idx}.hwpx", "hwpx"

    async def fake_sleep(_seconds):
        return None

    def worker_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/health":
            return httpx.Response(200, json={"status": "ok", "modes": {"r2": "unconfigured"}})
        if path == "/api/guidelines":
            return httpx.Response(200, json=[])
        if path == "/api/admin/guidelines/bulk-upsert":
            payload = json.loads(request.content.decode("utf-8"))
            names = [doc.get("fileName") for doc in payload.get("documents", [])]
            failing = {"new_1.hwpx", "new_2.hwpx"} & set(names)
            if failing:
                attempts["batch1"] += 1
                return httpx.Response(
                    503,
                    text=CF_503_HTML,
                    headers={"content-type": "text/html", "cf-ray": "deadbeef-ICN"},
                )
            attempts["batch2"] += 1
            accepted_docs.extend(names)
            return httpx.Response(
                200,
                json={"upserted": len(names), "supersededCount": 0, "rejected": [], "totalDocs": 4},
            )
        return httpx.Response(404)

    monkeypatch.setenv("CRAWL_ADMIN_TOKEN", "test-secret")
    monkeypatch.setattr("app.cli.bulk_sync_d1.aio_sleep", fake_sleep)
    monkeypatch.setattr(PortalCrawler, "discover_agency_files", fake_discover)
    monkeypatch.setattr(PortalCrawler, "download_file_with_meta", fake_download)
    monkeypatch.setattr("app.cli.bulk_sync_d1.fetch_education_ordinances", fake_ordinances)
    real_async_client = httpx.AsyncClient

    def patched_async_client(*args, **kwargs):
        if "transport" not in kwargs and "timeout" in kwargs:
            kwargs["transport"] = httpx.MockTransport(worker_handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr("app.cli.bulk_sync_d1.httpx.AsyncClient", patched_async_client)

    rc = asyncio.run(
        run_bulk_sync(
            worker_url="https://worker.test",
            agencies_arg="moe",
            max_pages=1,
            max_docs_per_agency=10,
            max_file_mb=25,
            batch_size=2,
            delay=0.0,
            dry_run=False,
            sync_ordinances=False,
            retry_policy=RetryPolicy(max_attempts=3, base_delay=0.01, max_delay=0.02),
        )
    )

    assert rc == 1  # 실패는 종료 코드로 드러난다
    assert attempts["batch1"] == 3  # 재시도를 모두 소진
    assert attempts["batch2"] == 1  # 다음 배치는 계속 적재
    assert sorted(accepted_docs) == ["new_3.hwpx", "new_4.hwpx"]

import argparse
import asyncio
import contextlib
import dataclasses
import datetime as dt
import inspect
import os
import random
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urlparse

import httpx

from app.crawlers.ordinance_crawler import fetch_education_ordinances
from app.crawlers.portal_crawler import (
    SUPPORTED_EXTENSIONS,
    BoardCrawlStat,
    DiscoveredGuidelineFile,
    PortalCrawler,
    extract_year_and_effective_date,
    is_preview_or_html_url,
)
from app.data.seed_catalog import AGENCIES, AGENCY_MAP
from app.models import (
    CrawlBatchSummary,
    DocumentSection,
    DocumentTable,
    EducationOrdinance,
    GuidelineDocument,
)
from app.parsers.document_extractor import ExtractedDocument, extract_document_bytes
from app.services.pipeline import build_sections_from_text, classify_category

KST_TZ = dt.timezone(dt.timedelta(hours=9))
DEFAULT_WORKER_URL = "https://eduguide-kr.nomark0417.workers.dev"

# Cloudflare Edge/D1 는 샤드가 동시에 쓰기를 몰릴 때 간헐적으로 5xx(HTML 오류 페이지)를 돌려줍니다.
# 아래 상태 코드는 같은 요청을 다시 보내면 성공할 수 있는 일시적 오류로 취급합니다.
RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})
DEFAULT_RETRY_MAX_ATTEMPTS = 6
DEFAULT_RETRY_BASE_DELAY_SECONDS = 2.0
DEFAULT_RETRY_MAX_DELAY_SECONDS = 30.0
DEFAULT_RETRY_JITTER_RATIO = 0.5
ERROR_PREVIEW_CHARS = 220

aio_sleep = asyncio.sleep


@dataclasses.dataclass(frozen=True)
class RetryPolicy:
    """D1 일괄 적재 재시도 정책 (지수 백오프 + 지터)."""

    max_attempts: int = DEFAULT_RETRY_MAX_ATTEMPTS
    base_delay: float = DEFAULT_RETRY_BASE_DELAY_SECONDS
    max_delay: float = DEFAULT_RETRY_MAX_DELAY_SECONDS
    jitter_ratio: float = DEFAULT_RETRY_JITTER_RATIO

    def normalized(self) -> "RetryPolicy":
        return RetryPolicy(
            max_attempts=max(1, int(self.max_attempts)),
            base_delay=max(0.0, float(self.base_delay)),
            max_delay=max(0.0, float(self.max_delay)),
            jitter_ratio=min(1.0, max(0.0, float(self.jitter_ratio))),
        )


def compute_retry_delay(
    attempt: int,
    policy: RetryPolicy,
    retry_after: Optional[float] = None,
    rand: Optional[Any] = None,
) -> float:
    """지수 백오프(2^n)에 ±jitter_ratio 비율의 지터를 더한 대기 시간(초)을 계산합니다.

    - 상한 max_delay 는 지터를 더한 뒤에도 넘지 않습니다(폭주 방지).
    - 응답 헤더 Retry-After 가 있으면 그 값 이상으로 기다립니다(상한 적용).
    """
    pol = policy.normalized()
    step = max(1, int(attempt))
    raw = min(pol.max_delay, pol.base_delay * (2 ** (step - 1)))
    span = raw * pol.jitter_ratio
    rng = rand if callable(rand) else random.random
    delay = (raw - span) + (2 * span * rng())
    if retry_after is not None and retry_after > 0:
        delay = max(delay, min(float(retry_after), pol.max_delay))
    return round(max(0.0, min(pol.max_delay, delay)), 3)


def _parse_retry_after(resp: httpx.Response) -> Optional[float]:
    """Retry-After 헤더를 초 단위 숫자로 해석합니다(HTTP-date 형식은 무시)."""
    raw = (resp.headers.get("retry-after") or "").strip()
    if not raw:
        return None
    try:
        seconds = float(raw)
    except ValueError:
        return None
    return seconds if seconds >= 0 else None


def _redact_secrets(text: str) -> str:
    """로그에 남기기 전 토큰/시크릿으로 보이는 값을 가립니다."""
    keyed = re.sub(
        r'(?i)("[a-z0-9_-]*(?:token|secret|authorization|api[_-]?key)[a-z0-9_-]*"\s*:\s*")[^"]*"',
        r'\1***"',
        text,
    )
    return re.sub(
        r"(?i)\b((?:x-crawl-token|crawl_admin_token|token|secret|authorization|api[_-]?key)\s*[:=]\s*)[^\s\"',;}]+",
        r"\1***",
        keyed,
    )


def _summarize_error_body(resp: httpx.Response) -> str:
    """Cloudflare 오류 페이지(HTML)에서 원인 파악에 필요한 최소 정보만 남깁니다."""
    try:
        body = resp.text or ""
    except Exception:  # noqa: BLE001 - 본문 디코딩 실패는 요약에서 무시
        return "(본문 읽기 실패)"
    snippet = body[:8000]
    content_type = (resp.headers.get("content-type") or "").lower()
    if "html" in content_type or snippet.lstrip().lower().startswith("<!doctype"):
        title_match = re.search(r"<title[^>]*>(.*?)</title>", snippet, re.IGNORECASE | re.DOTALL)
        title = re.sub(r"\s+", " ", title_match.group(1)).strip() if title_match else ""
        code_match = re.search(
            r"(?:error(?:\s*code)?|cloudflare error|cause)[^0-9]{0,20}(\d{3,4})",
            snippet,
            re.IGNORECASE,
        )
        code = code_match.group(1) if code_match else ""
        text = re.sub(r"<script\b.*?</script>|<style\b.*?</style>", " ", snippet, flags=re.IGNORECASE | re.DOTALL)
        text = re.sub(r"<[^>]+>", " ", text)
        text = re.sub(r"\s+", " ", text).strip()
        parts = []
        if code:
            parts.append(f"CF오류코드={code}")
        if title:
            parts.append(f"title={title}")
        if text:
            parts.append(f"본문={text[:ERROR_PREVIEW_CHARS]}")
        return " · ".join(parts) or "(HTML 본문 요약 없음)"
    compact = re.sub(r"\s+", " ", snippet).strip()
    return compact[:ERROR_PREVIEW_CHARS] or "(본문 없음)"


def describe_response_for_log(resp: httpx.Response) -> str:
    """상태 코드·CF-Ray·서버·본문 요약을 한 줄 디버깅 문자열로 만듭니다(시크릿은 가림)."""
    headers = resp.headers
    fields = [f"HTTP {resp.status_code}"]
    cf_ray = headers.get("cf-ray")
    if cf_ray:
        fields.append(f"cf-ray={cf_ray}")
    server = headers.get("server")
    if server:
        fields.append(f"server={server}")
    content_type = (headers.get("content-type") or "").split(";")[0].strip()
    if content_type:
        fields.append(f"content-type={content_type}")
    retry_after = _parse_retry_after(resp)
    if retry_after is not None:
        fields.append(f"retry-after={retry_after:g}s")
    summary = _redact_secrets(_summarize_error_body(resp))
    fields.append(summary)
    return " · ".join(fields)


async def _request_with_retry(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    headers: Optional[Dict[str, str]] = None,
    json_body: Optional[Dict[str, Any]] = None,
    content: Optional[bytes] = None,
    policy: Optional[RetryPolicy] = None,
    batch_label: str = "",
) -> httpx.Response:
    """일시적 오류(429/500/502/503/504·네트워크)를 지수 백오프+지터로 재시도합니다.

    마지막 시도의 응답(또는 예외)을 그대로 돌려주므로 호출부가 상태 코드를 판단합니다.
    """
    pol = (policy or RetryPolicy()).normalized()
    last_resp: Optional[httpx.Response] = None
    last_exc: Optional[Exception] = None
    label = batch_label or f"{method} {url}"
    for attempt in range(1, pol.max_attempts + 1):
        try:
            resp = await client.request(
                method,
                url,
                headers=headers,
                json=json_body,
                content=content,
            )
        except httpx.RequestError as exc:
            last_exc = exc
            last_resp = None
            if attempt >= pol.max_attempts:
                break
            wait_sec = compute_retry_delay(attempt, pol)
            print(
                f"[재시도 대기] {label} 네트워크 오류({type(exc).__name__}: {exc})로 "
                f"{wait_sec:.1f}초 후 재시도 ({attempt}/{pol.max_attempts})",
                flush=True,
            )
            await aio_sleep(wait_sec)
            continue

        last_exc = None
        last_resp = resp
        retryable = resp.status_code in RETRYABLE_STATUS_CODES
        if not retryable or attempt >= pol.max_attempts:
            if retryable:
                print(
                    f"[재시도 소진] {label} · 시도 {attempt}/{pol.max_attempts} · "
                    f"{describe_response_for_log(resp)}",
                    flush=True,
                )
            return resp
        wait_sec = compute_retry_delay(
            attempt, pol, retry_after=_parse_retry_after(resp)
        )
        print(
            f"[재시도 대기] {label} · 시도 {attempt}/{pol.max_attempts} · "
            f"{describe_response_for_log(resp)} · {wait_sec:.1f}초 후 재시도",
            flush=True,
        )
        await aio_sleep(wait_sec)

    if last_resp is not None:
        return last_resp
    assert last_exc is not None
    raise last_exc


def _compute_next_daily_kst_0300(now_kst: dt.datetime) -> str:
    target = now_kst if now_kst.hour < 3 else (now_kst + dt.timedelta(days=1))
    return f"{target.strftime('%Y-%m-%d')} 03:00 KST"


def filter_agencies_csv(requested_agencies: str, shard_agencies: str) -> str:
    """Intersect user-requested agencies CSV (or 'all') with a Matrix shard's agency list."""
    shard_list = [x.strip() for x in (shard_agencies or "").split(",") if x.strip()]
    req_clean = (requested_agencies or "").strip()
    if not req_clean or req_clean.lower() == "all":
        return ",".join(shard_list)
    req_set = {x.strip() for x in req_clean.split(",") if x.strip()}
    matched = [aid for aid in shard_list if aid in req_set]
    return ",".join(matched)


def _sanitize_utf8(value: str) -> str:
    """Strip unpaired UTF-16 surrogates and NUL characters so JSON UTF-8 encoding never fails."""
    if not value:
        return ""
    return re.sub(r"[\ud800-\udfff\x00]", "", value)


def _clean_post_title_with_file(raw_title: str, file_name: str) -> str:
    """Strip board badge prefixes and append a concise file differentiator if distinct from the title."""
    cleaned = re.sub(r"^(?:\[?(?:NEW|공지|중요|필독)\]?\s+)+", "", raw_title, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return file_name

    stem = Path(file_name).stem
    stem_clean = re.sub(r"[_\-]+", " ", stem).strip()
    stem_tokens = [
        tok
        for tok in re.findall(r"[가-힣A-Za-z0-9]{2,}", stem_clean)
        if not re.fullmatch(r"20\d{2}|붙임\d*|별첨\d*|서식\d*|자료\d*", tok)
    ]
    title_compact = re.sub(r"\s+", "", cleaned).lower()
    distinct = [
        t
        for t in stem_tokens
        if t.lower() not in title_compact and re.search(r"[가-힣]{2,}", t)
    ]
    if distinct and len(stem_clean) >= 3:
        suffix = stem_clean[:28].rstrip()
        if len(stem_clean) > 28:
            suffix = suffix + "…"
        if suffix.lower() not in cleaned.lower():
            return f"{cleaned} — {suffix}"
    return cleaned


def _build_clean_summary(clean_text: str, raw_sections: List[DocumentSection], fallback_title: str) -> str:
    """Build an informative prose summary across clean lines, skipping cover/TOC dot noise."""
    parts: List[str] = []
    seen_parts: set[str] = set()
    total_len = 0

    for sec in raw_sections:
        for line in sec.content.splitlines():
            cand = re.sub(r"\s+", " ", line).strip()
            if len(cand) < 10:
                continue
            if "…" in cand and len(re.sub(r"[\s…·.\-_0-9]+", "", cand)) < 18:
                continue
            if cand in seen_parts:
                continue
            seen_parts.add(cand)
            parts.append(cand)
            total_len += len(cand) + 1
            if total_len >= 240:
                return _sanitize_utf8(" ".join(parts))[:240]

    if parts:
        return _sanitize_utf8(" ".join(parts))[:240]

    for line in clean_text.splitlines():
        cand = re.sub(r"\s+", " ", line).strip()
        if len(cand) >= 12 and "…" not in cand:
            return _sanitize_utf8(cand)[:240]

    summary_source = re.sub(r"\s+", " ", clean_text).strip()
    return _sanitize_utf8(summary_source or fallback_title)[:240]


def build_guideline_document_from_bytes(
    item: DiscoveredGuidelineFile,
    raw_bytes: bytes,
    sha_short: str,
    detected_name: Optional[str],
    detected_fmt: str,
    existing_id: Optional[str] = None,
) -> GuidelineDocument:
    """Extract HWP/HWPX/PDF full text + tables and construct a D1-ready GuidelineDocument."""
    resolved_fmt = detected_fmt.lower().lstrip(".")
    if resolved_fmt not in {"hwpx", "hwp", "pdf"}:
        raise ValueError(f"지원하지 않는 문서 포맷입니다: {detected_fmt}")

    file_name = _sanitize_utf8(Path((detected_name or item.file_name).strip()).name)
    if not any(file_name.lower().endswith(ext) for ext in SUPPORTED_EXTENSIONS):
        file_name = f"{file_name.rstrip('.')}.{resolved_fmt}"
    raw_title = _sanitize_utf8(item.title or "") or file_name
    safe_title = _clean_post_title_with_file(raw_title, file_name)

    try:
        extracted = extract_document_bytes(raw_bytes, resolved_fmt)
        clean_text = _sanitize_utf8(extracted.text)
        text_extracted = bool(clean_text.strip())
        extract_err = ""
    except Exception as exc:
        extracted = ExtractedDocument(
            text="",
            tables=[],
            page_count=1,
            engine=f"{resolved_fmt}-metadata-fallback",
        )
        clean_text = ""
        text_extracted = False
        extract_err = _sanitize_utf8(str(exc)).strip()[:80]

    year, effective_date = extract_year_and_effective_date(
        safe_title or file_name,
        clean_text,
    )
    category = classify_category(f"{safe_title} {file_name}", clean_text)
    agency_meta = AGENCY_MAP.get(item.agency_id, {})
    agency_name = str(agency_meta.get("name") or item.agency_id)
    agency_short = str(agency_meta.get("shortName") or item.agency_id)
    doc_id = existing_id or f"{item.agency_id}-{year}-{sha_short}"

    doc_tables: List[DocumentTable] = [
        DocumentTable(
            caption=_sanitize_utf8(tbl.caption),
            headers=[_sanitize_utf8(h) for h in tbl.headers[:12]],
            rows=[[_sanitize_utf8(cell) for cell in row[:12]] for row in tbl.rows[:20]],
        )
        for tbl in extracted.tables[:4]
    ]

    if text_extracted:
        raw_sections = build_sections_from_text(
            doc_id, safe_title, clean_text, doc_tables
        )
        sections = [
            DocumentSection(
                id=sec.id,
                clauseNumber=_sanitize_utf8(sec.clause_number),
                title=_sanitize_utf8(sec.title),
                page=sec.page,
                content=_sanitize_utf8(sec.content)[:2500],
                table=sec.table,
            )
            for sec in raw_sections[:10]
        ]
        summary = _build_clean_summary(clean_text, sections, safe_title)
    elif extracted.engine == "pypdf-font-encoded-pdf":
        fallback_msg = _sanitize_utf8(
            "본 PDF는 인쇄용 특수 폰트 인코딩(ToUnicode 미포함)으로 제작되어 자동 텍스트 추출이 제한됩니다. "
            "'2. PDF 변환본 미리보기' 탭 또는 '원본 다운로드'로 원문을 정상 열람하실 수 있습니다."
        )
        sections = [
            DocumentSection(
                id=f"{doc_id}-s1",
                clauseNumber="PDF 원문 열람 안내",
                title=safe_title,
                page=1,
                content=fallback_msg,
                table=doc_tables[0] if doc_tables else None,
            )
        ]
        summary = fallback_msg
    else:
        reason_note = f" (추출 제한: {extract_err})" if extract_err else ""
        fallback_msg = _sanitize_utf8(
            f"{agency_name} 공개 자료실({item.board_name})에서 수집한 {year}년 "
            f"{category} 원문 파일({file_name})입니다.{reason_note}"
        )
        sections = [
            DocumentSection(
                id=f"{doc_id}-s1",
                clauseNumber="공개 원문 안내",
                title=safe_title,
                page=1,
                content=fallback_msg,
                table=doc_tables[0] if doc_tables else None,
            )
        ]
        summary = fallback_msg[:240]

    now_kst = dt.datetime.now(KST_TZ)
    return GuidelineDocument(
        id=doc_id,
        title=safe_title,
        agencyId=item.agency_id,
        category=category,
        year=year,
        effectiveDate=effective_date,
        status="active",
        fileFormat=resolved_fmt,
        fileName=file_name,
        fileSizeKB=max(1, round(len(raw_bytes) / 1024)),
        pageCount=max(1, extracted.page_count),
        textExtracted=text_extracted,
        pdfConverted=(resolved_fmt == "pdf"),
        extractionEngine=extracted.engine,
        gcsPath=f"d1://eduguide-db/python-bulk/{doc_id}",
        pdfGcsPath=item.file_url if resolved_fmt == "pdf" else None,
        sha256Short=sha_short,
        collectedAt=now_kst.strftime("%Y-%m-%d %H:%M KST"),
        sourceChannel=item.source_channel,
        sourceUrl=item.file_url,
        sourceBoardName=_sanitize_utf8(item.board_name),
        summary=summary,
        tags=[agency_short, category, resolved_fmt.upper(), "Python본문수집"],
        sections=sections,
    )


def _content_type_for_format(file_format: str) -> str:
    fmt = file_format.lower().lstrip(".")
    if fmt == "pdf":
        return "application/pdf"
    if fmt == "hwpx":
        return "application/vnd.hancom.hwpx"
    return "application/x-hwp"


async def _upload_binary_to_r2(
    client: httpx.AsyncClient,
    base_url: str,
    admin_token: str,
    doc_id: str,
    raw_bytes: bytes,
    file_format: str,
    retry_policy: Optional[RetryPolicy] = None,
) -> Tuple[bool, str]:
    resp = await _request_with_retry(
        client,
        "PUT",
        f"{base_url}/api/admin/files/{quote(doc_id, safe='')}?kind=original",
        headers={
            "Content-Type": _content_type_for_format(file_format),
            "X-Crawl-Token": admin_token,
        },
        content=raw_bytes,
        policy=retry_policy,
        batch_label=f"R2 업로드 {doc_id}",
    )
    if resp.status_code == 200:
        return True, ""
    return False, describe_response_for_log(resp)


async def _post_bulk_upsert_with_retry(
    client: httpx.AsyncClient,
    url: str,
    admin_token: str,
    payload: Dict[str, Any],
    max_attempts: int = DEFAULT_RETRY_MAX_ATTEMPTS,
    batch_label: str = "",
    retry_policy: Optional[RetryPolicy] = None,
) -> httpx.Response:
    """관리자 API(JSON POST)를 재시도 정책과 함께 호출합니다."""
    policy = retry_policy or RetryPolicy()
    if max_attempts != DEFAULT_RETRY_MAX_ATTEMPTS:
        policy = RetryPolicy(
            max_attempts=max_attempts,
            base_delay=policy.base_delay,
            max_delay=policy.max_delay,
            jitter_ratio=policy.jitter_ratio,
        )
    return await _request_with_retry(
        client,
        "POST",
        url,
        headers={
            "Content-Type": "application/json",
            "X-Crawl-Token": admin_token,
        },
        json_body=payload,
        policy=policy,
        batch_label=batch_label,
    )


async def sync_ordinances_to_worker(
    client: httpx.AsyncClient,
    base_url: str,
    admin_token: str,
    ordinances: List[EducationOrdinance],
    chunk_size: int = 100,
    retry_policy: Optional[RetryPolicy] = None,
) -> Tuple[int, int]:
    """Upload collected education ordinances in chunks <= 100 to /api/admin/ordinances/bulk-upsert."""
    if not ordinances:
        return 0, 0
    step = max(1, min(100, chunk_size))
    total_chunks = (len(ordinances) + step - 1) // step
    total_upserted = 0
    total_rejected = 0
    for idx in range(total_chunks):
        chunk = ordinances[idx * step : (idx + 1) * step]
        payload = {
            "ordinances": [
                o.model_dump(by_alias=True, exclude_none=True) for o in chunk
            ]
        }
        resp = await _post_bulk_upsert_with_retry(
            client,
            f"{base_url}/api/admin/ordinances/bulk-upsert",
            admin_token,
            payload,
            batch_label=f"자치법규 배치 {idx + 1}/{total_chunks}",
            retry_policy=retry_policy,
        )
        resp.raise_for_status()
        res_json = resp.json()
        total_upserted += int(res_json.get("upserted", 0))
        total_rejected += len(res_json.get("rejected") or [])
    return total_upserted, total_rejected


async def run_bulk_sync(
    worker_url: str,
    agencies_arg: str,
    max_pages: int,
    max_docs_per_agency: int,
    max_file_mb: int,
    batch_size: int,
    delay: float,
    dry_run: bool,
    upgrade_metadata_only: bool = True,
    upload_r2: str = "auto",
    backfill_r2: bool = False,
    force_reextract: bool = False,
    sync_ordinances: bool = True,
    download_concurrency: int = 8,
    agency_concurrency: int = 8,
    board_concurrency: int = 3,
    skip_batch_summary: bool = False,
    finalize_only: bool = False,
    shard_agencies: str = "",
    retry_policy: Optional[RetryPolicy] = None,
    write_start_jitter_seconds: float = 0.0,
) -> int:
    retry_policy = (retry_policy or RetryPolicy()).normalized()
    base_url = worker_url.rstrip("/")
    admin_token = os.environ.get("CRAWL_ADMIN_TOKEN", "").strip()
    if not dry_run and not admin_token:
        print(
            "[오류] CRAWL_ADMIN_TOKEN 환경변수가 필요합니다. scripts\\run-python-bulk-crawl.ps1를 사용하세요.",
            file=sys.stderr,
        )
        return 1

    effective_agencies_arg = agencies_arg
    if shard_agencies.strip() and not finalize_only:
        effective_agencies_arg = filter_agencies_csv(agencies_arg, shard_agencies)
        if not effective_agencies_arg:
            print(
                f"[안내] 현재 샤드({shard_agencies})에 일치하는 대상 기관이 없어 건너뜁니다.",
                flush=True,
            )
            return 0

    if effective_agencies_arg.strip().lower() in ("", "all"):
        target_agency_ids = [str(a["id"]) for a in AGENCIES]
    else:
        valid_ids = {str(a["id"]) for a in AGENCIES}
        target_agency_ids = [
            x.strip() for x in effective_agencies_arg.split(",") if x.strip() in valid_ids
        ]
        if not target_agency_ids:
            print(f"[오류] 유효한 기관 ID가 없습니다: {effective_agencies_arg}", file=sys.stderr)
            return 1

    print(
        f"=== Python 대량 본문 수집 및 D1 동기화 시작 "
        f"(대상 {len(target_agency_ids)}개 기관, 게시판당 최대 {max_pages}p, 기관당 {max_docs_per_agency}건, dryRun={dry_run}, finalizeOnly={finalize_only}) ===",
        flush=True,
    )

    existing_by_url: Dict[str, Dict[str, str]] = {}
    existing_agency_ids: set[str] = set()
    metadata_only_docs: List[Dict[str, Any]] = []
    r2_backfill_candidates: List[Dict[str, Any]] = []
    r2_enabled = upload_r2 == "always"

    async with httpx.AsyncClient(timeout=25.0) as client:
        if upload_r2 == "auto" and not dry_run:
            try:
                hr = await client.get(f"{base_url}/health")
                if hr.status_code == 200:
                    modes = hr.json().get("modes") or {}
                    r2_enabled = modes.get("r2") == "live"
            except Exception as exc:
                print(f"[경고] /health R2 상태 조회 실패(건너뜀): {exc}", flush=True)

        try:
            r = await client.get(f"{base_url}/api/guidelines?activeOnly=false")
            if r.status_code == 200:
                for doc in r.json():
                    aid = str(doc.get("agencyId") or "").strip()
                    if aid:
                        existing_agency_ids.add(aid)
                    s_url = str(doc.get("sourceUrl") or "")
                    engine = str(doc.get("extractionEngine") or "")
                    gcs_path = str(doc.get("gcsPath") or "")
                    if s_url:
                        existing_by_url[s_url] = {
                            "id": str(doc.get("id") or ""),
                            "engine": engine,
                            "gcsPath": gcs_path,
                        }
                    if engine == "cf-workers-metadata-crawler" and s_url:
                        metadata_only_docs.append(doc)
                    if (
                        not gcs_path.startswith("r2://")
                        and gcs_path.startswith("d1://eduguide-db/")
                        and s_url.startswith("http")
                        and not is_preview_or_html_url(s_url)
                    ):
                        r2_backfill_candidates.append(doc)
            storage_detail = (
                f"R2백필후보 {len(r2_backfill_candidates)}건, R2={'live' if r2_enabled else 'off'}"
                if (r2_enabled or backfill_r2)
                else "저장모드=D1+원본프록시"
            )
            print(
                f"[사전 조회] 원격 D1 기존 문서 {len(existing_by_url)}건 확인 "
                f"(메타전용 {len(metadata_only_docs)}건, {storage_detail})",
                flush=True,
            )
        except Exception as exc:
            print(f"[경고] 원격 기존 문서 목록 조회 실패(계속 진행): {exc}", flush=True)

    crawler = PortalCrawler(timeout_seconds=15.0)
    ordinance_task: Optional[asyncio.Task[List[EducationOrdinance]]] = None
    if sync_ordinances and not dry_run:
        ordinance_task = asyncio.create_task(
            fetch_education_ordinances(
                agency_ids=target_agency_ids,
                max_pages=1,
                page_size=50,
            )
        )

    if finalize_only:
        discovered: List[DiscoveredGuidelineFile] = []
        blocked_urls: List[str] = []
        crawl_errors: List[str] = []
        board_stats: List[BoardCrawlStat] = []
    else:
        def _on_agency_done(aid: str, count: int, err_count: int) -> None:
            print(
                f"  [탐색 진행] {aid}: 첨부 {count}건 발견 (오류 {err_count}건)",
                flush=True,
            )

        known_fulltext_urls = (
            {
                url
                for url, meta in existing_by_url.items()
                if meta.get("engine") != "cf-workers-metadata-crawler"
            }
            if (not force_reextract and existing_by_url)
            else None
        )
        board_stats = []

        discover_kwargs: Dict[str, Any] = {
            "agency_ids": target_agency_ids,
            "max_docs_per_agency": max_docs_per_agency,
            "max_pages_per_board": max_pages,
            "delay_seconds": delay,
            "on_agency_done": _on_agency_done,
        }
        discover_sig = inspect.signature(crawler.discover_agency_files).parameters
        accepts_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in discover_sig.values()
        )
        if "agency_concurrency" in discover_sig or accepts_var_kw:
            discover_kwargs["agency_concurrency"] = max(1, min(18, agency_concurrency))
        if "board_concurrency" in discover_sig or accepts_var_kw:
            discover_kwargs["board_concurrency"] = max(1, min(6, board_concurrency))
        if known_fulltext_urls and ("existing_urls" in discover_sig or accepts_var_kw):
            discover_kwargs["existing_urls"] = known_fulltext_urls
        if "board_stats_out" in discover_sig or accepts_var_kw:
            discover_kwargs["board_stats_out"] = board_stats

        discovered, blocked_urls, crawl_errors = await crawler.discover_agency_files(
            **discover_kwargs
        )

    if not dry_run and upgrade_metadata_only and metadata_only_docs:
        discovered_urls = {item.file_url for item in discovered}
        queued_upgrades = 0
        target_set = set(target_agency_ids)
        for mdoc in metadata_only_docs:
            aid = str(mdoc.get("agencyId") or "").strip()
            s_url = str(mdoc.get("sourceUrl") or "").strip()
            if (
                aid in target_set
                and s_url
                and s_url not in discovered_urls
                and not is_preview_or_html_url(s_url)
            ):
                parsed = urlparse(s_url)
                origin_url = (
                    f"{parsed.scheme}://{parsed.netloc}/"
                    if parsed.scheme and parsed.netloc
                    else s_url
                )
                discovered.append(
                    DiscoveredGuidelineFile(
                        agency_id=aid,
                        board_url=origin_url,
                        board_name=str(mdoc.get("sourceBoardName") or f"{aid} 공개 자료실"),
                        title=str(mdoc.get("title") or mdoc.get("fileName") or "공개 지침"),
                        file_url=s_url,
                        file_format=str(mdoc.get("fileFormat") or "unknown"),
                        file_name=str(mdoc.get("fileName") or f"{aid}_guideline.pdf"),
                        source_channel=str(mdoc.get("sourceChannel") or "agency_portal"),
                    )
                )
                discovered_urls.add(s_url)
                queued_upgrades += 1
        if queued_upgrades > 0:
            print(
                f"[메타 보강 큐] 기존 cf-workers-metadata-crawler 문서 {queued_upgrades}건 직접 보강 대기열 추가",
                flush=True,
            )

    per_agency_disc: Dict[str, int] = {}
    for item in discovered:
        per_agency_disc[item.agency_id] = per_agency_disc.get(item.agency_id, 0) + 1

    print(
        f"[탐색 완료] 총 {len(discovered)}건 첨부파일 발견 "
        f"(차단 {len(blocked_urls)}건, 게시판 오류 {len(crawl_errors)}건)",
        flush=True,
    )
    for aid in target_agency_ids:
        print(f"  - {aid}: 발견 {per_agency_disc.get(aid, 0)}건", flush=True)

    if dry_run:
        if ordinance_task is not None and not ordinance_task.done():
            ordinance_task.cancel()
        return 0

    max_file_bytes = max(1, max_file_mb) * 1024 * 1024
    prepared_docs: List[GuidelineDocument] = []
    prepared_raw_bytes: Dict[str, Tuple[bytes, str]] = {}
    skipped_fulltext = 0
    skipped_unsupported = 0
    upgraded_candidates = 0
    download_errors = 0
    extracted_count = 0

    pending_downloads: List[Tuple[int, DiscoveredGuidelineFile, Optional[str]]] = []
    for item in discovered:
        existing_meta = existing_by_url.get(item.file_url)
        existing_id: Optional[str] = None
        if existing_meta:
            if (
                not force_reextract
                and existing_meta["engine"] != "cf-workers-metadata-crawler"
            ):
                skipped_fulltext += 1
                continue
            existing_id = existing_meta["id"]
            upgraded_candidates += 1
        pending_downloads.append((len(pending_downloads) + 1, item, existing_id))

    if pending_downloads:
        effective_concurrency = max(1, min(16, download_concurrency))
        dl_sem = asyncio.Semaphore(effective_concurrency)
        dl_sig = inspect.signature(crawler.download_file_with_meta).parameters
        supports_shared_client = "client" in dl_sig or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in dl_sig.values()
        )
        client_cm = (
            crawler._build_async_client(
                timeout=httpx.Timeout(30.0, connect=8.0),
                max_connections=max(16, effective_concurrency * 2),
            )
            if hasattr(crawler, "_build_async_client") and supports_shared_client
            else contextlib.nullcontext(None)
        )

        async def _download_and_extract(
            shared_client: Optional[httpx.AsyncClient],
            seq_idx: int,
            item: DiscoveredGuidelineFile,
            existing_id: Optional[str],
        ) -> Tuple[str, Optional[GuidelineDocument], Optional[bytes]]:
            async with dl_sem:
                dl_kwargs: Dict[str, Any] = {
                    "fallback_format": item.file_format,
                    "max_file_bytes": max_file_bytes,
                    "referer": item.board_url,
                }
                if supports_shared_client and shared_client is not None:
                    dl_kwargs["client"] = shared_client
                try:
                    raw_bytes, sha_short, detected_name, detected_fmt = (
                        await crawler.download_file_with_meta(
                            item.file_url,
                            **dl_kwargs,
                        )
                    )
                except Exception as exc:
                    print(
                        f"  [다운로드 실패 {seq_idx}/{len(pending_downloads)}] {item.agency_id} {item.title[:30]} -> {exc}",
                        flush=True,
                    )
                    return "error", None, None

                if not detected_fmt or detected_fmt.lower().lstrip(".") not in {"hwpx", "hwp", "pdf"}:
                    return "unsupported", None, None

                doc = await asyncio.to_thread(
                    build_guideline_document_from_bytes,
                    item=item,
                    raw_bytes=raw_bytes,
                    sha_short=sha_short,
                    detected_name=detected_name,
                    detected_fmt=detected_fmt,
                    existing_id=existing_id,
                )
                mode_tag = "보강" if existing_id else "신규"
                print(
                    f"  [추출 {seq_idx}/{len(pending_downloads)}] [{mode_tag}] {doc.agency_id} · {doc.file_name[:35]} "
                    f"({doc.file_format.upper()}, {doc.page_count}p, engine={doc.extraction_engine}, sections={len(doc.sections)})",
                    flush=True,
                )
                return "ok", doc, (raw_bytes if r2_enabled else None)

        async with client_cm as shared_dl_client:
            task_results = await asyncio.gather(
                *(
                    _download_and_extract(shared_dl_client, seq_idx, item, existing_id)
                    for seq_idx, item, existing_id in pending_downloads
                )
            )

        for status_tag, doc, raw_bytes in task_results:
            if status_tag == "error":
                download_errors += 1
            elif status_tag == "unsupported":
                skipped_unsupported += 1
            elif doc is not None:
                if doc.text_extracted:
                    extracted_count += 1
                prepared_docs.append(doc)
                if r2_enabled and raw_bytes is not None:
                    prepared_raw_bytes[doc.id] = (raw_bytes, doc.file_format)

    total_upserted = 0
    total_superseded = 0
    total_rejected = 0
    last_total_docs = len(existing_by_url)
    r2_uploaded_count = 0
    r2_failed_count = 0
    uploaded_r2_ids: set[str] = set()
    failed_batches: List[str] = []

    if finalize_only and not dry_run:
        now_kst = dt.datetime.now(KST_TZ)
        covered_agencies = len(existing_agency_ids)
        final_summary = CrawlBatchSummary(
            batchId=f"pybulk-{now_kst.strftime('%Y-%m-%d-%H%M%S')}",
            scheduledCron="매일 03:00~04:00 (KST) · 전국 18개 기관 자동 수집 + Python 본문 동기화",
            lastRunAt=now_kst.strftime("%Y-%m-%d %H:%M KST"),
            nextRunAt=_compute_next_daily_kst_0300(now_kst),
            agenciesCovered=covered_agencies,
            totalAgencies=len(AGENCIES),
            publicOnlyVerified=True,
            gcsBucket="r2://eduguide-files (R2 Binary Cache)" if r2_enabled else "d1://eduguide-db (Python Full-Text Sync)",
            firestoreCollection="D1:guidelines",
        )
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await _post_bulk_upsert_with_retry(
                client,
                f"{base_url}/api/admin/guidelines/bulk-upsert",
                admin_token,
                {
                    "documents": [],
                    "batchSummary": final_summary.model_dump(
                        by_alias=True, exclude_none=True
                    ),
                },
                batch_label="최종 배치 요약 갱신",
                retry_policy=retry_policy,
            )
            if resp.status_code != 200:
                print(
                    f"[오류] 최종 배치 요약 갱신 실패 · {describe_response_for_log(resp)}",
                    file=sys.stderr,
                    flush=True,
                )
                if ordinance_task is not None and not ordinance_task.done():
                    ordinance_task.cancel()
                    await asyncio.gather(ordinance_task, return_exceptions=True)
                return 1
            res_json = resp.json()
            last_total_docs = int(res_json.get("totalDocs", last_total_docs))
    elif prepared_docs:
        chunk_size = max(1, min(50, batch_size))
        total_chunks = (len(prepared_docs) + chunk_size - 1) // chunk_size

        now_kst = dt.datetime.now(KST_TZ)
        covered_agencies = len(existing_agency_ids | {d.agency_id for d in prepared_docs})
        final_summary = CrawlBatchSummary(
            batchId=f"pybulk-{now_kst.strftime('%Y-%m-%d-%H%M%S')}",
            scheduledCron="매일 03:00~04:00 (KST) · 전국 18개 기관 자동 수집 + Python 본문 동기화",
            lastRunAt=now_kst.strftime("%Y-%m-%d %H:%M KST"),
            nextRunAt=_compute_next_daily_kst_0300(now_kst),
            agenciesCovered=covered_agencies,
            totalAgencies=len(AGENCIES),
            publicOnlyVerified=(len(blocked_urls) == 0),
            gcsBucket="r2://eduguide-files (R2 Binary Cache)" if r2_enabled else "d1://eduguide-db (Python Full-Text Sync)",
            firestoreCollection="D1:guidelines",
        )

        async with httpx.AsyncClient(timeout=60.0) as client:
            if write_start_jitter_seconds > 0 and total_chunks > 0:
                start_jitter = random.uniform(0.0, float(write_start_jitter_seconds))
                print(
                    f"[동시성 완화] 샤드 간 D1 쓰기 충돌을 줄이려고 {start_jitter:.1f}초 대기 후 적재를 시작합니다.",
                    flush=True,
                )
                await aio_sleep(start_jitter)

            for chunk_idx in range(total_chunks):
                start = chunk_idx * chunk_size
                chunk = prepared_docs[start : start + chunk_size]
                payload = {
                    "documents": [
                        doc.model_dump(by_alias=True, exclude_none=True) for doc in chunk
                    ]
                }
                if not skip_batch_summary and chunk_idx == total_chunks - 1:
                    payload["batchSummary"] = final_summary.model_dump(
                        by_alias=True, exclude_none=True
                    )

                resp = await _post_bulk_upsert_with_retry(
                    client,
                    f"{base_url}/api/admin/guidelines/bulk-upsert",
                    admin_token,
                    payload,
                    batch_label=f"배치 {chunk_idx + 1}/{total_chunks}",
                    retry_policy=retry_policy,
                )
                if resp.status_code != 200:
                    # 한 배치가 재시도를 모두 소진해도 나머지 배치는 계속 적재해 부분 진전을 남깁니다.
                    # 종료 코드는 아래서 1로 돌려주므로 실패는 워크플로에서 그대로 드러납니다.
                    detail = describe_response_for_log(resp)
                    failed_batches.append(f"배치 {chunk_idx + 1}/{total_chunks} · {detail}")
                    print(
                        f"[오류] D1 일괄 적재 실패 (배치 {chunk_idx + 1}/{total_chunks}) · {detail}",
                        file=sys.stderr,
                        flush=True,
                    )
                    continue
                res_json = resp.json()
                total_upserted += int(res_json.get("upserted", 0))
                total_superseded += int(res_json.get("supersededCount", 0))
                total_rejected += len(res_json.get("rejected") or [])
                last_total_docs = int(res_json.get("totalDocs", last_total_docs))
                print(
                    f"[D1 적재 배치 {chunk_idx + 1}/{total_chunks}] "
                    f"적재 {res_json.get('upserted', 0)}건, 자동폐지 {res_json.get('supersededCount', 0)}건",
                    flush=True,
                )

            if r2_enabled and prepared_raw_bytes:
                r2_sem = asyncio.Semaphore(6)

                async def _upload_one(doc_id: str, raw_bytes: bytes, fmt: str) -> Tuple[str, bool, str]:
                    async with r2_sem:
                        ok, err_detail = await _upload_binary_to_r2(
                            client,
                            base_url,
                            admin_token,
                            doc_id,
                            raw_bytes,
                            fmt,
                            retry_policy=retry_policy,
                        )
                        return doc_id, ok, err_detail

                upload_results = await asyncio.gather(
                    *(
                        _upload_one(doc_id, raw_bytes, fmt)
                        for doc_id, (raw_bytes, fmt) in prepared_raw_bytes.items()
                    )
                )
                for doc_id, ok, err_detail in upload_results:
                    if ok:
                        r2_uploaded_count += 1
                        uploaded_r2_ids.add(doc_id)
                    else:
                        r2_failed_count += 1
                        print(f"  [R2 업로드 경고] {doc_id} -> {err_detail}", flush=True)
    else:
        print(
            f"[안내] D1에 새로 적재·보강할 문서가 없습니다. "
            f"(기존 본문보유 건너뜀 {skipped_fulltext}건, 포맷미지원 {skipped_unsupported}건, 다운로드 오류 {download_errors}건)",
            flush=True,
        )

    if backfill_r2:
        if not r2_enabled:
            print(
                "[안내] R2 스토리지가 아직 활성화되지 않아(--health modes.r2 != 'live') R2 백필을 건너뛰었습니다.",
                flush=True,
            )
        else:
            target_set = set(target_agency_ids)
            pending_backfill = [
                d
                for d in r2_backfill_candidates
                if str(d.get("id") or "") not in uploaded_r2_ids
                and str(d.get("agencyId") or "") in target_set
            ]
            print(
                f"[R2 백필 시작] 대상 {len(pending_backfill)}건 원본 바이너리 업로드 진행",
                flush=True,
            )
            async with httpx.AsyncClient(timeout=60.0) as client:
                for bdoc in pending_backfill:
                    doc_id = str(bdoc.get("id") or "")
                    s_url = str(bdoc.get("sourceUrl") or "")
                    fmt = str(bdoc.get("fileFormat") or "pdf")
                    if not doc_id or not s_url:
                        continue
                    try:
                        parsed = urlparse(s_url)
                        referer = (
                            f"{parsed.scheme}://{parsed.netloc}/"
                            if parsed.scheme and parsed.netloc
                            else None
                        )
                        raw_bytes, _sha, _name, detected_fmt = (
                            await crawler.download_file_with_meta(
                                s_url,
                                fallback_format=fmt,
                                max_file_bytes=max_file_bytes,
                                referer=referer,
                            )
                        )
                        ok, err_detail = await _upload_binary_to_r2(
                            client,
                            base_url,
                            admin_token,
                            doc_id,
                            raw_bytes,
                            detected_fmt or fmt,
                            retry_policy=retry_policy,
                        )
                        if ok:
                            r2_uploaded_count += 1
                            uploaded_r2_ids.add(doc_id)
                            print(f"  [R2 백필 완료] {doc_id}", flush=True)
                        else:
                            r2_failed_count += 1
                            print(f"  [R2 백필 실패] {doc_id} -> {err_detail}", flush=True)
                    except Exception as exc:
                        r2_failed_count += 1
                        print(f"  [R2 백필 오류] {doc_id} -> {exc}", flush=True)

    ordinance_upserted = 0
    ordinance_rejected = 0
    if ordinance_task is not None:
        try:
            collected_ords = await ordinance_task
            if collected_ords:
                async with httpx.AsyncClient(timeout=60.0) as ord_client:
                    ordinance_upserted, ordinance_rejected = await sync_ordinances_to_worker(
                        client=ord_client,
                        base_url=base_url,
                        admin_token=admin_token,
                        ordinances=collected_ords,
                        retry_policy=retry_policy,
                    )
                print(
                    f"[자치법규 D1 동기화] 수집 {len(collected_ords)}건 -> 적재 {ordinance_upserted}건 (거부 {ordinance_rejected}건)",
                    flush=True,
                )
        except Exception as exc:
            print(f"[자치법규 동기화 경고] {exc}", flush=True)

    health_reported = 0
    if board_stats and not dry_run and not finalize_only:
        checked_at_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        report_payload = [
            {
                "boardUrl": st.board_url,
                "agencyId": st.agency_id,
                "boardName": st.board_name,
                "itemCount": st.item_count,
                "errorMessage": st.error_message,
                "topPostUrl": st.top_post_url,
                "checkedAt": checked_at_iso,
            }
            for st in board_stats
        ]
        try:
            async with httpx.AsyncClient(timeout=30.0) as health_client:
                for i in range(0, len(report_payload), 200):
                    h_resp = await _post_bulk_upsert_with_retry(
                        health_client,
                        f"{base_url}/api/admin/board-health/report",
                        admin_token,
                        {"reports": report_payload[i : i + 200]},
                        batch_label="게시판 헬스 리포트",
                        retry_policy=retry_policy,
                    )
                    if h_resp.status_code == 200:
                        health_reported += int(h_resp.json().get("recorded", 0))
                    else:
                        print(
                            f"[게시판 헬스 경고] {describe_response_for_log(h_resp)}",
                            flush=True,
                        )
        except Exception as exc:
            print(f"[게시판 헬스 보고 경고] {exc}", flush=True)

    r2_summary_line = (
        f"  - R2 바이너리 업로드: 성공 {r2_uploaded_count}건, 실패 {r2_failed_count}건\n"
        if (r2_enabled or backfill_r2)
        else ""
    )
    failed_summary_line = (
        f"  - 실패 배치 {len(failed_batches)}건: " + " | ".join(failed_batches) + "\n"
        if failed_batches
        else ""
    )
    ordin_summary_line = (
        f"  - 교육자치법규(elis.go.kr) 동기화: 적재 {ordinance_upserted}건, 거부 {ordinance_rejected}건\n"
        if sync_ordinances
        else ""
    )
    print(
        f"\n=== Python 본문 대량 수집 완료 ===\n"
        f"  - 탐색 첨부파일: {len(discovered)}건 (신규/보강 대상 {len(prepared_docs)}건, 기존보강 {upgraded_candidates}건)\n"
        f"  - 본문 텍스트 추출 성공: {extracted_count}/{len(prepared_docs)}건\n"
        f"  - D1 반영 결과: 적재 {total_upserted}건, 자동폐지 {total_superseded}건, 거부 {total_rejected}건\n"
        f"{ordin_summary_line}"
        f"{r2_summary_line}"
        f"{failed_summary_line}"
        f"  - 건너뜀/오류: 기존 본문중복 {skipped_fulltext}건, 포맷미지원 {skipped_unsupported}건, 다운로드오류 {download_errors}건, 게시판오류 {len(crawl_errors)}건\n"
        f"  - 현재 원격 D1 전체 문서 수: {last_total_docs}건",
        flush=True,
    )
    if failed_batches:
        print(
            f"[오류] D1 일괄 적재 배치 {len(failed_batches)}건이 재시도 후에도 실패했습니다. "
            f"다음 실행에서 미적재 문서가 자동으로 보완됩니다.",
            file=sys.stderr,
            flush=True,
        )
        return 1
    return 0


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="전국 교육청 공개 지침·매뉴얼 다중 페이지 본문 수집 및 Cloudflare D1 동기화"
    )
    parser.add_argument("--worker-url", default=DEFAULT_WORKER_URL)
    parser.add_argument("--agencies", default="all")
    parser.add_argument("--max-pages", type=int, default=5)
    parser.add_argument("--max-docs-per-agency", type=int, default=60)
    parser.add_argument("--max-file-mb", type=int, default=25)
    parser.add_argument(
        "--sync-ordinances",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="elis.go.kr 교육자치법규(조례·규칙·훈령)도 함께 동기화합니다.",
    )
    parser.add_argument("--batch-size", type=int, default=5)
    parser.add_argument("--delay", type=float, default=0.2)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument(
        "--upgrade-metadata-only",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="게시판 최신 페이지에 없더라도 기존 cf-workers-metadata-crawler 문서를 직접 보강합니다.",
    )
    parser.add_argument(
        "--upload-r2",
        choices=["auto", "always", "never"],
        default="auto",
        help="수집된 원본 바이너리의 R2 업로드 여부 (/health modes.r2 기준 auto 감지)",
    )
    parser.add_argument(
        "--backfill-r2",
        action="store_true",
        help="R2 활성화 시 기존 D1 문서의 원본 바이너리도 함께 다운로드해 R2에 백필합니다.",
    )
    parser.add_argument(
        "--force-reextract",
        action="store_true",
        help="이미 본문 추출이 완료된 문서도 최신 파서로 강제 재추출해 덮어씁니다.",
    )
    parser.add_argument(
        "--download-concurrency",
        type=int,
        default=8,
        help="첨부 다운로드·본문 추출 동시 작업 수 (기본 8)",
    )
    parser.add_argument(
        "--agency-concurrency",
        type=int,
        default=8,
        help="동시 탐색 교육청 기관 수 (기본 8)",
    )
    parser.add_argument(
        "--board-concurrency",
        type=int,
        default=3,
        help="기관당 동시 탐색 부서 게시판 수 (기본 3)",
    )
    parser.add_argument(
        "--shard-agencies",
        default="",
        help="Matrix 샤드 기관 목록 (지정 시 --agencies 와 교집합만 실행)",
    )
    parser.add_argument(
        "--skip-batch-summary",
        action="store_true",
        help="D1 적재 시 batchSummary 덮어쓰기를 건너뜁니다 (샤드 병렬 실행용).",
    )
    parser.add_argument(
        "--finalize-only",
        action="store_true",
        help="게시판 크롤링 없이 원격 D1 기준 최종 batchSummary(+자치법규)만 갱신합니다.",
    )
    parser.add_argument(
        "--retry-max-attempts",
        type=int,
        default=DEFAULT_RETRY_MAX_ATTEMPTS,
        help="D1 관리자 API 일시 오류(429/500/502/503/504) 시 최대 시도 횟수 (기본 6)",
    )
    parser.add_argument(
        "--retry-base-delay",
        type=float,
        default=DEFAULT_RETRY_BASE_DELAY_SECONDS,
        help="재시도 지수 백오프 기준 대기 초 (기본 2.0 → 2·4·8·16·30초 + 지터)",
    )
    parser.add_argument(
        "--retry-max-delay",
        type=float,
        default=DEFAULT_RETRY_MAX_DELAY_SECONDS,
        help="재시도 대기 상한 초 (기본 30)",
    )
    parser.add_argument(
        "--write-start-jitter-seconds",
        type=float,
        default=0.0,
        help="샤드 간 D1 쓰기 충돌 완화용 시작 지터 최대 초 (워크플로에서 25 권장, 기본 0)",
    )
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    return asyncio.run(
        run_bulk_sync(
            worker_url=args.worker_url,
            agencies_arg=args.agencies,
            max_pages=args.max_pages,
            max_docs_per_agency=args.max_docs_per_agency,
            max_file_mb=args.max_file_mb,
            batch_size=args.batch_size,
            delay=args.delay,
            dry_run=args.dry_run,
            upgrade_metadata_only=args.upgrade_metadata_only,
            upload_r2=args.upload_r2,
            backfill_r2=args.backfill_r2,
            force_reextract=args.force_reextract,
            sync_ordinances=args.sync_ordinances,
            download_concurrency=args.download_concurrency,
            agency_concurrency=args.agency_concurrency,
            board_concurrency=args.board_concurrency,
            skip_batch_summary=args.skip_batch_summary,
            finalize_only=args.finalize_only,
            shard_agencies=args.shard_agencies,
            write_start_jitter_seconds=args.write_start_jitter_seconds,
            retry_policy=RetryPolicy(
                max_attempts=args.retry_max_attempts,
                base_delay=args.retry_base_delay,
                max_delay=args.retry_max_delay,
            ),
        )
    )


if __name__ == "__main__":
    raise SystemExit(main())

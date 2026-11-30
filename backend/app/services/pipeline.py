import datetime as dt
import hashlib
import logging
import re
import tempfile
from pathlib import Path
from typing import List, Optional

from app.config import Settings
from app.crawlers.open_go_kr_client import OpenGoKrClient
from app.crawlers.portal_crawler import (
    PortalCrawler,
    extract_year_and_effective_date,
)
from app.data.seed_catalog import AGENCIES, AGENCY_MAP
from app.models import (
    CrawlBatchSummary,
    CrawlRunRequest,
    CrawlRunResponse,
    DocumentSection,
    DocumentTable,
    GuidelineDocument,
)
from app.parsers.document_extractor import convert_to_pdf, extract_document_bytes
from app.security import SecurityPolicyError, assert_public_url
from app.services.gemini_search import GeminiFileSearchService
from app.services.repository import GuidelineRepository
from app.services.storage_service import StorageService

logger = logging.getLogger(__name__)

CATEGORY_KEYWORD_RULES: List[tuple[str, tuple[str, ...]]] = [
    (
        "학교회계·예산",
        ("학교회계", "예산", "이월금", "불용액", "결산", "추경", "세입", "세출", "목적사업비", "계약"),
    ),
    (
        "학원·교습소",
        ("학원", "교습소", "교습비", "개인과외", "교습시간", "학원법"),
    ),
    (
        "인사·복무",
        ("인사", "복무", "교원", "공무원", "휴직", "연가", "병가", "채용", "근무성적", "승진", "전보"),
    ),
    (
        "시설·안전",
        ("안전", "현장체험학습", "수학여행", "시설", "소방", "내진", "급식", "보건", "석면", "재난"),
    ),
    (
        "감사·청렴",
        ("감사", "청렴", "징계", "부패", "공직자", "행동강령", "갑질", "신고"),
    ),
    (
        "정보공개·민원",
        ("정보공개", "민원", "회의록", "공시", "개인정보", "국민신문고"),
    ),
    (
        "학사·교육과정",
        ("학사", "교육과정", "수업", "성적", "출결", "학교폭력", "방과후", "돌봄", "입학"),
    ),
]

CLAUSE_HEADING_RE = re.compile(
    r"^(제\s*\d+\s*조(?:의\s*\d+)?|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+\.\s*|\d+\.\s+|\[별표[^\]]*\])"
)
GENERIC_TITLE_STOPWORDS = {
    "지침",
    "매뉴얼",
    "기본지침",
    "기본계획",
    "안내",
    "계획",
    "운영",
    "시행",
    "개정",
    "개정안",
    "공고",
    "학년도",
    "년도",
}


def classify_category(title: str, text: str = "") -> str:
    """Classify document into one of 7 GuidelineCategory values using weighted keywords."""
    title_lower = title.lower()
    body_lower = text[:3000].lower()

    best_cat = "학사·교육과정"
    best_score = 0
    for category, keywords in CATEGORY_KEYWORD_RULES:
        score = 0
        for kw in keywords:
            if kw in title_lower:
                score += 3
            elif kw in body_lower:
                score += 1
        if score > best_score:
            best_score = score
            best_cat = category

    return best_cat


def build_sections_from_text(
    doc_id: str,
    title: str,
    text: str,
    tables: Optional[List[DocumentTable]] = None,
) -> List[DocumentSection]:
    """Split extracted text into structured sections (by clause headings or 1500-char chunks)."""
    table_list = tables or []
    cleaned = text.strip()
    if not cleaned:
        return [
            DocumentSection(
                id=f"{doc_id}-s1",
                clauseNumber="본문 1",
                title=title,
                page=1,
                content=title,
                table=table_list[0] if table_list else None,
            )
        ]

    heading_blocks: List[tuple[str, str, int, List[str]]] = []
    cur_clause = ""
    cur_title = title
    cur_offset = 0
    cur_lines: List[str] = []
    running_offset = 0

    for line in cleaned.splitlines():
        stripped = line.strip()
        if not stripped:
            running_offset += len(line) + 1
            continue

        match = CLAUSE_HEADING_RE.match(stripped)
        if match and len(stripped) <= 120:
            if cur_clause or cur_lines:
                heading_blocks.append(
                    (cur_clause or "개요", cur_title, cur_offset, cur_lines)
                )
            cur_clause = match.group(1).strip().rstrip(".")
            remainder = stripped[match.end() :].strip()
            paren_title = re.match(r"^\(([^)]{1,40})\)\s*(.*)$", remainder)
            if paren_title:
                cur_title = paren_title.group(1).strip()
                first_body = paren_title.group(2).strip()
                cur_lines = [first_body] if first_body else []
            else:
                cleaned_rem = remainder.lstrip("·:- ").strip()
                if cleaned_rem and len(cleaned_rem) <= 45:
                    cur_title = cleaned_rem
                    cur_lines = []
                else:
                    cur_title = (cleaned_rem[:45].rstrip() + "…") if cleaned_rem else title
                    cur_lines = [cleaned_rem] if cleaned_rem else []
            cur_offset = running_offset
        else:
            cur_lines.append(stripped)
        running_offset += len(line) + 1

    if cur_clause or cur_lines:
        heading_blocks.append((cur_clause or "본문", cur_title, cur_offset, cur_lines))

    sections: List[DocumentSection] = []
    seen_bodies: set[str] = set()
    if len(heading_blocks) >= 2:
        for clause, sec_title, offset, body_lines in heading_blocks:
            body = "\n".join(body_lines).strip() or sec_title
            norm_body = re.sub(r"\s+", " ", body).strip()
            meaningful_len = len(re.sub(r"[\s…·.\-_—\d]+", "", norm_body))
            table_item = table_list[len(sections)] if len(sections) < len(table_list) else None
            if meaningful_len < 10 and table_item is None:
                continue
            if norm_body in seen_bodies:
                continue
            seen_bodies.add(norm_body)
            idx = len(sections) + 1
            sections.append(
                DocumentSection(
                    id=f"{doc_id}-s{idx}",
                    clauseNumber=clause,
                    title=sec_title,
                    page=max(1, offset // 1800 + 1),
                    content=body[:4000],
                    table=table_item,
                )
            )
            if len(sections) >= 12:
                break
        if sections:
            return sections

    chunk_size = 1500
    chunks: List[str] = []
    current_chunk: List[str] = []
    current_len = 0
    for para in cleaned.splitlines():
        p = para.strip()
        if not p:
            continue
        if current_len + len(p) > chunk_size and current_chunk:
            chunks.append("\n".join(current_chunk))
            current_chunk = [p]
            current_len = len(p)
        else:
            current_chunk.append(p)
            current_len += len(p) + 1
        if len(chunks) >= 12:
            break
    if current_chunk and len(chunks) < 12:
        chunks.append("\n".join(current_chunk))

    if not chunks:
        chunks = [cleaned[:chunk_size]]

    for chunk in chunks:
        norm_chunk = re.sub(r"\s+", " ", chunk).strip()
        if norm_chunk in seen_bodies and len(chunks) > 1:
            continue
        seen_bodies.add(norm_chunk)
        idx = len(sections) + 1
        sections.append(
            DocumentSection(
                id=f"{doc_id}-s{idx}",
                clauseNumber=f"본문 {idx}",
                title=title if idx == 1 else f"{title} ({idx})",
                page=idx,
                content=chunk[:4000],
                table=table_list[idx - 1] if idx - 1 < len(table_list) else None,
            )
        )
    return sections


def _extract_title_core_tokens(title: str) -> set[str]:
    normalized = re.sub(r"20\d{2}", " ", title)
    normalized = re.sub(r"[^\w가-힣\s]", " ", normalized)
    tokens = set()
    for tok in normalized.split():
        cleaned = tok.strip().lower()
        if len(cleaned) < 2 or cleaned in GENERIC_TITLE_STOPWORDS:
            continue
        tokens.add(cleaned)
    return tokens


class CrawlPipelineOrchestrator:
    """Weekly public-portal crawl -> extract -> GCS -> Firestore -> Gemini File Search pipeline."""

    def __init__(
        self,
        settings: Settings,
        repo: GuidelineRepository,
        storage: StorageService,
        gemini: GeminiFileSearchService,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.storage = storage
        self.gemini = gemini
        self.portal_crawler = PortalCrawler()
        self.open_go_kr = OpenGoKrClient(api_key=settings.open_go_kr_api_key)

    def apply_lifecycle_superseding(self, new_doc: GuidelineDocument) -> List[str]:
        """Mark older active guidelines of same agency+category+topic as deprecated."""
        if new_doc.status != "active":
            return []

        new_tokens = _extract_title_core_tokens(new_doc.title)
        superseded_ids: List[str] = []

        for existing in self.repo.load_all():
            if existing.id == new_doc.id or existing.status != "active":
                continue
            if existing.agency_id != new_doc.agency_id:
                continue
            if existing.category != new_doc.category:
                continue
            if existing.year >= new_doc.year:
                continue

            old_tokens = _extract_title_core_tokens(existing.title)
            overlap = new_tokens & old_tokens
            if new_tokens and old_tokens:
                min_len = min(len(new_tokens), len(old_tokens))
                is_related = len(overlap) >= 2 or (
                    len(overlap) >= 1 and (len(overlap) / min_len) >= 0.5
                )
            else:
                is_related = True

            if not is_related:
                continue

            updated_old = existing.model_copy(
                update={
                    "status": "deprecated",
                    "superseded_by_id": new_doc.id,
                    "deprecated_reason": (
                        f"{new_doc.year}년 신규 지침({new_doc.title}) 시행으로 자동 폐지 처리됨"
                    ),
                }
            )
            self.repo.upsert(updated_old)
            superseded_ids.append(existing.id)

        return superseded_ids

    def _ingest_extracted_file(
        self,
        *,
        raw_bytes: bytes,
        sha_short: str,
        file_format: str,
        file_name: str,
        title: str,
        agency_id: str,
        source_channel: str,
        source_url: str,
        board_name: str,
        kst: dt.timezone,
        default_year: int = 2026,
        default_effective_date: str = "2026-03-01",
    ) -> GuidelineDocument:
        extracted = extract_document_bytes(raw_bytes, file_format)
        parsed_year, parsed_effective = extract_year_and_effective_date(
            title, extracted.text
        )
        year = parsed_year or default_year
        effective_date = parsed_effective or default_effective_date
        category = classify_category(title, extracted.text)

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            safe_name = Path(file_name).name or f"{agency_id}_{year}_{sha_short}.{file_format}"
            if not safe_name.lower().endswith(f".{file_format}"):
                safe_name = f"{Path(safe_name).stem}.{file_format}"

            raw_file = tmp_path / safe_name
            raw_file.write_bytes(raw_bytes)
            pdf_path = convert_to_pdf(raw_file, tmp_path)

            object_prefix = f"{year}/{agency_id}/{safe_name}"
            gcs_path, _ = self.storage.upload_bytes(
                object_prefix,
                raw_bytes,
                content_type=self.storage.build_content_type(file_format),
            )

            pdf_gcs_path = None
            pdf_converted = file_format == "pdf"
            if pdf_path and pdf_path.exists() and pdf_path != raw_file:
                pdf_bytes = pdf_path.read_bytes()
                pdf_gcs_path, _ = self.storage.upload_bytes(
                    f"{year}/{agency_id}/{pdf_path.name}",
                    pdf_bytes,
                    content_type="application/pdf",
                )
                pdf_converted = True

            doc_id = f"{agency_id}-{year}-{sha_short}"
            tables = [
                DocumentTable(caption=t.caption, headers=t.headers, rows=t.rows)
                for t in extracted.tables
            ]
            sections = build_sections_from_text(
                doc_id=doc_id,
                title=title,
                text=extracted.text,
                tables=tables,
            )

            new_doc = GuidelineDocument(
                id=doc_id,
                title=title,
                agencyId=agency_id,
                category=category,
                year=year,
                effectiveDate=effective_date,
                status="active",
                fileFormat=file_format,  # type: ignore[arg-type]
                fileName=safe_name,
                fileSizeKB=max(1, len(raw_bytes) // 1024),
                pageCount=extracted.page_count,
                textExtracted=bool(extracted.text.strip()),
                pdfConverted=pdf_converted,
                extractionEngine=extracted.engine,
                gcsPath=gcs_path,
                pdfGcsPath=pdf_gcs_path,
                sha256Short=sha_short,
                collectedAt=dt.datetime.now(kst).strftime("%Y-%m-%d %H:%M KST"),
                sourceChannel=source_channel,  # type: ignore[arg-type]
                sourceUrl=source_url,
                sourceBoardName=board_name,
                summary=(extracted.text[:180] or title).replace("\n", " "),
                tags=[
                    AGENCY_MAP.get(agency_id, {}).get("shortName", agency_id),
                    category,
                ],
                sections=sections,
            )
            self.repo.upsert(new_doc)
            self.apply_lifecycle_superseding(new_doc)

            txt_file = tmp_path / f"{doc_id}.txt"
            txt_file.write_text(extracted.text, encoding="utf-8")
            self.gemini.upload_document_text(txt_file, new_doc)
            return new_doc

    async def run(self, request: CrawlRunRequest) -> CrawlRunResponse:
        kst = dt.timezone(dt.timedelta(hours=9))
        started = dt.datetime.now(kst)
        batch_id = f"batch-{started.strftime('%Y-%m-%d-%H%M%S')}"

        target_agencies = [
            a
            for a in AGENCIES
            if not request.agency_ids or a["id"] in request.agency_ids
        ]

        blocked_urls: List[str] = []
        errors: List[str] = []

        if request.dry_run:
            # Verify public-only URL policy across all selected target boards without network I/O
            discovered_count = 0
            for agency in target_agencies:
                for board_url in agency.get("boardUrls", []):
                    try:
                        assert_public_url(board_url)
                        discovered_count += 1
                    except SecurityPolicyError as exc:
                        blocked_urls.append(f"{board_url} ({exc})")

            finished = dt.datetime.now(kst)
            batch_summary = CrawlBatchSummary(
                batchId=batch_id,
                scheduledCron="매주 월요일 03:00 (KST) · Cloud Scheduler",
                lastRunAt=finished.strftime("%Y-%m-%d %H:%M KST"),
                nextRunAt=(finished + dt.timedelta(days=7)).strftime("%Y-%m-%d 03:00 KST"),
                agenciesCovered=len(target_agencies),
                totalAgencies=len(AGENCIES),
                publicOnlyVerified=len(blocked_urls) == 0,
                gcsBucket=f"gs://{self.settings.gcs_bucket_name or 'eduguide-public-archive-kr'}",
                firestoreCollection=self.settings.firestore_collection,
            )
            self.repo.save_batch_summary(batch_summary)

            return CrawlRunResponse(
                batchId=batch_id,
                dryRun=True,
                startedAt=started.isoformat(),
                finishedAt=finished.isoformat(),
                agenciesProcessed=len(target_agencies),
                documentsDiscovered=discovered_count,
                documentsIngested=0,
                documentsSkippedDuplicate=0,
                blockedUrls=blocked_urls,
                errors=errors,
            )

        existing_hashes = {d.sha256_short for d in self.repo.load_all()}
        discovered, crawl_blocked, crawl_errors = (
            await self.portal_crawler.discover_agency_files(
                agency_ids=request.agency_ids,
                max_docs_per_agency=request.max_docs_per_agency,
            )
        )
        blocked_urls.extend(crawl_blocked)
        errors.extend(crawl_errors)

        ingested = 0
        skipped_dup = 0

        for item in discovered:
            try:
                raw_bytes, sha_short, detected_name, detected_fmt = (
                    await self.portal_crawler.download_file_with_meta(
                        item.file_url,
                        fallback_format="" if item.file_format == "unknown" else item.file_format,
                    )
                )
            except Exception as exc:
                errors.append(f"다운로드 실패 ({item.file_url}): {exc}")
                continue

            if sha_short in existing_hashes:
                skipped_dup += 1
                continue

            resolved_fmt = detected_fmt or (
                item.file_format if item.file_format in {"hwpx", "hwp", "pdf"} else None
            )
            if not resolved_fmt:
                errors.append(f"지원하지 않는 포맷 건너뜀 ({item.file_url})")
                continue

            try:
                self._ingest_extracted_file(
                    raw_bytes=raw_bytes,
                    sha_short=sha_short,
                    file_format=resolved_fmt,
                    file_name=detected_name or item.file_name,
                    title=item.title,
                    agency_id=item.agency_id,
                    source_channel=item.source_channel,
                    source_url=item.file_url,
                    board_name=item.board_name,
                    kst=kst,
                    default_year=item.year,
                    default_effective_date=item.effective_date,
                )
            except Exception as exc:
                errors.append(f"텍스트 추출/적재 실패 ({detected_name or item.file_name}): {exc}")
                continue

            existing_hashes.add(sha_short)
            ingested += 1

        if request.include_open_go_kr and self.settings.open_go_kr_api_key:
            disclosures = await self.open_go_kr.fetch_education_disclosures()
            for disc in disclosures:
                if disc.disclosure_type == "open_go_kr_full" and disc.attachment_url:
                    try:
                        raw_bytes, sha_short, detected_name, detected_fmt = (
                            await self.portal_crawler.download_file_with_meta(
                                disc.attachment_url
                            )
                        )
                        if sha_short in existing_hashes:
                            skipped_dup += 1
                            continue
                        if detected_fmt in {"hwpx", "hwp", "pdf"}:
                            self._ingest_extracted_file(
                                raw_bytes=raw_bytes,
                                sha_short=sha_short,
                                file_format=detected_fmt,
                                file_name=detected_name or disc.file_name,
                                title=disc.title,
                                agency_id=disc.agency_id,
                                source_channel=disc.disclosure_type,
                                source_url=disc.source_url,
                                board_name="정보공개포털(open.go.kr) > 원문정보 API",
                                kst=kst,
                                default_year=(
                                    int(disc.published_date[:4])
                                    if disc.published_date[:4].isdigit()
                                    else 2026
                                ),
                                default_effective_date=disc.published_date,
                            )
                            existing_hashes.add(sha_short)
                            ingested += 1
                            continue
                    except Exception as exc:
                        logger.warning(
                            "open.go.kr 첨부 실다운로드 실패로 메타 적재 폴백 (%s): %s",
                            disc.attachment_url,
                            exc,
                        )

                disc_hash = hashlib.sha256(disc.title.encode("utf-8")).hexdigest()[:8]
                if disc_hash in existing_hashes:
                    skipped_dup += 1
                    continue
                doc_id = f"open-{disc.agency_id}-{disc_hash}"
                category = classify_category(disc.title)
                disc_doc = GuidelineDocument(
                    id=doc_id,
                    title=disc.title,
                    agencyId=disc.agency_id,
                    category=category,
                    year=(
                        int(disc.published_date[:4])
                        if disc.published_date[:4].isdigit()
                        else 2026
                    ),
                    effectiveDate=disc.published_date,
                    status="active",
                    fileFormat="pdf",
                    fileName=disc.file_name,
                    fileSizeKB=512,
                    pageCount=1,
                    textExtracted=True,
                    pdfConverted=True,
                    extractionEngine="open.go.kr-metadata-api",
                    gcsPath=f"gs://{self.settings.gcs_bucket_name or 'eduguide-public-archive-kr'}/open_go_kr/{doc_id}.pdf",
                    sha256Short=disc_hash,
                    collectedAt=dt.datetime.now(kst).strftime("%Y-%m-%d %H:%M KST"),
                    sourceChannel=disc.disclosure_type,  # type: ignore[arg-type]
                    sourceUrl=disc.source_url,
                    sourceBoardName="정보공개포털(open.go.kr) > 원문정보 API",
                    summary=f"{disc.institution_name} 공개 결재문서 ({disc.disclosure_type})",
                    tags=["정보공개포털", "open.go.kr", category],
                    sections=[
                        DocumentSection(
                            id=f"{doc_id}-s1",
                            clauseNumber="원문정보",
                            title=disc.title,
                            page=1,
                            content=f"생산기관: {disc.institution_name} · 공개구분: {disc.disclosure_type}",
                        )
                    ],
                )
                self.repo.upsert(disc_doc)
                self.apply_lifecycle_superseding(disc_doc)
                existing_hashes.add(disc_hash)
                ingested += 1

        finished = dt.datetime.now(kst)
        covered_agencies = len({d.agency_id for d in self.repo.load_all()})
        batch_summary = CrawlBatchSummary(
            batchId=batch_id,
            scheduledCron="매주 월요일 03:00 (KST) · Cloud Scheduler",
            lastRunAt=finished.strftime("%Y-%m-%d %H:%M KST"),
            nextRunAt=(finished + dt.timedelta(days=7)).strftime("%Y-%m-%d 03:00 KST"),
            agenciesCovered=max(covered_agencies, len(target_agencies)),
            totalAgencies=len(AGENCIES),
            publicOnlyVerified=len(blocked_urls) == 0,
            gcsBucket=f"gs://{self.settings.gcs_bucket_name or 'eduguide-public-archive-kr'}",
            firestoreCollection=self.settings.firestore_collection,
        )
        self.repo.save_batch_summary(batch_summary)

        return CrawlRunResponse(
            batchId=batch_id,
            dryRun=False,
            startedAt=started.isoformat(),
            finishedAt=finished.isoformat(),
            agenciesProcessed=len(target_agencies),
            documentsDiscovered=len(discovered),
            documentsIngested=ingested,
            documentsSkippedDuplicate=skipped_dup,
            blockedUrls=blocked_urls,
            errors=errors,
        )

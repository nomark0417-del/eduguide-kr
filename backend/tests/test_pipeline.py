import datetime as dt
from pathlib import Path

import pytest

from app.config import Settings
from app.crawlers.portal_crawler import DiscoveredGuidelineFile
from app.main import ServiceContainer
from app.models import CrawlRunRequest, DocumentSection, GuidelineDocument
from app.services.pipeline import build_sections_from_text, classify_category
from tests.test_parsers import _build_synthetic_hwpx


def test_classify_category_covers_all_seven_domains() -> None:
    assert classify_category("2026학년도 학교회계 예산편성 기본지침") == "학교회계·예산"
    assert classify_category("학원 및 교습소 지도·점검 매뉴얼") == "학원·교습소"
    assert classify_category("지방공무원 복무 및 연가 운영 안내") == "인사·복무"
    assert classify_category("현장체험학습 안전요원 배치 기준") == "시설·안전"
    assert classify_category("공직자 행동강령 및 청렴 감사 계획") == "감사·청렴"
    assert classify_category("학교운영위원회 회의록 정보공개 처리 지침") == "정보공개·민원"
    assert classify_category("2026학년도 중학교 학사일정 운영 지침") == "학사·교육과정"


def test_build_sections_from_text_splits_by_clauses_and_chunks() -> None:
    clause_text = "\n".join(
        [
            "제1조 (목적) 이 지침은 학교회계 예산편성의 기준을 정한다.",
            "세입·세출 예산을 투명하게 편성한다.",
            "제2조 (이월금) 명시이월과 사고이월은 3% 이내로 관리한다.",
            "목적사업비 집행잔액 반납 기준을 준수한다.",
        ]
    )
    sections = build_sections_from_text("doc-1", "예산 지침", clause_text)
    assert len(sections) == 2
    assert sections[0].clause_number == "제1조"
    assert sections[1].clause_number == "제2조"
    assert "3% 이내" in sections[1].content

    long_plain = "\n".join([f"단락 {i} " + ("가" * 350) for i in range(1, 8)])
    chunked = build_sections_from_text("doc-2", "일반 지침", long_plain)
    assert len(chunked) >= 2
    assert chunked[0].clause_number == "본문 1"


def test_apply_lifecycle_superseding_marks_older_guideline_deprecated(
    tmp_path: Path,
) -> None:
    settings = Settings(local_storage_dir=tmp_path)
    container = ServiceContainer(settings)

    old_doc = GuidelineDocument(
        id="seoul-hagwon-2025-old",
        title="2025년 학원 및 교습소 지도·점검 매뉴얼",
        agencyId="seoul",
        category="학원·교습소",
        year=2025,
        effectiveDate="2025-03-01",
        status="active",
        fileFormat="hwpx",
        fileName="2025_hagwon.hwpx",
        fileSizeKB=120,
        pageCount=10,
        textExtracted=True,
        pdfConverted=False,
        extractionEngine="hwpx-xml-linux",
        gcsPath="local://2025/seoul/2025_hagwon.hwpx",
        sha256Short="oldhash1",
        collectedAt="2025-03-01 03:00 KST",
        sourceChannel="agency_portal",
        sourceUrl="https://www.sen.go.kr/2025_hagwon.hwpx",
        sourceBoardName="서울교육청 자료실",
        summary="2025 학원 지도점검 매뉴얼",
        sections=[
            DocumentSection(
                id="old-s1",
                clauseNumber="제1조",
                title="개요",
                page=1,
                content="구버전 내용",
            )
        ],
    )
    container.repo.upsert(old_doc)

    new_doc = old_doc.model_copy(
        update={
            "id": "seoul-hagwon-2026-new",
            "title": "2026년 학원 및 교습소 지도·점검 매뉴얼",
            "year": 2026,
            "effective_date": "2026-03-01",
            "sha256_short": "newhash1",
        }
    )
    container.repo.upsert(new_doc)
    superseded = container.pipeline.apply_lifecycle_superseding(new_doc)

    assert "seoul-hagwon-2025-old" in superseded
    reloaded_old = container.repo.get_by_id("seoul-hagwon-2025-old")
    assert reloaded_old is not None
    assert reloaded_old.status == "deprecated"
    assert reloaded_old.superseded_by_id == "seoul-hagwon-2026-new"
    assert "자동 폐지" in (reloaded_old.deprecated_reason or "")


@pytest.mark.anyio
async def test_pipeline_real_run_ingests_and_updates_batch_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = Settings(local_storage_dir=tmp_path)
    container = ServiceContainer(settings)
    hwpx_bytes = _build_synthetic_hwpx()

    async def fake_discover(agency_ids=None, max_docs_per_agency=3):
        return (
            [
                DiscoveredGuidelineFile(
                    agency_id="busan",
                    board_url="https://www.pen.go.kr/main/na/ntt/selectNttList.do",
                    board_name="부산교육청 공개 자료실",
                    title="2026학년도 학교회계 예산편성 기본지침",
                    file_url="https://www.pen.go.kr/fileDown.do?id=1",
                    file_format="unknown",
                    file_name="fileDown.do",
                )
            ],
            [],
            [],
        )

    async def fake_download_with_meta(file_url: str, fallback_format: str = ""):
        return hwpx_bytes, "testhash", "2026_부산_학교회계.hwpx", "hwpx"

    monkeypatch.setattr(
        container.pipeline.portal_crawler, "discover_agency_files", fake_discover
    )
    monkeypatch.setattr(
        container.pipeline.portal_crawler,
        "download_file_with_meta",
        fake_download_with_meta,
    )

    resp = await container.pipeline.run(
        CrawlRunRequest(dryRun=False, agencyIds=["busan"], includeOpenGoKr=False)
    )
    assert resp.dry_run is False
    assert resp.documents_discovered == 1
    assert resp.documents_ingested == 1

    ingested_doc = container.repo.get_by_id("busan-2026-testhash")
    assert ingested_doc is not None
    assert ingested_doc.category == "학교회계·예산"
    assert ingested_doc.file_format == "hwpx"
    assert ingested_doc.file_name == "2026_부산_학교회계.hwpx"

    batch = container.repo.get_batch_summary()
    assert batch.batch_id == resp.batch_id
    assert batch.public_only_verified is True

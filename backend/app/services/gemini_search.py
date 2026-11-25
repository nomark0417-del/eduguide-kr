import logging
import time
from pathlib import Path
from typing import List, Optional

from app.config import Settings
from app.data.seed_catalog import AGENCY_MAP
from app.models import GuidelineDocument, RagAnswer, RagCitation
from app.services.law_api_proxy import LawApiProxyService
from app.services.repository import GuidelineRepository

logger = logging.getLogger(__name__)


class GeminiFileSearchService:
    """Official google-genai File Search RAG service with local structured fallback."""

    def __init__(
        self,
        settings: Settings,
        repo: GuidelineRepository,
        law_proxy: LawApiProxyService,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.law_proxy = law_proxy
        self._genai_client = None

    def _get_client(self):
        if self._genai_client is None:
            from google import genai

            self._genai_client = genai.Client(api_key=self.settings.gemini_api_key)
        return self._genai_client

    def upload_document_text(
        self,
        local_text_path: Path,
        doc: GuidelineDocument,
    ) -> Optional[str]:
        """Upload extracted document text to Gemini File Search Store with metadata."""
        if not self.settings.use_gemini_file_search:
            return None

        try:
            client = self._get_client()
            operation = client.file_search_stores.upload_to_file_search_store(
                file=str(local_text_path),
                file_search_store_name=self.settings.gemini_file_search_store_name,
                config={
                    "display_name": f"{doc.agency_id}_{doc.year}_{doc.id}",
                    "custom_metadata": [
                        {"key": "agency_id", "string_value": doc.agency_id},
                        {"key": "year", "numeric_value": doc.year},
                        {"key": "status", "string_value": doc.status},
                        {"key": "category", "string_value": doc.category},
                    ],
                },
            )
            for _ in range(12):
                if getattr(operation, "done", False):
                    break
                time.sleep(2)
                operation = client.operations.get(operation)
            return getattr(operation, "name", None)
        except Exception as exc:
            logger.warning("Gemini File Search 업로드 실패(로컬 색인 유지): %s", exc)
            return None

    def answer_query(
        self, query: str, include_deprecated: bool = False
    ) -> RagAnswer:
        deprecated_matches = [
            d
            for d in self.repo.query_guidelines(query=query, active_only=False)
            if d.status == "deprecated"
        ]
        current_matches = self.repo.query_guidelines(
            query=query,
            active_only=not include_deprecated,
            sort_by="relevance",
        )
        legal_basis = self.law_proxy.find_legal_basis(query, limit=3)

        top_docs = current_matches[:3]
        citations: List[RagCitation] = []
        key_points: List[str] = []

        for idx, doc in enumerate(top_docs, start=1):
            agency_short = AGENCY_MAP.get(doc.agency_id, {}).get(
                "shortName", doc.agency_id
            )
            sec = doc.sections[0] if doc.sections else None
            excerpt = sec.content if sec else doc.summary
            clause = sec.clause_number if sec else "요약"
            sec_title = sec.title if sec else doc.title
            page = sec.page if sec else 1
            sec_id = sec.id if sec else f"{doc.id}-s1"

            citations.append(
                RagCitation(
                    index=idx,
                    docId=doc.id,
                    docTitle=doc.title,
                    agencyShortName=agency_short,
                    year=doc.year,
                    sectionId=sec_id,
                    clauseNumber=clause,
                    page=page,
                    excerpt=excerpt,
                )
            )
            key_points.append(
                f"[{idx}] {agency_short}({doc.year}) · {clause} {sec_title} (p.{page}): {excerpt}"
            )

        if self.settings.use_gemini_file_search and query.strip():
            try:
                from google.genai import types

                client = self._get_client()
                prompt = (
                    "당신은 대한민국 교육부 및 17개 시도교육청 공개 지침 안내 어시스턴트입니다. "
                    "폐지(deprecated)된 구버전 지침은 제외하고 현행 지침과 법령 근거만 간결하게 요약하세요.\n\n"
                    f"질의: {query}"
                )
                file_search_cfg = types.FileSearch(
                    file_search_store_names=[self.settings.gemini_file_search_store_name]
                )
                if not include_deprecated:
                    file_search_cfg = types.FileSearch(
                        file_search_store_names=[
                            self.settings.gemini_file_search_store_name
                        ],
                        metadata_filter='status != "deprecated"',
                    )

                response = client.models.generate_content(
                    model=self.settings.gemini_model,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        tools=[types.Tool(file_search=file_search_cfg)]
                    ),
                )
                live_text = (getattr(response, "text", "") or "").strip()
                if live_text:
                    return RagAnswer(
                        query=query,
                        summary=live_text,
                        keyPoints=key_points,
                        citations=citations,
                        legalBasis=legal_basis,
                        excludedDeprecatedCount=len(deprecated_matches),
                        engineLabel=f"Gemini File Search ({self.settings.gemini_model})",
                    )
            except Exception as exc:
                logger.warning("Gemini File Search 질의 실패로 로컬 요약 폴백: %s", exc)

        if not top_docs:
            summary = (
                "현행 공개 지침·매뉴얼에서 직접 일치하는 조항을 찾지 못했습니다. "
                "핵심 키워드(예: 이월금, 교습비, 회의록, 안전요원)로 다시 검색해 주세요."
            )
        else:
            lead = top_docs[0]
            lead_agency = AGENCY_MAP.get(lead.agency_id, {}).get(
                "shortName", lead.agency_id
            )
            lead_sec = lead.sections[0] if lead.sections else None
            if len(top_docs) == 1:
                summary = (
                    f"{lead_agency}의 현행 지침 「{lead.title}」"
                    f"({lead_sec.clause_number if lead_sec else ''}, p.{lead_sec.page if lead_sec else 1})에 따르면, "
                    f"{lead_sec.content if lead_sec else lead.summary}"
                )
            else:
                summary = (
                    f"질의하신 내용과 관련해 {lead_agency} 등 총 {len(current_matches)}건의 현행 지침이 확인되었습니다. "
                    f"대표 근거인 「{lead.title}」 및 시도별 기준은 아래와 같습니다."
                )

        return RagAnswer(
            query=query,
            summary=summary,
            keyPoints=key_points,
            citations=citations,
            legalBasis=legal_basis,
            excludedDeprecatedCount=len(deprecated_matches),
            engineLabel="Gemini File Search 백엔드 폴백 엔진 · 현행 지침 우선 필터",
        )

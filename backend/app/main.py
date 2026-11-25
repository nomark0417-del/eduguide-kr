from typing import Any, Dict, List, Literal, Optional

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

from app.config import Settings, get_settings
from app.data.seed_catalog import AGENCIES, AGENCY_MAP
from app.models import (
    CrawlBatchSummary,
    CrawlRunRequest,
    CrawlRunResponse,
    GuidelineDocument,
    LawBundle,
    LawSearchResponse,
    RagAnswer,
    RagAskRequest,
    SignedUrlResponse,
    TelegramBotReply,
)
from app.security import verify_scheduler_token, verify_telegram_secret
from app.services.gemini_search import GeminiFileSearchService
from app.services.law_api_proxy import LawApiProxyService
from app.services.pipeline import CrawlPipelineOrchestrator
from app.services.repository import GuidelineRepository
from app.services.storage_service import StorageService
from app.services.telegram_bot import TelegramBotService


class ServiceContainer:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.repo = GuidelineRepository(settings)
        self.storage = StorageService(settings)
        self.law_proxy = LawApiProxyService(settings)
        self.gemini = GeminiFileSearchService(settings, self.repo, self.law_proxy)
        self.pipeline = CrawlPipelineOrchestrator(
            settings, self.repo, self.storage, self.gemini
        )
        self.telegram = TelegramBotService(
            settings, self.repo, self.storage, self.gemini, self.law_proxy
        )


def get_container(request: Request) -> ServiceContainer:
    return request.app.state.container


def create_app(custom_settings: Optional[Settings] = None) -> FastAPI:
    settings = custom_settings or get_settings()
    app = FastAPI(
        title="전국 시도교육청·교육부 지침·매뉴얼 & 국가법령 통합 검색 API",
        version="2.0.0",
    )
    app.state.container = ServiceContainer(settings)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def health(container: ServiceContainer = Depends(get_container)) -> Dict[str, Any]:
        s = container.settings
        return {
            "status": "ok",
            "modes": {
                "gcs": "live" if s.use_gcs else "local_fallback",
                "firestore": "live" if s.use_firestore else "local_json",
                "geminiFileSearch": "live" if s.use_gemini_file_search else "local_fallback",
                "lawApi": "live" if s.use_live_law_api else "seed_fallback",
                "telegram": "live" if s.use_live_telegram else "dry_run",
            },
        }

    @app.get("/api/agencies")
    def list_agencies() -> List[Dict[str, Any]]:
        return AGENCIES

    @app.get("/api/guidelines", response_model=List[GuidelineDocument])
    def list_guidelines(
        q: str = Query(default=""),
        agencyIds: Optional[str] = Query(default=None),
        categories: Optional[str] = Query(default=None),
        years: Optional[str] = Query(default=None),
        formats: Optional[str] = Query(default=None),
        sourceChannels: Optional[str] = Query(default=None),
        activeOnly: bool = Query(default=True),
        sortBy: str = Query(default="latest"),
        services: ServiceContainer = Depends(get_container),
    ) -> List[GuidelineDocument]:
        def _split(val: Optional[str]) -> Optional[List[str]]:
            if not val:
                return None
            parts = [x.strip() for x in val.split(",") if x.strip()]
            return parts or None

        year_list = (
            [int(y) for y in _split(years) or [] if y.isdigit()]
            if years
            else None
        )
        return services.repo.query_guidelines(
            query=q,
            agency_ids=_split(agencyIds),
            categories=_split(categories),
            years=year_list,
            formats=_split(formats),
            source_channels=_split(sourceChannels),
            active_only=activeOnly,
            sort_by=sortBy,
        )

    @app.get("/api/guidelines/{doc_id}", response_model=GuidelineDocument)
    def get_guideline(
        doc_id: str, services: ServiceContainer = Depends(get_container)
    ) -> GuidelineDocument:
        doc = services.repo.get_by_id(doc_id)
        if not doc:
            raise HTTPException(status_code=404, detail=f"문서를 찾을 수 없습니다: {doc_id}")
        return doc

    @app.post("/api/guidelines/{doc_id}/signed-url", response_model=SignedUrlResponse)
    def create_signed_url(
        doc_id: str,
        request: Request,
        services: ServiceContainer = Depends(get_container),
    ) -> SignedUrlResponse:
        doc = services.repo.get_by_id(doc_id)
        if not doc:
            raise HTTPException(status_code=404, detail=f"문서를 찾을 수 없습니다: {doc_id}")
        base_url = str(request.base_url).rstrip("/")
        return services.storage.generate_signed_url(doc, base_api_url=base_url)

    @app.get("/api/guidelines/{doc_id}/download")
    def download_local_guideline(
        doc_id: str,
        expires: Optional[int] = Query(default=None),
        sig: Optional[str] = Query(default=None),
        services: ServiceContainer = Depends(get_container),
    ) -> Response:
        doc = services.repo.get_by_id(doc_id)
        if not doc:
            raise HTTPException(status_code=404, detail=f"문서를 찾을 수 없습니다: {doc_id}")

        if expires is not None or sig is not None:
            if not services.storage.verify_local_signature(doc, expires, sig):
                raise HTTPException(
                    status_code=403,
                    detail="서명된 다운로드 링크가 유효하지 않거나 만료되었습니다.",
                )

        local_file = services.storage.read_local_file_or_text(doc)
        if local_file is not None:
            return Response(
                content=local_file.read_bytes(),
                media_type=services.storage.build_content_type(doc.file_format),
                headers={"Content-Disposition": f'attachment; filename="{doc.id}.{doc.file_format}"'},
            )

        agency_name = AGENCY_MAP.get(doc.agency_id, {}).get("name", doc.agency_id)
        lines = [
            f"문서명: {doc.title}",
            f"소관기관: {agency_name} ({doc.year})",
            f"GCS 경로: {doc.gcs_path}",
            f"원문 URL: {doc.source_url}",
            "",
            doc.summary,
            "",
        ]
        for sec in doc.sections:
            lines.append(f"[{sec.clause_number}] {sec.title} (p.{sec.page})")
            lines.append(sec.content)
            lines.append("")

        body_bytes = "\r\n".join(lines).encode("utf-8")
        return Response(
            content=body_bytes,
            media_type="text/plain; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{doc.id}_extracted.txt"'},
        )

    @app.api_route("/api/guidelines/{doc_id}/pdf", methods=["GET", "HEAD"])
    def preview_guideline_pdf(
        doc_id: str,
        request: Request,
        services: ServiceContainer = Depends(get_container),
    ) -> Response:
        doc = services.repo.get_by_id(doc_id)
        if not doc:
            raise HTTPException(status_code=404, detail=f"문서를 찾을 수 없습니다: {doc_id}")

        pdf_bytes = services.storage.read_pdf_bytes(doc)
        if pdf_bytes is None:
            raise HTTPException(
                status_code=404,
                detail="변환된 PDF 바이너리가 아직 저장되지 않았습니다.",
            )

        return Response(
            content=b"" if request.method == "HEAD" else pdf_bytes,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'inline; filename="{doc.id}.pdf"',
                "Content-Length": str(len(pdf_bytes)),
            },
        )

    @app.post("/api/rag/ask", response_model=RagAnswer)
    def ask_rag(
        payload: RagAskRequest,
        services: ServiceContainer = Depends(get_container),
    ) -> RagAnswer:
        return services.gemini.answer_query(
            query=payload.query,
            include_deprecated=payload.include_deprecated,
        )

    @app.get("/api/laws/bundles", response_model=List[LawBundle])
    def list_law_bundles(
        services: ServiceContainer = Depends(get_container),
    ) -> List[LawBundle]:
        return services.law_proxy.get_bundles()

    @app.get("/api/laws/search", response_model=LawSearchResponse)
    async def search_laws(
        query: str = Query(default=""),
        target: Literal["law", "admrul", "ordin"] = Query(default="law"),
        services: ServiceContainer = Depends(get_container),
    ) -> LawSearchResponse:
        return await services.law_proxy.search_laws(query=query, target=target)

    @app.get("/api/laws/service/{target}/{law_id}")
    async def get_law_detail(
        target: Literal["law", "thdCmp", "admrul", "ordin"],
        law_id: str,
        services: ServiceContainer = Depends(get_container),
    ) -> Dict[str, Any]:
        return await services.law_proxy.fetch_law_service(target=target, law_id=law_id)

    @app.get("/api/batch/summary", response_model=CrawlBatchSummary)
    def get_batch_summary(
        services: ServiceContainer = Depends(get_container),
    ) -> CrawlBatchSummary:
        return services.repo.get_batch_summary()

    @app.post("/api/crawl/run", response_model=CrawlRunResponse)
    async def run_crawl_pipeline(
        payload: CrawlRunRequest = Body(default_factory=CrawlRunRequest),
        x_crawl_token: Optional[str] = Header(default=None),
        services: ServiceContainer = Depends(get_container),
    ) -> CrawlRunResponse:
        if not verify_scheduler_token(x_crawl_token, services.settings.crawl_admin_token):
            raise HTTPException(status_code=403, detail="유효하지 않은 수집 실행 토큰입니다.")
        return await services.pipeline.run(payload)

    @app.post("/api/telegram/simulate", response_model=TelegramBotReply)
    def simulate_telegram(
        payload: Dict[str, str] = Body(...),
        services: ServiceContainer = Depends(get_container),
    ) -> TelegramBotReply:
        query = payload.get("query", "").strip()
        if not query:
            raise HTTPException(status_code=400, detail="query 필드가 필요합니다.")
        return services.telegram.simulate_reply(query)

    @app.post("/webhook/telegram")
    async def telegram_webhook(
        update: Dict[str, Any] = Body(...),
        x_telegram_bot_api_secret_token: Optional[str] = Header(default=None),
        services: ServiceContainer = Depends(get_container),
    ) -> Dict[str, Any]:
        if not verify_telegram_secret(
            x_telegram_bot_api_secret_token,
            services.settings.telegram_webhook_secret,
        ):
            raise HTTPException(status_code=403, detail="Invalid Telegram webhook secret")
        return await services.telegram.handle_webhook_update(update)

    return app


app = create_app()

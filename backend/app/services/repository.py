import json
import logging
from pathlib import Path
from typing import Dict, List, Optional

from app.config import Settings
from app.data.seed_catalog import AGENCY_MAP, SEED_GUIDELINES
from app.models import CrawlBatchSummary, GuidelineDocument

logger = logging.getLogger(__name__)


class GuidelineRepository:
    """Firestore repository with local JSON catalog + seed fallback."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.catalog_path = settings.local_storage_dir / "catalog.json"
        self.batch_path = settings.local_storage_dir / "batch_summary.json"
        self._firestore_client = None
        self._ensure_local_seed()

    def _get_firestore_client(self):
        if self._firestore_client is None:
            from google.cloud import firestore

            self._firestore_client = firestore.Client(
                project=self.settings.gcp_project_id or None
            )
        return self._firestore_client

    def _ensure_local_seed(self) -> None:
        if not self.catalog_path.exists():
            self.catalog_path.write_text(
                json.dumps(SEED_GUIDELINES, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        if not self.batch_path.exists():
            default_batch = CrawlBatchSummary(
                batchId="batch-2026-11-23-weekly",
                scheduledCron="매주 월요일 03:00 (KST) · Cloud Scheduler",
                lastRunAt="2026-11-23 03:14 KST",
                nextRunAt="2026-11-30 03:00 KST",
                agenciesCovered=18,
                totalAgencies=18,
                publicOnlyVerified=True,
                gcsBucket=f"gs://{self.settings.gcs_bucket_name or 'eduguide-public-archive-kr'}",
                firestoreCollection=self.settings.firestore_collection,
            )
            self.batch_path.write_text(
                default_batch.model_dump_json(by_alias=True, indent=2),
                encoding="utf-8",
            )

    def load_all(self) -> List[GuidelineDocument]:
        if self.settings.use_firestore:
            try:
                client = self._get_firestore_client()
                docs = client.collection(self.settings.firestore_collection).stream()
                items = [GuidelineDocument.model_validate(d.to_dict()) for d in docs]
                if items:
                    return items
            except Exception as exc:
                logger.warning("Firestore 조회 실패로 로컬 카탈로그로 폴백합니다: %s", exc)

        raw = json.loads(self.catalog_path.read_text(encoding="utf-8"))
        return [GuidelineDocument.model_validate(item) for item in raw]

    def get_by_id(self, doc_id: str) -> Optional[GuidelineDocument]:
        for doc in self.load_all():
            if doc.id == doc_id:
                return doc
        return None

    def upsert(self, doc: GuidelineDocument) -> GuidelineDocument:
        if self.settings.use_firestore:
            try:
                client = self._get_firestore_client()
                client.collection(self.settings.firestore_collection).document(doc.id).set(
                    doc.model_dump(by_alias=True)
                )
            except Exception as exc:
                logger.warning("Firestore 저장 실패(로컬 저장 유지): %s", exc)

        docs = self.load_all()
        by_id: Dict[str, GuidelineDocument] = {d.id: d for d in docs}
        by_id[doc.id] = doc
        serialized = [d.model_dump(by_alias=True) for d in by_id.values()]
        self.catalog_path.write_text(
            json.dumps(serialized, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return doc

    def query_guidelines(
        self,
        query: str = "",
        agency_ids: Optional[List[str]] = None,
        categories: Optional[List[str]] = None,
        years: Optional[List[int]] = None,
        formats: Optional[List[str]] = None,
        source_channels: Optional[List[str]] = None,
        active_only: bool = True,
        sort_by: str = "latest",
    ) -> List[GuidelineDocument]:
        docs = self.load_all()
        filtered: List[GuidelineDocument] = []
        for doc in docs:
            if active_only and doc.status == "deprecated":
                continue
            if agency_ids and doc.agency_id not in agency_ids:
                continue
            if categories and doc.category not in categories:
                continue
            if years and doc.year not in years:
                continue
            if formats and doc.file_format not in formats:
                continue
            if source_channels and doc.source_channel not in source_channels:
                continue
            filtered.append(doc)

        tokens = [
            tok.strip("?!.,").lower()
            for tok in query.split()
            if tok.strip("?!.,") and tok.strip("?!.,") not in {"및", "또는", "대한", "관련"}
        ]
        if not tokens:
            if sort_by == "agency":
                return sorted(
                    filtered,
                    key=lambda d: AGENCY_MAP.get(d.agency_id, {}).get("name", d.agency_id),
                )
            return sorted(filtered, key=lambda d: (d.year, d.effective_date), reverse=True)

        scored: List[tuple[int, int, GuidelineDocument]] = []
        for doc in filtered:
            agency = AGENCY_MAP.get(doc.agency_id, {})
            corpus_title = doc.title.lower()
            corpus_agency = f"{agency.get('name', '')} {agency.get('shortName', '')}".lower()
            corpus_body = " ".join(
                [
                    doc.summary,
                    " ".join(doc.tags),
                    " ".join(f"{s.clause_number} {s.title} {s.content}" for s in doc.sections),
                ]
            ).lower()

            hits = 0
            score = 0
            for tok in tokens:
                stem = tok[:-1] if len(tok) > 2 and tok[-1] in "은는이가을를의에와과도만" else tok
                hit = False
                if stem in corpus_title:
                    score += 12
                    hit = True
                if stem in corpus_agency:
                    score += 10
                    hit = True
                if stem in corpus_body:
                    score += 5
                    hit = True
                if hit:
                    hits += 1

            min_required = len(tokens) if len(tokens) <= 2 else max(2, (len(tokens) + 1) // 2)
            if hits >= min_required:
                if doc.status == "active":
                    score += 1
                scored.append((hits, score, doc))

        scored.sort(key=lambda item: (item[0], item[1], item[2].year), reverse=True)
        return [item[2] for item in scored]

    def get_batch_summary(self) -> CrawlBatchSummary:
        raw = json.loads(self.batch_path.read_text(encoding="utf-8"))
        return CrawlBatchSummary.model_validate(raw)

    def save_batch_summary(self, summary: CrawlBatchSummary) -> None:
        self.batch_path.write_text(
            summary.model_dump_json(by_alias=True, indent=2),
            encoding="utf-8",
        )

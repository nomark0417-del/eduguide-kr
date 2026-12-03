import json
import logging
import re
from pathlib import Path
from typing import Dict, List, Optional

from app.config import Settings
from app.data.seed_catalog import AGENCIES, AGENCY_MAP, SEED_GUIDELINES
from app.models import CrawlBatchSummary, GuidelineDocument

logger = logging.getLogger(__name__)

_STOP_WORDS = {
    "및",
    "또는",
    "대한",
    "관련",
    "대해",
    "어떻게",
    "무엇",
    "얼마",
    "알려줘",
    "알려주세요",
    "되나요",
    "있나요",
    "인가요",
    "합니까",
    "하는",
    "경우",
}

_KOREAN_DOMAIN_ALIAS_GROUPS = (
    ("학폭", "학교폭력"),
    ("방과후", "늘봄", "늘봄학교", "돌봄", "초등돌봄"),
    ("교습비", "수강료", "교습료"),
    ("이월금", "이월액", "명시이월", "사고이월"),
    ("생기부", "학교생활기록부"),
    ("학운위", "학교운영위원회"),
    ("체험학습", "현장체험학습", "수학여행"),
    ("계약제교원", "기간제교원", "기간제교사"),
    ("초등", "초등학교"),
    ("중등", "중고등학교"),
)


def _normalize_korean_search_text(text: str) -> str:
    return re.sub(r"[·ㆍ•・\s]+", "", (text or "").lower())


_COMPOUND_QUERY_TERMS = {
    _normalize_korean_search_text(term)
    for group in _KOREAN_DOMAIN_ALIAS_GROUPS
    for term in group
} | {"학교회계", "교육과정", "교원인사", "예산편성", "생활지도"}

_GENERIC_AGENCY_TOKENS = {
    "교육청",
    "시교육청",
    "도교육청",
    "특별자치시교육청",
    "특별자치도교육청",
    "특별시",
    "광역시",
    "특별자치시",
    "특별자치도",
    "서울시",
    "부산시",
    "대구시",
    "인천시",
    "광주시",
    "대전시",
    "울산시",
    "세종시",
    "강원도",
    "충북도",
    "충남도",
    "전북도",
    "전남도",
    "경북도",
    "경남도",
    "제주도",
}

_AGENCY_SEARCH_TOKENS = _GENERIC_AGENCY_TOKENS | {
    tok
    for ag in AGENCIES
    for tok in (
        ag["name"].lower(),
        _normalize_korean_search_text(ag["name"]),
        re.sub(r"교육청$", "", ag["name"]).strip().lower(),
        _normalize_korean_search_text(re.sub(r"교육청$", "", ag["name"]).strip()),
        ag["shortName"].lower(),
        _normalize_korean_search_text(ag["shortName"]),
        re.sub(r"교육청$", "", ag["shortName"]).strip().lower(),
        ag["region"].lower(),
        _normalize_korean_search_text(ag["region"]),
    )
    if tok
}


def _strip_korean_particle(token: str) -> str:
    cleaned = re.sub(r"^[('\"[{]+", "", re.sub(r"[?!.,'\")\]}]+$", "", token))
    if len(cleaned) <= 2:
        return cleaned
    for suffix in ("에서", "으로", "에게", "까지", "부터", "처럼", "보다"):
        if cleaned.endswith(suffix) and len(cleaned) - len(suffix) >= 2:
            return cleaned[: -len(suffix)]
    for suffix in "은는이가을를의에와과도만":
        if cleaned.endswith(suffix) and len(cleaned) - 1 >= 2:
            return cleaned[:-1]
    return cleaned


def _tokenize_query(query: str) -> List[str]:
    stemmed: List[str] = []
    for part in (query or "").strip().split():
        cleaned = part.rstrip("?!.,").strip()
        if not cleaned or cleaned in _STOP_WORDS:
            continue
        stem = _strip_korean_particle(cleaned)
        chosen = stem if len(stem) >= 2 else cleaned
        if chosen:
            stemmed.append(chosen)

    coalesced: List[str] = []
    idx = 0
    while idx < len(stemmed):
        matched_span = 1
        chosen_tok = stemmed[idx]
        max_span = min(4, len(stemmed) - idx)
        for span in range(max_span, 1, -1):
            joined = _normalize_korean_search_text("".join(stemmed[idx : idx + span]))
            if joined in _COMPOUND_QUERY_TERMS:
                matched_span = span
                chosen_tok = joined
                break
        coalesced.append(chosen_tok)
        idx += matched_span

    seen = set()
    result: List[str] = []
    for tok in coalesced:
        key = tok.lower()
        if key not in seen:
            seen.add(key)
            result.append(tok.lower())
    return result


def _is_agency_identifier_token(token_lower: str, token_norm: str) -> bool:
    return token_lower in _AGENCY_SEARCH_TOKENS or (
        bool(token_norm) and token_norm in _AGENCY_SEARCH_TOKENS
    )


def _expand_token_aliases(token: str) -> List[str]:
    lower = token.strip().lower()
    if not lower:
        return []
    norm = _normalize_korean_search_text(lower)
    variants = [lower]
    if norm and norm not in variants:
        variants.append(norm)
    for group in _KOREAN_DOMAIN_ALIAS_GROUPS:
        if any(item == lower or item == norm for item in group):
            for item in group:
                if item not in variants:
                    variants.append(item)
    return variants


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
        pre_agency_filtered: List[GuidelineDocument] = []
        for doc in docs:
            if active_only and doc.status == "deprecated":
                continue
            if categories and doc.category not in categories:
                continue
            if years and doc.year not in years:
                continue
            if formats and doc.file_format not in formats:
                continue
            if source_channels and doc.source_channel not in source_channels:
                continue
            pre_agency_filtered.append(doc)

        tokens = _tokenize_query(query)
        if not tokens:
            filtered = (
                [d for d in pre_agency_filtered if d.agency_id in agency_ids]
                if agency_ids
                else pre_agency_filtered
            )
            if sort_by == "agency":
                return sorted(
                    filtered,
                    key=lambda d: AGENCY_MAP.get(d.agency_id, {}).get("name", d.agency_id),
                )
            return sorted(filtered, key=lambda d: (d.year, d.effective_date), reverse=True)

        scored_all: List[tuple[int, int, int, bool, GuidelineDocument]] = []
        for doc in pre_agency_filtered:
            agency = AGENCY_MAP.get(doc.agency_id, {})
            corpus_title = doc.title.lower()
            corpus_agency = (
                f"{agency.get('name', '')} {agency.get('shortName', '')} {agency.get('region', '')}"
            ).lower()
            metrics_text = (
                " ".join(f"{k} {v}" for k, v in doc.comparison_metrics.items())
                if doc.comparison_metrics
                else ""
            )
            section_parts: List[str] = []
            for s in doc.sections:
                table_text = (
                    f"{s.table.caption} {' '.join(s.table.headers)} "
                    f"{' '.join(cell for row in s.table.rows for cell in row)}"
                    if s.table
                    else ""
                )
                section_parts.append(f"{s.clause_number} {s.title} {s.content} {table_text}")
            corpus_body = " ".join(
                [
                    doc.summary,
                    " ".join(doc.tags),
                    metrics_text,
                    " ".join(section_parts),
                ]
            ).lower()
            norm_title = _normalize_korean_search_text(corpus_title)
            norm_agency = _normalize_korean_search_text(corpus_agency)
            norm_body = _normalize_korean_search_text(corpus_body)

            hits = 0
            direct_hits = 0
            has_non_agency_hit = False
            score = 0
            for stem in tokens:
                norm_stem = _normalize_korean_search_text(stem)
                aliases = _expand_token_aliases(stem)
                is_agency_tok = _is_agency_identifier_token(stem, norm_stem)
                hit = False
                token_direct = False

                for field_raw, field_norm, weight in (
                    (corpus_title, norm_title, 12),
                    (corpus_agency, norm_agency, 10),
                    (corpus_body, norm_body, 5),
                ):
                    if stem in field_raw:
                        score += weight + 2
                        hit = True
                        token_direct = True
                    elif len(norm_stem) >= 2 and norm_stem in field_norm:
                        score += weight
                        hit = True
                        token_direct = True
                    else:
                        for alias in aliases:
                            if alias in (stem, norm_stem):
                                continue
                            norm_alias = _normalize_korean_search_text(alias)
                            if alias in field_raw or (len(norm_alias) >= 2 and norm_alias in field_norm):
                                score += max(2, round(weight * 0.6))
                                hit = True
                                break

                if hit:
                    hits += 1
                    if token_direct:
                        direct_hits += 1
                    if not is_agency_tok:
                        has_non_agency_hit = True

            if doc.status == "active":
                score += 1
            scored_all.append((hits, direct_hits, score, has_non_agency_hit, doc))

        has_non_agency_query_token = any(
            not _is_agency_identifier_token(tok, _normalize_korean_search_text(tok))
            for tok in tokens
        )
        min_required = len(tokens) if len(tokens) <= 2 else max(2, (len(tokens) + 1) // 2)
        primary = [
            item
            for item in scored_all
            if item[0] >= min_required and (not has_non_agency_query_token or item[3])
        ]
        global_selected = (
            primary
            if primary or len(tokens) < 2
            else [
                item
                for item in scored_all
                if item[0] >= 1 and (item[3] if has_non_agency_query_token else True)
            ]
        )
        selected = (
            [item for item in global_selected if item[4].agency_id in agency_ids]
            if agency_ids
            else global_selected
        )

        if sort_by == "latest":
            selected.sort(key=lambda item: (item[0], item[1], item[4].year, item[2]), reverse=True)
        elif sort_by == "agency":
            selected.sort(
                key=lambda item: (
                    AGENCY_MAP.get(item[4].agency_id, {}).get("name", item[4].agency_id),
                    -item[2],
                )
            )
        else:
            selected.sort(key=lambda item: (item[0], item[1], item[2], item[4].year), reverse=True)
        return [item[4] for item in selected]

    def get_batch_summary(self) -> CrawlBatchSummary:
        raw = json.loads(self.batch_path.read_text(encoding="utf-8"))
        return CrawlBatchSummary.model_validate(raw)

    def save_batch_summary(self, summary: CrawlBatchSummary) -> None:
        self.batch_path.write_text(
            summary.model_dump_json(by_alias=True, indent=2),
            encoding="utf-8",
        )

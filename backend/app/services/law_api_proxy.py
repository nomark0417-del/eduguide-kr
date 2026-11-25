import json
import logging
import time
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Literal, Optional, Tuple
from urllib.parse import quote

import httpx

from app.config import Settings
from app.data.seed_catalog import AGENCY_MAP, SEED_LAW_BUNDLES
from app.models import (
    LawBundle,
    LawSearchResponse,
    LawSearchResultItem,
    LegalBasisCitation,
    OrdinanceClauseRef,
    ThreeTierRow,
)
from app.security import assert_public_url

logger = logging.getLogger(__name__)

LAW_SEARCH_ENDPOINT = "https://www.law.go.kr/DRF/lawSearch.do"
LAW_SERVICE_ENDPOINT = "https://www.law.go.kr/DRF/lawService.do"


class LawApiProxyService:
    """Proxy & TTL cache for Korea National Law Information Center Open API (open.law.go.kr)."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._cache: Dict[str, Tuple[float, Any]] = {}
        self._seed_bundles = [LawBundle.model_validate(b) for b in SEED_LAW_BUNDLES]

    def _get_cached(self, key: str) -> Optional[Any]:
        entry = self._cache.get(key)
        if not entry:
            return None
        expires_at, value = entry
        if time.time() > expires_at:
            self._cache.pop(key, None)
            return None
        return value

    def _set_cached(self, key: str, value: Any) -> None:
        ttl = max(1, self.settings.law_cache_ttl_seconds)
        self._cache[key] = (time.time() + ttl, value)

    def get_bundles(self) -> List[LawBundle]:
        return self._seed_bundles

    def parse_law_search_payload(
        self, raw_text: str, target: str
    ) -> List[LawSearchResultItem]:
        """Parse either JSON or XML response from open.law.go.kr lawSearch.do."""
        items: List[LawSearchResultItem] = []
        trimmed = raw_text.strip()
        if not trimmed:
            return items

        if trimmed.startswith("{") or trimmed.startswith("["):
            data = json.loads(trimmed)
            container = (
                data.get("LawSearch")
                or data.get("AdmRulSearch")
                or data.get("OrdinSearch")
                or data
            )
            raw_list = (
                container.get("law")
                or container.get("admrul")
                or container.get("ordin")
                or []
            )
            if isinstance(raw_list, dict):
                raw_list = [raw_list]

            for row in raw_list:
                name = str(
                    row.get("법령명한글")
                    or row.get("행정규칙명")
                    or row.get("자치법규명")
                    or ""
                ).strip()
                law_id = str(row.get("법령ID") or row.get("행정규칙ID") or row.get("자치법규ID") or "").strip()
                mst_id = str(row.get("법령일련번호") or row.get("행정규칙일련번호") or row.get("자치법규일련번호") or "").strip()
                if not name:
                    continue
                detail_path = str(row.get("법령상세링크") or "").strip()
                law_url = (
                    f"https://www.law.go.kr{detail_path}"
                    if detail_path.startswith("/")
                    else f"https://www.law.go.kr/법령/{quote(name)}"
                )
                items.append(
                    LawSearchResultItem(
                        lawName=name,
                        lawId=law_id or mst_id,
                        mstId=mst_id or law_id,
                        target="admrul" if target == "admrul" else "ordin" if target == "ordin" else "law",
                        promulgationDate=str(row.get("공포일자") or ""),
                        effectiveDate=str(row.get("시행일자") or ""),
                        ministryOrAgency=str(
                            row.get("소관부처명") or row.get("지자체기관명") or ""
                        ),
                        lawGoKrUrl=law_url,
                        matchedBundleId=self._match_bundle_id(name),
                    )
                )
            return items

        root = ET.fromstring(trimmed)
        node_names = ("law", "admrul", "ordin")
        for node_name in node_names:
            for row_el in root.findall(f".//{node_name}"):
                name = (
                    row_el.findtext("법령명한글")
                    or row_el.findtext("행정규칙명")
                    or row_el.findtext("자치법규명")
                    or ""
                ).strip()
                if not name:
                    continue
                law_id = (
                    row_el.findtext("법령ID")
                    or row_el.findtext("행정규칙ID")
                    or row_el.findtext("자치법규ID")
                    or ""
                ).strip()
                mst_id = (
                    row_el.findtext("법령일련번호")
                    or row_el.findtext("행정규칙일련번호")
                    or row_el.findtext("자치법규일련번호")
                    or ""
                ).strip()
                detail_path = (row_el.findtext("법령상세링크") or "").strip()
                law_url = (
                    f"https://www.law.go.kr{detail_path}"
                    if detail_path.startswith("/")
                    else f"https://www.law.go.kr/법령/{quote(name)}"
                )
                items.append(
                    LawSearchResultItem(
                        lawName=name,
                        lawId=law_id or mst_id,
                        mstId=mst_id or law_id,
                        target="admrul" if target == "admrul" else "ordin" if target == "ordin" else "law",
                        promulgationDate=(row_el.findtext("공포일자") or "").strip(),
                        effectiveDate=(row_el.findtext("시행일자") or "").strip(),
                        ministryOrAgency=(
                            row_el.findtext("소관부처명")
                            or row_el.findtext("지자체기관명")
                            or ""
                        ).strip(),
                        lawGoKrUrl=law_url,
                        matchedBundleId=self._match_bundle_id(name),
                    )
                )
        return items

    def _match_bundle_id(self, law_name: str) -> Optional[str]:
        for bundle in self._seed_bundles:
            if bundle.statute_name in law_name or law_name in bundle.title:
                return bundle.id
        return None

    def _search_seed_items(
        self, query: str, target: str
    ) -> tuple[List[LawSearchResultItem], List[LawBundle]]:
        tokens = [t.strip("?!.,").lower() for t in query.split() if t.strip("?!.,")]
        matched_bundles: List[LawBundle] = []
        items: List[LawSearchResultItem] = []

        for bundle in self._seed_bundles:
            haystack = " ".join(
                [
                    bundle.title,
                    bundle.statute_name,
                    bundle.decree_name,
                    bundle.rule_name,
                    " ".join(bundle.tags),
                    " ".join(
                        f"{r.topic} {r.statute.article_number} {r.statute.content} "
                        f"{r.decree.content if r.decree else ''} {r.rule.content if r.rule else ''}"
                        for r in bundle.rows
                    ),
                ]
            ).lower()

            if not tokens or any(
                (t[:-1] if len(t) > 2 and t[-1] in "은는이가을를의에와과도만" else t) in haystack
                for t in tokens
            ):
                matched_bundles.append(bundle)
                items.append(
                    LawSearchResultItem(
                        lawName=bundle.statute_name,
                        lawId=bundle.law_id,
                        mstId=bundle.mst_id,
                        target="admrul" if target == "admrul" else "ordin" if target == "ordin" else "law",
                        effectiveDate=bundle.effective_date,
                        ministryOrAgency="교육부",
                        lawGoKrUrl=bundle.law_go_kr_url,
                        matchedBundleId=bundle.id,
                    )
                )
        return items, matched_bundles

    async def search_laws(
        self,
        query: str = "",
        target: Literal["law", "admrul", "ordin"] = "law",
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> LawSearchResponse:
        cache_key = f"search:{target}:{query.strip().lower()}"
        cached = self._get_cached(cache_key)
        if cached is not None:
            return cached

        seed_items, matched_bundles = self._search_seed_items(query, target)

        if self.settings.use_live_law_api and query.strip():
            assert_public_url(LAW_SEARCH_ENDPOINT)
            params = {
                "OC": self.settings.law_api_oc,
                "target": target,
                "type": "JSON",
                "query": query.strip(),
                "display": "20",
            }
            try:
                async with httpx.AsyncClient(
                    timeout=10.0, transport=transport
                ) as client:
                    resp = await client.get(LAW_SEARCH_ENDPOINT, params=params)
                    resp.raise_for_status()
                    live_items = self.parse_law_search_payload(resp.text, target)
                    if live_items:
                        result = LawSearchResponse(
                            query=query,
                            target=target,
                            sourceMode="live",
                            items=live_items,
                            bundles=matched_bundles,
                        )
                        self._set_cached(cache_key, result)
                        return result
            except (httpx.HTTPError, ET.ParseError, ValueError) as exc:
                logger.warning("open.law.go.kr 검색 실패로 시드 폴백: %s", exc)

        result = LawSearchResponse(
            query=query,
            target=target,
            sourceMode="seed",
            items=seed_items,
            bundles=matched_bundles,
        )
        self._set_cached(cache_key, result)
        return result

    async def fetch_law_service(
        self,
        target: Literal["law", "thdCmp", "admrul", "ordin"],
        law_id: str,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> Dict[str, Any]:
        cache_key = f"service:{target}:{law_id}"
        cached = self._get_cached(cache_key)
        if cached is not None:
            return cached

        if self.settings.use_live_law_api:
            assert_public_url(LAW_SERVICE_ENDPOINT)
            params = {
                "OC": self.settings.law_api_oc,
                "target": target,
                "ID": law_id,
                "type": "JSON",
            }
            try:
                async with httpx.AsyncClient(
                    timeout=10.0, transport=transport
                ) as client:
                    resp = await client.get(LAW_SERVICE_ENDPOINT, params=params)
                    resp.raise_for_status()
                    payload = resp.json() if resp.text.strip().startswith("{") else {"rawXml": resp.text}
                    out = {"sourceMode": "live", "target": target, "id": law_id, "data": payload}
                    self._set_cached(cache_key, out)
                    return out
            except (httpx.HTTPError, ValueError) as exc:
                logger.warning("open.law.go.kr 상세 조회 실패로 시드 폴백: %s", exc)

        for bundle in self._seed_bundles:
            if bundle.law_id == law_id or bundle.mst_id == law_id or bundle.id == law_id:
                out = {
                    "sourceMode": "seed",
                    "target": target,
                    "id": law_id,
                    "data": bundle.model_dump(by_alias=True),
                }
                self._set_cached(cache_key, out)
                return out

        return {"sourceMode": "seed", "target": target, "id": law_id, "data": None}

    def find_legal_basis(self, query: str, limit: int = 3) -> List[LegalBasisCitation]:
        tokens = [
            t.strip("?!.,").lower()
            for t in query.split()
            if t.strip("?!.,") and t.strip("?!.,") not in {"및", "또는", "대한", "관련"}
        ]
        if not tokens:
            return []

        scored: List[tuple[int, int, LawBundle, ThreeTierRow]] = []
        for bundle in self._seed_bundles:
            for row in bundle.rows:
                corpus = " ".join(
                    [
                        bundle.title,
                        bundle.statute_name,
                        " ".join(bundle.tags),
                        row.topic,
                        row.statute.article_number,
                        row.statute.article_title,
                        row.statute.content,
                        row.decree.content if row.decree else "",
                        row.rule.content if row.rule else "",
                        " ".join(
                            f"{AGENCY_MAP.get(o.agency_id, {}).get('name', '')} {o.content}"
                            for o in row.related_ordinances
                        ),
                    ]
                ).lower()
                hits = 0
                score = 0
                for tok in tokens:
                    stem = tok[:-1] if len(tok) > 2 and tok[-1] in "은는이가을를의에와과도만" else tok
                    if stem in corpus:
                        hits += 1
                        score += 6 if stem in row.topic.lower() else 3
                min_req = len(tokens) if len(tokens) <= 2 else max(2, (len(tokens) + 1) // 2)
                if hits >= min_req:
                    scored.append((hits, score, bundle, row))

        scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
        return [
            LegalBasisCitation(
                bundleId=bundle.id,
                rowId=row.id,
                lawName=row.statute.law_name,
                articleNumber=row.statute.article_number,
                articleTitle=row.statute.article_title,
                levelLabel="법률",
                summary=row.topic,
                lawGoKrUrl=row.statute.law_go_kr_url,
            )
            for _, _, bundle, row in scored[:limit]
        ]

    def get_row_by_id(self, row_id: str) -> Optional[tuple[LawBundle, ThreeTierRow]]:
        for bundle in self._seed_bundles:
            for row in bundle.rows:
                if row.id == row_id:
                    return bundle, row
        return None

    def get_ordinances_for_row(self, row_id: str) -> List[OrdinanceClauseRef]:
        found = self.get_row_by_id(row_id)
        if not found:
            return []
        _, row = found
        return row.related_ordinances

import logging
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import List

import httpx

from app.security import SecurityPolicyError, assert_public_url

logger = logging.getLogger(__name__)

OPEN_GO_KR_API_ENDPOINT = (
    "https://apis.data.go.kr/1741000/OrginlInfoListService/getOrginlInfoList"
)


@dataclass
class OpenGoKrDocumentMeta:
    title: str
    institution_name: str
    agency_id: str
    disclosure_type: str  # "open_go_kr_full" | "open_go_kr_partial"
    source_url: str
    attachment_url: str
    file_name: str
    published_date: str


class OpenGoKrClient:
    """Client for public data portal open.go.kr original document listing API."""

    def __init__(self, api_key: str = "", timeout_seconds: float = 12.0) -> None:
        self.api_key = api_key.strip()
        self.timeout_seconds = timeout_seconds

    @staticmethod
    def _classify_disclosure(othbc_se_nm: str) -> str:
        text = (othbc_se_nm or "").strip()
        if "부분" in text:
            return "open_go_kr_partial"
        return "open_go_kr_full"

    @staticmethod
    def _map_institution_to_agency(inst_name: str) -> str:
        mapping = {
            "교육부": "moe",
            "서울": "seoul",
            "부산": "busan",
            "대구": "daegu",
            "인천": "incheon",
            "광주": "gwangju",
            "대전": "daejeon",
            "울산": "ulsan",
            "세종": "sejong",
            "경기": "gyeonggi",
            "강원": "gangwon",
            "충북": "chungbuk",
            "충청북": "chungbuk",
            "충남": "chungnam",
            "충청남": "chungnam",
            "전북": "jeonbuk",
            "전남": "jeonnam",
            "전라남": "jeonnam",
            "경북": "gyeongbuk",
            "경상북": "gyeongbuk",
            "경남": "gyeongnam",
            "경상남": "gyeongnam",
            "제주": "jeju",
        }
        for key, agency_id in mapping.items():
            if key in inst_name:
                return agency_id
        return "moe"

    def parse_xml_items(self, xml_text: str) -> List[OpenGoKrDocumentMeta]:
        root = ET.fromstring(xml_text)
        items: List[OpenGoKrDocumentMeta] = []
        for item_el in root.findall(".//item"):
            title = (item_el.findtext("infoSj") or item_el.findtext("sj") or "").strip()
            inst_name = (item_el.findtext("insttNm") or "교육부").strip()
            othbc_nm = (item_el.findtext("othbcSeNm") or "공개").strip()
            source_url = (
                item_el.findtext("infoUrl")
                or "https://www.open.go.kr/othicInfo/infoList/orginlInfoList.do"
            ).strip()
            attach_url = (item_el.findtext("atchFileUrl") or "").strip()
            file_name = (item_el.findtext("atchFileNm") or f"{title[:30]}.pdf").strip()
            pub_date = (item_el.findtext("prodDe") or "2026-01-01").strip()

            try:
                safe_source = assert_public_url(source_url)
                safe_attach = assert_public_url(attach_url) if attach_url else ""
            except SecurityPolicyError:
                continue

            if not title:
                continue

            items.append(
                OpenGoKrDocumentMeta(
                    title=title,
                    institution_name=inst_name,
                    agency_id=self._map_institution_to_agency(inst_name),
                    disclosure_type=self._classify_disclosure(othbc_nm),
                    source_url=safe_source,
                    attachment_url=safe_attach,
                    file_name=file_name,
                    published_date=pub_date,
                )
            )
        return items

    async def fetch_education_disclosures(
        self, query: str = "교육 지침", num_rows: int = 10
    ) -> List[OpenGoKrDocumentMeta]:
        if not self.api_key:
            return []

        assert_public_url(OPEN_GO_KR_API_ENDPOINT)
        params = {
            "serviceKey": self.api_key,
            "pageNo": "1",
            "numOfRows": str(num_rows),
            "infoSj": query,
        }
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            try:
                resp = await client.get(OPEN_GO_KR_API_ENDPOINT, params=params)
                resp.raise_for_status()
                return self.parse_xml_items(resp.text)
            except (httpx.HTTPError, ET.ParseError) as exc:
                logger.warning("open.go.kr API 호출/파싱 실패: %s", exc)
                return []

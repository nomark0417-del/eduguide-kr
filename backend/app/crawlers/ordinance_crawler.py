import asyncio
import datetime as dt
import html as html_lib
import re
from typing import Dict, List, Optional, Sequence
from urllib.parse import quote

import httpx

from app.crawlers.portal_crawler import CRAWLER_USER_AGENT, build_crawler_ssl_context
from app.data.seed_catalog import AGENCY_MAP
from app.models import EducationOrdinance
from app.security import assert_public_url

ELIS_EDULAW_URL = "https://www.elis.go.kr/edulaw/eduLawList"
KST_TZ = dt.timezone(dt.timedelta(hours=9))

AGENCY_ELIS_ORG_CODES: Dict[str, List[str]] = {
    "seoul": ["7010000"],
    "busan": ["7150000"],
    "daegu": ["7240000"],
    "incheon": ["7310000"],
    "gwangju": ["7380000"],
    "daejeon": ["7430000"],
    "ulsan": ["7480000"],
    "sejong": ["9300000"],
    "gyeonggi": ["7530000"],
    "gangwon": ["7801000"],
    "chungbuk": ["8000000"],
    "chungnam": ["8140000"],
    "jeonbuk": ["8321000"],
    "jeonnam": ["7140000", "8490000"],
    "gyeongbuk": ["8750000"],
    "gyeongnam": ["9010000"],
    "jeju": ["9290000"],
}


def map_ordinance_agency_name_to_id(agency_name: str) -> str:
    clean = (agency_name or "").strip()
    if not clean:
        return "moe"
    if "전남광주" in clean:
        return "jeonnam"
    mapping = (
        ("서울", "seoul"),
        ("부산", "busan"),
        ("대구", "daegu"),
        ("인천", "incheon"),
        ("광주", "gwangju"),
        ("대전", "daejeon"),
        ("울산", "ulsan"),
        ("세종", "sejong"),
        ("경기", "gyeonggi"),
        ("강원", "gangwon"),
        ("충북", "chungbuk"),
        ("충청북", "chungbuk"),
        ("충남", "chungnam"),
        ("충청남", "chungnam"),
        ("전북", "jeonbuk"),
        ("전라북", "jeonbuk"),
        ("전남", "jeonnam"),
        ("전라남", "jeonnam"),
        ("경북", "gyeongbuk"),
        ("경상북", "gyeongbuk"),
        ("경남", "gyeongnam"),
        ("경상남", "gyeongnam"),
        ("제주", "jeju"),
        ("교육부", "moe"),
    )
    for key, agency_id in mapping:
        if key in clean:
            return agency_id
    return "moe"


def _strip_tags_clean(fragment: str) -> str:
    no_tags = re.sub(r"<[^>]+>", " ", fragment or "")
    unescaped = html_lib.unescape(no_tags)
    return re.sub(r"\s+", " ", unescaped).strip()


def parse_elis_edulaw_html(
    html_text: str,
    default_agency_name: str = "",
    default_agency_id: str = "",
) -> List[EducationOrdinance]:
    results: List[EducationOrdinance] = []
    seen: set[str] = set()
    collected_label = f"{dt.datetime.now(KST_TZ).strftime('%Y-%m-%d %H:%M')} KST"

    for row_match in re.finditer(r"<tr[^>]*>([\s\S]*?)</tr>", html_text, re.IGNORECASE):
        row_html = row_match.group(1) or ""
        if re.search(r"<th[\s>]", row_html, re.IGNORECASE):
            continue
        cells = re.findall(r"<td[^>]*>([\s\S]*?)</td>", row_html, re.IGNORECASE)
        if len(cells) < 4 or len(cells) > 6:
            continue

        if len(cells) >= 5:
            raw_agency = _strip_tags_clean(cells[0])
            title_html = cells[1]
            kind = _strip_tags_clean(cells[2])
            pub_date = _strip_tags_clean(cells[3])
            rev_type = _strip_tags_clean(cells[4])
        else:
            raw_agency = default_agency_name
            title_html = cells[0]
            kind = _strip_tags_clean(cells[1])
            pub_date = _strip_tags_clean(cells[2])
            rev_type = _strip_tags_clean(cells[3])

        title = _strip_tags_clean(title_html)
        if not title or title == "법규명":
            continue
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", pub_date):
            continue

        effective_agency = (
            raw_agency or _strip_tags_clean((title.split() or ["시도교육청"])[0])
        )
        agency_id = default_agency_id or map_ordinance_agency_name_to_id(effective_agency)

        mst_match = re.search(r"MST=(\d+)", title_html, re.IGNORECASE)
        mst_id = mst_match.group(1) if mst_match else ""
        law_go_kr_url = (
            f"https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq={mst_id}"
            if mst_id
            else f"https://www.law.go.kr/자치법규/{quote(title, safe='')}"
        )
        elis_url = f"{ELIS_EDULAW_URL}?srchKwd={quote(title, safe='')}"
        fallback_slug = re.sub(r"[^가-힣a-zA-Z0-9]", "", title)[:16] or "item"
        ord_id = f"ordin-{agency_id}-{mst_id or fallback_slug}"

        if ord_id in seen:
            continue
        seen.add(ord_id)

        results.append(
            EducationOrdinance(
                id=ord_id,
                agencyId=agency_id,
                agencyName=effective_agency,
                title=title,
                ordinanceKind=kind or "기타",
                promulgationDate=pub_date,
                revisionType=rev_type or "기타",
                mstId=mst_id or ord_id,
                lawGoKrUrl=law_go_kr_url,
                elisUrl=elis_url,
                collectedAt=collected_label,
            )
        )

    return results


async def fetch_education_ordinances(
    agency_ids: Optional[Sequence[str]] = None,
    max_pages: int = 1,
    page_size: int = 50,
    query: str = "",
    transport: Optional[httpx.AsyncBaseTransport] = None,
) -> List[EducationOrdinance]:
    assert_public_url(ELIS_EDULAW_URL)
    target_agencies = [
        aid for aid in (agency_ids or list(AGENCY_ELIS_ORG_CODES.keys()))
        if aid in AGENCY_ELIS_ORG_CODES
    ]
    collected: List[EducationOrdinance] = []
    seen_ids: set[str] = set()
    ssl_ctx = build_crawler_ssl_context()
    sem = asyncio.Semaphore(4)

    async def _fetch_org(
        client: httpx.AsyncClient, aid: str, org_code: str
    ) -> List[EducationOrdinance]:
        async with sem:
            out: List[EducationOrdinance] = []
            ag_name = str(AGENCY_MAP.get(aid, {}).get("name") or "")
            for page in range(1, max(1, max_pages) + 1):
                params = {
                    "org": org_code,
                    "curPage": str(page),
                    "pageSize": str(min(100, max(10, page_size))),
                }
                if query.strip():
                    params["srchKwd"] = query.strip()
                try:
                    resp = await client.get(ELIS_EDULAW_URL, params=params)
                    if resp.status_code != 200:
                        break
                    rows = parse_elis_edulaw_html(
                        resp.text,
                        default_agency_name=ag_name,
                        default_agency_id=aid,
                    )
                    if not rows:
                        break
                    out.extend(rows)
                    if len(rows) < page_size:
                        break
                except httpx.HTTPError:
                    break
            return out

    client_kwargs = {
        "timeout": 15.0,
        "follow_redirects": True,
        "headers": {"User-Agent": CRAWLER_USER_AGENT},
    }
    if transport is not None:
        client_kwargs["transport"] = transport
    else:
        client_kwargs["verify"] = ssl_ctx

    async with httpx.AsyncClient(**client_kwargs) as client:
        tasks = [
            _fetch_org(client, aid, org_code)
            for aid in target_agencies
            for org_code in AGENCY_ELIS_ORG_CODES[aid]
        ]
        for rows in await asyncio.gather(*tasks):
            for ord_item in rows:
                if ord_item.id not in seen_ids:
                    seen_ids.add(ord_item.id)
                    collected.append(ord_item)

    return collected

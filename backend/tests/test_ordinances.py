import asyncio
import json

import httpx

from app.security import assert_public_url


def test_elis_domain_allowed_and_html_parsed_identically_for_5_and_4_columns():
    from app.crawlers.ordinance_crawler import (
        ELIS_EDULAW_URL,
        map_ordinance_agency_name_to_id,
        parse_elis_edulaw_html,
    )

    assert "elis.go.kr" in assert_public_url(ELIS_EDULAW_URL)
    assert map_ordinance_agency_name_to_id("전남광주통합특별시교육청") == "jeonnam"
    assert map_ordinance_agency_name_to_id("(구)광주광역시교육청") == "gwangju"
    assert map_ordinance_agency_name_to_id("서울특별시교육청") == "seoul"

    unfiltered = """
    <table>
      <tr><th>자치단체</th><th>법규명</th><th>법규구분</th><th>공포일자</th><th>제·개정구분</th></tr>
      <tr>
        <td>경상남도교육청</td>
        <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2191075&type=HTML');">경상남도교육청 도민감사관 및 청렴옴부즈만 운영 규정</a></td>
        <td>훈령</td>
        <td>2026-12-03</td>
        <td>일부개정</td>
      </tr>
      <tr>
        <td>전남광주통합특별시교육청</td>
        <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2190001&type=HTML');">전남광주통합특별시 학원 설립·운영 조례</a></td>
        <td>조례</td>
        <td>2026-11-28</td>
        <td>제정</td>
      </tr>
    </table>
    """
    rows5 = parse_elis_edulaw_html(unfiltered)
    assert len(rows5) == 2
    assert rows5[0].id == "ordin-gyeongnam-2191075"
    assert rows5[0].agency_id == "gyeongnam"
    assert rows5[0].law_go_kr_url == "https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=2191075"
    assert rows5[1].agency_id == "jeonnam"

    filtered = """
    <table>
      <tr>
        <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2180959&type=HTML');">서울특별시교육청 학교운영위원회 조례</a></td>
        <td>조례</td>
        <td>2026-11-05</td>
        <td>일부개정</td>
      </tr>
    </table>
    """
    rows4 = parse_elis_edulaw_html(
        filtered, default_agency_name="서울특별시교육청", default_agency_id="seoul"
    )
    assert len(rows4) == 1
    assert rows4[0].id == "ordin-seoul-2180959"
    assert rows4[0].agency_name == "서울특별시교육청"


def test_fetch_education_ordinances_and_bulk_upsert_batching():
    from app.cli.bulk_sync_d1 import sync_ordinances_to_worker
    from app.crawlers.ordinance_crawler import fetch_education_ordinances

    def elis_handler(request: httpx.Request) -> httpx.Response:
        org = request.url.params.get("org", "")
        if org == "7010000":
            return httpx.Response(
                200,
                text="""
                <table><tr>
                  <td class="a-l"><a onclick="fnSrchDtls('MST=1001');">서울특별시 학교자치 조례</a></td>
                  <td>조례</td><td>2026-10-01</td><td>일부개정</td>
                </tr></table>
                """,
            )
        return httpx.Response(200, text="<table></table>")

    async def _run():
        ords = await fetch_education_ordinances(
            agency_ids=["seoul", "busan"],
            max_pages=1,
            page_size=50,
            transport=httpx.MockTransport(elis_handler),
        )
        assert len(ords) == 1
        assert ords[0].agency_id == "seoul"

        posted_batches = []

        def worker_handler(request: httpx.Request) -> httpx.Response:
            assert request.headers.get("X-Crawl-Token") == "crawl-tok"
            body = json.loads(request.content.decode("utf-8"))
            posted_batches.append(body["ordinances"])
            return httpx.Response(
                200,
                json={
                    "upserted": len(body["ordinances"]),
                    "rejected": [],
                    "totalOrdinances": len(body["ordinances"]),
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(worker_handler)) as client:
            upserted, rejected = await sync_ordinances_to_worker(
                client=client,
                base_url="https://worker.test",
                admin_token="crawl-tok",
                ordinances=ords * 120,  # force 2 batches (<= 100 per batch)
            )
            assert upserted == 120
            assert rejected == 0
            assert len(posted_batches) == 2
            assert len(posted_batches[0]) == 100
            assert len(posted_batches[1]) == 20

    asyncio.run(_run())


def test_elis_entity_decoding_invalid_date_and_missing_mst_fallback():
    from app.crawlers.ordinance_crawler import (
        fetch_education_ordinances,
        parse_elis_edulaw_html,
    )

    html = """
    <table>
      <tr>
        <td>부산광역시교육청</td>
        <td class="a-l"><a href="#">부산 &lsquo;학교/유치원&rsquo; &middot; 돌봄 조례</a></td>
        <td>조례</td>
        <td>2026-11-11</td>
        <td>제정</td>
      </tr>
      <tr>
        <td>부산광역시교육청</td>
        <td class="a-l"><a onclick="fnSrchDtls('MST=9999');">잘못된 날짜 행</a></td>
        <td>조례</td>
        <td>2026/11/11</td>
        <td>제정</td>
      </tr>
    </table>
    """
    parsed = parse_elis_edulaw_html(html)
    assert len(parsed) == 1
    assert "·" in parsed[0].title
    assert "/유치원" not in parsed[0].law_go_kr_url
    assert "%2F" in parsed[0].law_go_kr_url

    seen_pages = []

    def paged_handler(request: httpx.Request) -> httpx.Response:
        page = request.url.params.get("curPage", "1")
        seen_pages.append(page)
        if page == "1":
            rows = "".join(
                f'<tr><td class="a-l"><a onclick="fnSrchDtls(\'MST={2000 + i}\');">서울 규칙 {i}</a></td><td>규칙</td><td>2026-10-01</td><td>일부개정</td></tr>'
                for i in range(10)
            )
            return httpx.Response(200, text=f"<table>{rows}</table>")
        return httpx.Response(200, text="<table></table>")

    async def _run_pages():
        ords = await fetch_education_ordinances(
            agency_ids=["seoul"],
            max_pages=2,
            page_size=10,
            transport=httpx.MockTransport(paged_handler),
        )
        assert seen_pages == ["1", "2"]
        assert len(ords) == 10

    asyncio.run(_run_pages())


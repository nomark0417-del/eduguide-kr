import io
import zipfile

from app.cli.bulk_sync_d1 import (
    _sanitize_utf8,
    build_guideline_document_from_bytes,
    filter_agencies_csv,
    parse_args,
    run_bulk_sync,
)
from app.crawlers.portal_crawler import (
    DiscoveredGuidelineFile,
    PortalCrawler,
    build_paginated_board_url,
    extract_post_links_from_html,
)


def _make_sample_hwpx_bytes(text_line: str) -> bytes:
    buf = io.BytesIO()
    section_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p><hp:run><hp:t>제1조(목적) {text_line}</hp:t></hp:run></hp:p>
  <hp:p><hp:run><hp:t>제2조(이월금 기준) 명시이월 및 사고이월 잔액을 정산하여 반납한다.</hp:t></hp:run></hp:p>
</hs:sec>"""
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/hwp+zip")
        zf.writestr("Contents/section0.xml", section_xml.encode("utf-8"))
    return buf.getvalue()


def test_build_paginated_board_url_across_cms_families():
    assert (
        build_paginated_board_url(
            "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe", 1
        )
        == "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe"
    )

    moe_p2 = build_paginated_board_url(
        "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe", 2
    )
    assert "page=2" in moe_p2
    assert "type=default" in moe_p2

    busan_p2 = build_paginated_board_url(
        "https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304", 2
    )
    assert "currPage=2" in busan_p2

    seoul_p3 = build_paginated_board_url(
        "https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199",
        3,
    )
    assert "q_currPage=3" in seoul_p3

    jeju_p2 = build_paginated_board_url(
        "https://www.jje.go.kr/board/list.jje?boardId=BBS_0000018&menuCd=DOM_01", 2
    )
    assert "startPage=2" in jeju_p2

    gwe_p2 = build_paginated_board_url(
        "https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA=", 2
    )
    assert "pageIndex=2" in gwe_p2


def test_extract_post_links_prefers_native_posts_over_nav_and_supports_xboard():
    ntt_html = """
    <header>
      <a href="/subView.do?mi=1001">교육청 소개</a>
      <a href="/main/na/ntt/selectNttList.do?mi=2">공지사항</a>
    </header>
    <table>
      <tr><td><a href="javascript:" data-id="554433">2026 학교회계 기본지침</a></td></tr>
    </table>
    """
    posts = extract_post_links_from_html(
        ntt_html,
        "https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304",
        limit=5,
    )
    assert len(posts) == 1
    assert "selectNttInfo.do" in posts[0][0]
    assert "nttSn=554433" in posts[0][0]

    xboard_html = """
    <a href="/opengen/xboard/board.php?mode=view&tbnum=11&seq=77">2026 정보공시 입력지침</a>
    """
    xposts = extract_post_links_from_html(
        xboard_html,
        "http://gen.jge.go.kr/opengen/xboard/board.php?tbnum=11",
        limit=5,
    )
    assert len(xposts) == 1
    assert "mode=view" in xposts[0][0]


def test_build_guideline_document_from_bytes_extracts_hwpx_and_reuses_existing_id():
    raw_hwpx = _make_sample_hwpx_bytes("2026학년도 공립학교회계 예산편성 기준을 정한다.")
    item = DiscoveredGuidelineFile(
        agency_id="seoul",
        board_url="https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199",
        board_name="서울특별시교육청 공개 자료실",
        title="2026학년도 서울특별시 공립학교회계 예산편성 기본지침",
        file_url="https://buseo.sen.go.kr/component/file/ND_fileDownload.do?q_fileSn=123",
        file_format="hwpx",
        file_name="2026_예산편성_기본지침.hwpx",
    )

    doc = build_guideline_document_from_bytes(
        item=item,
        raw_bytes=raw_hwpx,
        sha_short="a1b2c3d4",
        detected_name="2026_예산편성_기본지침.hwpx",
        detected_fmt="hwpx",
        existing_id="seoul-2026-existing",
    )

    assert doc.id == "seoul-2026-existing"
    assert doc.extraction_engine == "hwpx-xml-linux"
    assert doc.text_extracted is True
    assert doc.category == "학교회계·예산"
    assert len(doc.sections) >= 2
    assert "명시이월" in doc.summary

    dumped = doc.model_dump(by_alias=True, exclude_none=True)
    assert dumped["agencyId"] == "seoul"
    assert dumped["extractionEngine"] == "hwpx-xml-linux"
    assert dumped["sections"][0]["clauseNumber"] == "제1조"


def test_sanitize_utf8_strips_unpaired_surrogates_and_nul():
    dirty = "교육부\x00 지침\ud800 요약\udfff 완료"
    cleaned = _sanitize_utf8(dirty)
    assert cleaned == "교육부 지침 요약 완료"
    cleaned.encode("utf-8")


def test_bulk_sync_parse_args_supports_metadata_upgrade_and_r2_flags():
    defaults = parse_args([])
    assert defaults.max_pages == 5
    assert defaults.max_docs_per_agency == 60
    assert defaults.sync_ordinances is True
    assert defaults.upgrade_metadata_only is True
    assert defaults.upload_r2 == "auto"
    assert defaults.backfill_r2 is False

    custom = parse_args(
        ["--no-upgrade-metadata-only", "--no-sync-ordinances", "--upload-r2", "always", "--backfill-r2"]
    )
    assert custom.upgrade_metadata_only is False
    assert custom.sync_ordinances is False
    assert custom.upload_r2 == "always"
    assert custom.backfill_r2 is True


def test_seed_catalog_covers_all_18_agencies_with_expanded_department_boards():
    from app.data.seed_catalog import AGENCIES, BOARD_LABEL_MAP
    from app.security import assert_public_url

    assert len(AGENCIES) == 18
    total_boards = 0
    for agency in AGENCIES:
        assert len(agency["boardUrls"]) >= 4, agency["id"]
        total_boards += len(agency["boardUrls"])
        for url in agency["boardUrls"]:
            assert_public_url(url)
            assert url in BOARD_LABEL_MAP and BOARD_LABEL_MAP[url]
    assert total_boards >= 200


def test_discover_agency_files_crawls_all_13_boards_fairly_and_concurrently():
    import asyncio
    from urllib.parse import parse_qs, urlparse
    import httpx
    from app.data.seed_catalog import AGENCIES

    moe_boards = next(a["boardUrls"] for a in AGENCIES if a["id"] == "moe")
    assert len(moe_boards) == 13

    active_fetches = 0
    peak_concurrency = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal active_fetches, peak_concurrency
        active_fetches += 1
        peak_concurrency = max(peak_concurrency, active_fetches)
        try:
            await asyncio.sleep(0.02)
            qs = parse_qs(urlparse(str(request.url)).query)
            board_id = (qs.get("boardID") or ["0"])[0]
            links = "\n".join(
                f'<a href="/upload/doc_{board_id}_{i}.pdf">부서자료_{board_id}_{i}.pdf</a>'
                for i in range(1, 9)
            )
            return httpx.Response(200, text=f"<html><body>{links}</body></html>")
        finally:
            active_fetches -= 1

    async def _run():
        crawler = PortalCrawler(timeout_seconds=5.0, transport=httpx.MockTransport(handler))
        items, blocked, errs = await crawler.discover_agency_files(
            agency_ids=["moe"],
            max_docs_per_agency=60,
            max_pages_per_board=1,
            board_concurrency=4,
        )
        return items, blocked, errs

    items, blocked, errs = asyncio.run(_run())
    assert blocked == []
    assert errs == []
    assert len(items) == 60
    represented_boards = {item.board_url for item in items}
    assert len(represented_boards) == 13
    assert peak_concurrency >= 2


def test_download_file_with_meta_reuses_shared_client_and_parses_hwpx():
    import asyncio
    import httpx

    hwpx_bytes = _make_sample_hwpx_bytes("공유 클라이언트 병렬 다운로드 테스트")
    seen_referers = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_referers.append(request.headers.get("referer"))
        return httpx.Response(
            200,
            content=hwpx_bytes,
            headers={"Content-Disposition": 'attachment; filename="test_doc.hwpx"'},
        )

    async def _run():
        crawler = PortalCrawler(timeout_seconds=5.0)
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as shared:
            return await crawler.download_file_with_meta(
                "https://www.moe.go.kr/upload/doc1.hwpx",
                referer="https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316",
                client=shared,
            )

    raw, sha_short, detected_name, detected_fmt = asyncio.run(_run())
    assert raw == hwpx_bytes
    assert len(sha_short) == 8
    assert detected_name == "test_doc.hwpx"
    assert detected_fmt == "hwpx"
    assert seen_referers == ["https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316"]


def test_run_bulk_sync_parallelizes_downloads_and_skips_existing_fulltext(monkeypatch):
    import asyncio
    import httpx

    hwpx_bytes = _make_sample_hwpx_bytes("병렬 추출 테스트 지침")
    existing_url = "https://www.moe.go.kr/upload/already_done.hwpx"
    discovered_items = [
        DiscoveredGuidelineFile(
            agency_id="moe",
            board_url="https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316",
            board_name="교육부 공개 자료실",
            title="이미 추출된 문서",
            file_url=existing_url,
            file_format="hwpx",
            file_name="already_done.hwpx",
        ),
        *[
            DiscoveredGuidelineFile(
                agency_id="moe",
                board_url="https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316",
                board_name="교육부 공개 자료실",
                title=f"신규 문서 {idx}",
                file_url=f"https://www.moe.go.kr/upload/new_{idx}.hwpx",
                file_format="hwpx",
                file_name=f"new_{idx}.hwpx",
            )
            for idx in range(1, 7)
        ],
    ]

    downloaded_urls = []
    active_downloads = 0
    peak_downloads = 0
    upserted_batches = []

    async def fake_discover(self, **kwargs):
        return discovered_items, [], []

    async def fake_download(
        self,
        file_url: str,
        fallback_format: str = "",
        max_file_bytes: int = 25 * 1024 * 1024,
        referer: str = "",
        client=None,
    ):
        nonlocal active_downloads, peak_downloads
        downloaded_urls.append(file_url)
        active_downloads += 1
        peak_downloads = max(peak_downloads, active_downloads)
        try:
            await asyncio.sleep(0.03)
            idx_suffix = file_url.rsplit("_", 1)[-1].split(".")[0]
            return hwpx_bytes, f"sha000{idx_suffix}", f"new_{idx_suffix}.hwpx", "hwpx"
        finally:
            active_downloads -= 1

    async def fake_fetch_ordinances(**kwargs):
        return []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/health":
            return httpx.Response(200, json={"status": "ok", "modes": {"r2": "unconfigured"}})
        if path == "/api/guidelines":
            return httpx.Response(
                200,
                json=[
                    {
                        "agencyId": "moe",
                        "sourceUrl": existing_url,
                        "extractionEngine": "hwpx-xml-linux",
                        "gcsPath": "d1://eduguide-db/python-bulk/existing",
                    }
                ],
            )
        if path == "/api/admin/guidelines/bulk-upsert":
            import json

            payload = json.loads(request.content.decode("utf-8"))
            upserted_batches.append(len(payload.get("documents", [])))
            return httpx.Response(
                200,
                json={"upserted": len(payload.get("documents", [])), "supersededCount": 0, "rejected": [], "totalDocs": 7},
            )
        return httpx.Response(404, json={"detail": "not found"})

    monkeypatch.setenv("CRAWL_ADMIN_TOKEN", "test-secret")
    monkeypatch.setattr(PortalCrawler, "discover_agency_files", fake_discover)
    monkeypatch.setattr(PortalCrawler, "download_file_with_meta", fake_download)
    monkeypatch.setattr("app.cli.bulk_sync_d1.fetch_education_ordinances", fake_fetch_ordinances)

    real_async_client = httpx.AsyncClient

    def patched_async_client(*args, **kwargs):
        if "transport" not in kwargs and "timeout" in kwargs:
            kwargs["transport"] = httpx.MockTransport(worker_handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr("app.cli.bulk_sync_d1.httpx.AsyncClient", patched_async_client)

    rc = asyncio.run(
        run_bulk_sync(
            worker_url="https://worker.test",
            agencies_arg="moe",
            max_pages=1,
            max_docs_per_agency=60,
            max_file_mb=25,
            batch_size=3,
            delay=0.0,
            dry_run=False,
            download_concurrency=4,
        )
    )
    assert rc == 0
    assert existing_url not in downloaded_urls
    assert len(downloaded_urls) == 6
    assert peak_downloads >= 2
    assert sum(upserted_batches) == 6


def test_discover_agency_files_stops_pagination_at_known_watermark(monkeypatch):
    import asyncio
    from urllib.parse import parse_qs, urlparse
    import httpx

    requested_urls = []
    known_board_url = "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316"
    pinned_board_url = "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=333"

    fake_agencies = [
        {
            "id": "moe",
            "name": "교육부",
            "shortName": "교육부",
            "boardUrls": [known_board_url, pinned_board_url],
        }
    ]
    monkeypatch.setattr("app.crawlers.portal_crawler.AGENCIES", fake_agencies)

    known_urls = {
        "https://www.moe.go.kr/upload/known_1.pdf",
        "https://www.moe.go.kr/upload/known_2.pdf",
        "https://www.moe.go.kr/upload/known_3.pdf",
        "https://www.moe.go.kr/upload/pinned_1.pdf",
        "https://www.moe.go.kr/upload/pinned_2.pdf",
    }

    async def handler(request: httpx.Request) -> httpx.Response:
        url_str = str(request.url)
        requested_urls.append(url_str)
        qs = parse_qs(urlparse(url_str).query)
        board_id = (qs.get("boardID") or [""])[0]
        page = (qs.get("page") or ["1"])[0]

        if board_id == "316":
            if page == "1":
                return httpx.Response(
                    200,
                    text=(
                        '<a href="/upload/known_1.pdf">기수집1.pdf</a>'
                        '<a href="/upload/known_2.pdf">기수집2.pdf</a>'
                        '<a href="/upload/known_3.pdf">기수집3.pdf</a>'
                    ),
                )
            return httpx.Response(
                200,
                text='<a href="/upload/older_page2.pdf">구문서.pdf</a>',
            )

        if board_id == "333":
            if page == "1":
                return httpx.Response(
                    200,
                    text=(
                        '<a href="/upload/pinned_1.pdf">고정공지1.pdf</a>'
                        '<a href="/upload/pinned_2.pdf">고정공지2.pdf</a>'
                        '<a href="/upload/fresh_item.pdf">신규지침.pdf</a>'
                    ),
                )
            return httpx.Response(
                200,
                text=(
                    '<a href="/upload/known_1.pdf">기수집1.pdf</a>'
                    '<a href="/upload/known_2.pdf">기수집2.pdf</a>'
                    '<a href="/upload/known_3.pdf">기수집3.pdf</a>'
                ),
            )
        return httpx.Response(404)

    async def _run():
        crawler = PortalCrawler(timeout_seconds=5.0, transport=httpx.MockTransport(handler))
        return await crawler.discover_agency_files(
            agency_ids=["moe"],
            max_docs_per_agency=20,
            max_pages_per_board=4,
            existing_urls=known_urls,
        )

    items, blocked, errs = asyncio.run(_run())
    assert blocked == []
    assert errs == []
    assert [it.file_url for it in items] == ["https://www.moe.go.kr/upload/fresh_item.pdf"]
    # Board 316 had 3 known items and 0 unseen on page 1 -> page 2..4 skipped
    assert not any("boardID=316" in u and "page=2" in u for u in requested_urls)
    # Board 333 had 1 unseen on page 1 -> checked page 2, saw 3 known & 0 unseen -> skipped page 3
    assert any("boardID=333" in u and "page=2" in u for u in requested_urls)
    assert not any("boardID=333" in u and "page=3" in u for u in requested_urls)


def test_filter_agencies_csv_and_finalize_only_mode(monkeypatch):
    import asyncio
    import json
    import httpx

    assert filter_agencies_csv("all", "moe,seoul,busan") == "moe,seoul,busan"
    assert filter_agencies_csv("seoul,gyeonggi", "moe,seoul,busan") == "seoul"
    assert filter_agencies_csv("jeju", "moe,seoul,busan") == ""

    args = parse_args(["--skip-batch-summary", "--finalize-only"])
    assert args.skip_batch_summary is True
    assert args.finalize_only is True

    posted_payloads = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/health":
            return httpx.Response(200, json={"status": "ok", "modes": {"r2": "unconfigured"}})
        if path == "/api/guidelines":
            return httpx.Response(
                200,
                json=[
                    {"agencyId": "moe", "sourceUrl": "https://www.moe.go.kr/a.pdf", "extractionEngine": "pdf-1", "gcsPath": "d1://x"},
                    {"agencyId": "seoul", "sourceUrl": "https://buseo.sen.go.kr/b.pdf", "extractionEngine": "pdf-2", "gcsPath": "d1://y"},
                ],
            )
        if path == "/api/admin/guidelines/bulk-upsert":
            posted_payloads.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"upserted": 0, "supersededCount": 0, "rejected": [], "totalDocs": 2})
        return httpx.Response(404)

    monkeypatch.setenv("CRAWL_ADMIN_TOKEN", "test-secret")
    real_async_client = httpx.AsyncClient

    def patched_async_client(*a, **kw):
        if "transport" not in kw and "timeout" in kw:
            kw["transport"] = httpx.MockTransport(worker_handler)
        return real_async_client(*a, **kw)

    monkeypatch.setattr("app.cli.bulk_sync_d1.httpx.AsyncClient", patched_async_client)

    async def fail_if_called(*a, **kw):
        raise AssertionError("discover_agency_files must not run in finalize_only mode")

    monkeypatch.setattr(PortalCrawler, "discover_agency_files", fail_if_called)

    rc = asyncio.run(
        run_bulk_sync(
            worker_url="https://worker.test",
            agencies_arg="all",
            max_pages=5,
            max_docs_per_agency=60,
            max_file_mb=25,
            batch_size=5,
            delay=0.0,
            dry_run=False,
            finalize_only=True,
            sync_ordinances=False,
        )
    )
    assert rc == 0
    assert len(posted_payloads) == 1
    assert posted_payloads[0]["documents"] == []
    assert posted_payloads[0]["batchSummary"]["agenciesCovered"] == 2


def test_run_bulk_sync_reports_board_health_telemetry(monkeypatch):
    import asyncio
    import json
    import httpx
    from app.crawlers.portal_crawler import BoardCrawlStat

    health_reports = []

    async def fake_discover(self, **kwargs):
        out = kwargs.get("board_stats_out")
        if out is not None:
            out.append(
                BoardCrawlStat(
                    board_url="https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316",
                    agency_id="moe",
                    board_name="교육부 공지사항",
                    item_count=4,
                    error_message=None,
                    top_post_url="https://www.moe.go.kr/boardCnts/viewRenew.do?boardID=316&boardSeq=55",
                )
            )
        return [], [], []

    async def fake_fetch_ordinances(**kwargs):
        return []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/health":
            return httpx.Response(200, json={"status": "ok", "modes": {"r2": "unconfigured"}})
        if path == "/api/guidelines":
            return httpx.Response(200, json=[])
        if path == "/api/admin/board-health/report":
            payload = json.loads(request.content.decode("utf-8"))
            health_reports.extend(payload.get("reports", []))
            return httpx.Response(200, json={"ok": True, "recorded": len(payload.get("reports", []))})
        return httpx.Response(404)

    monkeypatch.setenv("CRAWL_ADMIN_TOKEN", "test-secret")
    monkeypatch.setattr(PortalCrawler, "discover_agency_files", fake_discover)
    monkeypatch.setattr("app.cli.bulk_sync_d1.fetch_education_ordinances", fake_fetch_ordinances)

    real_async_client = httpx.AsyncClient

    def patched_async_client(*a, **kw):
        if "transport" not in kw and "timeout" in kw:
            kw["transport"] = httpx.MockTransport(worker_handler)
        return real_async_client(*a, **kw)

    monkeypatch.setattr("app.cli.bulk_sync_d1.httpx.AsyncClient", patched_async_client)

    rc = asyncio.run(
        run_bulk_sync(
            worker_url="https://worker.test",
            agencies_arg="moe",
            max_pages=1,
            max_docs_per_agency=10,
            max_file_mb=25,
            batch_size=5,
            delay=0.0,
            dry_run=False,
            sync_ordinances=False,
        )
    )
    assert rc == 0
    assert len(health_reports) == 1
    assert health_reports[0]["agencyId"] == "moe"
    assert health_reports[0]["itemCount"] == 4

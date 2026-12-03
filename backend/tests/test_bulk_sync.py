import io
import zipfile

from app.cli.bulk_sync_d1 import (
    _sanitize_utf8,
    build_guideline_document_from_bytes,
    parse_args,
)
from app.crawlers.portal_crawler import (
    DiscoveredGuidelineFile,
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

import io
import ssl
import zipfile

import httpx
import pytest

from app.crawlers.open_go_kr_client import OpenGoKrClient
from app.crawlers.portal_crawler import (
    build_crawler_ssl_context,
    detect_format_from_bytes,
    extract_attachment_links_from_detail_html,
    extract_links_from_html,
    extract_post_links_from_html,
    extract_year_and_effective_date,
    fetch_with_session_retry,
    parse_content_disposition_filename,
)
from app.parsers.document_extractor import (
    _decode_hwp_para_text,
    clean_extracted_text,
    extract_document_bytes,
)
from app.security import SecurityPolicyError, assert_public_url


def _build_synthetic_hwpx() -> bytes:
    xml_content = """<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p><hp:run><hp:t>2026학년도 학교회계 예산편성 기본지침</hp:t></hp:run></hp:p>
  <hp:p><hp:run><hp:t>이월금 및 불용액 합계는 3% 이내로 관리한다.</hp:t></hp:run></hp:p>
  <hp:tbl>
    <hp:tr>
      <hp:tc><hp:p><hp:run><hp:t>항목</hp:t></hp:run></hp:p></hp:tc>
      <hp:tc><hp:p><hp:run><hp:t>기준</hp:t></hp:run></hp:p></hp:tc>
    </hp:tr>
    <hp:tr>
      <hp:tc><hp:p><hp:run><hp:t>목적사업비 반납</hp:t></hp:run></hp:p></hp:tc>
      <hp:tc><hp:p><hp:run><hp:t>1만원 이상</hp:t></hp:run></hp:p></hp:tc>
    </hp:tr>
  </hp:tbl>
</hs:sec>
""".encode("utf-8")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Contents/section0.xml", xml_content)
    return buf.getvalue()


def _build_minimal_pdf(text: str = "EduGuide 2026 Guideline PDF") -> bytes:
    stream_body = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")
    objects = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        b"4 0 obj\n<< /Length " + str(len(stream_body)).encode("ascii") + b" >>\nstream\n" + stream_body + b"\nendstream\nendobj\n",
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for obj in objects:
        offsets.append(out.tell())
        out.write(obj)
    xref_pos = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    out.write(b"0000000000 65535 f \n")
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode("ascii"))
    out.write(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return out.getvalue()


def test_extract_hwpx_paragraphs_and_tables() -> None:
    raw = _build_synthetic_hwpx()
    extracted = extract_document_bytes(raw, "hwpx")
    assert extracted.engine == "hwpx-xml-linux"
    assert "2026학년도 학교회계 예산편성 기본지침" in extracted.text
    assert "이월금 및 불용액 합계는 3% 이내" in extracted.text
    assert len(extracted.tables) == 1
    assert extracted.tables[0].headers == ["항목", "기준"]
    assert extracted.tables[0].rows == [["목적사업비 반납", "1만원 이상"]]


def test_extract_pdf_text() -> None:
    raw = _build_minimal_pdf("EduGuide 2026 Public Manual")
    extracted = extract_document_bytes(raw, "pdf")
    assert extracted.engine == "pypdf"
    assert extracted.page_count == 1
    assert "EduGuide 2026 Public Manual" in extracted.text


@pytest.mark.parametrize(
    "public_url",
    [
        "https://www.moe.go.kr/boardCnts/list.do?boardID=316",
        "https://www.sen.go.kr/upload/2026_budget.hwpx",
        "https://www.open.go.kr/othicInfo/infoList/orginlInfoList.do",
        "https://www.law.go.kr/DRF/lawSearch.do",
    ],
)
def test_assert_public_url_allows_official_domains(public_url: str) -> None:
    assert assert_public_url(public_url) == public_url


@pytest.mark.parametrize(
    "blocked_url",
    [
        "https://klef.neis.go.kr/internal/budget.hwp",
        "https://edufine.sen.go.kr/doc.hwpx",
        "https://intranet.goe.go.kr/secret.pdf",
        "http://192.168.0.10/manual.pdf",
        "http://127.0.0.1:8080/local.hwp",
        "ftp://www.moe.go.kr/file.hwpx",
        "https://example.com/unapproved.pdf",
    ],
)
def test_assert_public_url_blocks_internal_and_untrusted_hosts(blocked_url: str) -> None:
    with pytest.raises(SecurityPolicyError):
        assert_public_url(blocked_url)


def test_crawler_skips_internal_links_and_keeps_public_attachments() -> None:
    html = """
    <html><body>
      <a href="https://edufine.sen.go.kr/secret.hwp">내부 비공개 문서</a>
      <a href="/upload/2026_hagwon_manual.hwpx">2026 학원 지도·점검 매뉴얼</a>
      <a href="https://www.sen.go.kr/files/budget.pdf">2026 학교회계 지침</a>
    </body></html>
    """
    links = extract_links_from_html(
        html=html,
        base_url="https://www.sen.go.kr/sen/na/ntt/selectNttList.do",
        agency_id="seoul",
        board_name="서울교육청 자료실",
    )
    assert len(links) == 2
    assert all("edufine" not in item.file_url for item in links)
    assert links[0].file_format == "hwpx"
    assert links[1].file_format == "pdf"


def test_open_go_kr_classifies_partial_vs_full_disclosure() -> None:
    xml_payload = """<?xml version="1.0" encoding="UTF-8"?>
    <response><body><items>
      <item>
        <infoSj>2026년 교육기관 정보공개 매뉴얼</infoSj>
        <insttNm>대전광역시교육청</insttNm>
        <othbcSeNm>공개</othbcSeNm>
        <infoUrl>https://www.open.go.kr/doc/1</infoUrl>
        <atchFileNm>manual.pdf</atchFileNm>
        <prodDe>2026-01-01</prodDe>
      </item>
      <item>
        <infoSj>2026년 학교폭력 사안처리 세부기준</infoSj>
        <insttNm>대구광역시교육청</insttNm>
        <othbcSeNm>부분공개</othbcSeNm>
        <infoUrl>https://www.open.go.kr/doc/2</infoUrl>
        <atchFileNm>sv.hwp</atchFileNm>
        <prodDe>2026-03-01</prodDe>
      </item>
    </items></body></response>
    """
    client = OpenGoKrClient()
    parsed = client.parse_xml_items(xml_payload)
    assert len(parsed) == 2
    assert parsed[0].agency_id == "daejeon"
    assert parsed[0].disclosure_type == "open_go_kr_full"
    assert parsed[1].agency_id == "daegu"
    assert parsed[1].disclosure_type == "open_go_kr_partial"


def test_two_stage_post_and_attachment_extraction() -> None:
    list_html = """
    <html><body>
      <a href="/sen/na/ntt/selectNttInfo.do?mi=11710&nttSn=99101">2026학년도 학교회계 예산편성 기본지침</a>
      <a href="https://edufine.sen.go.kr/bbsView.do?nttId=1">내부 비공개 게시물</a>
      <a href="/sen/main.do">메인으로</a>
    </body></html>
    """
    posts = extract_post_links_from_html(
        html=list_html,
        base_url="https://www.sen.go.kr/sen/na/ntt/selectNttList.do?mi=11710",
    )
    assert len(posts) == 1
    assert "selectNttInfo.do" in posts[0][0]
    assert "학교회계 예산편성 기본지침" in posts[0][1]

    detail_html = """
    <html><body>
      <div class="attach">
        <a href="/sen/na/ntt/fileDown.do?atchFileId=FILE_001">다운로드</a>
        <span>2026_예산편성_지침.hwpx</span>
      </div>
      <a href="/upload/notice.pdf">안내문.pdf</a>
    </body></html>
    """
    attachments = extract_attachment_links_from_detail_html(
        html=detail_html,
        base_url=posts[0][0],
        agency_id="seoul",
        board_name="서울교육청 공개 자료실",
        post_title=posts[0][1],
    )
    assert len(attachments) == 2
    assert attachments[0].file_format == "hwpx"
    assert attachments[0].year == 2026
    assert "fileDown.do" in attachments[0].file_url
    assert attachments[1].file_format == "pdf"


def test_content_disposition_magic_bytes_and_date_parsing() -> None:
    cd = "attachment; filename*=UTF-8''2026_%ED%95%99%EA%B5%90%ED%9A%8C%EA%B3%84_%EC%A7%80%EC%B9%A8.hwpx"
    assert parse_content_disposition_filename(cd) == "2026_학교회계_지침.hwpx"
    assert parse_content_disposition_filename('attachment; filename="manual.pdf"') == "manual.pdf"

    assert detect_format_from_bytes(_build_synthetic_hwpx()) == "hwpx"
    assert detect_format_from_bytes(_build_minimal_pdf()) == "pdf"
    assert detect_format_from_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1rest") == "hwp"

    year1, date1 = extract_year_and_effective_date("2025.02.14 시행 학교회계 기본지침")
    assert (year1, date1) == (2025, "2025-02-14")
    year2, date2 = extract_year_and_effective_date("2026학년도 학원 지도점검 매뉴얼")
    assert (year2, date2) == (2026, "2026-03-01")

    cd_plus = "attachment;filename=2026%ED%95%99%EB%85%84%EB%8F%84+%ED%95%99%EA%B5%90%ED%8F%AD%EB%A0%A5+%EC%82%AC%EC%95%88%EC%B2%98%EB%A6%AC.pdf;"
    assert (
        parse_content_disposition_filename(cd_plus)
        == "2026학년도 학교폭력 사안처리.pdf"
    )
    assert (
        clean_extracted_text("가\u200c나\u200b다\xa0라\n\n\n\n마")
        == "가나다 라\n\n마"
    )


def test_korean_edu_cms_families_extraction() -> None:
    # 1. MOE / Daejeon boardCnts goView JS
    moe_html = """
    <html><body>
      <a href="#none" onclick="javascript:goView('316', '105456', '0', null, 'W', '1', '', '');">2026학년도 학교폭력 사안처리 가이드북</a>
    </body></html>
    """
    moe_posts = extract_post_links_from_html(
        moe_html,
        "https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe",
    )
    assert len(moe_posts) == 1
    assert "viewRenew.do" in moe_posts[0][0]
    assert "boardID=316" in moe_posts[0][0]
    assert "boardSeq=105456" in moe_posts[0][0]

    # 2. Busan / Gyeongbuk selectNttList.do data-id + RAONKUPLOAD.AddUploadedFile
    busan_list_html = """
    <html><body>
      <a href="javascript:" data-id="1164922"></a>
      <a href="javascript:" data-id="1164922">2026 학교운영위원회 업무 편람</a>
    </body></html>
    """
    busan_posts = extract_post_links_from_html(
        busan_list_html,
        "https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304",
    )
    assert len(busan_posts) == 1
    assert "selectNttInfo.do" in busan_posts[0][0]
    assert "nttSn=1164922" in busan_posts[0][0]
    assert busan_posts[0][1] == "2026 학교운영위원회 업무 편람"

    busan_detail_html = """
    <html><body>
      <script>
        RAONKUPLOAD.AddUploadedFile('1', '2026 학교운영위원회 업무편람.pdf', '/upload/main/na/bbs_2304/ntt_1164922/doc_123.pdf', '5905387', 'key1', uploadID);
      </script>
    </body></html>
    """
    busan_files = extract_attachment_links_from_detail_html(
        busan_detail_html,
        busan_posts[0][0],
        "busan",
        "부산교육청 공개 자료실",
        post_title=busan_posts[0][1],
    )
    assert len(busan_files) == 1
    assert busan_files[0].file_format == "pdf"
    assert busan_files[0].file_name == "2026 학교운영위원회 업무편람.pdf"
    assert busan_files[0].file_url.endswith("/upload/main/na/bbs_2304/ntt_1164922/doc_123.pdf")

    # 3. Seoul buseo / Gyeongnam BD_selectBbs.do + ND_fileDownload.do
    seoul_list_html = """
    <html><body>
      <a href="/buseo/bu01/user/bbs/BD_selectBbs.do?q_bbsSn=1172&amp;q_bbsDocNo=20260622152350751">2026 언론홍보 실무 매뉴얼</a>
    </body></html>
    """
    seoul_posts = extract_post_links_from_html(
        seoul_list_html,
        "https://buseo.sen.go.kr/buseo/bu01/user/bbs/BD_selectBbsList.do?q_bbsSn=1172",
    )
    assert len(seoul_posts) == 1
    assert "BD_selectBbs.do" in seoul_posts[0][0]

    seoul_detail_html = """
    <html><body>
      <a href="/component/file/ND_fileDownload.do?q_fileSn=2269492&amp;q_fileId=abc-123">(2026. 6.) 서울특별시교육청_언론홍보 실무 매뉴얼.pdf</a>
    </body></html>
    """
    seoul_files = extract_attachment_links_from_detail_html(
        seoul_detail_html,
        seoul_posts[0][0],
        "seoul",
        "서울교육청 공개 자료실",
        post_title=seoul_posts[0][1],
    )
    assert len(seoul_files) == 1
    assert seoul_files[0].file_format == "pdf"
    assert "ND_fileDownload.do" in seoul_files[0].file_url


def test_gofldown_xfreeuploader_gwe_and_mojibake_headers() -> None:
    # 1. goFileDown on Chungbuk (/comm/) with .xlsx skipped and .hwp kept
    cbe_html = """
    <html><body>
      <script>
        function goFileDown(dwldUrl){
          $("#nttViewForm").attr("action", "/comm/nttFileDownload.do?fileKey="+dwldUrl).submit();
        }
      </script>
      <a href="javaScript:goFileDown('key_xlsx');" title="수감자료.xlsx 다운로드">수감자료.xlsx</a>
      <a href="javaScript:goFileDown('key_hwp');" title="우수사례및제도개선사항.hwp 다운로드">우수사례및제도개선사항.hwp</a>
    </body></html>
    """
    cbe_files = extract_attachment_links_from_detail_html(
        cbe_html,
        "https://www.cbe.go.kr/cbe/na/ntt/selectNttInfo.do?mi=11798&bbsId=1723&nttSn=571952",
        "chungbuk",
        "충북교육청 공개 자료실",
        post_title="종합감사 서식",
    )
    assert len(cbe_files) == 1
    assert cbe_files[0].file_url == "https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=key_hwp"
    assert cbe_files[0].file_format == "hwp"
    assert cbe_files[0].file_name == "우수사례및제도개선사항.hwp"

    # 2. goFileDown on Gyeonggi (/goe/na/ntt/comm/) with truncated anchor text using title attr
    goe_html = """
    <html><body>
      <script>
        function goFileDown(dwldUrl){
          $("#nttViewForm").attr("action", "/goe/na/ntt/comm/nttFileDownload.do?fileKey="+dwldUrl).submit();
        }
      </script>
      <a href="javaScript:goFileDown('3f402247');" title="[별지 제1호서식] 면책심사 신청 안내문(경기도교육청).hwp 다운로드">[별지 제1호서식] 면책심사 신청 안내문(경기도교육청</a>
    </body></html>
    """
    goe_files = extract_attachment_links_from_detail_html(
        goe_html,
        "https://www.goe.go.kr/goe/na/ntt/selectNttInfo.do?mi=10081&bbsId=1913&nttSn=1055855",
        "gyeonggi",
        "경기교육청 공개 자료실",
    )
    assert len(goe_files) == 1
    assert goe_files[0].file_url == "https://www.goe.go.kr/goe/na/ntt/comm/nttFileDownload.do?fileKey=3f402247"
    assert goe_files[0].file_format == "hwp"
    assert goe_files[0].file_name == "[별지 제1호서식] 면책심사 신청 안내문(경기도교육청).hwp"

    # 3. goFileDown on Sejong prefers /common/nttFileDownload.do when /common/ appears in HTML
    sje_html = """
    <html><body>
      <script>
        function goFileDown(dwldUrl){
          $("#nttViewForm").attr("action", "/comm/nttFileDownload.do?fileKey="+dwldUrl).submit();
        }
      </script>
      <a href="javaScript:goFileDown('6efb6e77');" title="세종 민원편람.hwpx 다운로드">세종 민원편람.hwpx</a>
      <a href="/common/nttFileDownload.do?fileKey=0dcd1e9e">누리집 안내서</a>
    </body></html>
    """
    sje_files = extract_attachment_links_from_detail_html(
        sje_html,
        "https://www.sje.go.kr/sje/na/ntt/selectNttInfo.do?mi=52508&bbsId=118&nttSn=3073140",
        "sejong",
        "세종교육청 공개 자료실",
    )
    assert sje_files[0].file_url == "https://www.sje.go.kr/common/nttFileDownload.do?fileKey=6efb6e77"
    assert sje_files[0].file_format == "hwpx"

    # 4. Jeonnam xFreeUploader fileAttachAddTxt with parentheses in filename
    jge_html = """
    <html><body><script>
      wFileUpload.fileAttachAddTxt("전남 상장 심사 지침(2026. 3. 6.).pdf","/upload/open/na/bbs_298/doc_1.pdf","123456");
    </script></body></html>
    """
    jge_files = extract_attachment_links_from_detail_html(
        jge_html,
        "https://www.jge.go.kr/open/na/ntt/selectNttInfo.do?mi=554&bbsId=298&nttSn=5170811",
        "jeonnam",
        "전남교육청 공개 자료실",
        post_title="각종 교육행사 상장 심사 지침",
    )
    assert len(jge_files) == 1
    assert jge_files[0].file_url == "https://www.jge.go.kr/upload/open/na/bbs_298/doc_1.pdf"
    assert jge_files[0].file_name == "전남 상장 심사 지침(2026. 3. 6.).pdf"
    assert jge_files[0].file_format == "pdf"

    # 5. Gangwon /main/bbs/list.do goView('<bbsSn>', '<stype>') skips secret posts ('Y', 'E')
    gwe_list_html = """
    <html><body>
      <a href="#none" onclick="goView('58280', 'N');">2026 나이스 사용자 매뉴얼</a>
      <a href="#none" onclick="goView('58281', 'Y');">비밀글 테스트</a>
      <a href="#none" onclick="goView('58282', 'E');">접근제한 테스트</a>
    </body></html>
    """
    gwe_posts = extract_post_links_from_html(
        gwe_list_html,
        "https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA=",
    )
    assert len(gwe_posts) == 1
    assert gwe_posts[0][0] == "https://www.gwe.go.kr/main/bbs/view.do?key=bTIzMDcyMTExOTg1NTA%3D&bbsSn=58280"
    assert gwe_posts[0][1] == "2026 나이스 사용자 매뉴얼"

    # 6. Mojibake UTF-8-as-Latin-1 and doubled quotes Content-Disposition decoding
    mojibake_cd = 'attachment; filename=""' + "학생맞춤통합지원(안내).pdf".encode("utf-8").decode("latin-1") + '""'
    assert parse_content_disposition_filename(mojibake_cd) == "학생맞춤통합지원(안내).pdf"

    # 7. Strict TLS context includes AIA intermediate certificates
    ssl_ctx = build_crawler_ssl_context()
    assert isinstance(ssl_ctx, ssl.SSLContext)


@pytest.mark.anyio
async def test_fetch_with_session_retry_clears_cookies_and_recovers_from_400() -> None:
    calls = 0
    seen_cookies: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        seen_cookies.append(request.headers.get("cookie", ""))
        if calls == 1:
            return httpx.Response(400, text="bad node")
        return httpx.Response(200, text="ok")

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        client.cookies.set("JSESSIONID", "bad-node-session", domain="www.pen.go.kr")
        resp = await fetch_with_session_retry(
            client, "https://www.pen.go.kr/main/na/ntt/selectNttInfo.do?nttSn=1"
        )
        assert resp.status_code == 200
        assert resp.text == "ok"
        assert calls == 2
        assert "JSESSIONID=bad-node-session" in seen_cookies[0]
        assert seen_cookies[1] == ""
        assert len(client.cookies) == 0


def test_surrogate_removal_html_rejection_and_cp949_filename_repair() -> None:
    # 1. Lone UTF-16 surrogates & NUL stripped from extracted text and HWP para decoder
    assert clean_extracted_text("가\ud83d나\x00다") == "가나다"
    hwp_payload = (
        "안녕".encode("utf-16-le")
        + b"\x00\xd8"  # 0xD800 lone surrogate
        + "세상".encode("utf-16-le")
    )
    decoded = _decode_hwp_para_text(hwp_payload)
    assert decoded == "안녕세상"
    decoded.encode("utf-8")

    # 2. detect_format_from_bytes rejects HTML responses regardless of fallback
    assert detect_format_from_bytes(b"<!DOCTYPE html><html><body>x</body></html>", fallback="pdf") is None
    assert detect_format_from_bytes(b"   <script>alert(1)</script>", fallback="hwp") is None

    # 3. Preview/HTML viewer URLs skipped while real download.jje / download.jbe kept
    viewer_html = """
    <html><body>
      <a href="/board/download.jje?boardId=BBS_1&fileSid=10">2026_안내.hwp</a>
      <a href="/board/SynapViewer.jje?boardId=BBS_1&fileSid=10">바로보기</a>
      <a href="/cmm/preview.do?fileId=1">미리보기</a>
      <a href="/opengen/xboard/opengen_view.php?id=1">바로보기</a>
      <a href="/upload/mobileBoard/doc.htm">본문보기</a>
      <a href="/open/board/download.jbe?boardId=BBS_2&fileSid=20">2026_기록물관리_지침.pdf</a>
    </body></html>
    """
    atts = extract_attachment_links_from_detail_html(
        viewer_html,
        "https://www.jje.go.kr/board/view.jje?boardId=BBS_1",
        "jeju",
        "제주교육청 공개 자료실",
        limit=10,
    )
    assert [a.file_url for a in atts] == [
        "https://www.jje.go.kr/board/download.jje?boardId=BBS_1&fileSid=10",
        "https://www.jje.go.kr/open/board/download.jbe?boardId=BBS_2&fileSid=20",
    ]

    # 4. CP949-as-Latin-1 mojibake Content-Disposition filename repaired to Korean
    cp949_latin1 = "붙임1_2026년.hwpx".encode("cp949").decode("latin-1")
    assert parse_content_disposition_filename(f'attachment; filename="{cp949_latin1}"') == "붙임1_2026년.hwpx"


def test_hwpx_no_nested_duplication_and_hwp_16byte_tab_and_cmap_cleanup() -> None:
    # 1. HWPX nested <hp:tbl> inside <hp:p> must extract cell text exactly once
    nested_xml = """<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p>
    <hp:run><hp:t>2026학년도 지침 개요</hp:t></hp:run>
    <hp:run>
      <hp:tbl>
        <hp:tr>
          <hp:tc><hp:p><hp:run><hp:t>중복방지표셀</hp:t></hp:run></hp:p></hp:tc>
          <hp:tc><hp:p><hp:run><hp:t>예산 100,000원</hp:t></hp:run></hp:p></hp:tc>
        </hp:tr>
      </hp:tbl>
    </hp:run>
  </hp:p>
</hs:sec>""".encode("utf-8")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Contents/section0.xml", nested_xml)
    extracted = extract_document_bytes(buf.getvalue(), "hwpx")
    assert extracted.text.count("2026학년도 지침 개요") == 1
    assert extracted.text.count("중복방지표셀") == 1
    assert extracted.text.count("예산 100,000원") == 1

    # 2. HWP 5.0 16-byte TAB (code 9) skips 14 trailer bytes instead of decoding 䠈ȃ garbage
    hwp_tab_payload = (
        "제1조".encode("utf-16-le")
        + b"\x09\x00"  # TAB control code (16 bytes total)
        + b"\x08\x48\x03\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"  # 14-byte trailer
        + "예산기준".encode("utf-16-le")
    )
    decoded_hwp = _decode_hwp_para_text(hwp_tab_payload)
    assert decoded_hwp == "제1조 예산기준"
    assert "䠈" not in decoded_hwp

    # 3. Clean overprint repetitions, PUA bullets, TOC dots, and garbled CMap lines while keeping numbers/English
    dirty_text = (
        "202720272027년도 년도 년도 학교회계 학교회계 학교회계\n"
        "학생맞춤통합지원의 이해학생맞춤통합지원의 이해학생맞춤통합지원의 이해\n"
        "Ⅰ \x13\x11\x13\x18ࢲ\x01ب֙\u0a0eҮਭ\n"
        "\uf06c 주요 변경 사항 ········ 12\n"
        "집행잔액 100,000원 이하 반납 및 EduGuide 2026 Public Manual 적용"
    )
    cleaned = clean_extracted_text(dirty_text)
    assert "2027년도 학교회계" in cleaned
    assert "20272027" not in cleaned
    assert "년도 년도" not in cleaned
    assert cleaned.count("학생맞춤통합지원의 이해") == 1
    assert "ࢲ" not in cleaned
    assert "\uf06c" not in cleaned
    assert "• 주요 변경 사항 … 12" in cleaned
    assert "100,000원" in cleaned
    assert "EduGuide 2026 Public Manual" in cleaned


def test_crawler_skips_footer_and_accessibility_waqc_noise() -> None:
    html = """
    <html><body>
      <header><a href="/upload/header_guide.pdf">누리집 가이드.pdf</a></header>
      <div class="board_view">
        <a href="/comm/nttFileDownload.do?fileKey=real1" title="2026 교육지침.hwp 다운로드">2026 교육지침.hwp</a>
        <a href="/comm/nttFileDownload.do?fileKey=waqc1">WAQC_품질인증서.pdf</a>
        <a href="/comm/nttFileDownload.do?fileKey=priv1">개인정보처리방침_2026.hwp</a>
      </div>
      <footer>
        <a href="/upload/footer_cert.pdf">웹접근성 품질인증서.pdf</a>
        <a href="/upload/homepage_policy.hwp">홈페이지 운영지침.hwp</a>
      </footer>
    </body></html>
    """
    files = extract_attachment_links_from_detail_html(
        html,
        "https://www.cbe.go.kr/cbe/na/ntt/selectNttInfo.do?mi=11456&bbsId=1770&nttSn=1",
        "chungbuk",
        "충북교육청 공개 자료실",
        limit=10,
    )
    assert len(files) == 1
    assert files[0].file_url == "https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=real1"
    assert files[0].file_name == "2026 교육지침.hwp"


def test_detects_broken_hangul_cmap_and_collapses_4x_hangul_shadow_overprints() -> None:
    from app.parsers.document_extractor import (
        collapse_overprint_repetitions,
        is_garbled_cmap_line,
    )

    assert is_garbled_cmap_line("묉퓚퓹칥악퓽푩쁍픵픾삁삝 틽픭슝픭팁햽몙쪮") is True
    assert is_garbled_cmap_line("2026학년도 학교회계 예산편성 기본지침 주요 안내") is False

    collapsed = collapse_overprint_repetitions(
        "공립 유유유유유유･･････초초초초초초 — 학 학 학 학 교 교 교 교 상 상 상 상 징징징징징징 · 가가가 · 100,000원 · OOO"
    )
    assert collapsed == "공립 유･･････초 — 학 교 상 징 · 가가가 · 100,000원 · OOO"

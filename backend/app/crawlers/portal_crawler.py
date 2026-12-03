import asyncio
import datetime as dt
import hashlib
import io
import logging
import math
import re
import ssl
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, List, Optional, Sequence, Set
from urllib.parse import parse_qs, unquote_plus, urlencode, urljoin, urlparse, urlunparse

import certifi
import httpx
from bs4 import BeautifulSoup

from app.data.seed_catalog import AGENCIES, BOARD_LABEL_MAP
from app.security import SecurityPolicyError, assert_public_url

logger = logging.getLogger(__name__)

SUPPORTED_EXTENSIONS = (".hwpx", ".hwp", ".pdf")
UNSUPPORTED_EXTENSIONS = (
    ".xlsx",
    ".xls",
    ".zip",
    ".7z",
    ".rar",
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".bmp",
    ".webp",
    ".ppt",
    ".pptx",
    ".doc",
    ".docx",
    ".mp4",
    ".mp3",
    ".avi",
    ".mov",
    ".csv",
)
INTERMEDIATE_PEM_PATH = (
    Path(__file__).resolve().parent.parent / "data" / "kr_edu_intermediates.pem"
)
POST_DETAIL_PATTERNS = (
    "selectnttinfo",
    "bbsview",
    "boardview",
    "view.do",
    "bd_selectbbs.do",
    "view.jbe",
    "view.jje",
    "viewrenew.do",
    "board.php?mode=view",
    "mode=view",
    "nttsn=",
    "boardseq=",
    "nttid=",
    "articleno=",
)
ATTACHMENT_ENDPOINT_PATTERNS = (
    "filedown",
    "download.do",
    "download.jbe",
    "download.jje",
    "atchfile",
    "getfile",
    "filedownload",
)
PREVIEW_URL_PATTERNS = (
    "synapviewer",
    "/synap/",
    "preview.do",
    "opengen_view.php",
    "fileview.do",
    "docview.do",
)
SITE_CHROME_NOISE_PATTERNS = (
    "waqc",
    "접근성",
    "품질인증",
    "누리집가이드",
    "누리집 가이드",
    "누리집 이용안내",
    "누리집 안내서",
    "홈페이지 운영지침",
    "정보주체의 동의",
    "개인정보처리방침",
    "개인정보 처리방침",
    "뷰어 다운로드",
    "아크로뱃",
    "한글뷰어",
)
_CHROME_ID_CLASS_RE = re.compile(
    r"(?:^|[-_])(?:footer|header|gnb|lnb|snb|sitemap|copyright|quick[-_]?menu|accessibility)(?:$|[-_])",
    flags=re.IGNORECASE,
)


def is_site_chrome_noise(text_or_url: str) -> bool:
    """Return True for global site footer/accessibility/viewer links unrelated to a board post."""
    lower = (text_or_url or "").lower()
    return any(pat in lower for pat in SITE_CHROME_NOISE_PATTERNS)
GENERIC_LINK_LABELS = {"다운로드", "첨부파일", "파일받기", "내려받기", "download", "첨부"}
CRAWLER_USER_AGENT = "Mozilla/5.0 (compatible; EduGuidePublicCrawler/1.0)"


@dataclass
class DiscoveredGuidelineFile:
    agency_id: str
    board_url: str
    board_name: str
    title: str
    file_url: str
    file_format: str
    file_name: str
    source_channel: str = "agency_portal"
    year: int = 2026
    effective_date: str = "2026-03-01"


@dataclass
class BoardCrawlStat:
    board_url: str
    agency_id: str
    board_name: str
    item_count: int = 0
    error_message: Optional[str] = None
    top_post_url: Optional[str] = None


def build_crawler_ssl_context() -> ssl.SSLContext:
    """Create strict TLS verification context with certifi roots plus public Korean edu AIA intermediates."""
    ctx = ssl.create_default_context(cafile=certifi.where())
    if INTERMEDIATE_PEM_PATH.exists():
        ctx.load_verify_locations(cafile=str(INTERMEDIATE_PEM_PATH))
    return ctx


def has_unsupported_extension(text_or_url: str) -> bool:
    """Return True when text/URL explicitly points to a non-(HWPX/HWP/PDF) attachment format."""
    if not text_or_url or infer_file_format(text_or_url):
        return False
    lower = text_or_url.lower()
    return any(
        re.search(rf"{re.escape(ext)}(?:$|[^a-z0-9])", lower)
        for ext in UNSUPPORTED_EXTENSIONS
    )


def is_preview_or_html_url(url: str) -> bool:
    """Return True when URL targets an online HTML document viewer or HTML page instead of a raw file."""
    if not url:
        return False
    lower = url.lower()
    if any(pat in lower for pat in PREVIEW_URL_PATTERNS):
        return True
    path = urlparse(lower).path
    return path.endswith((".htm", ".html", ".shtml"))


def _repair_mojibake_filename(name: str) -> str:
    """Recover UTF-8 or CP949/EUC-KR filenames mis-decoded as ISO-8859-1 in Content-Disposition headers."""
    if name and all(ord(ch) <= 0xFF for ch in name):
        raw = name.encode("latin-1")
        try:
            repaired = raw.decode("utf-8")
            if repaired != name:
                return repaired
        except UnicodeDecodeError:
            pass
        try:
            repaired_cp949 = raw.decode("cp949")
            if repaired_cp949 != name and re.search(r"[\uac00-\ud7a3]", repaired_cp949):
                return repaired_cp949
        except UnicodeDecodeError:
            pass
    return name


def infer_file_format(url_or_name: str, content_disposition: str = "") -> Optional[str]:
    candidates = [content_disposition.lower(), url_or_name.lower()]
    for item in candidates:
        for ext in SUPPORTED_EXTENSIONS:
            if ext in item:
                return ext.lstrip(".")
    return None


def parse_content_disposition_filename(header_val: str) -> Optional[str]:
    """Decode filename from RFC 5987 (filename*=UTF-8''...) or standard filename= header."""
    if not header_val:
        return None

    rfc5987_match = re.search(
        r"filename\*\s*=\s*([^']*)'[^']*'\s*([^;]+)",
        header_val,
        flags=re.IGNORECASE,
    )
    if rfc5987_match:
        charset = rfc5987_match.group(1).strip() or "utf-8"
        raw_encoded = rfc5987_match.group(2).strip().strip('"').strip("'").rstrip(";")
        try:
            decoded = unquote_plus(raw_encoded, encoding=charset, errors="replace")
        except LookupError:
            decoded = unquote_plus(raw_encoded)
        decoded = _repair_mojibake_filename(decoded)
        name = Path(decoded).name.strip().strip('"').strip("'").rstrip(";")
        if name:
            return name

    std_match = re.search(
        r'filename\s*=\s*""([^"]+)""|filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)',
        header_val,
        flags=re.IGNORECASE,
    )
    if std_match:
        raw_name = (
            std_match.group(1) or std_match.group(2) or std_match.group(3) or ""
        ).strip().rstrip(";")
        raw_name = raw_name.strip('"').strip("'")
        decoded = unquote_plus(raw_name)
        decoded = _repair_mojibake_filename(decoded)
        name = Path(decoded).name.strip().strip('"').strip("'").rstrip(";")
        if name:
            return name

    return None


def detect_format_from_bytes(raw_bytes: bytes, fallback: str = "") -> Optional[str]:
    """Detect PDF, binary HWP (OLE2), or HWPX (ZIP+Contents/section) from magic bytes."""
    if raw_bytes.startswith(b"%PDF-"):
        return "pdf"
    if raw_bytes.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "hwp"
    if raw_bytes.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
                names_lower = [n.lower() for n in zf.namelist()]
                if any("contents/section" in n for n in names_lower):
                    return "hwpx"
                if "mimetype" in names_lower:
                    mime = zf.read("mimetype").decode("utf-8", errors="ignore").lower()
                    if "hwp" in mime:
                        return "hwpx"
        except zipfile.BadZipFile:
            pass

    head_sample = raw_bytes.lstrip()[:64].lower()
    if head_sample.startswith(
        (b"<!doctype", b"<html", b"<script", b"<meta", b"<!--", b"<head", b"<?xml")
    ):
        return None

    normalized_fallback = fallback.lower().lstrip(".")
    if normalized_fallback in {"hwpx", "hwp", "pdf"}:
        return normalized_fallback
    return None


def extract_year_and_effective_date(title: str, text: str = "") -> tuple[int, str]:
    """Extract target fiscal/academic year (2020-2029) and YYYY-MM-DD effective date."""
    sample = f"{title}\n{text[:2000]}"

    full_date_match = re.search(
        r"(202\d)\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})",
        sample,
    )
    if full_date_match:
        year = int(full_date_match.group(1))
        month = int(full_date_match.group(2))
        day = int(full_date_match.group(3))
        if 1 <= month <= 12 and 1 <= day <= 31:
            return year, f"{year:04d}-{month:02d}-{day:02d}"

    year_match = re.search(r"(202\d)", title) or re.search(r"(202\d)", sample)
    if year_match:
        year = int(year_match.group(1))
        return year, f"{year:04d}-03-01"

    current_year = dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).year
    return current_year, f"{current_year:04d}-03-01"


def extract_links_from_html(
    html: str,
    base_url: str,
    agency_id: str,
    board_name: str,
    limit: int = 5,
) -> List[DiscoveredGuidelineFile]:
    soup = BeautifulSoup(html, "html.parser")
    discovered: List[DiscoveredGuidelineFile] = []
    seen_urls: set[str] = set()

    for anchor in soup.find_all("a", href=True):
        href = str(anchor["href"]).strip()
        if not href or href.lower().startswith(("#", "javascript:")):
            continue

        abs_url = urljoin(base_url, href)
        if is_preview_or_html_url(abs_url):
            continue
        text = " ".join(anchor.get_text(" ", strip=True).split())
        fmt = infer_file_format(abs_url) or infer_file_format(text)
        if not fmt:
            continue

        try:
            safe_url = assert_public_url(abs_url)
        except SecurityPolicyError as exc:
            logger.warning("보안 정책으로 차단된 URL 건너뜀 (%s): %s", abs_url, exc)
            continue

        if safe_url in seen_urls:
            continue
        seen_urls.add(safe_url)

        parsed_path = urlparse(safe_url).path
        file_name = Path(parsed_path).name or f"{agency_id}_guideline.{fmt}"
        if not any(file_name.lower().endswith(ext) for ext in SUPPORTED_EXTENSIONS):
            file_name = f"{file_name}.{fmt}"

        doc_title = text or file_name
        year, effective_date = extract_year_and_effective_date(doc_title)

        discovered.append(
            DiscoveredGuidelineFile(
                agency_id=agency_id,
                board_url=base_url,
                board_name=board_name,
                title=doc_title,
                file_url=safe_url,
                file_format=fmt,
                file_name=file_name,
                year=year,
                effective_date=effective_date,
            )
        )
        if len(discovered) >= limit:
            break

    return discovered


def build_paginated_board_url(board_url: str, page: int) -> str:
    """Construct page 2+ URL for each Korean education CMS pagination convention."""
    if page <= 1:
        return board_url

    parsed = urlparse(board_url)
    lower_path = parsed.path.lower()
    qs = parse_qs(parsed.query, keep_blank_values=True)

    if "boardcnts/list" in lower_path:
        qs["page"] = [str(page)]
        qs.setdefault("type", ["default"])
    elif "/bbs/list.do" in lower_path and "boardcnts/list" not in lower_path:
        qs["pageIndex"] = [str(page)]
    elif "selectnttlist.do" in lower_path:
        qs["currPage"] = [str(page)]
    elif "bd_selectbbslist.do" in lower_path:
        qs["q_currPage"] = [str(page)]
    elif "list.jje" in lower_path or "list.jbe" in lower_path:
        qs["startPage"] = [str(page)]
    else:
        qs["page"] = [str(page)]

    new_query = urlencode(qs, doseq=True)
    return urlunparse(parsed._replace(query=new_query))


def extract_post_links_from_html(
    html: str,
    base_url: str,
    limit: int = 10,
) -> List[tuple[str, str]]:
    """Extract detail-page URLs and titles from Korean education office CMS list pages."""
    soup = BeautifulSoup(html, "html.parser")
    native_posts: List[tuple[str, str]] = []
    fallback_posts: List[tuple[str, str]] = []
    seen_native: set[str] = set()
    seen_fallback: set[str] = set()
    parsed_base = urlparse(base_url)
    base_lower = base_url.lower()
    base_qs = parse_qs(parsed_base.query)

    is_ntt_list = "selectnttlist.do" in base_lower
    is_boardcnts_list = "boardcnts/list" in base_lower
    is_bd_list = "bd_selectbbslist.do" in base_lower
    is_bbs_list = "/bbs/list.do" in base_lower and not is_boardcnts_list
    prefer_native_only = is_ntt_list or is_boardcnts_list or is_bd_list or is_bbs_list

    for anchor in soup.find_all("a"):
        href = str(anchor.get("href") or "").strip()
        onclick = str(anchor.get("onclick") or "").strip()
        title = " ".join(anchor.get_text(" ", strip=True).split())
        candidate_url: Optional[str] = None
        is_native = False

        # CMS Family 1: boardCnts goView('boardID', 'boardSeq', ...)
        goview_match = re.search(
            r"goView\(\s*['\"]?(\d+)['\"]?\s*,\s*['\"]?(\d+)['\"]?",
            f"{onclick} {href}",
        )
        if goview_match:
            is_native = True
            board_id, board_seq = goview_match.group(1), goview_match.group(2)
            base_path = parsed_base.path or "/boardCnts/list.do"
            if "listrenew.do" in base_path.lower():
                detail_path = re.sub(
                    r"listrenew\.do", "viewRenew.do", base_path, flags=re.IGNORECASE
                )
            elif "list.do" in base_path.lower():
                detail_path = re.sub(
                    r"list\.do", "view.do", base_path, flags=re.IGNORECASE
                )
            else:
                detail_path = "/boardCnts/viewRenew.do"

            params: List[tuple[str, str]] = [
                ("boardID", board_id),
                ("boardSeq", board_seq),
                ("lev", "0"),
                ("statusYN", "W"),
            ]
            if base_qs.get("s"):
                params.append(("s", base_qs["s"][0]))
            if base_qs.get("m"):
                params.append(("m", base_qs["m"][0]))
            params.append(("opType", "N"))
            candidate_url = urljoin(base_url, f"{detail_path}?{urlencode(params)}")

        # CMS Family 4: Gangwon /bbs/list.do goView('<bbsSn>', '<stype>')
        elif is_bbs_list and (
            gwe_match := re.search(
                r"goView\(\s*['\"]?(\d+)['\"]?\s*(?:,\s*['\"]([^'\"]*)['\"])?",
                f"{onclick} {href}",
                flags=re.IGNORECASE,
            )
        ):
            bbs_sn = gwe_match.group(1)
            stype = (gwe_match.group(2) or "").strip().upper()
            if stype in {"E", "Y"}:
                continue
            is_native = True
            base_path = parsed_base.path or "/main/bbs/list.do"
            if re.search(r"list\.do$", base_path, flags=re.IGNORECASE):
                view_path = re.sub(
                    r"list\.do$", "view.do", base_path, flags=re.IGNORECASE
                )
            else:
                view_path = "/main/bbs/view.do"
            gwe_params: List[tuple[str, str]] = []
            if base_qs.get("key"):
                gwe_params.append(("key", base_qs["key"][0]))
            if base_qs.get("bbsCtgrySn"):
                gwe_params.append(("bbsCtgrySn", base_qs["bbsCtgrySn"][0]))
            gwe_params.append(("bbsSn", bbs_sn))
            candidate_url = urljoin(base_url, f"{view_path}?{urlencode(gwe_params)}")

        # CMS Family 2: selectNttList.do + data-id="<nttSn>"
        elif is_ntt_list and anchor.get("data-id"):
            if not title:
                continue
            ntt_sn = str(anchor.get("data-id")).strip()
            if not re.fullmatch(r"[A-Za-z0-9_-]+", ntt_sn):
                continue
            is_native = True
            info_base = re.sub(
                r"selectnttlist\.do",
                "selectNttInfo.do",
                base_url,
                flags=re.IGNORECASE,
            )
            sep = "&" if "?" in info_base else "?"
            candidate_url = f"{info_base}{sep}nttSn={ntt_sn}"

        # Standard direct href detail links (BD_selectBbs.do, view.jbe, view.jje, xboard, etc.)
        elif href and not href.lower().startswith(("#", "javascript:")):
            abs_url = urljoin(base_url, href)
            lower_url = abs_url.lower()
            if not infer_file_format(abs_url):
                if is_bd_list and "bd_selectbbs.do" in lower_url:
                    is_native = True
                    candidate_url = abs_url
                elif is_bbs_list and "bbs/view.do" in lower_url:
                    is_native = True
                    candidate_url = abs_url
                else:
                    has_data_attr = any(
                        k in anchor.attrs for k in ("data-ntt", "data-ntt-id", "data-seq")
                    )
                    if has_data_attr or any(
                        pat in lower_url for pat in POST_DETAIL_PATTERNS
                    ):
                        candidate_url = abs_url

        if not candidate_url:
            continue

        try:
            safe_url = assert_public_url(candidate_url)
        except SecurityPolicyError:
            continue

        if is_native:
            if safe_url in seen_native:
                continue
            seen_native.add(safe_url)
            native_posts.append((safe_url, title))
            if prefer_native_only and len(native_posts) >= limit:
                break
        else:
            if safe_url in seen_fallback:
                continue
            seen_fallback.add(safe_url)
            fallback_posts.append((safe_url, title))
            if not prefer_native_only and len(native_posts) + len(fallback_posts) >= limit:
                break

    if prefer_native_only:
        return native_posts[:limit] if native_posts else fallback_posts[:limit]

    combined = list(native_posts)
    combined_seen = set(seen_native)
    for post in fallback_posts:
        if len(combined) >= limit:
            break
        if post[0] not in combined_seen:
            combined_seen.add(post[0])
            combined.append(post)
    return combined[:limit]


def extract_attachment_links_from_detail_html(
    html: str,
    base_url: str,
    agency_id: str,
    board_name: str,
    post_title: str = "",
    limit: int = 5,
) -> List[DiscoveredGuidelineFile]:
    """Extract direct file links, CMS endpoints, goFileDown, RAONKUPLOAD, and xFreeUploader attachments."""
    soup = BeautifulSoup(html, "html.parser")
    discovered: List[DiscoveredGuidelineFile] = []
    seen_urls: set[str] = set()

    download_prefix = "/comm/nttFileDownload.do?fileKey="
    gofd_fn_match = re.search(
        r"function\s+goFileDown[\s\S]{0,400}?[\"']([^\"']*nttFileDownload\.do\?fileKey=)[\"']",
        html,
        flags=re.IGNORECASE,
    )
    if gofd_fn_match:
        download_prefix = gofd_fn_match.group(1).strip()
    if (
        download_prefix.lower() == "/comm/nttfiledownload.do?filekey="
        and re.search(r"/common/nttFileDownload\.do\?fileKey=", html, flags=re.IGNORECASE)
    ):
        download_prefix = "/common/nttFileDownload.do?fileKey="

    for chrome_tag in list(soup.find_all(["header", "nav", "footer", "aside"])):
        chrome_tag.decompose()
    for tag in list(soup.find_all(True)):
        if getattr(tag, "attrs", None) is None or tag.name in ("html", "body"):
            continue
        id_cls = " ".join(
            [str(tag.get("id") or "")]
            + [str(c) for c in (tag.get("class") or [])]
        )
        if id_cls.strip() and _CHROME_ID_CLASS_RE.search(id_cls):
            tag.decompose()

    search_root = soup
    view_container = soup.select_one(
        ".bbs_view, .board_view, .ntt_view, .view_wrap, .view_con, #subContent, #contents, main, article"
    )
    if view_container is not None and view_container.find("a") is not None:
        search_root = view_container

    for anchor in search_root.find_all("a"):
        href = str(anchor.get("href") or "").strip()
        onclick = str(anchor.get("onclick") or "").strip()
        text = " ".join(anchor.get_text(" ", strip=True).split())
        attr_title = " ".join(str(anchor.get("title") or "").split())
        attr_title_clean = re.sub(r"\s*다운로드\s*$", "", attr_title).strip()
        if is_site_chrome_noise(f"{text} {attr_title_clean} {href}"):
            continue

        gofd_call = re.search(
            r"goFileDown\(\s*['\"]([A-Za-z0-9_-]+)['\"]\s*\)",
            f"{href} {onclick}",
            flags=re.IGNORECASE,
        )

        if gofd_call:
            file_key = gofd_call.group(1).strip()
            abs_url = urljoin(base_url, f"{download_prefix}{file_key}")
            if has_unsupported_extension(f"{text} {attr_title_clean}"):
                continue
            effective_label = (
                attr_title_clean
                if (
                    attr_title_clean
                    and infer_file_format(attr_title_clean)
                    and not infer_file_format(text)
                )
                else (text or attr_title_clean)
            )
            fmt = (
                infer_file_format(effective_label)
                or infer_file_format(abs_url)
            )
            is_attachment_endpoint = True
        else:
            if not href or href.lower().startswith(("#", "javascript:")):
                continue

            abs_url = urljoin(base_url, href)
            lower_url = abs_url.lower()
            parent_text = (
                " ".join(anchor.parent.get_text(" ", strip=True).split())
                if anchor.parent
                else ""
            )

            fmt = (
                infer_file_format(abs_url)
                or infer_file_format(text)
                or infer_file_format(parent_text)
            )
            is_attachment_endpoint = any(
                pat in lower_url for pat in ATTACHMENT_ENDPOINT_PATTERNS
            )

            if not fmt and not is_attachment_endpoint:
                continue
            if not fmt and has_unsupported_extension(f"{text} {abs_url}"):
                continue
            effective_label = text

        if is_preview_or_html_url(abs_url):
            continue

        try:
            safe_url = assert_public_url(abs_url)
        except SecurityPolicyError as exc:
            logger.warning("보안 정책으로 차단된 URL 건너뜀 (%s): %s", abs_url, exc)
            continue

        if safe_url in seen_urls:
            continue
        seen_urls.add(safe_url)

        resolved_fmt = fmt or "unknown"
        parsed_path = urlparse(safe_url).path
        raw_name = Path(parsed_path).name
        if fmt and effective_label and infer_file_format(effective_label):
            file_name = effective_label
        elif raw_name and any(raw_name.lower().endswith(ext) for ext in SUPPORTED_EXTENSIONS):
            file_name = raw_name
        elif fmt:
            file_name = f"{raw_name or f'{agency_id}_guideline'}.{fmt}"
        else:
            file_name = raw_name or f"{agency_id}_attachment"

        clean_text = "" if effective_label.lower() in GENERIC_LINK_LABELS else effective_label
        doc_title = post_title.strip() or clean_text or file_name
        year, effective_date = extract_year_and_effective_date(doc_title, file_name)

        discovered.append(
            DiscoveredGuidelineFile(
                agency_id=agency_id,
                board_url=base_url,
                board_name=board_name,
                title=doc_title,
                file_url=safe_url,
                file_format=resolved_fmt,
                file_name=file_name,
                year=year,
                effective_date=effective_date,
            )
        )
        if len(discovered) >= limit:
            return discovered

    # CMS Family 2: RAONKUPLOAD.AddUploadedFile('1', 'filename.pdf', '/upload/.../doc.pdf', ...)
    raonk_matches = re.findall(
        r"RAONKUPLOAD\.AddUploadedFile\(\s*'[^']*'\s*,\s*'([^']+)'\s*,\s*'([^']+)'",
        html,
    )
    for orig_filename, upload_path in raonk_matches:
        abs_url = urljoin(base_url, upload_path.strip())
        fmt = infer_file_format(orig_filename) or infer_file_format(upload_path)
        if not fmt:
            continue

        try:
            safe_url = assert_public_url(abs_url)
        except SecurityPolicyError as exc:
            logger.warning("보안 정책으로 차단된 URL 건너뜀 (%s): %s", abs_url, exc)
            continue

        if safe_url in seen_urls:
            continue
        seen_urls.add(safe_url)

        clean_name = Path(orig_filename.strip()).name or f"{agency_id}_guideline.{fmt}"
        doc_title = post_title.strip() or Path(clean_name).stem
        year, effective_date = extract_year_and_effective_date(doc_title, clean_name)

        discovered.append(
            DiscoveredGuidelineFile(
                agency_id=agency_id,
                board_url=base_url,
                board_name=board_name,
                title=doc_title,
                file_url=safe_url,
                file_format=fmt,
                file_name=clean_name,
                year=year,
                effective_date=effective_date,
            )
        )
        if len(discovered) >= limit:
            break

    # CMS Family 3: xFreeUploader wFileUpload.fileAttachAddTxt("filename.pdf", "/upload/.../doc.pdf", "12345")
    xfree_matches = re.finditer(
        r"fileAttachAddTxt\(\s*(['\"])([^'\"]+)\1\s*,\s*(['\"])([^'\"]+)\3",
        html,
    )
    for match in xfree_matches:
        if len(discovered) >= limit:
            break
        orig_filename = match.group(2).strip()
        upload_path = match.group(4).strip()
        fmt = infer_file_format(orig_filename) or infer_file_format(upload_path)
        if not fmt:
            continue

        abs_url = urljoin(base_url, upload_path)
        try:
            safe_url = assert_public_url(abs_url)
        except SecurityPolicyError as exc:
            logger.warning("보안 정책으로 차단된 URL 건너뜀 (%s): %s", abs_url, exc)
            continue

        if safe_url in seen_urls:
            continue
        seen_urls.add(safe_url)

        clean_name = Path(orig_filename).name or f"{agency_id}_guideline.{fmt}"
        doc_title = post_title.strip() or Path(clean_name).stem
        year, effective_date = extract_year_and_effective_date(doc_title, clean_name)

        discovered.append(
            DiscoveredGuidelineFile(
                agency_id=agency_id,
                board_url=base_url,
                board_name=board_name,
                title=doc_title,
                file_url=safe_url,
                file_format=fmt,
                file_name=clean_name,
                year=year,
                effective_date=effective_date,
            )
        )

    return discovered


RETRYABLE_SESSION_STATUS_CODES = {400, 500, 502, 503, 504}


async def fetch_with_session_retry(
    client: httpx.AsyncClient,
    url: str,
    max_retries: int = 1,
) -> httpx.Response:
    """Retry transient 400/5xx responses after clearing sticky session cookies (e.g., bad LB nodes)."""
    resp = await client.get(url)
    attempts = 0
    while resp.status_code in RETRYABLE_SESSION_STATUS_CODES and attempts < max_retries:
        attempts += 1
        client.cookies.clear()
        await asyncio.sleep(0.2)
        resp = await client.get(url, headers={"Connection": "close"})
    return resp


def _build_crawler_timeout(read_timeout: float) -> httpx.Timeout:
    """Fail fast on dead TCP sockets while keeping sufficient read tolerance."""
    return httpx.Timeout(
        timeout=read_timeout,
        connect=min(6.0, read_timeout),
        read=read_timeout,
        write=min(10.0, read_timeout),
        pool=min(10.0, read_timeout),
    )


def _round_robin_merge(
    per_board_items: Sequence[Sequence[DiscoveredGuidelineFile]],
    limit: int,
) -> List[DiscoveredGuidelineFile]:
    """Interleave items across every department board up to `limit` without starving tail boards."""
    if limit <= 0 or not per_board_items:
        return []
    merged: List[DiscoveredGuidelineFile] = []
    seen_urls: set[str] = set()
    max_len = max((len(items) for items in per_board_items), default=0)
    for row_idx in range(max_len):
        for board_items in per_board_items:
            if row_idx >= len(board_items):
                continue
            item = board_items[row_idx]
            if item.file_url in seen_urls:
                continue
            seen_urls.add(item.file_url)
            merged.append(item)
            if len(merged) >= limit:
                return merged
    return merged


class PortalCrawler:
    """Async public education board crawler with strict public-host allowlist enforcement."""

    def __init__(
        self,
        timeout_seconds: float = 15.0,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        self.timeout_seconds = timeout_seconds
        self.transport = transport

    def _build_async_client(
        self,
        *,
        timeout: Optional[httpx.Timeout] = None,
        headers: Optional[dict[str, str]] = None,
        max_connections: int = 20,
    ) -> httpx.AsyncClient:
        client_kwargs: dict = {
            "timeout": timeout or _build_crawler_timeout(self.timeout_seconds),
            "follow_redirects": True,
            "limits": httpx.Limits(
                max_connections=max_connections,
                max_keepalive_connections=min(10, max_connections),
            ),
            "headers": headers or {"User-Agent": CRAWLER_USER_AGENT},
        }
        if self.transport is not None:
            client_kwargs["transport"] = self.transport
        else:
            client_kwargs["verify"] = build_crawler_ssl_context()
        return httpx.AsyncClient(**client_kwargs)

    async def _fetch_detail_attachments(
        self,
        client: httpx.AsyncClient,
        detail_sem: asyncio.Semaphore,
        agency_id: str,
        board_name: str,
        post_url: str,
        post_title: str,
        per_post_limit: int,
        delay_seconds: float,
    ) -> tuple[List[DiscoveredGuidelineFile], Optional[str]]:
        async with detail_sem:
            if delay_seconds > 0:
                await asyncio.sleep(min(delay_seconds, 0.1))
            try:
                detail_resp = await fetch_with_session_retry(client, post_url)
                detail_resp.raise_for_status()
                items = extract_attachment_links_from_detail_html(
                    html=detail_resp.text,
                    base_url=post_url,
                    agency_id=agency_id,
                    board_name=board_name,
                    post_title=post_title,
                    limit=per_post_limit,
                )
                return items, None
            except Exception as exc:
                return [], f"{agency_id} 상세({post_url}): {exc}"

    async def _crawl_single_board(
        self,
        client: httpx.AsyncClient,
        agency_id: str,
        agency_name: str,
        board_idx: int,
        board_url: str,
        total_pages: int,
        per_board_cap: int,
        delay_seconds: float,
        board_sem: asyncio.Semaphore,
        existing_urls: Optional[Set[str]] = None,
    ) -> tuple[int, List[DiscoveredGuidelineFile], List[str], List[str], BoardCrawlStat]:
        async with board_sem:
            board_name = BOARD_LABEL_MAP.get(board_url, f"{agency_name} 공개 자료실")
            try:
                safe_board = assert_public_url(board_url)
            except SecurityPolicyError as exc:
                err_msg = f"{board_url} ({exc})"
                return (
                    board_idx,
                    [],
                    [err_msg],
                    [],
                    BoardCrawlStat(
                        board_url=board_url,
                        agency_id=agency_id,
                        board_name=board_name,
                        item_count=0,
                        error_message=err_msg,
                    ),
                )

            board_items: List[DiscoveredGuidelineFile] = []
            board_errors: List[str] = []
            seen_post_urls: set[str] = set()
            seen_file_urls: set[str] = set()
            known_total = 0
            top_post_url: Optional[str] = None
            max_files_per_post = 3
            detail_sem = asyncio.Semaphore(3)

            for page_num in range(1, total_pages + 1):
                if len(board_items) >= per_board_cap:
                    break
                page_url = build_paginated_board_url(safe_board, page_num)
                if delay_seconds > 0 and page_num > 1:
                    await asyncio.sleep(min(delay_seconds, 0.15))
                try:
                    resp = await fetch_with_session_retry(client, page_url)
                    resp.raise_for_status()
                except Exception as exc:
                    board_errors.append(f"{agency_id} ({page_url}): {exc}")
                    break

                known_on_page = 0
                unseen_on_page = 0
                had_new_posts_on_page = False

                direct_limit = (
                    max(per_board_cap * 3, 15)
                    if existing_urls
                    else (per_board_cap - len(board_items))
                )
                direct_items = extract_links_from_html(
                    html=resp.text,
                    base_url=page_url,
                    agency_id=agency_id,
                    board_name=board_name,
                    limit=direct_limit,
                )
                for item in direct_items:
                    if is_site_chrome_noise(f"{item.title} {item.file_name} {item.file_url}"):
                        continue
                    if top_post_url is None:
                        top_post_url = item.file_url
                    if existing_urls and item.file_url in existing_urls:
                        if item.file_url not in seen_file_urls:
                            seen_file_urls.add(item.file_url)
                            known_on_page += 1
                            known_total += 1
                        continue
                    if item.file_url not in seen_file_urls and len(board_items) < per_board_cap:
                        seen_file_urls.add(item.file_url)
                        board_items.append(item)
                        unseen_on_page += 1

                remaining = per_board_cap - len(board_items)
                if remaining > 0:
                    post_candidate_limit = min(max(remaining * 2, 8), 16)
                    post_links = extract_post_links_from_html(
                        html=resp.text,
                        base_url=page_url,
                        limit=post_candidate_limit,
                    )
                    new_posts = [
                        (u, t) for (u, t) in post_links if u not in seen_post_urls
                    ][:post_candidate_limit]
                    for post_url, _ in new_posts:
                        seen_post_urls.add(post_url)
                    if new_posts:
                        if top_post_url is None:
                            top_post_url = new_posts[0][0]
                        had_new_posts_on_page = True
                        per_post_limit = min(max_files_per_post, remaining)
                        detail_results = await asyncio.gather(
                            *(
                                self._fetch_detail_attachments(
                                    client=client,
                                    detail_sem=detail_sem,
                                    agency_id=agency_id,
                                    board_name=board_name,
                                    post_url=post_url,
                                    post_title=post_title,
                                    per_post_limit=per_post_limit,
                                    delay_seconds=delay_seconds,
                                )
                                for post_url, post_title in new_posts
                            )
                        )
                        for detail_items, detail_err in detail_results:
                            if detail_err:
                                board_errors.append(detail_err)
                            for item in detail_items:
                                if existing_urls and item.file_url in existing_urls:
                                    if item.file_url not in seen_file_urls:
                                        seen_file_urls.add(item.file_url)
                                        known_on_page += 1
                                        known_total += 1
                                    continue
                                if (
                                    item.file_url not in seen_file_urls
                                    and len(board_items) < per_board_cap
                                ):
                                    seen_file_urls.add(item.file_url)
                                    board_items.append(item)
                                    unseen_on_page += 1

                hit_known_watermark = (
                    existing_urls is not None
                    and unseen_on_page == 0
                    and known_on_page >= 3
                )
                if hit_known_watermark or (not had_new_posts_on_page and unseen_on_page == 0):
                    break

            stat = BoardCrawlStat(
                board_url=board_url,
                agency_id=agency_id,
                board_name=board_name,
                item_count=len(board_items) + known_total,
                error_message=board_errors[0] if board_errors else None,
                top_post_url=top_post_url,
            )
            return board_idx, board_items, [], board_errors, stat

    async def discover_agency_files(
        self,
        agency_ids: Optional[List[str]] = None,
        max_docs_per_agency: int = 3,
        max_pages_per_board: int = 1,
        delay_seconds: float = 0.0,
        on_agency_done: Optional[Callable[[str, int, int], None]] = None,
        agency_concurrency: int = 8,
        board_concurrency: int = 3,
        existing_urls: Optional[Set[str]] = None,
        board_stats_out: Optional[List[BoardCrawlStat]] = None,
    ) -> tuple[List[DiscoveredGuidelineFile], List[str], List[str]]:
        targets = [
            a for a in AGENCIES if not agency_ids or a["id"] in agency_ids
        ]
        discovered: List[DiscoveredGuidelineFile] = []
        blocked_urls: List[str] = []
        errors: List[str] = []
        total_pages = max(1, max_pages_per_board)
        semaphore = asyncio.Semaphore(max(1, agency_concurrency))

        async def _crawl_single_agency(
            agency: dict,
        ) -> tuple[List[DiscoveredGuidelineFile], List[str], List[str], List[BoardCrawlStat]]:
            async with semaphore:
                board_urls = agency.get("boardUrls", [])
                if not board_urls:
                    if on_agency_done is not None:
                        on_agency_done(agency["id"], 0, 0)
                    return [], [], [], []

                board_quota = max(
                    3, math.ceil(max_docs_per_agency / max(1, len(board_urls)))
                )
                per_board_cap = min(max_docs_per_agency, board_quota + 3)
                board_sem = asyncio.Semaphore(max(1, board_concurrency))

                async with self._build_async_client(
                    max_connections=max(12, board_concurrency * 4),
                ) as client:
                    board_results = await asyncio.gather(
                        *(
                            self._crawl_single_board(
                                client=client,
                                agency_id=str(agency["id"]),
                                agency_name=str(agency["name"]),
                                board_idx=idx,
                                board_url=board_url,
                                total_pages=total_pages,
                                per_board_cap=per_board_cap,
                                delay_seconds=delay_seconds,
                                board_sem=board_sem,
                                existing_urls=existing_urls,
                            )
                            for idx, board_url in enumerate(board_urls)
                        )
                    )

                board_results_sorted = sorted(board_results, key=lambda r: r[0])
                per_board_items = [r[1] for r in board_results_sorted]
                agency_blocked = [u for r in board_results_sorted for u in r[2]]
                agency_errors = [e for r in board_results_sorted for e in r[3]]
                agency_stats = [r[4] for r in board_results_sorted]

                final_items = _round_robin_merge(per_board_items, max_docs_per_agency)
                logger.info(
                    "[탐색] %s: 첨부 %d건 발견 (오류 %d건)",
                    agency["id"],
                    len(final_items),
                    len(agency_errors),
                )
                if on_agency_done is not None:
                    on_agency_done(agency["id"], len(final_items), len(agency_errors))
                return final_items, agency_blocked, agency_errors, agency_stats

        results = await asyncio.gather(
            *(_crawl_single_agency(agency) for agency in targets)
        )
        for agency_items, agency_blocked, agency_errors, agency_stats in results:
            discovered.extend(agency_items)
            blocked_urls.extend(agency_blocked)
            errors.extend(agency_errors)
            if board_stats_out is not None:
                board_stats_out.extend(agency_stats)

        return discovered, blocked_urls, errors

    async def _download_with_client(
        self,
        client: httpx.AsyncClient,
        safe_url: str,
        effective_referer: str,
        fallback_format: str,
        max_file_bytes: int,
    ) -> tuple[bytes, str, Optional[str], Optional[str]]:
        resp = await client.get(safe_url, headers={"Referer": effective_referer})
        if (
            resp.status_code == 404
            and "/comm/nttfiledownload.do?filekey=" in safe_url.lower()
        ):
            fallback_url = re.sub(
                r"/comm/nttFileDownload\.do\?fileKey=",
                "/common/nttFileDownload.do?fileKey=",
                safe_url,
                flags=re.IGNORECASE,
            )
            safe_fallback = assert_public_url(fallback_url)
            resp = await client.get(safe_fallback, headers={"Referer": effective_referer})
        resp.raise_for_status()
        assert_public_url(str(resp.url))
        raw_len_hdr = resp.headers.get("content-length", "").strip()
        if raw_len_hdr.isdigit() and int(raw_len_hdr) > max_file_bytes:
            raise ValueError(
                f"파일 크기 한도({max_file_bytes // (1024 * 1024)}MB) 초과"
            )
        content = resp.content
        if len(content) > max_file_bytes:
            raise ValueError(
                f"파일 크기 한도({max_file_bytes // (1024 * 1024)}MB) 초과"
            )
        sha_short = hashlib.sha256(content).hexdigest()[:8]

        cd_header = resp.headers.get("content-disposition", "")
        detected_name = parse_content_disposition_filename(cd_header)
        name_hint = detected_name or str(resp.url)
        inferred_fallback = infer_file_format(name_hint, cd_header) or fallback_format
        detected_fmt = detect_format_from_bytes(content, fallback=inferred_fallback)
        return content, sha_short, detected_name, detected_fmt

    async def download_file_with_meta(
        self,
        file_url: str,
        fallback_format: str = "",
        max_file_bytes: int = 25 * 1024 * 1024,
        referer: str = "",
        client: Optional[httpx.AsyncClient] = None,
    ) -> tuple[bytes, str, Optional[str], Optional[str]]:
        safe_url = assert_public_url(file_url)
        parsed = urlparse(safe_url)
        effective_referer = referer.strip() or f"{parsed.scheme}://{parsed.netloc}/"
        if client is not None:
            return await self._download_with_client(
                client=client,
                safe_url=safe_url,
                effective_referer=effective_referer,
                fallback_format=fallback_format,
                max_file_bytes=max_file_bytes,
            )
        async with self._build_async_client(
            timeout=_build_crawler_timeout(max(30.0, self.timeout_seconds))
        ) as owned_client:
            return await self._download_with_client(
                client=owned_client,
                safe_url=safe_url,
                effective_referer=effective_referer,
                fallback_format=fallback_format,
                max_file_bytes=max_file_bytes,
            )

    async def download_file(self, file_url: str) -> tuple[bytes, str]:
        content, sha_short, _, _ = await self.download_file_with_meta(file_url)
        return content, sha_short

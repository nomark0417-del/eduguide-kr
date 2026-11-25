import datetime as dt
import hashlib
import io
import logging
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional
from urllib.parse import parse_qs, unquote_plus, urlencode, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from app.data.seed_catalog import AGENCIES
from app.security import SecurityPolicyError, assert_public_url

logger = logging.getLogger(__name__)

SUPPORTED_EXTENSIONS = (".hwpx", ".hwp", ".pdf")
POST_DETAIL_PATTERNS = (
    "selectnttinfo",
    "bbsview",
    "boardview",
    "view.do",
    "subview.do",
    "bd_selectbbs.do",
    "view.jbe",
    "view.jje",
    "viewrenew.do",
    "nttsn=",
    "boardseq=",
    "nttid=",
    "articleno=",
)
ATTACHMENT_ENDPOINT_PATTERNS = (
    "filedown",
    "download.do",
    "atchfile",
    "getfile",
    "filedownload",
)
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
        name = Path(decoded).name.strip().rstrip(";")
        if name:
            return name

    std_match = re.search(
        r'filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)',
        header_val,
        flags=re.IGNORECASE,
    )
    if std_match:
        raw_name = (std_match.group(1) or std_match.group(2) or "").strip().rstrip(";")
        decoded = unquote_plus(raw_name)
        name = Path(decoded).name.strip().rstrip(";")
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
        if not href or href.startswith(("#", "javascript:")):
            continue

        abs_url = urljoin(base_url, href)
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


def extract_post_links_from_html(
    html: str,
    base_url: str,
    limit: int = 10,
) -> List[tuple[str, str]]:
    """Extract detail-page URLs and titles from Korean education office CMS list pages."""
    soup = BeautifulSoup(html, "html.parser")
    posts: List[tuple[str, str]] = []
    seen_urls: set[str] = set()
    parsed_base = urlparse(base_url)
    base_qs = parse_qs(parsed_base.query)

    for anchor in soup.find_all("a"):
        href = str(anchor.get("href") or "").strip()
        onclick = str(anchor.get("onclick") or "").strip()
        title = " ".join(anchor.get_text(" ", strip=True).split())
        candidate_url: Optional[str] = None

        # CMS Family 1: boardCnts goView('boardID', 'boardSeq', ...)
        goview_match = re.search(
            r"goView\(\s*['\"]?(\d+)['\"]?\s*,\s*['\"]?(\d+)['\"]?",
            f"{onclick} {href}",
        )
        if goview_match:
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

        # CMS Family 2: selectNttList.do + data-id="<nttSn>"
        elif "selectnttlist.do" in base_url.lower() and anchor.get("data-id"):
            if not title:
                continue
            ntt_sn = str(anchor.get("data-id")).strip()
            if ntt_sn:
                info_base = re.sub(
                    r"selectnttlist\.do",
                    "selectNttInfo.do",
                    base_url,
                    flags=re.IGNORECASE,
                )
                sep = "&" if "?" in info_base else "?"
                candidate_url = f"{info_base}{sep}nttSn={ntt_sn}"

        # Standard direct href detail links (BD_selectBbs.do, view.jbe, view.jje, etc.)
        elif href and not href.startswith(("#", "javascript:")):
            abs_url = urljoin(base_url, href)
            lower_url = abs_url.lower()
            if not infer_file_format(abs_url):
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

        if safe_url in seen_urls:
            continue
        seen_urls.add(safe_url)

        posts.append((safe_url, title))
        if len(posts) >= limit:
            break

    return posts


def extract_attachment_links_from_detail_html(
    html: str,
    base_url: str,
    agency_id: str,
    board_name: str,
    post_title: str = "",
    limit: int = 5,
) -> List[DiscoveredGuidelineFile]:
    """Extract direct file links, CMS endpoints, and RAONKUPLOAD attachments from detail HTML."""
    soup = BeautifulSoup(html, "html.parser")
    discovered: List[DiscoveredGuidelineFile] = []
    seen_urls: set[str] = set()

    for anchor in soup.find_all("a", href=True):
        href = str(anchor["href"]).strip()
        if not href or href.startswith(("#", "javascript:")):
            continue

        abs_url = urljoin(base_url, href)
        lower_url = abs_url.lower()
        text = " ".join(anchor.get_text(" ", strip=True).split())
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
        if fmt and text and infer_file_format(text):
            file_name = text
        elif raw_name and any(raw_name.lower().endswith(ext) for ext in SUPPORTED_EXTENSIONS):
            file_name = raw_name
        elif fmt:
            file_name = f"{raw_name or f'{agency_id}_guideline'}.{fmt}"
        else:
            file_name = raw_name or f"{agency_id}_attachment"

        clean_text = "" if text.lower() in GENERIC_LINK_LABELS else text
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

    return discovered


class PortalCrawler:
    """Async public education board crawler with strict public-host allowlist enforcement."""

    def __init__(self, timeout_seconds: float = 15.0) -> None:
        self.timeout_seconds = timeout_seconds

    async def discover_agency_files(
        self,
        agency_ids: Optional[List[str]] = None,
        max_docs_per_agency: int = 3,
    ) -> tuple[List[DiscoveredGuidelineFile], List[str], List[str]]:
        targets = [
            a for a in AGENCIES if not agency_ids or a["id"] in agency_ids
        ]
        discovered: List[DiscoveredGuidelineFile] = []
        blocked_urls: List[str] = []
        errors: List[str] = []

        async with httpx.AsyncClient(
            timeout=self.timeout_seconds,
            follow_redirects=True,
            headers={"User-Agent": CRAWLER_USER_AGENT},
        ) as client:
            for agency in targets:
                agency_items: List[DiscoveredGuidelineFile] = []
                seen_file_urls: set[str] = set()

                for board_url in agency.get("boardUrls", []):
                    try:
                        safe_board = assert_public_url(board_url)
                    except SecurityPolicyError as exc:
                        blocked_urls.append(f"{board_url} ({exc})")
                        continue

                    board_name = f"{agency['name']} 공개 자료실"
                    try:
                        resp = await client.get(safe_board)
                        resp.raise_for_status()
                    except httpx.HTTPError as exc:
                        errors.append(f"{agency['id']} ({safe_board}): {exc}")
                        continue

                    direct_items = extract_links_from_html(
                        html=resp.text,
                        base_url=safe_board,
                        agency_id=agency["id"],
                        board_name=board_name,
                        limit=max_docs_per_agency - len(agency_items),
                    )
                    for item in direct_items:
                        if item.file_url not in seen_file_urls:
                            seen_file_urls.add(item.file_url)
                            agency_items.append(item)

                    if len(agency_items) < max_docs_per_agency:
                        post_links = extract_post_links_from_html(
                            html=resp.text,
                            base_url=safe_board,
                            limit=max_docs_per_agency * 2,
                        )
                        for post_url, post_title in post_links:
                            if len(agency_items) >= max_docs_per_agency:
                                break
                            try:
                                detail_resp = await client.get(post_url)
                                detail_resp.raise_for_status()
                                detail_items = extract_attachment_links_from_detail_html(
                                    html=detail_resp.text,
                                    base_url=post_url,
                                    agency_id=agency["id"],
                                    board_name=board_name,
                                    post_title=post_title,
                                    limit=max_docs_per_agency - len(agency_items),
                                )
                                for item in detail_items:
                                    if item.file_url not in seen_file_urls:
                                        seen_file_urls.add(item.file_url)
                                        agency_items.append(item)
                            except httpx.HTTPError as exc:
                                errors.append(f"{agency['id']} 상세({post_url}): {exc}")

                    if len(agency_items) >= max_docs_per_agency:
                        break

                discovered.extend(agency_items[:max_docs_per_agency])

        return discovered, blocked_urls, errors

    async def download_file_with_meta(
        self, file_url: str, fallback_format: str = ""
    ) -> tuple[bytes, str, Optional[str], Optional[str]]:
        safe_url = assert_public_url(file_url)
        async with httpx.AsyncClient(
            timeout=30.0,
            follow_redirects=True,
            headers={"User-Agent": CRAWLER_USER_AGENT},
        ) as client:
            resp = await client.get(safe_url)
            resp.raise_for_status()
            assert_public_url(str(resp.url))
            content = resp.content
            sha_short = hashlib.sha256(content).hexdigest()[:8]

            cd_header = resp.headers.get("content-disposition", "")
            detected_name = parse_content_disposition_filename(cd_header)
            name_hint = detected_name or str(resp.url)
            inferred_fallback = infer_file_format(name_hint, cd_header) or fallback_format
            detected_fmt = detect_format_from_bytes(content, fallback=inferred_fallback)
            return content, sha_short, detected_name, detected_fmt

    async def download_file(self, file_url: str) -> tuple[bytes, str]:
        content, sha_short, _, _ = await self.download_file_with_meta(file_url)
        return content, sha_short

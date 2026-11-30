import io
import logging
import re
import shutil
import struct
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional

import olefile
from pypdf import PdfReader

logger = logging.getLogger(__name__)

HWPTAG_PARA_TEXT = 67
# HWP 5.0 spec: all extended (2-byte char) and inline (16-byte / 8-WCHAR) control codes
HWP_16BYTE_CONTROL_CHARS = {
    1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23
}
HWP_INLINE_CONTROL_CHARS = HWP_16BYTE_CONTROL_CHARS


@dataclass
class ExtractedTable:
    caption: str
    headers: List[str]
    rows: List[List[str]]


@dataclass
class ExtractedDocument:
    text: str
    tables: List[ExtractedTable] = field(default_factory=list)
    page_count: int = 1
    engine: str = "unknown"

_PUA_BULLET_MAP = {
    "\uf06c": "• ",
    "\uf0a7": "• ",
    "\uf0b7": "• ",
    "\uf0d8": "• ",
    "\uf076": "• ",
    "\uf0fc": "✓ ",
    "\uf09f": "• ",
}
_WEIRD_SCRIPT_RE = re.compile(
    r"[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u0400-\u0fff\u00c0-\u024f\u0300-\u036f]"
)
_HANGUL_RE = re.compile(r"[가-힣]")
_OVERPRINT_YEAR_RE = re.compile(r"([12]\d{3})(?:\s*\1){2,}")
_OVERPRINT_PHRASE_RE = re.compile(r"([^\W\d_].{1,35}?)(?:\s*\1){2,}")
_OVERPRINT_SINGLE_HANGUL_RE = re.compile(r"([가-힣])\1{3,}")
_OVERPRINT_SPACED_HANGUL_RE = re.compile(r"([가-힣])(?:[ \t]+\1){3,}")


def _build_ks1001_hangul_set() -> frozenset[str]:
    chars: set[str] = set()
    for code in range(0xAC00, 0xD7A4):
        ch = chr(code)
        try:
            ch.encode("iso2022_kr")
            chars.add(ch)
        except UnicodeEncodeError:
            pass
    return frozenset(chars)


_KS1001_HANGUL = _build_ks1001_hangul_set()


def _collapse_if_multi_char(match: re.Match[str]) -> str:
    token = match.group(1)
    compact = re.sub(r"\s+", "", token)
    if len(set(compact)) < 2:
        return match.group(0)
    return token


def is_garbled_cmap_line(raw_line: str) -> bool:
    """Return True when a line appears to come from an unmapped/garbled ToUnicode PDF CMap."""
    stripped = raw_line.strip()
    if not stripped:
        return False

    non_ws = re.sub(r"\s+", "", stripped)
    if not non_ws:
        return False

    hangul_count = len(_HANGUL_RE.findall(stripped))
    weird_count = len(_WEIRD_SCRIPT_RE.findall(stripped))

    if weird_count >= 4 and hangul_count < 3:
        return True
    if weird_count / len(non_ws) > 0.15:
        return True

    # Detect repeated single-letter font-encoding garbage like "jjjjjj" or "XXXXXX"
    if re.search(r"([a-z])\1{5,}", stripped.lower()) and hangul_count < 3:
        return True

    # Detect Caesar-shifted CMap tokens such as "$0/5&/54" with zero real Korean/ASCII words
    if (
        len(non_ws) <= 20
        and hangul_count == 0
        and re.search(r"[\$#@~`^]", non_ws)
        and re.search(r"[/&]", non_ws)
        and len(re.findall(r"[A-Za-z]{3,}", stripped)) == 0
    ):
        return True

    # Detect broken Korean ToUnicode CMap producing high ratios of non-KS X 1001 Hangul syllables
    hangul_chars = _HANGUL_RE.findall(stripped)
    if len(hangul_chars) >= 6:
        rare_hangul = sum(1 for ch in hangul_chars if ch not in _KS1001_HANGUL)
        if rare_hangul / len(hangul_chars) >= 0.40:
            return True

    return False


def collapse_overprint_repetitions(text: str) -> str:
    """Collapse 3x+ PDF/HWP overprint shadow repetitions while preserving valid prose and digits."""
    if not text:
        return ""
    out = _OVERPRINT_YEAR_RE.sub(r"\1", text)
    out = _OVERPRINT_SPACED_HANGUL_RE.sub(r"\1", out)
    out = _OVERPRINT_SINGLE_HANGUL_RE.sub(r"\1", out)
    out = _OVERPRINT_PHRASE_RE.sub(_collapse_if_multi_char, out)
    # Run a second pass for nested phrase+word shadow layers
    out = _OVERPRINT_PHRASE_RE.sub(_collapse_if_multi_char, out)
    return out


def _local_name(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def clean_extracted_text(text: str) -> str:
    """Normalize bullets, strip surrogates/garbled CMap lines/control chars, collapse overprint & TOC dots."""
    if not text:
        return ""

    cleaned = text
    for pua_char, replacement in _PUA_BULLET_MAP.items():
        cleaned = cleaned.replace(pua_char, replacement)

    cleaned = cleaned.replace("\xa0", " ").replace("\u3164", " ")
    # Remove lone surrogates, NUL, zero-width spaces, and remaining PUA glyphs
    cleaned = re.sub(r"[\ud800-\udfff\x00\u200b\u200c\u200d\ufeff\ue000-\uf8ff]", "", cleaned)

    kept_lines: List[str] = []
    prev_norm = ""
    for line in cleaned.splitlines():
        if is_garbled_cmap_line(line):
            continue
        # Strip leftover stray control characters on partially affected lines
        line_clean = re.sub(r"[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", "", line)
        line_clean = re.sub(r"[·․ㆍ…]{4,}", " … ", line_clean)
        line_clean = re.sub(r"\.{5,}", " … ", line_clean)
        line_clean = re.sub(r"[-_=━─]{6,}", " — ", line_clean)
        line_clean = collapse_overprint_repetitions(line_clean)
        line_clean = re.sub(r"[ \t]{2,}", " ", line_clean).strip()

        if not line_clean:
            if kept_lines and kept_lines[-1] != "":
                kept_lines.append("")
            continue

        norm_cmp = re.sub(r"\s+", " ", line_clean)
        if norm_cmp == prev_norm and len(norm_cmp) >= 4:
            continue
        prev_norm = norm_cmp
        kept_lines.append(line_clean)

    joined = "\n".join(kept_lines)
    joined = re.sub(r"\n{3,}", "\n\n", joined)
    return joined.strip()


def _collect_hwpx_t_text(t_el: ET.Element) -> str:
    """Collect text inside an HWPX <hp:t> element including inline spaces/breaks without descending into tables."""
    parts: List[str] = []
    if t_el.text:
        parts.append(t_el.text)
    for child in t_el:
        cname = _local_name(child.tag)
        if cname in ("tab", "fwSpace", "nbSpace"):
            parts.append(" ")
        elif cname == "lineBreak":
            parts.append("\n")
        elif cname == "hyphen":
            parts.append("-")
        if child.tail:
            parts.append(child.tail)
    return "".join(parts)


def _extract_direct_paragraph_text(p_el: ET.Element) -> str:
    """Extract only runs directly owned by this <hp:p>, never recursing into nested <hp:tbl>/<hp:subList>."""
    parts: List[str] = []
    for child in p_el:
        if _local_name(child.tag) != "run":
            continue
        for run_child in child:
            cname = _local_name(run_child.tag)
            if cname == "t":
                parts.append(_collect_hwpx_t_text(run_child))
            elif cname in ("tab", "fwSpace", "nbSpace"):
                parts.append(" ")
            elif cname == "lineBreak":
                parts.append("\n")
    return "".join(parts).strip()


def extract_hwpx_bytes(raw_bytes: bytes) -> ExtractedDocument:
    """Extract paragraph text and tables from an HWPX (ZIP+XML) file on Linux."""
    paragraphs: List[str] = []
    tables: List[ExtractedTable] = []

    with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
        section_names = sorted(
            name
            for name in zf.namelist()
            if name.lower().startswith("contents/section") and name.lower().endswith(".xml")
        )
        if not section_names:
            section_names = sorted(
                name
                for name in zf.namelist()
                if "section" in name.lower() and name.lower().endswith(".xml")
            )

        for sec_idx, sec_name in enumerate(section_names, start=1):
            xml_bytes = zf.read(sec_name)
            root = ET.fromstring(xml_bytes)

            # Extract tables first so structured tabular data is preserved cleanly
            for tbl_idx, tbl_el in enumerate(root.iter()):
                if _local_name(tbl_el.tag) != "tbl":
                    continue
                matrix: List[List[str]] = []
                for tr_el in tbl_el:
                    if _local_name(tr_el.tag) != "tr":
                        continue
                    row_cells: List[str] = []
                    for tc_el in tr_el:
                        if _local_name(tc_el.tag) != "tc":
                            continue
                        cell_parts: List[str] = []
                        for p_cell in tc_el.iter():
                            if _local_name(p_cell.tag) == "p":
                                p_txt = _extract_direct_paragraph_text(p_cell)
                                if p_txt:
                                    cell_parts.append(p_txt)
                        row_cells.append(clean_extracted_text(" ".join(cell_parts)))
                    if row_cells:
                        matrix.append(row_cells)

                if matrix:
                    headers = matrix[0]
                    rows = matrix[1:] if len(matrix) > 1 else []
                    tables.append(
                        ExtractedTable(
                            caption=f"추출 표 {sec_idx}-{tbl_idx + 1}",
                            headers=headers,
                            rows=rows,
                        )
                    )

            # Extract paragraphs using direct run children only (prevents 2~3x table/shape duplication)
            for p_el in root.iter():
                if _local_name(p_el.tag) != "p":
                    continue
                line = _extract_direct_paragraph_text(p_el)
                if line and (not paragraphs or paragraphs[-1] != line):
                    paragraphs.append(line)

    full_text = clean_extracted_text("\n".join(paragraphs))
    estimated_pages = max(1, len(section_names), len(full_text) // 1800 + 1)
    return ExtractedDocument(
        text=full_text,
        tables=tables,
        page_count=estimated_pages,
        engine="hwpx-xml-linux",
    )


def _decode_hwp_para_text(payload: bytes) -> str:
    chars: List[str] = []
    idx = 0
    length = len(payload)
    while idx + 1 < length:
        code = struct.unpack_from("<H", payload, idx)[0]
        if code in HWP_16BYTE_CONTROL_CHARS:
            if code == 9:
                chars.append(" ")
            idx += 16
            continue
        if code < 32:
            if code in (10, 13):
                chars.append("\n")
            elif code == 24:
                chars.append("-")
            elif code in (30, 31):
                chars.append(" ")
            idx += 2
            continue
        if 0xD800 <= code <= 0xDFFF:
            idx += 2
            continue
        chars.append(chr(code))
        idx += 2
    return "".join(chars).strip()


def extract_hwp_bytes(raw_bytes: bytes) -> ExtractedDocument:
    """Extract paragraph text from legacy binary .hwp (OLE2 + zlib BodyText) on Linux."""
    if not olefile.isOleFile(io.BytesIO(raw_bytes)):
        raise ValueError("유효한 HWP(OLE2) 복합 문서가 아닙니다.")

    paragraphs: List[str] = []
    with olefile.OleFileIO(io.BytesIO(raw_bytes)) as ole:
        is_compressed = False
        if ole.exists("FileHeader"):
            header_bytes = ole.openstream("FileHeader").read()
            if len(header_bytes) >= 40:
                flags = struct.unpack_from("<I", header_bytes, 36)[0]
                is_compressed = bool(flags & 0x01)

        section_streams = sorted(
            "/".join(entry)
            for entry in ole.listdir()
            if len(entry) >= 2 and entry[0] == "BodyText" and entry[1].startswith("Section")
        )

        for stream_name in section_streams:
            stream_data = ole.openstream(stream_name).read()
            if is_compressed:
                try:
                    stream_data = zlib.decompress(stream_data, -15)
                except zlib.error:
                    stream_data = zlib.decompress(stream_data)

            offset = 0
            total = len(stream_data)
            while offset + 4 <= total:
                rec_header = struct.unpack_from("<I", stream_data, offset)[0]
                offset += 4
                tag_id = rec_header & 0x3FF
                rec_size = (rec_header >> 20) & 0xFFF
                if rec_size == 0xFFF:
                    if offset + 4 > total:
                        break
                    rec_size = struct.unpack_from("<I", stream_data, offset)[0]
                    offset += 4
                if offset + rec_size > total:
                    break
                payload = stream_data[offset : offset + rec_size]
                offset += rec_size

                if tag_id == HWPTAG_PARA_TEXT:
                    text_line = _decode_hwp_para_text(payload)
                    if text_line:
                        paragraphs.append(text_line)

    full_text = clean_extracted_text("\n".join(paragraphs))
    estimated_pages = max(1, len(full_text) // 1800 + 1)
    return ExtractedDocument(
        text=full_text,
        tables=[],
        page_count=estimated_pages,
        engine="olefile-hwp-linux",
    )


def extract_pdf_bytes(raw_bytes: bytes) -> ExtractedDocument:
    """Extract text page by page from PDF using pypdf, deduplicating overprint layers and CMap noise."""
    reader = PdfReader(io.BytesIO(raw_bytes))
    pages_text: List[str] = []
    total_raw_lines = 0
    garbled_lines = 0

    for page in reader.pages:
        seen_spans: set[tuple[int, int, str]] = set()
        parts: List[str] = []

        def _visitor(text: str, _cm: object, tm: object, _font_dict: object, _font_size: object) -> None:
            if not text:
                return
            stripped = text.strip()
            if not stripped:
                parts.append(text)
                return
            try:
                tx = round(float(tm[4]) / 3.0) if tm and len(tm) >= 6 else 0  # type: ignore[index]
                ty = round(float(tm[5]) / 3.0) if tm and len(tm) >= 6 else 0  # type: ignore[index]
            except (TypeError, ValueError):
                tx, ty = 0, 0
            span_key = (tx, ty, stripped)
            if span_key in seen_spans:
                return
            seen_spans.add(span_key)
            parts.append(text)

        try:
            page.extract_text(visitor_text=_visitor)
            raw_page_text = "".join(parts)
        except Exception:
            raw_page_text = page.extract_text() or ""

        for raw_line in raw_page_text.splitlines():
            if not raw_line.strip():
                continue
            total_raw_lines += 1
            if is_garbled_cmap_line(raw_line):
                garbled_lines += 1

        extracted = clean_extracted_text(raw_page_text)
        if extracted:
            pages_text.append(extracted)

    full_text = clean_extracted_text("\n\n".join(pages_text))
    clean_hangul_chars = _HANGUL_RE.findall(full_text)
    clean_hangul = len(clean_hangul_chars)
    clean_eng_words = re.findall(r"[A-Za-z]{2,}", full_text)
    non_ks_ratio = (
        sum(1 for ch in clean_hangul_chars if ch not in _KS1001_HANGUL) / clean_hangul
        if clean_hangul >= 30
        else 0.0
    )

    garbled_line_ratio = garbled_lines / max(1, total_raw_lines)
    if (
        non_ks_ratio >= 0.35
        or (
            garbled_lines >= 5
            and (
                len(full_text) < 40
                or (
                    garbled_line_ratio >= 0.45
                    and clean_hangul < 40
                    and (garbled_line_ratio >= 0.70 or len(clean_eng_words) < 6)
                )
            )
        )
    ):
        return ExtractedDocument(
            text="",
            tables=[],
            page_count=max(1, len(reader.pages)),
            engine="pypdf-font-encoded-pdf",
        )

    return ExtractedDocument(
        text=full_text,
        tables=[],
        page_count=max(1, len(reader.pages)),
        engine="pypdf",
    )


def extract_document_bytes(raw_bytes: bytes, file_format: str) -> ExtractedDocument:
    fmt = file_format.lower().lstrip(".")
    if fmt == "hwpx":
        return extract_hwpx_bytes(raw_bytes)
    if fmt == "hwp":
        return extract_hwp_bytes(raw_bytes)
    if fmt == "pdf":
        return extract_pdf_bytes(raw_bytes)
    raise ValueError(f"지원하지 않는 문서 포맷입니다: {file_format}")


def convert_to_pdf(input_path: Path, output_dir: Path) -> Optional[Path]:
    """Convert HWP/HWPX to PDF via LibreOffice headless when installed (Cloud Run image)."""
    if input_path.suffix.lower() == ".pdf":
        return input_path

    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        logger.info("LibreOffice(soffice)가 설치되지 않아 PDF 변환을 건너뜁니다: %s", input_path.name)
        return None

    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as profile_dir:
        cmd = [
            soffice,
            "--headless",
            f"-env:UserInstallation=file://{profile_dir}",
            "--convert-to",
            "pdf",
            "--outdir",
            str(output_dir),
            str(input_path),
        ]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if proc.returncode != 0:
            logger.warning("LibreOffice PDF 변환 실패(%s): %s", input_path.name, proc.stderr)
            return None

    pdf_path = output_dir / f"{input_path.stem}.pdf"
    return pdf_path if pdf_path.exists() else None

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
HWP_INLINE_CONTROL_CHARS = {1, 2, 3, 11, 12, 14, 15, 16, 17, 18, 21, 22, 23}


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


def _local_name(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def clean_extracted_text(text: str) -> str:
    """Strip surrogates/NUL/zero-width Unicode chars, normalize NBSP, and collapse extra blank lines."""
    if not text:
        return ""
    cleaned = re.sub(r"[\ud800-\udfff\x00\u200b\u200c\u200d\ufeff]", "", text)
    cleaned = cleaned.replace("\xa0", " ")
    cleaned = "\n".join(line.rstrip() for line in cleaned.splitlines())
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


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
                        cell_texts = [
                            t_el.text.strip()
                            for t_el in tc_el.iter()
                            if _local_name(t_el.tag) == "t" and t_el.text and t_el.text.strip()
                        ]
                        row_cells.append(" ".join(cell_texts))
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

            # Extract paragraphs outside/inside text runs
            for p_el in root.iter():
                if _local_name(p_el.tag) != "p":
                    continue
                parts = [
                    t_el.text
                    for t_el in p_el.iter()
                    if _local_name(t_el.tag) == "t" and t_el.text
                ]
                line = "".join(parts).strip()
                if line:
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
        if code in HWP_INLINE_CONTROL_CHARS:
            idx += 16
            continue
        if code < 32:
            if code in (10, 13):
                chars.append("\n")
            elif code == 9:
                chars.append("\t")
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
    """Extract text page by page from PDF using pypdf."""
    reader = PdfReader(io.BytesIO(raw_bytes))
    pages_text: List[str] = []
    for page in reader.pages:
        extracted = clean_extracted_text(page.extract_text() or "")
        if extracted:
            pages_text.append(extracted)
    return ExtractedDocument(
        text=clean_extracted_text("\n\n".join(pages_text)),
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

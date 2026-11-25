import json
from pathlib import Path

import httpx
import pytest

from app.config import Settings
from app.services.law_api_proxy import LawApiProxyService


@pytest.mark.anyio
async def test_law_proxy_falls_back_to_seed_when_oc_missing(tmp_path: Path) -> None:
    settings = Settings(law_api_oc="", local_storage_dir=tmp_path)
    proxy = LawApiProxyService(settings)

    res = await proxy.search_laws(query="교습시간", target="law")
    assert res.source_mode == "seed"
    assert any(b.id == "law-hagwon" for b in res.bundles)
    assert len(res.items) >= 1


@pytest.mark.anyio
async def test_law_proxy_live_json_parsing_and_ttl_cache(tmp_path: Path) -> None:
    call_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        assert request.url.params.get("OC") == "test_oc_id"
        payload = {
            "LawSearch": {
                "law": [
                    {
                        "법령명한글": "학원의 설립·운영 및 과외교습에 관한 법률",
                        "법령ID": "000914",
                        "법령일련번호": "261190",
                        "공포일자": "20251220",
                        "시행일자": "20260201",
                        "소관부처명": "교육부",
                        "법령상세링크": "/LSW/lsInfoP.do?lsiSeq=261190",
                    }
                ]
            }
        }
        return httpx.Response(200, text=json.dumps(payload, ensure_ascii=False))

    transport = httpx.MockTransport(handler)
    settings = Settings(
        law_api_oc="test_oc_id",
        law_cache_ttl_seconds=3600,
        local_storage_dir=tmp_path,
    )
    proxy = LawApiProxyService(settings)

    first = await proxy.search_laws(query="학원", target="law", transport=transport)
    assert first.source_mode == "live"
    assert first.items[0].law_id == "000914"
    assert first.items[0].matched_bundle_id == "law-hagwon"
    assert call_count == 1

    # Second identical call hits TTL cache
    second = await proxy.search_laws(query="학원", target="law", transport=transport)
    assert second.source_mode == "live"
    assert call_count == 1


def test_law_proxy_xml_parsing_and_legal_basis_lookup(tmp_path: Path) -> None:
    settings = Settings(local_storage_dir=tmp_path)
    proxy = LawApiProxyService(settings)

    xml_text = """<?xml version="1.0" encoding="UTF-8"?>
    <LawSearch>
      <law>
        <법령명한글>초·중등교육법</법령명한글>
        <법령ID>001789</법령ID>
        <법령일련번호>263541</법령일련번호>
        <공포일자>20251230</공포일자>
        <시행일자>20260301</시행일자>
        <소관부처명>교육부</소관부처명>
      </law>
    </LawSearch>
    """
    items = proxy.parse_law_search_payload(xml_text, target="law")
    assert len(items) == 1
    assert items[0].law_name == "초·중등교육법"
    assert items[0].matched_bundle_id == "law-elementary-secondary"

    basis = proxy.find_legal_basis("이월금")
    assert len(basis) >= 1
    assert basis[0].law_name == "초·중등교육법"

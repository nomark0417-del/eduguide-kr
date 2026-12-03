from pathlib import Path
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from tests.test_parsers import _build_minimal_pdf


def _make_client(tmp_path: Path) -> TestClient:
    settings = Settings(
        local_storage_dir=tmp_path,
        crawl_admin_token="crawl-token-ok",
    )
    return TestClient(create_app(settings))


def test_health_and_guideline_lifecycle_filtering(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"

    active_list = client.get("/api/guidelines")
    assert active_list.status_code == 200
    docs_active = active_list.json()
    assert len(docs_active) == 16
    assert all(d["status"] != "deprecated" for d in docs_active)

    all_list = client.get("/api/guidelines", params={"activeOnly": "false"})
    assert all_list.status_code == 200
    assert len(all_list.json()) == 18

    search_resp = client.get("/api/guidelines", params={"q": "이월금"})
    assert search_resp.status_code == 200
    assert len(search_resp.json()) == 3

    spaced_resp = client.get("/api/guidelines", params={"q": "학폭"})
    assert spaced_resp.status_code == 200
    assert any(d["id"] == "daegu-schoolviolence-2026" for d in spaced_resp.json())

    alias_resp = client.get("/api/guidelines", params={"q": "수강료"})
    assert alias_resp.status_code == 200
    assert any(d["id"] == "seoul-hagwon-2026" for d in alias_resp.json())

    committee_resp = client.get("/api/guidelines", params={"q": "학운위"})
    assert committee_resp.status_code == 200
    assert any(d["id"] == "gyeonggi-committee-2026" for d in committee_resp.json())

    spaced_accounting_resp = client.get("/api/guidelines", params={"q": "학교 회계"})
    assert spaced_accounting_resp.status_code == 200
    assert any(d["id"] == "seoul-budget-2026" for d in spaced_accounting_resp.json())

    spaced_violence_resp = client.get("/api/guidelines", params={"q": "학교 폭력"})
    assert spaced_violence_resp.status_code == 200
    assert any(d["id"] == "daegu-schoolviolence-2026" for d in spaced_violence_resp.json())

    particle_resp = client.get("/api/guidelines", params={"q": "대구에서 학폭"})
    assert particle_resp.status_code == 200
    assert any(d["id"] == "daegu-schoolviolence-2026" for d in particle_resp.json())

    region_resp = client.get("/api/guidelines", params={"q": "수도권"})
    assert region_resp.status_code == 200
    assert len(region_resp.json()) >= 1

    latest_resp = client.get(
        "/api/guidelines", params={"q": "이월금", "sortBy": "latest"}
    )
    assert latest_resp.status_code == 200
    assert len(latest_resp.json()) == 3

    partial_resp = client.get(
        "/api/guidelines",
        params={"q": "대구 학폭 없는단어1 없는단어2 없는단어3"},
    )
    assert partial_resp.status_code == 200
    assert any(d["id"] == "daegu-schoolviolence-2026" for d in partial_resp.json())

    for q in (
        "서울 존재하지않는키워드",
        "경기도 존재하지않는키워드",
        "서울 교육청 존재하지않는키워드",
    ):
        agency_only_resp = client.get("/api/guidelines", params={"q": q})
        assert agency_only_resp.status_code == 200
        assert agency_only_resp.json() == []


def test_signed_url_and_download_endpoint(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    signed_resp = client.post("/api/guidelines/seoul-budget-2026/signed-url")
    assert signed_resp.status_code == 200
    payload = signed_resp.json()
    assert payload["docId"] == "seoul-budget-2026"
    assert "/api/guidelines/seoul-budget-2026/download" in payload["signedUrl"]

    dl_resp = client.get("/api/guidelines/seoul-budget-2026/download")
    assert dl_resp.status_code == 200
    assert "서울특별시" in dl_resp.text

    # Valid signed query parameters succeed
    parsed = urlparse(payload["signedUrl"])
    qs = parse_qs(parsed.query)
    signed_dl = client.get(
        "/api/guidelines/seoul-budget-2026/download",
        params={"expires": qs["expires"][0], "sig": qs["sig"][0]},
    )
    assert signed_dl.status_code == 200

    # Tampered signature or expired timestamp returns 403
    bad_sig = client.get(
        "/api/guidelines/seoul-budget-2026/download",
        params={"expires": qs["expires"][0], "sig": "tampered0000"},
    )
    assert bad_sig.status_code == 403

    expired_dl = client.get(
        "/api/guidelines/seoul-budget-2026/download",
        params={"expires": "1000", "sig": qs["sig"][0]},
    )
    assert expired_dl.status_code == 403


def test_pdf_preview_endpoint_404_and_200(tmp_path: Path) -> None:
    app = create_app(Settings(local_storage_dir=tmp_path, crawl_admin_token="crawl-token-ok"))
    client = TestClient(app)

    # Seed document without local PDF binary returns 404
    missing = client.get("/api/guidelines/seoul-budget-2026/pdf")
    assert missing.status_code == 404

    # Store local PDF binary and verify HEAD & GET
    container = app.state.container
    doc = container.repo.get_by_id("seoul-budget-2026")
    assert doc is not None
    pdf_bytes = _build_minimal_pdf("Seoul Budget 2026 PDF")
    pdf_uri, _ = container.storage.upload_bytes(
        "2026/seoul/seoul_budget_2026.pdf",
        pdf_bytes,
        content_type="application/pdf",
    )
    container.repo.upsert(doc.model_copy(update={"pdf_gcs_path": pdf_uri, "pdf_converted": True}))

    head_resp = client.head("/api/guidelines/seoul-budget-2026/pdf")
    assert head_resp.status_code == 200
    assert head_resp.headers["content-type"].startswith("application/pdf")

    get_resp = client.get("/api/guidelines/seoul-budget-2026/pdf")
    assert get_resp.status_code == 200
    assert get_resp.headers["content-type"].startswith("application/pdf")
    assert get_resp.content.startswith(b"%PDF-")


def test_rag_ask_and_law_endpoints(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    rag = client.post("/api/rag/ask", json={"query": "이월금"})
    assert rag.status_code == 200
    rag_json = rag.json()
    assert rag_json["excludedDeprecatedCount"] >= 1
    assert len(rag_json["citations"]) >= 1
    assert len(rag_json["legalBasis"]) >= 1
    assert rag_json["legalBasis"][0]["bundleId"] == "law-elementary-secondary"

    bundles = client.get("/api/laws/bundles")
    assert bundles.status_code == 200
    assert len(bundles.json()) == 6

    law_search = client.get("/api/laws/search", params={"query": "교습시간"})
    assert law_search.status_code == 200
    assert law_search.json()["sourceMode"] == "seed"

    law_detail = client.get("/api/laws/service/thdCmp/000914")
    assert law_detail.status_code == 200
    assert law_detail.json()["data"]["id"] == "law-hagwon"


def test_crawl_dry_run_requires_token_and_verifies_18_public_agencies(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)

    forbidden = client.post("/api/crawl/run", json={"dryRun": True})
    assert forbidden.status_code == 403

    ok = client.post(
        "/api/crawl/run",
        json={"dryRun": True},
        headers={"X-Crawl-Token": "crawl-token-ok"},
    )
    assert ok.status_code == 200
    data = ok.json()
    assert data["dryRun"] is True
    assert data["agenciesProcessed"] == 18
    assert data["blockedUrls"] == []

    batch = client.get("/api/batch/summary")
    assert batch.status_code == 200
    assert batch.json()["publicOnlyVerified"] is True

from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def _make_client(tmp_path: Path, secret: str = "tg-secret-123") -> TestClient:
    settings = Settings(
        local_storage_dir=tmp_path,
        telegram_webhook_secret=secret,
        webapp_public_url="https://eduguide.example.com",
    )
    return TestClient(create_app(settings))


def test_telegram_webhook_rejects_invalid_secret(tmp_path: Path) -> None:
    client = _make_client(tmp_path, secret="my-secret")
    resp = client.post(
        "/webhook/telegram",
        json={"message": {"chat": {"id": 1001}, "text": "/start"}},
        headers={"X-Telegram-Bot-Api-Secret-Token": "wrong"},
    )
    assert resp.status_code == 403


def test_telegram_webhook_handles_start_and_natural_language_query(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path, secret="my-secret")
    headers = {"X-Telegram-Bot-Api-Secret-Token": "my-secret"}

    start_resp = client.post(
        "/webhook/telegram",
        json={"message": {"chat": {"id": 1001}, "text": "/start"}},
        headers=headers,
    )
    assert start_resp.status_code == 200
    assert start_resp.json()["type"] == "command"
    assert "국가법령 봇" in start_resp.json()["text"]
    assert any(
        "웹앱" in btn.get("text", "")
        for row in start_resp.json()["inlineKeyboard"]
        for btn in row
    )

    query_resp = client.post(
        "/webhook/telegram",
        json={
            "message": {
                "chat": {"id": 1001},
                "text": "서울 학원 교습비 미게시 1차 처분은?",
            }
        },
        headers=headers,
    )
    assert query_resp.status_code == 200
    body = query_resp.json()
    assert body["type"] == "message"
    reply = body["reply"]
    assert "서울교육청" in reply["answerText"]
    assert "p.67" in reply["answerText"]
    assert len(reply["legalBasis"]) >= 1

    # Verify deeplink and callback buttons exist in inline keyboard
    flat_buttons = [btn for row in reply["inlineKeyboard"] for btn in row]
    urls = [b.get("url", "") for b in flat_buttons if "url" in b]
    callbacks = [b.get("callback_data", "") for b in flat_buttons if "callback_data" in b]
    assert any("?doc=seoul-hagwon-2026" in u for u in urls)
    assert any("?tab=law&bundle=law-hagwon" in u for u in urls)
    assert "signed:seoul-hagwon-2026" in callbacks


def test_telegram_webhook_handles_bidirectional_callback_queries(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path, secret="")

    signed_cb = client.post(
        "/webhook/telegram",
        json={
            "callback_query": {
                "id": "cb-1",
                "data": "signed:seoul-hagwon-2026",
                "message": {"chat": {"id": 2002}},
            }
        },
    )
    assert signed_cb.status_code == 200
    assert "임시 보안 다운로드 링크" in signed_cb.json()["replyText"]
    assert "/api/guidelines/seoul-hagwon-2026/download" in signed_cb.json()["replyText"]

    ord_cb = client.post(
        "/webhook/telegram",
        json={
            "callback_query": {
                "id": "cb-2",
                "data": "ordinance:hg-row-curfew",
                "message": {"chat": {"id": 2002}},
            }
        },
    )
    assert ord_cb.status_code == 200
    reply_text = ord_cb.json()["replyText"]
    assert "서울교육청" in reply_text
    assert "부산교육청" in reply_text
    assert "인천교육청" in reply_text

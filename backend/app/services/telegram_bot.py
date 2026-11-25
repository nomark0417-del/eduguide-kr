import datetime as dt
import logging
from typing import Any, Dict, List, Optional
from urllib.parse import quote

import httpx

from app.config import Settings
from app.data.seed_catalog import AGENCY_MAP
from app.models import TelegramBotReply, TelegramReference
from app.services.gemini_search import GeminiFileSearchService
from app.services.law_api_proxy import LawApiProxyService
from app.services.repository import GuidelineRepository
from app.services.storage_service import StorageService

logger = logging.getLogger(__name__)


class TelegramBotService:
    """Bidirectional Telegram webhook & field-inspection responder."""

    def __init__(
        self,
        settings: Settings,
        repo: GuidelineRepository,
        storage: StorageService,
        gemini: GeminiFileSearchService,
        law_proxy: LawApiProxyService,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.storage = storage
        self.gemini = gemini
        self.law_proxy = law_proxy

    def _build_reply_data(self, query: str) -> TelegramBotReply:
        kst = dt.timezone(dt.timedelta(hours=9))
        now_str = dt.datetime.now(kst).strftime("%H:%M")

        cleaned = query.strip()
        if cleaned.startswith("/law"):
            cleaned = cleaned[len("/law") :].strip()

        rag = self.gemini.answer_query(cleaned or "학교회계 이월금", include_deprecated=False)
        matches = self.repo.query_guidelines(
            query=cleaned, active_only=True, sort_by="relevance"
        )[:2]

        references: List[TelegramReference] = []
        for doc in matches:
            agency_short = AGENCY_MAP.get(doc.agency_id, {}).get(
                "shortName", doc.agency_id
            )
            sec = doc.sections[0] if doc.sections else None
            references.append(
                TelegramReference(
                    docId=doc.id,
                    docTitle=doc.title,
                    agencyShortName=agency_short,
                    year=doc.year,
                    sectionId=sec.id if sec else f"{doc.id}-s1",
                    clauseNumber=sec.clause_number if sec else "요약",
                    page=sec.page if sec else 1,
                    sourceUrl=doc.source_url,
                    snippet=sec.content if sec else doc.summary,
                )
            )

        inline_keyboard: List[List[Dict[str, Any]]] = []
        base_web = self.settings.webapp_public_url.rstrip("/")

        if not references:
            answer_text = (
                "관련된 현행 공개 지침을 찾지 못했습니다.\n"
                '예시: "서울 학원 교습비 미게시 1차 처분은?", "경기 학교운영위원회 회의록 공개 기한?"'
            )
        else:
            primary = references[0]
            doc_obj = self.repo.get_by_id(primary.doc_id)
            source_note = (
                "\n⚠️ 참고: 일부 부록은 open.go.kr 공동·간편인증 필요(부분공개)"
                if doc_obj and doc_obj.source_channel == "open_go_kr_partial"
                else ""
            )
            deprecated_note = (
                f"\n🛡️ 구버전·폐지 지침 {rag.excluded_deprecated_count}건은 자동 제외됨"
                if rag.excluded_deprecated_count > 0
                else ""
            )
            law_line = ""
            if rag.legal_basis:
                top_law = rag.legal_basis[0]
                law_line = f"\n⚖️ 상위 법령: {top_law.law_name} {top_law.article_number}"

            answer_text = (
                f"📌 [{primary.agency_short_name} · {primary.year}] 근거 확인 완료\n"
                f"• 지침명: {primary.doc_title}\n"
                f"• 해당 조항: {primary.clause_number} (p.{primary.page})\n"
                f"• 핵심 내용: {primary.snippet}"
                f"{law_line}"
                f"{deprecated_note}"
                f"{source_note}"
            )

            doc_url = (
                f"{base_web}/?doc={quote(primary.doc_id)}"
                f"&section={quote(primary.section_id)}"
            )
            row1: List[Dict[str, Any]] = [
                {"text": "📄 웹앱에서 원문 열기", "url": doc_url},
                {
                    "text": "📥 임시 다운로드 링크",
                    "callback_data": f"signed:{primary.doc_id}",
                },
            ]
            inline_keyboard.append(row1)

            if rag.legal_basis:
                basis = rag.legal_basis[0]
                law_url = (
                    f"{base_web}/?tab=law&bundle={quote(basis.bundle_id)}"
                    f"&row={quote(basis.row_id)}"
                )
                row2: List[Dict[str, Any]] = [
                    {"text": "⚖️ 법령 3단 비교 보기", "url": law_url}
                ]
                if self.law_proxy.get_ordinances_for_row(basis.row_id):
                    row2.append(
                        {
                            "text": "🏛️ 시도별 조례 비교",
                            "callback_data": f"ordinance:{basis.row_id}",
                        }
                    )
                inline_keyboard.append(row2)

        return TelegramBotReply(
            id=f"tg-{int(dt.datetime.now().timestamp() * 1000)}",
            query=query,
            answerText=answer_text,
            references=references,
            legalBasis=rag.legal_basis,
            excludedDeprecatedCount=rag.excluded_deprecated_count,
            timestamp=now_str,
            inlineKeyboard=inline_keyboard,
        )

    def simulate_reply(self, query: str) -> TelegramBotReply:
        return self._build_reply_data(query)

    async def _send_telegram_api(
        self, method: str, payload: Dict[str, Any]
    ) -> Dict[str, Any]:
        if not self.settings.use_live_telegram:
            return {"sent": False, "mode": "dry_run", "method": method, "payload": payload}

        url = f"https://api.telegram.org/bot{self.settings.telegram_bot_token}/{method}"
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(url, json=payload)
            resp.raise_for_status()
            return {"sent": True, "mode": "live", "method": method, "response": resp.json()}

    async def handle_webhook_update(self, update: Dict[str, Any]) -> Dict[str, Any]:
        """Process incoming Telegram message or callback_query update."""
        if "callback_query" in update:
            cb = update["callback_query"]
            cb_id = str(cb.get("id", ""))
            cb_data = str(cb.get("data", ""))
            chat_id = cb.get("message", {}).get("chat", {}).get("id")

            reply_text = "요청하신 정보를 처리했습니다."
            if cb_data.startswith("signed:"):
                doc_id = cb_data.split(":", 1)[1]
                doc = self.repo.get_by_id(doc_id)
                if doc:
                    signed = self.storage.generate_signed_url(doc)
                    reply_text = (
                        f"📥 임시 보안 다운로드 링크 (만료 {signed.expires_at})\n"
                        f"• 파일명: {signed.file_name}\n"
                        f"• 링크: {signed.signed_url}"
                    )
                else:
                    reply_text = f"문서를 찾을 수 없습니다: {doc_id}"
            elif cb_data.startswith("ordinance:"):
                row_id = cb_data.split(":", 1)[1]
                ordinances = self.law_proxy.get_ordinances_for_row(row_id)
                if ordinances:
                    lines = ["🏛️ 시도교육청 조례 비교 요약"]
                    for ord_item in ordinances:
                        short = AGENCY_MAP.get(ord_item.agency_id, {}).get(
                            "shortName", ord_item.agency_id
                        )
                        lines.append(
                            f"• [{short}] {ord_item.article_number} {ord_item.article_title}: {ord_item.content}"
                        )
                    reply_text = "\n".join(lines)
                else:
                    reply_text = "해당 조항에 연계된 시도 조례 비교 데이터가 없습니다."

            cb_ack = await self._send_telegram_api(
                "answerCallbackQuery", {"callback_query_id": cb_id}
            )
            msg_res = None
            if chat_id is not None:
                msg_res = await self._send_telegram_api(
                    "sendMessage", {"chat_id": chat_id, "text": reply_text}
                )
            return {
                "ok": True,
                "type": "callback_query",
                "callbackData": cb_data,
                "replyText": reply_text,
                "telegramAck": cb_ack,
                "telegramMessage": msg_res,
            }

        message = update.get("message") or update.get("edited_message")
        if not message:
            return {"ok": True, "ignored": True, "reason": "unsupported_update"}

        chat_id = message.get("chat", {}).get("id")
        text = str(message.get("text") or "").strip()

        if text in ("/start", "/help"):
            base_web = self.settings.webapp_public_url.rstrip("/")
            welcome_text = (
                "📚 전국 시도교육청·교육부 지침·매뉴얼 & 국가법령 봇입니다.\n\n"
                "질문을 자연어로 보내시면 현행 지침명·조항·페이지와 상위 법령을 즉시 회신합니다.\n"
                "• 예시: 서울 학원 교습비 미게시 1차 처분은?\n"
                "• 법령 검색: /law 심야 교습시간"
            )
            keyboard = [
                [{"text": "🔎 통합 검색 웹앱 열기", "url": base_web}],
                [{"text": "⚖️ 법령 3단 비교 열기", "url": f"{base_web}/?tab=law"}],
            ]
            send_res = (
                await self._send_telegram_api(
                    "sendMessage",
                    {
                        "chat_id": chat_id,
                        "text": welcome_text,
                        "reply_markup": {"inline_keyboard": keyboard},
                    },
                )
                if chat_id is not None
                else None
            )
            return {
                "ok": True,
                "type": "command",
                "text": welcome_text,
                "inlineKeyboard": keyboard,
                "telegramSend": send_res,
            }

        reply = self._build_reply_data(text)
        send_res = (
            await self._send_telegram_api(
                "sendMessage",
                {
                    "chat_id": chat_id,
                    "text": reply.answer_text,
                    "reply_markup": {"inline_keyboard": reply.inline_keyboard},
                },
            )
            if chat_id is not None
            else None
        )
        return {
            "ok": True,
            "type": "message",
            "reply": reply.model_dump(by_alias=True),
            "telegramSend": send_res,
        }

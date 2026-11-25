import datetime as dt
import hashlib
import hmac
import logging
import time
from pathlib import Path
from typing import Optional

from app.config import Settings
from app.models import GuidelineDocument, SignedUrlResponse

logger = logging.getLogger(__name__)


class StorageService:
    """Cloud Storage uploader & V4 Signed URL generator with local disk fallback."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.local_files_dir = settings.local_storage_dir / "files"
        self.local_files_dir.mkdir(parents=True, exist_ok=True)
        self._gcs_client = None

    def _get_gcs_client(self):
        if self._gcs_client is None:
            from google.cloud import storage

            self._gcs_client = storage.Client(project=self.settings.gcp_project_id or None)
        return self._gcs_client

    @staticmethod
    def build_content_type(file_format: str) -> str:
        fmt = file_format.lower().lstrip(".")
        if fmt == "pdf":
            return "application/pdf"
        if fmt == "hwpx":
            return "application/vnd.hancom.hwpx"
        return "application/x-hwp"

    def _compute_local_sig(self, doc: GuidelineDocument, expires_ts: int) -> str:
        secret = self.settings.crawl_admin_token or "eduguide-local-signing-key"
        msg = f"{doc.id}:{doc.sha256_short}:{expires_ts}".encode("utf-8")
        return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:16]

    def verify_local_signature(
        self,
        doc: GuidelineDocument,
        expires_ts: Optional[int],
        sig: Optional[str],
    ) -> bool:
        if expires_ts is None or not sig:
            return False
        if expires_ts < int(time.time()):
            return False
        expected = self._compute_local_sig(doc, expires_ts)
        return hmac.compare_digest(sig.encode("utf-8"), expected.encode("utf-8"))

    def upload_bytes(
        self,
        object_path: str,
        raw_bytes: bytes,
        content_type: str = "application/octet-stream",
    ) -> tuple[str, str]:
        sha_short = hashlib.sha256(raw_bytes).hexdigest()[:8]

        if self.settings.use_gcs:
            try:
                client = self._get_gcs_client()
                bucket = client.bucket(self.settings.gcs_bucket_name)
                blob = bucket.blob(object_path)
                blob.upload_from_string(raw_bytes, content_type=content_type)
                return f"gs://{self.settings.gcs_bucket_name}/{object_path}", sha_short
            except Exception as exc:
                logger.warning("GCS 업로드 실패로 로컬 스토리지로 폴백합니다: %s", exc)

        target = self.local_files_dir / object_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw_bytes)
        return f"local://{object_path}", sha_short

    def _sign_gcs_blob_v4(
        self,
        blob,
        file_name: str,
        expires_minutes: int,
    ) -> str:
        kwargs = {
            "version": "v4",
            "expiration": dt.timedelta(minutes=expires_minutes),
            "method": "GET",
            "response_disposition": f'attachment; filename="{file_name}"',
        }
        explicit_sa = self.settings.gcs_signing_service_account.strip()
        if not explicit_sa:
            try:
                return blob.generate_signed_url(**kwargs)
            except Exception:
                # Fall through to IAM SignBlob via ADC token (e.g. Cloud Run default SA without local key)
                pass

        import google.auth
        from google.auth.transport.requests import Request

        credentials, _ = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        if not getattr(credentials, "valid", False) or not getattr(credentials, "token", None):
            credentials.refresh(Request())

        sa_email = explicit_sa or getattr(credentials, "service_account_email", "")
        if not sa_email or sa_email == "default":
            raise ValueError("GCS Signed URL 서명을 위한 서비스 계정 이메일을 확인할 수 없습니다.")

        return blob.generate_signed_url(
            **kwargs,
            service_account_email=sa_email,
            access_token=credentials.token,
        )

    def generate_signed_url(
        self,
        doc: GuidelineDocument,
        base_api_url: str = "http://127.0.0.1:8000",
        expires_minutes: int = 15,
    ) -> SignedUrlResponse:
        expires_dt = dt.datetime.now(dt.timezone(dt.timedelta(hours=9))) + dt.timedelta(
            minutes=expires_minutes
        )
        expires_at_str = expires_dt.strftime("%H:%M:%S")
        expires_ts = int(expires_dt.timestamp())
        content_type = self.build_content_type(doc.file_format)

        if self.settings.use_gcs and doc.gcs_path.startswith("gs://"):
            try:
                path_without_scheme = doc.gcs_path[len("gs://") :]
                bucket_name, blob_name = path_without_scheme.split("/", 1)
                client = self._get_gcs_client()
                blob = client.bucket(bucket_name).blob(blob_name)
                signed_url = self._sign_gcs_blob_v4(blob, doc.file_name, expires_minutes)
                return SignedUrlResponse(
                    docId=doc.id,
                    signedUrl=signed_url,
                    expiresAt=expires_at_str,
                    fileName=doc.file_name,
                    contentType=content_type,
                    downloadMode="gcs_signed",
                )
            except Exception as exc:
                logger.warning("GCS V4 Signed URL 생성 실패로 로컬 서명 링크로 폴백: %s", exc)

        sim_sig = self._compute_local_sig(doc, expires_ts)
        local_url = (
            f"{base_api_url.rstrip('/')}/api/guidelines/{doc.id}/download"
            f"?expires={expires_ts}&sig={sim_sig}"
        )
        return SignedUrlResponse(
            docId=doc.id,
            signedUrl=local_url,
            expiresAt=expires_at_str,
            fileName=doc.file_name,
            contentType=content_type,
            downloadMode="local_api",
        )

    def read_local_file_or_text(self, doc: GuidelineDocument) -> Optional[Path]:
        if doc.gcs_path.startswith("local://"):
            rel = doc.gcs_path[len("local://") :]
            candidate = self.local_files_dir / rel
            if candidate.exists():
                return candidate
        return None

    def _pdf_storage_uri(self, doc: GuidelineDocument) -> Optional[str]:
        if doc.pdf_gcs_path:
            return doc.pdf_gcs_path
        if doc.file_format == "pdf":
            return doc.gcs_path
        return None

    def read_local_pdf_file(self, doc: GuidelineDocument) -> Optional[Path]:
        uri = self._pdf_storage_uri(doc)
        if uri and uri.startswith("local://"):
            rel = uri[len("local://") :]
            candidate = self.local_files_dir / rel
            if candidate.exists():
                return candidate
        return None

    def read_pdf_bytes(self, doc: GuidelineDocument) -> Optional[bytes]:
        local_pdf = self.read_local_pdf_file(doc)
        if local_pdf is not None:
            return local_pdf.read_bytes()

        uri = self._pdf_storage_uri(doc)
        if uri and uri.startswith("gs://") and self.settings.use_gcs:
            try:
                path_without_scheme = uri[len("gs://") :]
                bucket_name, blob_name = path_without_scheme.split("/", 1)
                client = self._get_gcs_client()
                blob = client.bucket(bucket_name).blob(blob_name)
                if blob.exists():
                    return blob.download_as_bytes()
            except Exception as exc:
                logger.warning("GCS PDF 바이너리 조회 실패(%s): %s", doc.id, exc)
        return None

from functools import lru_cache
from pathlib import Path
from typing import List

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: str = "development"
    log_level: str = "INFO"

    webapp_public_url: str = "http://127.0.0.1:4173"
    cors_origins_raw: str = Field(
        default="http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173",
        alias="CORS_ORIGINS",
    )

    gcp_project_id: str = ""
    gcs_bucket_name: str = ""
    gcs_signing_service_account: str = ""
    firestore_collection: str = "guidelines_v1"

    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"
    gemini_file_search_store_name: str = ""

    law_api_oc: str = ""
    law_cache_ttl_seconds: int = 3600

    open_go_kr_api_key: str = ""

    telegram_bot_token: str = ""
    telegram_webhook_secret: str = ""

    crawl_admin_token: str = ""

    local_storage_dir: Path = Path(__file__).resolve().parent.parent / ".local_storage"

    @property
    def cors_origins(self) -> List[str]:
        return [
            origin.strip()
            for origin in self.cors_origins_raw.split(",")
            if origin.strip()
        ]

    @property
    def use_gcs(self) -> bool:
        return bool(self.gcs_bucket_name.strip())

    @property
    def use_firestore(self) -> bool:
        return bool(self.gcp_project_id.strip())

    @property
    def use_gemini_file_search(self) -> bool:
        return bool(self.gemini_api_key.strip() and self.gemini_file_search_store_name.strip())

    @property
    def use_live_law_api(self) -> bool:
        return bool(self.law_api_oc.strip())

    @property
    def use_live_telegram(self) -> bool:
        return bool(self.telegram_bot_token.strip())


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.local_storage_dir.mkdir(parents=True, exist_ok=True)
    return settings

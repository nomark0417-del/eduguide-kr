import hmac
import ipaddress
from urllib.parse import urlparse


class SecurityPolicyError(ValueError):
    """Raised when a URL violates public-only crawling or SSRF policies."""


ALLOWED_PUBLIC_ROOT_DOMAINS = (
    "moe.go.kr",
    "sen.go.kr",
    "pen.go.kr",
    "dge.go.kr",
    "ice.go.kr",
    "gen.go.kr",
    "dje.go.kr",
    "use.go.kr",
    "sje.go.kr",
    "goe.go.kr",
    "gwe.go.kr",
    "cbe.go.kr",
    "cne.go.kr",
    "jbe.go.kr",
    "jne.go.kr",
    "jge.go.kr",
    "gbe.kr",
    "gne.go.kr",
    "jje.go.kr",
    "open.go.kr",
    "apis.data.go.kr",
    "data.go.kr",
    "law.go.kr",
    "open.law.go.kr",
    "elis.go.kr",
)

BLOCKED_INTERNAL_TOKENS = (
    "edufine",
    "klef",
    "neis",
    "intranet",
    "eduportal",
    "workportal",
    "localhost",
    ".local",
    ".internal",
)


def _is_domain_match(hostname: str, root: str) -> bool:
    return hostname == root or hostname.endswith(f".{root}")


def assert_public_url(url: str) -> str:
    """Validate that the URL points strictly to an allowed public education/law host."""
    if not url or not isinstance(url, str):
        raise SecurityPolicyError("빈 URL은 허용되지 않습니다.")

    parsed = urlparse(url.strip())
    if parsed.scheme.lower() not in {"http", "https"}:
        raise SecurityPolicyError(f"허용되지 않는 URL 스킴입니다: {parsed.scheme}")

    hostname = (parsed.hostname or "").lower().rstrip(".")
    if not hostname:
        raise SecurityPolicyError("호스트명이 없는 URL입니다.")

    for token in BLOCKED_INTERNAL_TOKENS:
        if token in hostname:
            raise SecurityPolicyError(
                f"비공개 내부망(K-에듀파인·업무포털·로컬) 주소는 수집할 수 없습니다: {hostname}"
            )

    try:
        ip = ipaddress.ip_address(hostname)
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            raise SecurityPolicyError(
                f"사설·루프백 IP 주소로의 접근은 차단됩니다: {hostname}"
            )
    except ValueError:
        pass

    if not any(_is_domain_match(hostname, root) for root in ALLOWED_PUBLIC_ROOT_DOMAINS):
        raise SecurityPolicyError(
            f"공개 자료실 허용 목록에 없는 도메인입니다: {hostname}"
        )

    return url.strip()


def verify_telegram_secret(header_secret: str | None, expected_secret: str) -> bool:
    if not expected_secret:
        return True
    if not header_secret:
        return False
    return hmac.compare_digest(header_secret.encode("utf-8"), expected_secret.encode("utf-8"))


def verify_scheduler_token(header_token: str | None, expected_token: str) -> bool:
    if not expected_token:
        return True
    if not header_token:
        return False
    return hmac.compare_digest(header_token.encode("utf-8"), expected_token.encode("utf-8"))

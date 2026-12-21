"""Logging setup with a secret-redaction backstop.

Code should never log secrets in the first place; the filter below is a
last line of defence that scrubs the *values* of known secret environment
variables (and the password part of DATABASE_URL) from every log record.
"""

from __future__ import annotations

import logging
import os
import re
from urllib.parse import urlsplit

from core.config import env_str

_SECRET_ENV_NAMES = (
    "AGENTSPHERE_API_KEY",
    "GROQ_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "LANGSMITH_API_KEY",
    "LANGCHAIN_API_KEY",
)
_REDACTED = "[REDACTED]"
_DSN_PASSWORD = re.compile(r"(postgres(?:ql)?://[^:/@\s]+:)([^@\s]+)(@)")


def _secret_values() -> list[str]:
    values = [os.getenv(name, "") for name in _SECRET_ENV_NAMES]
    dsn = os.getenv("DATABASE_URL", "")
    if dsn:
        try:
            password = urlsplit(dsn).password
        except ValueError:
            password = None
        if password:
            values.append(password)
    # Very short values would redact random substrings; real secrets are long.
    return sorted({v for v in values if len(v) >= 8}, key=len, reverse=True)


def redact(text: str) -> str:
    for value in _secret_values():
        text = text.replace(value, _REDACTED)
    return _DSN_PASSWORD.sub(rf"\1{_REDACTED}\3", text)


class RedactSecretsFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # malformed %-args: leave the record alone
            return True
        cleaned = redact(message)
        if record.exc_info and not record.exc_text:
            record.exc_text = logging.Formatter().formatException(record.exc_info)
        if record.exc_text:
            record.exc_text = redact(record.exc_text)
        if cleaned != message or record.args:
            record.msg, record.args = cleaned, None
        return True


_configured = False


def configure_logging() -> None:
    global _configured
    if _configured:
        return
    _configured = True
    level = env_str("LOG_LEVEL", "INFO").upper()
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    handler.addFilter(RedactSecretsFilter())
    root = logging.getLogger("agentsphere")
    root.setLevel(level if level in logging._nameToLevel else "INFO")
    root.addHandler(handler)
    root.propagate = False


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(f"agentsphere.{name}")

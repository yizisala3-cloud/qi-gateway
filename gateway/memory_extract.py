"""Shared identity, content cleaning, locking and embedding helpers.

The legacy digest executor is retired. Keep this module's import paths stable
for continuity, rumination, memory review and channel delivery.
"""
from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from .config import cfg
from .embedding_config import EMBEDDING_MODEL, EMBEDDING_DIM
from .db import get_client
from .logging_events import credential_scope, provider_label

log = logging.getLogger("gateway.memory_extract")


EMBEDDED_TIMESTAMP_PATTERN = re.compile(
    r"(?m)^\s*(?P<year>\d{2}|\d{4})[.\-/](?P<month>\d{1,2})[.\-/](?P<day>\d{1,2})"
    r"\s+(?P<hour>\d{1,2}):(?P<minute>\d{2})(?::(?P<second>\d{2}))?\s*$"
)


_REFUSAL_MARKERS = (
    "i cannot fulfill this request",
    "i can't fulfill this request",
    "i cannot engage in",
    "我无法满足这个请求",
    "我不能满足这个请求",
)


class DigestPipelineError(RuntimeError):
    def __init__(self, code: str, message: str, model_output: str = ""):
        super().__init__(message)
        self.code = code
        self.model_output = model_output


def _client():
    client = get_client()
    if not client:
        raise DigestPipelineError("database_unavailable", "Supabase server client is unavailable")
    return client


def _claim_slot(assistant_id: str, trigger: str, mode: str) -> dict[str, Any]:
    """Atomically claim a cross-instance processing slot for this assistant.

    Uses the database advisory lock + heartbeat lease so only one gateway
    instance processes a given assistant at a time.
    """
    try:
        resp = _client().rpc(
            "claim_digest_slot",
            {
                "p_assistant_id": assistant_id,
                "p_trigger": trigger,
                "p_mode": mode,
            },
        ).execute()
        return resp.data or {}
    except Exception as exc:
        log.warning("Failed to claim digest slot: %s", exc)
        return {"status": "error"}


def _update_heartbeat(run_id: int) -> None:
    """Best-effort heartbeat while doing long model calls."""
    try:
        _client().rpc(
            "update_digest_heartbeat",
            {"p_run_id": run_id},
        ).execute()
    except Exception:
        log.warning("memory.heartbeat_failed location=_update_heartbeat run_id=%s", run_id, exc_info=True)


def resolve_assistant_id() -> str:
    configured = cfg.MEMORY_ASSISTANT_ID.strip()
    if configured:
        return configured

    response = (
        _client().table("chat_messages")
        .select("assistant_id")
        .order("id", desc=True)
        .limit(50)
        .execute()
    )
    for row in response.data or []:
        assistant_id = str(row.get("assistant_id") or "").strip()
        if assistant_id and assistant_id.lower() != "test":
            return assistant_id
    raise DigestPipelineError("assistant_not_found", "No usable assistant_id exists in chat_messages")


def _clean_message_content(role: str, content: Any) -> str:
    text = str(content or "")
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r"<<(?:delay|schedule|busy):.*?>>", "", text, flags=re.IGNORECASE)
    text = EMBEDDED_TIMESTAMP_PATTERN.sub("", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    lowered = text.lower()
    if role == "assistant" and any(marker in lowered for marker in _REFUSAL_MARKERS):
        return ""

    per_message_limit = 800 if role == "user" else 400
    return text[:per_message_limit].strip()


def _get_embedding_sync(text: str) -> list[float]:
    if not (cfg.ANALYSIS_BASE_URL.strip() and cfg.ANALYSIS_API_KEY.strip() and cfg.ANALYSIS_MODEL.strip()):
        raise DigestPipelineError(
            "analysis_not_configured",
            "The analysis model provider is not fully configured",
        )
    # TASK-02：embedding 调用同样使用 ANALYSIS 凭证（连续感 / 反刍管线
    # 复用本函数时，失败事件归属实际调用的 ANALYSIS 密钥）。
    with credential_scope(
        "analysis", provider_label(cfg.ANALYSIS_BASE_URL), cfg.ANALYSIS_API_KEY
    ):
        url = f"{cfg.ANALYSIS_BASE_URL.rstrip('/')}/embeddings"
        try:
            with httpx.Client(timeout=20.0) as client:
                response = client.post(
                    url,
                    headers={"Authorization": f"Bearer {cfg.ANALYSIS_API_KEY}"},
                    json={
                        "model": EMBEDDING_MODEL,
                        "input": text[:2000],
                        "dimensions": EMBEDDING_DIM,
                    },
                )
        except Exception as exc:
            raise DigestPipelineError(
                "embedding_request_failed",
                f"Embedding request failed: {type(exc).__name__}",
            ) from exc

        if response.status_code != 200:
            raise DigestPipelineError(
                "embedding_http_error",
                f"Embedding model returned HTTP {response.status_code}",
                response.text[:1500],
            )

        try:
            embedding = response.json()["data"][0]["embedding"]
            if not isinstance(embedding, list) or not embedding:
                raise ValueError("embedding is empty")
            return [float(value) for value in embedding]
        except Exception as exc:
            raise DigestPipelineError(
                "embedding_response_error",
                "Embedding response shape is invalid",
                response.text[:1500],
            ) from exc

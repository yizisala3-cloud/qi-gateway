"""Token-protected control plane for continuity and rumination preview and execution."""
from __future__ import annotations

import asyncio
import hmac
import logging

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .config import cfg
from .logging_events import scrub_error_text
from .memory_continuity import (
    ContinuityPipelineError,
    get_continuity_status,
    run_continuity_digest,
    skip_blocked_continuity_batch,
)
from .memory_continuity_shadow import ShadowPreviewError, run_shadow_preview
from .memory_rumination import (
    RuminationPipelineError,
    get_rumination_status,
    run_rumination_digest,
)

log = logging.getLogger("gateway.memory_digest_api")


def _authorized(request: Request) -> bool:
    if not cfg.GATEWAY_TOKEN:
        return False
    auth = request.headers.get("authorization", "")
    token = auth.removeprefix("Bearer ").strip()
    return bool(token) and hmac.compare_digest(token, cfg.GATEWAY_TOKEN)


def _error(message: str, status: int) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


async def continuity_shadow_preview(request: Request):
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            return _error("request body must be a JSON object", 400)

        max_messages = body.get("max_messages", 80)
        max_chars = body.get("max_chars", 16000)
        if isinstance(max_messages, bool) or not isinstance(max_messages, int):
            return _error("max_messages must be an integer between 1 and 100", 400)
        if isinstance(max_chars, bool) or not isinstance(max_chars, int):
            return _error("max_chars must be an integer between 2000 and 24000", 400)
        if not 1 <= max_messages <= 100:
            return _error("max_messages must be between 1 and 100", 400)
        if not 2000 <= max_chars <= 24000:
            return _error("max_chars must be between 2000 and 24000", 400)

        result = await asyncio.to_thread(run_shadow_preview, max_messages, max_chars)
        return JSONResponse(result)
    except ShadowPreviewError as exc:
        status = 503 if exc.code in {
            "analysis_not_configured", "database_unavailable", "source_read_failed",
        } else 422
        return JSONResponse(
            # BUG-26：管线错误文本出口清洗（保留错误码与状态）。
            {"error": scrub_error_text(str(exc), 500), "error_code": exc.code},
            status_code=status,
        )
    except Exception:
        log.exception("Continuity shadow preview failed")
        return JSONResponse(
            {"error": "Continuity shadow preview failed", "error_code": "shadow_preview_error"},
            status_code=500,
        )


def _continuity_error(exc: ContinuityPipelineError) -> JSONResponse:
    return JSONResponse(
        # BUG-26：管线错误文本出口清洗（保留错误码与状态）。
        {"error": scrub_error_text(str(exc), 500), "error_code": exc.code},
        status_code=exc.status_code,
    )


async def continuity_status(request: Request):
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        return JSONResponse(await asyncio.to_thread(get_continuity_status))
    except ContinuityPipelineError as exc:
        return _continuity_error(exc)
    except Exception:
        log.exception("Failed to read continuity status")
        return JSONResponse(
            {"error": "Failed to read continuity status", "error_code": "status_failed"},
            status_code=500,
        )


async def continuity_execute(request: Request):
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        return JSONResponse(await asyncio.to_thread(run_continuity_digest))
    except ContinuityPipelineError as exc:
        return _continuity_error(exc)
    except Exception:
        log.exception("Continuity execute failed")
        return JSONResponse(
            {"error": "Continuity execute failed", "error_code": "execute_failed"},
            status_code=500,
        )


async def continuity_skip_blocked(request: Request):
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        return JSONResponse(await asyncio.to_thread(skip_blocked_continuity_batch))
    except ContinuityPipelineError as exc:
        return _continuity_error(exc)
    except Exception:
        log.exception("Continuity skip failed")
        return JSONResponse(
            {"error": "Continuity skip failed", "error_code": "skip_failed"},
            status_code=500,
        )


def _rumination_error(exc: RuminationPipelineError) -> JSONResponse:
    return JSONResponse(
        # BUG-26：管线错误文本出口清洗（保留错误码与状态）。
        {"error": scrub_error_text(str(exc), 500), "error_code": exc.code},
        status_code=exc.status_code,
    )


async def rumination_status(request: Request):
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        return JSONResponse(await asyncio.to_thread(get_rumination_status))
    except RuminationPipelineError as exc:
        return _rumination_error(exc)
    except Exception:
        log.exception("Failed to read rumination status")
        return JSONResponse(
            {"error": "Failed to read rumination status", "error_code": "status_failed"},
            status_code=500,
        )


async def rumination_execute(request: Request):
    """手动执行/失败重试：同样遵守首次 120 条、60~120 条批次、游标与幂等规则。"""
    if not _authorized(request):
        return _error("unauthorized", 401)
    try:
        return JSONResponse(
            await asyncio.to_thread(run_rumination_digest, "rumination_manual"),
        )
    except RuminationPipelineError as exc:
        return _rumination_error(exc)
    except Exception:
        log.exception("Rumination execute failed")
        return JSONResponse(
            {"error": "Rumination execute failed", "error_code": "execute_failed"},
            status_code=500,
        )


memory_digest_routes = [
    Route(
        "/admin/api/memory-continuity/shadow-preview",
        continuity_shadow_preview,
        methods=["POST"],
    ),
    Route("/admin/api/memory-continuity/status", continuity_status, methods=["GET"]),
    Route("/admin/api/memory-continuity/execute", continuity_execute, methods=["POST"]),
    Route(
        "/admin/api/memory-continuity/skip-blocked",
        continuity_skip_blocked,
        methods=["POST"],
    ),
    Route("/admin/api/memory-rumination/status", rumination_status, methods=["GET"]),
    Route("/admin/api/memory-rumination/execute", rumination_execute, methods=["POST"]),
]

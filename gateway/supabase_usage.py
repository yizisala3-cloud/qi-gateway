"""Bounded, content-free PostgREST transfer counters and read failure cooldown."""
import logging
import re
import threading
import time

import httpx
from postgrest.utils import SyncClient

log = logging.getLogger("gateway.db.usage")
_lock = threading.Lock()
_totals = {}
_last_report = time.monotonic()


def usage_snapshot():
    with _lock:
        return {key: dict(value) for key, value in _totals.items()}


def _record(request, response=None, *, suppressed=False):
    global _last_report
    # Never retain URLs, query strings, bodies, keys or user-controlled IDs.
    path = request.url.path.split("/rest/v1/", 1)[-1]
    name = path if re.fullmatch(r"(?:rpc/)?[a-z_][a-z_0-9]{0,80}", path) else "other"
    key = request.method + " " + name
    with _lock:
        if key not in _totals and len(_totals) >= 128:
            key = "other"
        item = _totals.setdefault(key, dict(requests=0, suppressed=0, errors=0,
                                           wire_body_bytes=0, decoded_body_bytes=0))
        item["suppressed"] += int(suppressed)
        if not suppressed:
            item["requests"] += 1
            item["errors"] += int(response is None or response.status_code >= 400)
            if response is not None:
                item["wire_body_bytes"] += response.num_bytes_downloaded
                if response.is_stream_consumed:
                    item["decoded_body_bytes"] += len(response.content)
        report = None
        now = time.monotonic()
        if now - _last_report >= 300:
            report = {key: dict(value) for key, value in _totals.items()}
            _last_report = now
    if report is not None:
        log.info("PostgREST cumulative usage (body bytes, not billing): %s", report)


class ObservedSyncClient(SyncClient):
    """Only GET/HEAD failures cool down; every write remains a single attempt."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._read_lock = threading.Lock()
        self._read_failures = 0
        self._read_retry_at = 0.0
        self._read_probe = False

    def send(self, request, **kwargs):
        read = request.method in ("GET", "HEAD")
        if read:
            with self._read_lock:
                blocked = time.monotonic() < self._read_retry_at or self._read_probe
                if not blocked and self._read_failures:
                    self._read_probe = True
            if blocked:
                _record(request, suppressed=True)
                raise httpx.ConnectError("Supabase reads temporarily cooling down", request=request)
        response = None
        failed = False
        try:
            response = super().send(request, **kwargs)
            failed = response.status_code == 429 or response.status_code >= 500
            return response
        except httpx.TransportError:
            failed = True
            raise
        finally:
            if read:
                with self._read_lock:
                    self._read_probe = False
                    if failed:
                        self._read_failures = min(self._read_failures + 1, 5)
                        self._read_retry_at = time.monotonic() + min(30, 2 ** self._read_failures)
                    elif response is not None:
                        self._read_failures = 0
                        self._read_retry_at = 0.0
            _record(request, response)

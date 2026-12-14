from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from gateway import db, supabase_usage
from gateway.supabase_usage import ObservedSyncClient
from gateway.supabase_transport import SupabaseHTTP11Client


def test_read_cooldown_recovers_and_writes_are_never_replayed(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(supabase_usage.time, "monotonic", lambda: clock[0])
    seen, failing = [], [True]
    def handle(request):
        seen.append(request.method)
        if request.method == "POST":
            raise httpx.RemoteProtocolError("ambiguous result")
        return httpx.Response(503 if failing[0] else 200, json=[])
    with ObservedSyncClient(transport=httpx.MockTransport(handle)) as client:
        assert client.get("https://fixture/rest/v1/app_settings").status_code == 503
        with pytest.raises(httpx.ConnectError):
            client.get("https://fixture/rest/v1/app_settings")
        with pytest.raises(httpx.RemoteProtocolError):
            client.post("https://fixture/rest/v1/rpc/write", json={})
        assert seen == ["GET", "POST"]
        clock[0] += 2.1
        failing[0] = False
        assert client.get("https://fixture/rest/v1/app_settings").status_code == 200
        assert client.get("https://fixture/rest/v1/app_settings").status_code == 200


def test_metrics_do_not_store_query_or_content(monkeypatch):
    monkeypatch.setattr(supabase_usage, "_totals", {})
    with ObservedSyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json={"content": "private-content"})
    )) as client:
        client.get("https://fixture/rest/v1/planning_task?note=private-query",
                   headers={"apikey": "private-key"})
    snapshot = supabase_usage.usage_snapshot()
    assert snapshot["GET planning_task"]["requests"] == 1
    assert snapshot["GET planning_task"]["decoded_body_bytes"] > 0
    assert "private" not in str(snapshot)


def test_initialization_single_probe_and_failure_cooldown(monkeypatch):
    for name, value in (("_client", None), ("_client_retry_at", 0.0),
                        ("_client_mode", "uninitialized"), ("_client_error", "")):
        monkeypatch.setattr(db, name, value)
    monkeypatch.setattr(db.cfg, "SUPABASE_URL", "https://fixture")
    monkeypatch.setattr(db, "_key_candidates", lambda: [("secret", "fixture")])
    clock = [100.0]
    monkeypatch.setattr(db.time, "monotonic", lambda: clock[0])
    candidate = object()
    factory = Mock(return_value=candidate)
    monkeypatch.setattr(SupabaseHTTP11Client, "create", factory)
    probe = Mock(side_effect=RuntimeError("offline"))
    monkeypatch.setattr(db, "_probe_client", probe)
    with ThreadPoolExecutor(max_workers=8) as pool:
        assert list(pool.map(lambda _: db.get_client(), range(16))) == [None] * 16
    assert factory.call_count == probe.call_count == 1
    clock[0] += 30.1
    probe.side_effect = None
    with ThreadPoolExecutor(max_workers=8) as pool:
        assert all(value is candidate for value in pool.map(lambda _: db.get_client(), range(16)))
    assert factory.call_count == probe.call_count == 2

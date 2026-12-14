"""Retirement boundaries: existing stores, active routes and shared services."""
import json
import sqlite3
from pathlib import Path

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import credential_api, memory_digest_api, memory_extract
from gateway import model_config as registry

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("MODEL_CONFIG_PATH", str(tmp_path / "models.sqlite3"))
    for prefix in ("UPSTREAM", "ANALYSIS", "CONTINUITY", "RUMINATION"):
        for key, value in (("BASE_URL", f"https://{prefix.lower()}.invalid/v1"),
                           ("API_KEY", f"synthetic-{prefix.lower()}-key"), ("MODEL", prefix.lower())):
            monkeypatch.setattr(registry.cfg, prefix + "_" + key, value)
    monkeypatch.setattr(registry.cfg, "GATEWAY_TOKEN", "retirement-test")


def seed(routes):
    provider = registry.clean_provider({
        "name": "Retained provider", "base_url": "https://retained.invalid/v1",
        "models": ["old-text-model", "active-model"],
        "keys": [{"name": "Retained key", "value": "synthetic-saved-secret"}],
    })
    binding = {"provider_id": provider["id"], "key_id": provider["keys"][0]["id"], "model": "old-text-model"}
    state = {"providers": [provider], "routes": {k: binding if v == "saved" else v for k, v in routes.items()}}
    with sqlite3.connect(registry._path()) as conn:
        conn.execute("CREATE TABLE model_config (id INTEGER PRIMARY KEY, revision INTEGER, value TEXT)")
        conn.execute("INSERT INTO model_config VALUES (1, 17, ?)", (json.dumps(state),))
    return provider, state


def test_old_analysis_binding_is_ignored_without_mutating_store():
    provider, original = seed({"analysis": "saved", "chat": "saved"})
    before = registry._path().read_bytes()
    state = registry.load()
    assert state["revision"] == 17
    assert state["providers"] == original["providers"]
    assert state["routes"] == {"chat": original["routes"]["chat"]}
    assert registry.resolve("chat").api_key == provider["keys"][0]["value"]
    public = registry.public()
    assert {p["id"] for p in public["purposes"]} == {"chat", "qq", "sky", "continuity", "rumination"}
    assert "synthetic-saved-secret" not in json.dumps(public)
    assert registry._path().read_bytes() == before


def test_successful_edit_drops_only_retired_binding_and_keeps_revision_and_keys():
    _, original = seed({"analysis": "saved", "chat": "saved"})
    result = registry.mutate(17, "qq", None)
    assert result["revision"] == 18
    state = registry.load()
    assert state["providers"] == original["providers"]
    assert state["routes"] == {"chat": original["routes"]["chat"]}
    with sqlite3.connect(registry._path()) as conn:
        stored = json.loads(conn.execute("SELECT value FROM model_config").fetchone()[0])
    assert "analysis" not in stored["routes"]


@pytest.mark.parametrize("purpose", ["chat", "qq", "sky", "continuity", "rumination"])
def test_active_binding_to_existing_env_analysis_remains_usable(purpose):
    binding = {"provider_id": "env-analysis", "key_id": "environment", "model": "analysis"}
    seed({"analysis": "saved", purpose: binding})
    route = registry.resolve(purpose)
    assert route.api_key == "synthetic-analysis-key"
    assert route.base_url == "https://analysis.invalid/v1"
    registry.mutate(17, purpose, binding)
    assert registry.resolve(purpose) == route


@pytest.mark.parametrize("payload", [None, {"provider_id": "env-analysis", "key_id": "environment", "model": "analysis"}])
def test_retired_route_cannot_be_written_or_resolved(payload):
    seed({"analysis": "saved"})
    before = registry._path().read_bytes()
    with pytest.raises(registry.ConfigError) as error:
        registry.mutate(17, "analysis", payload)
    assert error.value.status == 400
    with pytest.raises(registry.ConfigError) as error:
        registry.resolve("analysis")
    assert error.value.status == 400
    assert registry._path().read_bytes() == before


@pytest.mark.parametrize("routes", [{"unrecognized": "saved"}, {"analysis": {"model": "incomplete"}}, {"analysis": []}])
def test_retirement_does_not_mask_corrupt_or_unknown_routes(routes):
    seed(routes)
    with pytest.raises(registry.ConfigError) as error:
        registry.load()
    assert error.value.status == 503


def test_retired_binding_no_longer_protects_unused_provider_model():
    provider, _ = seed({"analysis": "saved"})
    registry.mutate(17, "provider", provider | {"models": ["active-model"]})
    assert registry.load()["providers"][0]["models"] == ["active-model"]


def test_active_binding_still_protects_provider_model():
    provider, _ = seed({"analysis": "saved", "chat": "saved"})
    with pytest.raises(registry.ConfigError) as error:
        registry.mutate(17, "provider", provider | {"models": ["active-model"]})
    assert error.value.status == 409
    assert registry.load()["revision"] == 17


def test_retired_text_choice_does_not_redirect_embedding_credential():
    seed({"analysis": "saved"})
    with TestClient(Starlette(routes=credential_api.credential_api_routes)) as client:
        headers = {"Authorization": "Bearer retirement-test"}
        response = client.get("/admin/api/config/credentials", headers=headers)
        assert response.status_code == 200
        assert "synthetic-analysis-key" not in response.text
        revealed = client.post("/admin/api/config/credentials/analysis/reveal", headers=headers)
        assert revealed.status_code == 200
        assert revealed.json()["source"] == "ANALYSIS_API_KEY"
        assert revealed.json()["value"] == "synthetic-analysis-key"
        assert revealed.json()["role"] == "记忆向量服务"
    assert registry.public()["vector"]["base_url"] == "https://analysis.invalid/v1"


ACTIVE_ROUTES = [
    ("GET", "/memory-continuity/status", "get_continuity_status", ()),
    ("POST", "/memory-continuity/shadow-preview", "run_shadow_preview", (80, 16000)),
    ("POST", "/memory-continuity/execute", "run_continuity_digest", ()),
    ("POST", "/memory-continuity/skip-blocked", "skip_blocked_continuity_batch", ()),
    ("GET", "/memory-rumination/status", "get_rumination_status", ()),
    ("POST", "/memory-rumination/execute", "run_rumination_digest", ("rumination_manual",)),
]


@pytest.mark.parametrize("method,path,target,args", ACTIVE_ROUTES)
def test_active_summary_routes_keep_auth_and_dispatch(monkeypatch, method, path, target, args):
    calls = []

    def pipeline(*received):
        calls.append(received)
        return {"status": "synthetic-success"}

    monkeypatch.setattr(memory_digest_api, target, pipeline)
    with TestClient(Starlette(routes=memory_digest_api.memory_digest_routes)) as client:
        assert client.request(method, "/admin/api" + path, json={}).status_code == 401
        assert not calls
        response = client.request(method, "/admin/api" + path, json={}, headers={"Authorization": "Bearer retirement-test"})
        assert response.status_code == 200
        assert response.json() == {"status": "synthetic-success"}
        assert calls == [args]


@pytest.mark.parametrize("method,path", [("GET", "status"), ("GET", "runs"), ("POST", "preview"), ("POST", "execute")])
def test_legacy_routes_are_absent(method, path):
    with TestClient(Starlette(routes=memory_digest_api.memory_digest_routes)) as client:
        assert client.request(method, "/admin/api/memory-digest/" + path,
                              headers={"Authorization": "Bearer retirement-test"}).status_code == 404


def test_legacy_executor_and_batch_settings_are_absent():
    for name in ("run_memory_digest", "get_digest_status", "list_digest_runs", "_extract_memories", "EXTRACT_SYSTEM_PROMPT"):
        assert not hasattr(memory_extract, name)
    for name in ("MEMORY_DIGEST_MAX_MESSAGES", "MEMORY_DIGEST_MAX_CHARS"):
        assert not hasattr(registry.cfg, name)


def test_retirement_migration_drops_only_old_rpc():
    sql = (ROOT / "supabase/migrations/20261106010000_retire_legacy_memory_digest.sql").read_text(encoding="utf-8")
    statements = [line.strip().lower() for line in sql.splitlines() if line.strip() and not line.startswith("--")]
    assert statements == ["begin;", "drop function if exists public.commit_memory_digest_run(bigint, jsonb);", "commit;"]

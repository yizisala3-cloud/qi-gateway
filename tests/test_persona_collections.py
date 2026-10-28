"""Several profiles per channel, one mandatory active entry, CAS and retries."""
from copy import deepcopy
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient
from gateway import channel_persona as cp, admin_api
from gateway.config import cfg
from support.persona_store import Store


@pytest.fixture
def client(monkeypatch):
    store = Store()
    monkeypatch.setattr(cp.db, "get_client", lambda: store)
    monkeypatch.setattr(cfg, "GATEWAY_TOKEN", "collection-test")
    return TestClient(Starlette(routes=[*cp.channel_persona_routes, *admin_api.admin_api_routes])), store


def url(channel):
    return "/admin/api/persona/channels/" + channel


HEADERS = {"Authorization": "Bearer collection-test"}


@pytest.mark.parametrize("channel", ["default", "qq", "sky"])
def test_create_empty_inactive_edit_activate_and_keep_other_channels(client, channel):
    http, store = client
    original = deepcopy(store.rows)
    before = http.get(url(channel), headers=HEADERS).json()
    identity = str(uuid4())
    body = {"profile_id": identity, "name": "第二份人设", "content": "", "updated_at": before["updated_at"]}
    created = http.post(url(channel), headers=HEADERS, json=body)
    assert created.status_code == 200
    doc = created.json()
    assert doc["content"] == "" and doc["active_id"] == before["active_id"]
    assert len(doc["profiles"]) == 2 and sum(p["is_active"] for p in doc["profiles"]) == 1
    replay = http.post(url(channel), headers=HEADERS, json=body)
    assert replay.status_code == 200 and len(replay.json()["profiles"]) == 2
    assert http.post(url(channel) + "/" + identity + "/activate", headers=HEADERS,
                     json={"updated_at": doc["updated_at"]}).status_code == 400
    edited = http.put(url(channel), headers=HEADERS, json={"profile_id": identity, "name": "独立方案",
                      "content": "\r\n第二份正文\r\n  ", "updated_at": doc["updated_at"]})
    assert edited.status_code == 200
    active = http.post(url(channel) + "/" + identity + "/activate", headers=HEADERS,
                       json={"updated_at": edited.json()["updated_at"]})
    assert active.status_code == 200
    assert active.json()["active_id"] == identity
    assert sum(p["is_active"] for p in active.json()["profiles"]) == 1
    assert cp.load_channel_persona(channel) == "\r\n第二份正文\r\n  "
    assert http.put(url(channel), headers=HEADERS, json={"content": "", "updated_at": active.json()["updated_at"]}).status_code == 400
    for old, new in zip(original["app_settings"], store.rows["app_settings"]):
        if old["key"] != "persona.collection." + channel:
            assert old == new
    assert original["persona"] == store.rows["persona"]


def test_parallel_activation_is_atomic_and_keeps_one_active(client):
    _, store = client
    base = cp.read_persona("qq")
    a, b = str(uuid4()), str(uuid4())
    added = cp.create_persona("qq", a, "A", "profile-a", base["updated_at"])
    added = cp.create_persona("qq", b, "B", "profile-b", added["updated_at"])
    def activate(identity):
        try:
            return cp.activate_persona("qq", identity, added["updated_at"])
        except cp.PersonaConflict:
            return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(activate, (a, b)))
    assert sum(result is not None for result in outcomes) == 1
    current = cp.read_persona("qq")
    assert sum(p["is_active"] for p in current["profiles"]) == 1
    assert current["active_id"] in (a, b)
    assert len(current["profiles"]) == 3


def test_saving_an_inactive_profile_never_switches_the_active_entry(client):
    _, store = client
    doc = cp.read_persona("sky")
    identity = str(uuid4())
    doc = cp.create_persona("sky", identity, "候选", "", doc["updated_at"])
    doc = cp.save_persona("sky", "inactive-content", doc["updated_at"], profile_id=identity)
    assert doc["active_id"] == "initial"
    assert cp.load_channel_persona("sky") != "inactive-content"


def test_invalid_legacy_collection_never_silently_uses_a_different_source(client):
    http, store = client
    store.rows["app_settings"][0]["value"] = {"content": "legacy-content"}
    assert http.get(url("qq"), headers=HEADERS).status_code == 503
    assert store.rows["persona"][0]["content"] not in http.get(url("qq"), headers=HEADERS).text


def test_no_api_can_deactivate_all_profiles_or_mutate_legacy_persona_table(client):
    http, store = client
    doc = cp.read_persona("default")
    assert http.put(url("default"), headers=HEADERS, json={"active_id": None, "updated_at": doc["updated_at"]}).status_code == 400
    assert http.delete(url("default"), headers=HEADERS).status_code == 405
    assert http.patch('/admin/api/data/persona/1', headers=HEADERS, json={"is_active": False}).status_code == 405
    assert http.post('/admin/api/data/persona', headers=HEADERS, json={"name": "legacy", "content": "x"}).status_code == 405
    assert cp.read_persona("default")["active_id"] == doc["active_id"]

"""Channel isolation, editing receipts, request routing and fresh generation."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import channel_persona as cp, context, persona, main
from gateway.config import cfg
from gateway.qqbot_config import QQConfig
from gateway.qqbot_model import QQModel
from gateway.qqbot_stickers import StickerCatalog
from support.persona_store import Store, STAMP


@pytest.fixture
def store(monkeypatch):
    value = Store()
    monkeypatch.setattr(cp.db, "get_client", lambda: value)
    monkeypatch.setattr(persona, "_cache", None)
    monkeypatch.setattr(cfg, "GATEWAY_TOKEN", "local-persona-test")
    return value


@pytest.fixture
def client(store):
    return TestClient(Starlette(routes=cp.channel_persona_routes))


HEADERS = {"Authorization": "Bearer local-persona-test"}
PATH = "/admin/api/persona/channels/"


def test_save_preserves_full_text_and_other_channels(client, store):
    before = {channel: client.get(PATH + channel, headers=HEADERS).json() for channel in ("qq", "sky")}
    text = '  独立QQ人设\n</textarea><script>window.bad=true</script>\n末尾空格  '
    response = client.put(PATH + "qq", headers=HEADERS, json={"content": text, "updated_at": before["qq"]["updated_at"]})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["content"] == text
    assert cp.load_channel_persona("qq") == text
    assert cp.read_persona("sky") == before["sky"]
    assert persona.load_persona() == store.rows["persona"][0]["content"]
    assert client.get(PATH + "qq", headers=HEADERS).json() == response.json()


@pytest.mark.parametrize("channel", ["qq", "sky"])
def test_missing_and_failed_channels_never_use_default(store, monkeypatch, channel):
    monkeypatch.setattr(context, "build_timestamp_context", lambda: "")
    monkeypatch.setattr(context.app_settings, "is_eventide_injection_enabled", lambda: False)
    monkeypatch.setattr(context.app_settings, "is_recent_chat_injection_enabled", lambda: False)
    default = Mock(side_effect=AssertionError("must not fetch the default"))
    monkeypatch.setattr(context, "load_persona", default)
    store.rows["app_settings"] = [row for row in store.rows["app_settings"] if row["key"] != "persona.collection." + channel]
    assert context.build_context("", None, channel) == ""
    store.fail = True
    assert context.build_context("", None, channel) == ""
    default.assert_not_called()


@pytest.mark.parametrize("channel", ["qq", "sky"])
def test_stale_editor_does_not_overwrite_a_newer_save(client, channel):
    first = client.put(PATH + channel, headers=HEADERS, json={"content": "newer", "updated_at": STAMP})
    assert first.status_code == 200
    stale = client.put(PATH + channel, headers=HEADERS, json={"content": "stale", "updated_at": STAMP})
    assert stale.status_code == 409
    assert cp.read_persona(channel)["content"] == "newer"


@pytest.mark.parametrize("payload", [None, [], {}, {"content": "x"},
    {"content": "", "updated_at": STAMP}, {"content": "  ", "updated_at": STAMP},
    {"content": 42, "updated_at": STAMP}, {"content": "x", "updated_at": "invalid"},
    {"content": "x" * 100001, "updated_at": STAMP},
    {"content": "x", "updated_at": STAMP, "channel": "sky"}])
def test_invalid_writes_do_not_change_any_persona(client, store, payload):
    assert client.put(PATH + "qq", headers=HEADERS, json=payload).status_code == 400
    assert cp.read_persona("qq")["updated_at"] == STAMP
    assert cp.read_persona("sky")["updated_at"] == STAMP


def test_auth_unknown_channel_and_safe_errors(client, store, monkeypatch):
    assert client.get(PATH + "qq").status_code == 401
    assert client.put(PATH + "sky", json={}).status_code == 401
    assert client.get(PATH + "unknown", headers=HEADERS).status_code == 404
    assert client.put(PATH + "qq", headers=HEADERS, content="{").status_code == 400
    store.fail = True
    response = client.get(PATH + "qq", headers=HEADERS)
    assert response.status_code == 503
    assert "private database" not in response.text
    monkeypatch.setattr(cfg, "GATEWAY_TOKEN", "")
    assert client.get(PATH + "qq", headers=HEADERS).status_code == 401


def test_default_revalidates_after_save_and_requires_one_active(store):
    assert persona.load_persona().startswith("初始化原文")
    cp.save_persona("default", "修改后的默认人设", STAMP)
    assert persona.load_persona() == "修改后的默认人设"
    doc = cp.read_persona("default")
    with pytest.raises(cp.PersonaInputError):
        cp.save_persona("default", "", doc["updated_at"])
    assert persona.load_persona() == "修改后的默认人设"


def test_context_selects_one_persona_and_keeps_shared_memory(store, monkeypatch):
    monkeypatch.setattr(context, "build_timestamp_context", lambda: "时间")
    monkeypatch.setattr(context.app_settings, "is_eventide_injection_enabled", lambda: False)
    monkeypatch.setattr(context.app_settings, "is_recent_chat_injection_enabled", lambda: False)
    async def search(*args, **kwargs):
        return [{"id": 1}]
    monkeypatch.setattr(context, "search_memories", search)
    monkeypatch.setattr(context, "format_memories_for_injection", lambda _: "共享资料和互动规则")
    monkeypatch.setattr(context, "record_memories_in_background", Mock())
    for row in store.rows["app_settings"]:
        row["value"]["profiles"][0]["content"] = "独立" + row["key"]
    for channel in ("default", "qq", "sky"):
        rendered = context.build_context("本轮问题", None, channel)
        expected = "独立persona.collection." + channel
        assert expected in rendered and "共享资料和互动规则" in rendered
        for other in ("default", "qq", "sky"):
            if other != channel:
                assert "独立persona.collection." + other not in rendered
        if channel != "default":
            assert store.rows["persona"][0]["content"] not in rendered


@pytest.mark.parametrize("proactive", [False, True])
def test_qq_reply_and_proactive_use_only_qq_persona(store, monkeypatch, proactive):
    monkeypatch.setattr(context, "build_timestamp_context", lambda: "")
    async def search(*args, **kwargs):
        return []
    monkeypatch.setattr(context, "search_memories", search)
    store.rows["app_settings"][0]["value"]["profiles"][0]["content"] = "ONLY_QQ_PERSONA"
    calls = []
    async def post(url, **kwargs):
        calls.append(kwargs["json"])
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"send":true,"text":"你好","sticker_ids":[]}'}}]})
    monkeypatch.setattr(main.model_config, "resolve", lambda _: SimpleNamespace(base_url="https://upstream.invalid/v1", api_key="local", model="local"))
    model = QQModel(SimpleNamespace(post=post), QQConfig(system_prompt_file="does-not-exist-old-prompt"), StickerCatalog())
    asyncio.run(model.generate([{"role": "user", "content": "你好"}], "你好", proactive))
    messages = json.dumps(calls[0]["messages"], ensure_ascii=False)
    assert "ONLY_QQ_PERSONA" in messages
    assert store.rows["persona"][0]["content"] not in messages
    assert "输出单个JSON对象" in messages


def test_gateway_chat_and_sky_select_the_correct_context(store, monkeypatch):
    calls = []
    def build(*args):
        calls.append(args)
        return "selected-persona"
    monkeypatch.setattr(main, "build_context", build)
    monkeypatch.setattr(main, "build_todo_feedback_guidance", lambda _: "")
    monkeypatch.setattr(main.sky_settings, "snapshot", lambda **_: {"available": True, "enabled": True, "pause_epoch": "local"})
    monkeypatch.setattr(main.model_config, "resolve", lambda _: SimpleNamespace(base_url="https://upstream.invalid/v1", api_key="local", model="local"))
    async def upstream(request):
        return httpx.Response(200, json={"choices": []})
    transport = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    monkeypatch.setattr(main, "http_client", transport)
    client = TestClient(main.app)  # Do not enter lifespan/start background jobs.
    for route in ("/v1/chat/completions", "/v1/sky/chat/completions"):
        response = client.post(route, headers={**HEADERS, "X-Sky-Access-Protocol": "2"},
            json={"stream": False, "messages": [{"role": "user", "content": "hello"}]})
        assert response.status_code == 200
    assert len(calls[0]) == 2
    assert calls[1][2] == "sky"
    asyncio.run(transport.aclose())

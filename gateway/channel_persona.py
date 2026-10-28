"""Per-channel persona collections with one active profile and atomic CAS writes."""
from __future__ import annotations
import asyncio
import logging
from datetime import datetime, timezone, timedelta
from uuid import UUID
from starlette.responses import JSONResponse
from starlette.routing import Route
from . import db

log = logging.getLogger("gateway.persona")
CHANNELS = {"default": "默认人设", "qq": "QQBot 人设", "sky": "光遇人设"}
MAX_CONTENT = 100_000

class PersonaUnavailable(RuntimeError):
    pass

class PersonaConflict(PersonaUnavailable):
    pass

class PersonaInputError(ValueError):
    pass

class PersonaNotFound(PersonaInputError):
    pass

def _document(channel, row, profile_id=None):
    value = row.get("value")
    invalid = PersonaUnavailable("人设集合数据无效，请检查初始化状态。")
    if (not isinstance(value, dict) or value.get("schema_version") != 2
            or not isinstance(value.get("profiles"), list) or not value["profiles"]
            or not isinstance(value.get("active_id"), str)
            or not isinstance(row.get("updated_at"), str)):
        raise invalid
    profiles, ids = [], set()
    for profile in value["profiles"]:
        if (not isinstance(profile, dict) or not isinstance(profile.get("id"), str)
                or not profile["id"] or profile["id"] in ids
                or not isinstance(profile.get("name"), str) or not profile["name"].strip()
                or not isinstance(profile.get("content"), str)):
            raise invalid
        ids.add(profile["id"])
        profiles.append({"id": profile["id"], "name": profile["name"], "content": profile["content"],
                         "is_active": profile["id"] == value["active_id"]})
    active = next((p for p in profiles if p["is_active"]), None)
    if active is None or not active["content"].strip():
        raise invalid
    selected = active if profile_id is None else next((p for p in profiles if p["id"] == profile_id), None)
    if selected is None:
        raise PersonaNotFound("未找到这份人设，请保留草稿后重新读取。")
    return {"channel": channel, "channel_name": CHANNELS[channel], "name": selected["name"],
            "content": selected["content"], "profile_id": selected["id"],
            "active_id": active["id"], "profiles": profiles, "updated_at": row["updated_at"]}

def read_persona(channel, profile_id=None):
    if channel not in CHANNELS:
        raise PersonaInputError("不支持的人设渠道。")
    client = db.get_client()
    if client is None:
        raise PersonaUnavailable("人设暂时无法读取，请检查数据库连接。")
    rows = (client.table("app_settings").select("value,updated_at")
            .eq("key", f"persona.collection.{channel}").limit(1).execute()).data
    if not rows:
        raise PersonaUnavailable("人设集合尚未初始化，请先执行人设迁移。")
    return _document(channel, rows[0], profile_id)

def load_channel_persona(channel):
    return read_persona(channel)["content"]

def _validate_content(name, content):
    if not isinstance(name, str) or not name.strip() or len(name) > 200:
        raise PersonaInputError("人设名称不能为空，且最多200个字符。")
    if not isinstance(content, str) or len(content) > MAX_CONTENT:
        raise PersonaInputError("提示词最多为100000个字符。")

def _validate_version(version):
    if not isinstance(version, str) or not version:
        raise PersonaInputError("缺少人设版本，请重新读取。")
    try:
        datetime.fromisoformat(version.replace("Z", "+00:00"))
    except ValueError as exc:
        raise PersonaInputError("人设版本无效，请重新读取。") from exc

def _write(document, profiles, active_id, expected, selected_id):
    _validate_version(expected)
    if expected != document["updated_at"]:
        raise PersonaConflict("人设已变化，请保留草稿并重新读取。")
    value = {"schema_version": 2, "active_id": active_id,
             "profiles": [{key: p[key] for key in ("id", "name", "content")} for p in profiles]}
    client = db.get_client()
    if client is None:
        raise PersonaUnavailable("人设暂时无法保存，请检查数据库连接。")
    previous = datetime.fromisoformat(document["updated_at"].replace("Z", "+00:00"))
    revision_time = max(datetime.now(timezone.utc), previous + timedelta(microseconds=1))
    rows = (client.table("app_settings").update({"value": value,
            "updated_at": revision_time.isoformat()})
            .eq("key", "persona.collection." + document["channel"]).eq("updated_at", expected).execute()).data
    if not rows:
        raise PersonaConflict("人设已变化，请保留草稿并重新读取。")
    return _document(document["channel"], rows[0], selected_id)

def save_persona(channel, content, expected_updated_at, *, profile_id=None, name=None):
    _validate_version(expected_updated_at)
    document = read_persona(channel, profile_id)
    profile_id = document["profile_id"]
    name = document["name"] if name is None else name
    _validate_content(name, content)
    if profile_id == document["active_id"] and not content.strip():
        raise PersonaInputError("启用中的人设正文不能为空，请先切换到另一份有效人设。")
    profiles = [dict(p, name=name.strip(), content=content) if p["id"] == profile_id else p
                for p in document["profiles"]]
    return _write(document, profiles, document["active_id"], expected_updated_at, profile_id)

def create_persona(channel, profile_id, name, content, expected):
    _validate_version(expected)
    _validate_content(name, content)
    try:
        if not isinstance(profile_id, str) or str(UUID(profile_id)) != profile_id:
            raise ValueError("invalid creation id")
    except (ValueError, AttributeError) as exc:
        raise PersonaInputError("新增人设编号无效。") from exc
    document = read_persona(channel)
    existing = next((p for p in document["profiles"] if p["id"] == profile_id), None)
    if existing:
        if existing["name"] == name.strip() and existing["content"] == content:
            return {**document, "profile_id": profile_id, "name": existing["name"], "content": content}
        raise PersonaConflict("这份人设已经创建，请保留草稿并重新读取。")
    if len(document["profiles"]) >= 100:
        raise PersonaInputError("每个渠道最多保存100份人设。")
    profiles = [*document["profiles"], {"id": profile_id, "name": name.strip(), "content": content}]
    return _write(document, profiles, document["active_id"], expected, profile_id)

def activate_persona(channel, profile_id, expected):
    _validate_version(expected)
    document = read_persona(channel, profile_id)
    if not document["content"].strip():
        raise PersonaInputError("请先填写人设正文，再启用。")
    return _write(document, document["profiles"], profile_id, expected, profile_id)

async def persona_endpoint(request):
    from .admin_api import _authorized
    headers = {"Cache-Control": "no-store"}
    if not _authorized(request):
        return JSONResponse({"error": "unauthorized"}, status_code=401, headers=headers)
    channel = request.path_params["channel"]
    if channel not in CHANNELS:
        return JSONResponse({"error": "不支持的人设渠道。"}, status_code=404, headers=headers)
    try:
        if request.method == "GET":
            result = await asyncio.to_thread(read_persona, channel, request.query_params.get("profile_id"))
        else:
            try:
                body = await request.json()
            except (ValueError, UnicodeDecodeError):
                raise PersonaInputError("请求正文必须为合法JSON。") from None
            if not isinstance(body, dict):
                raise PersonaInputError("请求正文必须为对象。")
            if "profile_id" in request.path_params:
                if set(body) != {"updated_at"}:
                    raise PersonaInputError("切换人设只接受当前版本。")
                result = await asyncio.to_thread(activate_persona, channel, request.path_params["profile_id"], body["updated_at"])
            elif request.method == "POST":
                if set(body) != {"profile_id", "name", "content", "updated_at"}:
                    raise PersonaInputError("新增人设需提交编号、名称、内容及版本。")
                result = await asyncio.to_thread(create_persona, channel, body["profile_id"], body["name"], body["content"], body["updated_at"])
            else:
                if (not {"content", "updated_at"} <= set(body)
                        or set(body) - {"content", "updated_at", "profile_id", "name"}):
                    raise PersonaInputError("请提交人设内容和版本。")
                result = await asyncio.to_thread(save_persona, channel, body["content"], body["updated_at"],
                    profile_id=body.get("profile_id"), name=body.get("name"))
        return JSONResponse(result, headers=headers)
    except PersonaConflict as exc:
        log.warning("channel_persona_conflict channel=%s", channel, exc_info=True)
        return JSONResponse({"error": str(exc)}, status_code=409, headers=headers)
    except PersonaNotFound as exc:
        return JSONResponse({"error": str(exc)}, status_code=404, headers=headers)
    except PersonaInputError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400, headers=headers)
    except PersonaUnavailable as exc:
        log.warning("channel_persona_unavailable channel=%s method=%s", channel, request.method, exc_info=True)
        return JSONResponse({"error": str(exc)}, status_code=503, headers=headers)
    except Exception:
        log.exception("channel_persona_storage_failed channel=%s method=%s", channel, request.method)
        return JSONResponse({"error": "人设读取或保存未能确认，请保留编辑内容后重试。"}, status_code=503, headers=headers)

channel_persona_routes = [
    Route("/admin/api/persona/channels/{channel:str}", persona_endpoint, methods=["GET", "PUT", "POST"]),
    Route("/admin/api/persona/channels/{channel:str}/{profile_id:str}/activate", persona_endpoint, methods=["POST"]),
]

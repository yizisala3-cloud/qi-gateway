"""User-authored journals and the task facts shown alongside them."""
from datetime import date, timedelta
from typing import Any

from . import planning_common as common, planning_runtime as runtime
from .planning_domain import PlanningCycle

_KINDS = ("day", "week", "month")
_CARD_LIMIT = 24


def _validate_kind(kind: str) -> None:
    if kind not in _KINDS:
        raise common.PlanningError("invalid_payload", "请选择日记、周记或月记")


def _today() -> date:
    return PlanningCycle.at(runtime._now()).key


def _period(kind: str, selected: str) -> tuple[date, date]:
    _validate_kind(kind)
    day = common._parse_date(selected, "记录日期")
    if day > _today():
        raise common.PlanningError("invalid_payload", "请选择今天或更早的日期")
    if kind == "week":
        start = day - timedelta(days=day.weekday())
        return start, start + timedelta(days=7)
    if kind == "month":
        start = day.replace(day=1)
        return start, (start + timedelta(days=32)).replace(day=1)
    return day, day + timedelta(days=1)


def list_entries(kind: str, before: str | None = None) -> dict:
    _validate_kind(kind)
    today = _today()
    cursor = common._parse_date(before, "翻页日期") if before is not None else None
    client = runtime._require_client()
    query = client.table("planning_summary_entry").select("period_start,title,body").eq("kind", kind)
    if cursor is not None:
        query = query.lt("period_start", cursor.isoformat())
    rows = query.lte("period_start", today.isoformat()).order("period_start", desc=True).limit(_CARD_LIMIT + 1).execute().data
    entries = [
        {"period_start": row["period_start"], "title": row["title"],
         "preview": row["body"].strip()[:160]}
        for row in rows[:_CARD_LIMIT]
    ]
    return {"today": today.isoformat(), "entries": entries,
            "next_before": entries[-1]["period_start"] if len(rows) > _CARD_LIMIT else None}


def get_entry(kind: str, selected: str) -> dict:
    start, end = _period(kind, selected)
    client = runtime._require_client()
    rows = runtime._rows(client, "planning_summary_entry",
                         lambda q: q.eq("kind", kind).eq("period_start", start.isoformat()).limit(1))
    return {"period_start": start.isoformat(), "period_end": (end - timedelta(days=1)).isoformat(),
            "entry": rows[0] if rows else None}


def get_context(kind: str, selected: str) -> dict:
    start, end = _period(kind, selected)
    client = runtime._require_client()
    stats = client.rpc("planning_summary_facts", {
        "p_start": start.isoformat(), "p_end": end.isoformat(),
    }).execute().data
    diaries = []
    if kind != "day":
        diaries = (client.table("planning_summary_entry").select("period_start,title,body")
                   .eq("kind", "day").gte("period_start", start.isoformat())
                   .lt("period_start", end.isoformat()).order("period_start").limit(31).execute().data)
    return {**stats, "diaries": diaries}


def save_entry(kind: str, selected: str, payload: Any) -> dict:
    start, _ = _period(kind, selected)
    if not isinstance(payload, dict):
        raise common.PlanningError("invalid_payload", "记录内容格式有误")
    title, body, revision = payload.get("title", ""), payload.get("body"), payload.get("revision")
    if not isinstance(title, str) or len(title.strip()) > 120 or "\0" in title:
        raise common.PlanningError("invalid_payload", "标题最多 120 字")
    if not isinstance(body, str) or not body.strip() or len(body) > 50000 or "\0" in body:
        raise common.PlanningError("invalid_payload", "请填写正文，最多 50000 字")
    if type(revision) is not int or not 0 <= revision < 2**31 - 1:
        raise common.PlanningError("invalid_payload", "记录版本无效")
    advance_revision = payload.get("advance_revision", False)
    if type(advance_revision) is not bool or (advance_revision and revision == 0):
        raise common.PlanningError("invalid_payload", "记录版本确认参数无效")
    client = runtime._require_client()
    operation = "planning_summary_advance_revision" if advance_revision else "planning_summary_save"
    result = client.rpc(operation, {
        "p_kind": kind, "p_start": start.isoformat(), "p_title": title.strip(),
        "p_body": body, "p_revision": revision,
    }).execute().data
    if result.get("conflict"):
        raise common.PlanningError("summary_conflict", "记录已在别处更新，请核对后再保存", 409)
    return result

"""Long-term goals: validated commands and authoritative SQL aggregates.

The database serializes commands with completion facts; never count an admin
list or make progress depend on a client-side refresh/maintenance pass.
"""
from __future__ import annotations

from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import UUID

from . import planning_runtime as runtime
from .planning_common import PlanningError, _parse_date
from .planning_domain import PlanningCycle

MAX_COUNT = 9_007_199_254_740_991
TEXT_LIMIT = 50_000
HISTORY_PAGE_SIZE = 14


def _rpc(name: str, params: dict[str, Any]) -> Any:
    try:
        return runtime._require_client().rpc(name, params).execute().data
    except PlanningError:
        raise
    except Exception as exc:
        code = getattr(exc, "code", None) or getattr(exc, "sqlstate", None)
        if code in {"PG400", "PG404", "PG409"}:
            message = getattr(exc, "message", None) or str(exc).split("CONTEXT:")[0].strip()
            raise PlanningError("goal_" + code[2:], message, int(code[2:])) from exc
        raise


def list_goals() -> list[dict[str, Any]]:
    return _rpc("planning_goal_read", {"p_goal_id": None})


def get_goal(goal_id: int) -> dict[str, Any]:
    result = _rpc("planning_goal_read", {"p_goal_id": goal_id})
    if result is None:
        raise PlanningError("goal_404", "目标已删除或不存在", 404)
    return result


def candidates() -> list[dict[str, Any]]:
    return _rpc("planning_goal_candidates", {})


def task_goal_detail(task_id: int, occurrence_id: str | None) -> dict[str, Any]:
    if occurrence_id is not None and (not occurrence_id.isascii() or not occurrence_id.isdecimal()
                                      or len(occurrence_id) > 16 or not 1 <= int(occurrence_id) <= MAX_COUNT):
        raise PlanningError("invalid_payload", "当前轮次身份无效", 400)
    return _rpc("planning_task_goal_detail", {
        "p_task_id": task_id, "p_occurrence_id": int(occurrence_id) if occurrence_id is not None else None,
    })


def _today() -> date:
    return PlanningCycle.at(runtime._now()).key


def note_dates(goal_id: int) -> dict[str, Any]:
    return {"today": _today().isoformat(), "dates": _rpc("planning_goal_note_dates", {"p_goal_id": goal_id})}


def daily_history(goal_id: int, before: str | None) -> dict[str, Any]:
    cursor = _parse_date(before, "记录日期").isoformat() if before is not None else None
    result = _rpc("planning_goal_daily_history", {
        "p_goal_id": goal_id, "p_today": _today().isoformat(), "p_before": cursor,
        "p_limit": HISTORY_PAGE_SIZE + 1,
    })
    days = result[:HISTORY_PAGE_SIZE]
    return {"days": days, "next_before": days[-1]["day"] if len(result) > HISTORY_PAGE_SIZE else None}


def _note_day(value: str) -> str:
    day = _parse_date(value, "记录日期")
    if day > _today():
        raise PlanningError("invalid_payload", "请选择今天或更早的日期", 400)
    return day.isoformat()


def get_note(goal_id: int, day: str) -> dict[str, Any]:
    return _rpc("planning_goal_daily_note_entry", {"p_goal_id": goal_id, "p_day": _note_day(day)})


def _text(value: Any, label: str) -> None:
    if not isinstance(value, str) or len(value) > TEXT_LIMIT or "\x00" in value:
        raise PlanningError("invalid_payload", f"{label}须为不超过 {TEXT_LIMIT} 字的文本", 400)


def save_note(goal_id: int, day: str, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise PlanningError("invalid_payload", "请求内容必须是对象", 400)
    _text(payload.get("body"), "每日备注")
    _integer(payload, "revision", "备注版本", 0)
    return _rpc("planning_goal_daily_note_entry", {
        "p_goal_id": goal_id, "p_day": _note_day(day), "p_body": payload["body"], "p_revision": payload["revision"],
    })


def _integer(payload: dict[str, Any], key: str, label: str, minimum: int) -> None:
    value = payload.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= MAX_COUNT:
        raise PlanningError("invalid_payload", f"{label}须为{'正整数' if minimum else '非负整数'}", 400)


def _positive_decimal(value: Any, label: str) -> None:
    try:
        number = Decimal(str(value))
        if isinstance(value, bool) or not number.is_finite() or number <= 0:
            raise InvalidOperation
    except (InvalidOperation, ValueError) as exc:
        raise PlanningError("invalid_payload", f"{label}必须为有限正数", 400) from exc


def command(action: str, goal_id: int | None, payload: Any, *, idempotency_key: str | None) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise PlanningError("invalid_payload", "请求内容必须是对象", 400)
    try:
        request_key = str(UUID(idempotency_key or ""))
    except (ValueError, TypeError, AttributeError) as exc:
        raise PlanningError("invalid_payload", "缺少有效的 Idempotency-Key 操作身份", 400) from exc
    if action != "create":
        _integer(payload, "expected_version", "目标版本", 1)
    if action in {"create", "edit"}:
        if payload.get("detail") is not None:
            _text(payload["detail"], "目标详情")
        for key, label in (("content", "目标内容"), ("unit", "单位")):
            if not isinstance(payload.get(key), str) or not payload[key].strip():
                raise PlanningError("invalid_payload", f"请填写{label}", 400)
        _positive_decimal(payload.get("target_value"), "目标数值")
        if payload.get("amount_per_execution") is not None:
            _positive_decimal(payload["amount_per_execution"], "预计每次完成量")
        _integer(payload, "planned_count", "计划执行次数", 1)
    elif action == "adjust":
        _integer(payload, "executed_count", "已执行次数", 0)
    elif action == "link":
        if "task_id" not in payload:
            raise PlanningError("invalid_payload", "请选择待办或明确解除关联", 400)
        if payload["task_id"] is not None:
            _integer(payload, "task_id", "待办身份", 1)
    return _rpc("planning_goal_command", {
        "p_action": action, "p_goal_id": goal_id, "p_payload": payload,
        "p_request_key": request_key,
    })

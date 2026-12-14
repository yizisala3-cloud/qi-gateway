"""Offline regressions for the real planning read boundaries, not a mocked board."""
import copy
import asyncio
import json
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from gateway import db, planning, planning_generation, planning_reads, planning_runtime
from gateway.qqbot_planning import due_events
from gateway.qqbot_planning import PlanningAssistant
from tests.support.planning_db import CoreClient, CoreQuery
from tests.support.planning_context import CST

NOW = datetime(2026, 11, 29, 6, 0, 10, tzinfo=CST)


def _split(value):
    result, start, depth = [], 0, 0
    for i, char in enumerate(value):
        depth += (char == "(") - (char == ")")
        if char == "," and depth == 0:
            result.append(value[start:i])
            start = i + 1
    return result + [value[start:]]


def _expression(row, expression):
    if expression.startswith("and("):
        return all(_expression(row, part) for part in _split(expression[4:-1]))
    field, op, value = expression.split(".", 2)
    actual = row.get(field)
    if actual is None:
        return False
    if field.endswith("_at") or field in ("est_start", "est_end"):
        actual, value = datetime.fromisoformat(actual), datetime.fromisoformat(value)
    return actual >= value if op == "gte" else actual <= value


class Query(CoreQuery):
    fields = "*"
    negate = False
    def select(self, fields="*"):
        self.fields = fields
        return super().select(fields)
    @property
    def not_(self):
        self.negate = True
        return self
    def is_(self, field, value):
        if self.negate:
            self.negate = False
            self.filters.append(("not_null", field, None))
            return self
        return super().is_(field, None if value == "null" else value)
    def or_(self, expression):
        self.filters.append(("or", expression, None))
        return self
    def _matches(self, row):
        if not super()._matches(row):
            return False
        for kind, field, _ in self.filters:
            if kind == "not_null" and row.get(field) is None:
                return False
            if kind == "or" and not any(_expression(row, part) for part in _split(field)):
                return False
        return True
    def execute(self):
        result = super().execute()
        if self.op == "select":
            result.data = result.data[:self.client.cap]
            if self.fields != "*":
                result.data = [{field: row.get(field) for field in self.fields.split(",")}
                               for row in result.data]
        self.client.calls.append((self.table, self.op, self.fields, copy.deepcopy(self.filters),
                                  len(json.dumps(result.data).encode())))
        return result


class Client(CoreClient):
    def __init__(self, cap=500):
        super().__init__()
        self.calls, self.rpcs, self.cap = [], [], cap
    def table(self, name):
        return Query(self, name)
    def rpc(self, name, params=None):
        self.rpcs.append(name)
        return super().rpc(name, params)


def task(identifier=1, **changes):
    return dict(id=identifier, content="read", task_type="once", time_mode="duration",
                refresh_mode="none", estimated_minutes=30, is_active=True, **changes)


def occurrence(identifier=1, **changes):
    row = dict(id=identifier, task_id=1, round_key="once", phase=None,
               for_date="2026-11-29", schedule_date="2026-11-29",
               display_cycle_date="2026-11-29", status="pending", sort_order=identifier,
               note="important note", superseded_at=None, closed_at=None,
               window_end_at=None, est_start=None, est_end=None)
    row.update(changes)
    return row


@pytest.fixture
def client(monkeypatch):
    client = Client()
    client.rows["planning_task"] = [task()]
    monkeypatch.setattr(planning_runtime, "get_client", lambda: client)
    monkeypatch.setattr(db, "load_app_settings", lambda keys: {key: None for key in keys})
    monkeypatch.setattr(db, "load_app_setting", lambda key: None)
    return client


def test_timestamp_real_board_and_previous_cycle_grace(client):
    end = (NOW - timedelta(seconds=20)).isoformat()
    client.rows["planning_occurrence"] = [occurrence(
        status="timeout", display_cycle_date="2026-11-28", est_end=end, window_end_at=end)]
    board = planning.reminder_board(NOW.timestamp(), task_ids={1})
    assert [row["id"] for row in board["attention"]] == [1]
    events = due_events(board["attention"][0], dict(end=True, updated=0, version=1), NOW.timestamp())
    assert len(events) == 1 and events[0]["advance"] == 0


def test_scanner_reaches_real_board_with_runtime_timestamp(client):
    client.rows["planning_occurrence"] = [occurrence()]
    async def db_call(fn, *args):
        return fn(*args)
    runtime = SimpleNamespace(now=lambda: NOW.timestamp(), owner="test",
                              transport=SimpleNamespace(ready=True),
                              store=SimpleNamespace(owns=lambda *args: True), db_call=db_call)
    service = SimpleNamespace(
        runtime=runtime, prepared={}, next_scan=0, enabled=lambda: True,
        preferences=SimpleNamespace(all=lambda: {1: dict(start=True, end=True, version=1)}),
        get=lambda key, default: default, _due_followups=lambda rows, now: [],
    )
    asyncio.run(PlanningAssistant._scan(service))
    assert any(call[0] == "planning_occurrence" for call in client.calls)


def test_scope_zero_queries_and_no_context_leak(client):
    assert planning.reminder_board(NOW.timestamp(), task_ids=[])["progress"] == []
    assert client.calls == []
    client.rows["planning_occurrence"] = [occurrence()]
    assert planning.reminder_board(NOW, task_ids={2})["progress"] == []
    assert len(planning.today_board(NOW)["progress"]) == 1


def test_followup_retained_outside_current_cycle_without_optin(client):
    client.rows["planning_occurrence"] = [occurrence(display_cycle_date="2026-11-28")]
    board = planning.reminder_board(NOW, task_ids=set(), occurrence_ids={1})
    assert [row["id"] for row in board["progress"]] == [1]
    assert board["progress"][0]["note"] == "important note"


def test_complete_pagination_even_when_server_cap_smaller_than_page(client):
    client.cap = 2
    client.rows["planning_occurrence"] = [occurrence(i) for i in range(1, 8)]
    assert len(planning.today_board(NOW)["progress"]) == 7


def test_timeout_metadata_avoids_historical_content_and_preserves_ids(client):
    client.rows["planning_task"].append(dict(task(2), refresh_mode="daily", task_type="daily"))
    history = [occurrence(i, status="timeout", display_cycle_date="2026-11-28",
                          superseded_at=NOW.isoformat(), note="x" * 5000) for i in range(1, 152)]
    history += [occurrence(i, task_id=2, status="timeout", display_cycle_date="2026-11-28",
                           closed_at=NOW.isoformat(), note="x" * 5000) for i in range(152, 177)]
    history += [occurrence(177, status="timeout", display_cycle_date="2026-11-28")]
    client.rows["planning_occurrence"] = history
    rows, replaced = planning_reads.attention_timeouts(client)
    assert [row["id"] for row in rows] == [177]
    assert replaced == list(range(1, 152))
    transferred = sum(call[-1] for call in client.calls)
    original = len(json.dumps(history).encode())
    assert transferred < original * 0.1
    print(f"history response fixture: {original} -> {transferred} JSON bytes")


def test_daily_window_death_is_kept_but_cycle_death_is_not(client):
    client.rows["planning_task"][0].update(refresh_mode="daily", task_type="daily")
    end = (NOW - timedelta(seconds=20)).isoformat()
    client.rows["planning_occurrence"] = [
        occurrence(1, status="timeout", window_end_at=end, closed_at=end),
        occurrence(2, status="timeout", closed_at=NOW.isoformat()),
    ]
    board = planning.today_board(NOW)
    assert [row["id"] for row in board["attention"]] == [1]
    assert [row["id"] for row in board["done"]] == [2]


def test_repeated_once_generation_does_not_insert_again(client):
    client.rows["planning_occurrence"] = [occurrence()]
    for _ in range(3):
        assert planning_generation.generate_due(NOW)["created"] == 0
    assert "planning_insert_once_occurrence" not in client.rpcs


def test_once_maintenance_request_reduction_with_real_creation(client):
    client.rows["planning_task"] = []
    for index in range(27):
        planning.create_task(dict(task_type="once", content=f"task {index}",
                                  time_mode="duration", estimated_minutes=30), NOW)
    before = copy.deepcopy(client.rows)
    client.calls.clear()
    client.rpcs.clear()
    with patch.object(planning_generation, "_settled_once_tasks", return_value=set()):
        baseline = planning_generation.generate_due(NOW)
    before_rpc, before_queries = len(client.rpcs), len(client.calls)
    assert baseline["created"] == 0 and not baseline.get("errors")
    client.calls.clear()
    client.rpcs.clear()
    result = planning_generation.generate_due(NOW)
    assert result == baseline and client.rows == before
    assert len(client.rpcs) == 0 and before_rpc == 27
    assert len(client.calls) < before_queries * 0.2
    print(f"27 existing once tasks: RPC {before_rpc} -> 0; table reads {before_queries} -> {len(client.calls)}")


def test_hollow_incomplete_and_old_open_rounds_are_not_skipped(client):
    cycle = planning.cycles.PlanningRequestContext(NOW).cycle
    t = dict(task(), is_hollow=True)
    client.rows["planning_occurrence"] = [occurrence(phase="start")]
    assert planning_generation._settled_once_tasks(client, [t], cycle) == set()
    t = task()
    client.rows["planning_occurrence"] = [occurrence(display_cycle_date="2026-11-28")]
    assert planning_generation._settled_once_tasks(client, [t], cycle) == set()


def test_prefetch_failure_falls_back(client):
    cycle = planning.cycles.PlanningRequestContext(NOW).cycle
    with patch.object(planning_runtime, "_paged_rows", side_effect=RuntimeError("offline")):
        assert planning_generation._settled_once_tasks(client, [task()], cycle) == set()

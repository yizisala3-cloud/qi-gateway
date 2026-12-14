"""Verify the journal routes and cutoff history on the actual migration chain."""
import unittest
from datetime import datetime
from unittest import mock

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import planning_runtime as runtime
from gateway.config import cfg
from gateway.planning_api import planning_api_routes
from tests import test_planning_phase1r_pgserver_integration as chain
from tests.support.planning_goal_sql import GoalSqlClient


class PlanningSummaryTests(unittest.TestCase):
    setUpClass = classmethod(chain.PlanningInvariantsOnPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(chain.PlanningInvariantsOnPostgresTests.tearDownClass.__func__)
    _query = classmethod(chain.PlanningInvariantsOnPostgresTests._query.__func__)

    def setUp(self):
        self.enterContext(self.conn.transaction(force_rollback=True))
        self.client = GoalSqlClient(self.conn)
        self.enterContext(mock.patch.object(runtime, "get_client", return_value=self.client))
        self.enterContext(mock.patch.object(cfg, "GATEWAY_TOKEN", "summary-test"))
        self.clock = self.enterContext(mock.patch.object(
            runtime, "_now", return_value=datetime.fromisoformat("2024-01-12T05:59:00+08:00")))
        self.http = self.enterContext(TestClient(Starlette(routes=planning_api_routes),
                                                 headers={"Authorization": "Bearer summary-test"}))
        self.base = "/admin/api/planning/summaries"

    def test_period_normalization_backfill_and_conflict(self):
        self.assertEqual(self.http.get(self.base).json()["today"], "2024-01-11")
        self.assertEqual(self.http.get(self.base + "/day/2024-01-12").status_code, 400)
        self.clock.return_value = datetime.fromisoformat("2024-01-12T06:00:00+08:00")
        self.assertEqual(self.http.get(self.base).json()["today"], "2024-01-12")
        self.assertEqual(self.http.get(self.base, headers={"Authorization": ""}).status_code, 401)

        path = self.base + "/day/2024-01-09"
        draft = {"title": "", "body": "补写\n保留换行", "revision": 0}
        first = self.http.put(path, json=draft).json()
        self.assertEqual(first["revision"], 1, first)
        self.assertEqual(self.http.put(path, json=draft).json(), first)
        self.assertEqual(self.http.put(path, json={**draft, "body": "另一个草稿"}).status_code, 409)
        saved = self.http.put(path, json={**draft, "body": "改过的补写", "revision": 1}).json()
        self.assertEqual(saved["revision"], 2, saved)
        self.assertEqual(self.http.get(self.base).json()["entries"][0]["preview"], "改过的补写")

        for kind, start in (("week", "2024-01-08"), ("month", "2024-01-01")):
            period = self.base + f"/{kind}/2024-01-11"
            self.assertEqual(self.http.put(period, json=draft).json()["period_start"], start)
            context = self.http.get(period + "/context").json()
            self.assertEqual(context["diaries"][0]["body"], "改过的补写")
            self.assertTrue(context["history_incomplete"])

    def test_advance_revision_fences_an_older_write_and_preserves_content(self):
        path = self.base + "/day/2024-01-09"
        original = {"title": "日记", "body": "原来已保存的正文", "revision": 0}
        self.assertEqual(self.http.put(path, json=original).json()["revision"], 1)
        advance = {**original, "revision": 1, "advance_revision": True}
        old_write = {**original, "revision": 1, "body": "已撤回的正文"}

        confirmed = self.http.put(path, json=advance).json()
        self.assertEqual(confirmed["revision"], 2, confirmed)
        self.assertEqual(confirmed["body"], original["body"])
        self.assertEqual(self.http.put(path, json=advance).json(), confirmed)
        self.assertEqual(self.http.put(path, json=old_write).status_code, 409)

        saved = self.http.put(path, json={**old_write, "revision": 2}).json()
        self.assertEqual(saved["revision"], 3, saved)
        self.assertEqual(self.http.put(path, json={**advance, "revision": 3}).status_code, 409)
        self.assertEqual(self.http.get(path).json()["entry"], saved)

    def occurrence(self):
        task_id = self.conn.execute(chain.TASK_SQL).fetchone()[0]
        return self.conn.execute(chain.OCC_SQL.replace("2026-09-24", "2024-01-09"),
                                 {"task_id": task_id}).fetchone()[0]

    def stamp_latest(self, occurrence_id, at):
        self.conn.execute("""
            update planning_summary_event set recorded_at = %s
            where id = (select max(id) from planning_summary_event where occurrence_id = %s)
        """, (at, occurrence_id))

    def test_cross_day_carry_preserves_unfinished_and_updates_actual_time(self):
        self.conn.execute("update planning_summary_capture set started_at = '2024-01-07T06:00:00+08:00'")
        occurrence_id = self.occurrence()
        self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set display_cycle_date = '2024-01-10', display_reason = 'manual_defer'
            where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-09T21:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set display_cycle_date = '2024-01-11', display_reason = 'carryover'
            where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-11T06:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set status = 'completed', actual_logged_seconds = 37,
                handled_at = '2024-01-11T10:00:00+08:00', closed_at = '2024-01-11T10:00:00+08:00'
            where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-11T10:00:00+08:00")
        path = self.base + "/week/2024-01-11/context"
        stats = self.http.get(path).json()
        self.assertFalse(stats["history_incomplete"], stats)
        self.assertEqual([(row["day"], row["category"], row["reason"], row["seconds"]) for row in stats["items"]], [
            ("2024-01-11", "completed", None, 37),
            ("2024-01-10", "unfinished", "待完成", None),
            ("2024-01-09", "unfinished", "主动延后", None),
        ])
        self.conn.execute("update planning_occurrence set actual_logged_seconds = 59 where id = %s",
                          (occurrence_id,))
        self.assertEqual(self.http.get(path).json()["items"][0]["seconds"], 59)

    def test_timeout_at_boundary_and_upcoming_task_moved_before_day_opens(self):
        timed = self.occurrence()
        self.stamp_latest(timed, "2024-01-09T06:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set status = 'timeout', closed_at = '2024-01-10T06:00:00+08:00'
            where id = %s
        """, (timed,))
        self.stamp_latest(timed, "2024-01-10T06:01:00+08:00")

        moved = self.occurrence()
        self.stamp_latest(moved, "2024-01-08T10:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set display_cycle_date = '2024-01-11', display_reason = 'manual_defer'
            where id = %s
        """, (moved,))
        self.stamp_latest(moved, "2024-01-08T11:00:00+08:00")
        stats = self.http.get(self.base + "/day/2024-01-09/context").json()
        self.assertEqual([(row["occurrence_id"], row["reason"]) for row in stats["items"]], [(timed, "超时")])
        self.assertEqual(self.http.get(self.base + "/day/2024-01-08/context").json()["items"], [])

    def test_timeout_history_survives_later_skip(self):
        later_skip = self.occurrence()
        same_day_skip = self.occurrence()
        for occurrence_id, expired, observed, skipped in (
            (later_skip, "2024-01-10T06:00:00+08:00", "2024-01-10T06:01:00+08:00",
             "2024-01-10T08:00:00+08:00"),
            (same_day_skip, "2024-01-09T16:00:00+08:00", "2024-01-09T16:01:00+08:00",
             "2024-01-09T20:00:00+08:00"),
        ):
            self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
            self.conn.execute("update planning_occurrence set status = 'timeout', closed_at = %s where id = %s",
                              (expired, occurrence_id))
            self.stamp_latest(occurrence_id, observed)
            self.conn.execute("""
                update planning_occurrence set status = 'discarded_this', handled_at = %s where id = %s
            """, (skipped, occurrence_id))
            self.stamp_latest(occurrence_id, skipped)

        for period in ("day/2024-01-09", "week/2024-01-11", "month/2024-01-11"):
            stats = self.http.get(f"{self.base}/{period}/context").json()["items"]
            self.assertEqual(
                [(row["occurrence_id"], row["category"], row["reason"])
                 for row in stats if row["day"] == "2024-01-09"],
                [(same_day_skip, "skipped", None), (later_skip, "unfinished", "超时")],
            )
        next_day = self.http.get(self.base + "/day/2024-01-10/context").json()["items"]
        self.assertEqual([(row["occurrence_id"], row["category"]) for row in next_day],
                         [(later_skip, "skipped")])

    def test_same_day_explicit_deferral_and_later_automatic_carry(self):
        occurrence_id = self.occurrence()
        self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
        self.conn.execute("update planning_occurrence set status = 'deferred' where id = %s",
                          (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-09T13:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set display_cycle_date = '2024-01-10', display_reason = 'carryover'
            where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-10T06:00:00+08:00")
        stats = self.http.get(self.base + "/week/2024-01-11/context").json()["items"]
        self.assertEqual([(row["day"], row["reason"]) for row in stats], [
            ("2024-01-10", "待完成"),
            ("2024-01-09", "主动延后"),
        ])

    def test_start_after_deferring_takes_precedence_in_the_same_day(self):
        occurrence_id = self.occurrence()
        self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
        self.conn.execute("update planning_occurrence set status = 'deferred' where id = %s",
                          (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-09T13:00:00+08:00")
        path = self.base + "/day/2024-01-09/context"
        self.assertEqual(self.http.get(path).json()["items"][0]["reason"], "主动延后")

        self.conn.execute("""
            update planning_occurrence set status = 'in_progress', actual_time_source = 'user',
                actual_start = '2024-01-09T14:00:00+08:00' where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-09T14:00:00+08:00")
        stats = self.http.get(path).json()["items"]
        self.assertEqual([(row["category"], row["reason"]) for row in stats], [("unfinished", "进行中")])

    def test_pending_reset_only_clears_deferral_for_its_own_day(self):
        same_day = self.occurrence()
        next_day = self.occurrence()
        for occurrence_id in (same_day, next_day):
            self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
            self.conn.execute("update planning_occurrence set status = 'deferred' where id = %s",
                              (occurrence_id,))
            self.stamp_latest(occurrence_id, "2024-01-09T13:00:00+08:00")
        self.conn.execute("update planning_occurrence set status = 'pending' where id = %s", (same_day,))
        self.stamp_latest(same_day, "2024-01-09T14:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set status = 'pending', display_cycle_date = '2024-01-10',
                display_reason = 'carryover' where id = %s
        """, (next_day,))
        self.stamp_latest(next_day, "2024-01-10T06:01:00+08:00")
        path = self.base + "/week/2024-01-11/context"
        stats = self.http.get(path).json()["items"]
        self.assertEqual([(row["occurrence_id"], row["day"], row["reason"]) for row in stats], [
            (next_day, "2024-01-10", "待完成"),
            (next_day, "2024-01-09", "主动延后"),
            (same_day, "2024-01-09", "待完成"),
        ])
        self.conn.execute("update planning_occurrence set status = 'deferred' where id = %s", (same_day,))
        self.stamp_latest(same_day, "2024-01-09T15:00:00+08:00")
        self.assertEqual(self.http.get(path).json()["items"][-1]["reason"], "主动延后")

    def test_deferral_after_boundary_before_automatic_carry_uses_action_day(self):
        occurrence_id = self.occurrence()
        self.stamp_latest(occurrence_id, "2024-01-09T06:00:00+08:00")
        self.conn.execute("""
            update planning_occurrence set status = 'deferred', display_cycle_date = '2024-01-11',
                display_reason = 'manual_defer' where id = %s
        """, (occurrence_id,))
        self.stamp_latest(occurrence_id, "2024-01-10T06:01:00+08:00")
        for period in ("week/2024-01-11", "month/2024-01-11"):
            stats = self.http.get(f"{self.base}/{period}/context").json()["items"]
            self.assertEqual([(row["day"], row["reason"]) for row in stats], [
                ("2024-01-11", "待完成"),
                ("2024-01-10", "主动延后"),
                ("2024-01-09", "待完成"),
            ])
        today = self.http.get(self.base + "/day/2024-01-10/context").json()["items"]
        self.assertEqual([(row["occurrence_id"], row["reason"]) for row in today],
                         [(occurrence_id, "主动延后")])

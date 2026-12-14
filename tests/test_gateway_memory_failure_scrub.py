"""BUG-27：连续感 / 反刍失败记录不绕过日志清洗（L33）。

失败字段（error_message / model_output_excerpt）入库前清洗；读取投影
（_public_run）出口统一清洗——旧敏感样本展示层保护，不改写库内历史。
用模拟 client 记录 update / insert 载荷，不连接真实数据库。
"""

import unittest
from unittest import mock

from gateway import memory_rumination


class _CaptureClient:
    """记录 update / insert 载荷的模拟 Supabase 客户端。"""

    def __init__(self):
        self.updates = []
        self.inserts = []

    class _Chain:
        def __init__(self, outer, kind, payload):
            self._outer = outer
            self._kind = kind
            self._payload = payload

        def eq(self, *args, **kwargs):
            return self

        def limit(self, *args, **kwargs):
            return self

        def execute(self):
            if self._kind == "update":
                self._outer.updates.append(self._payload)
                return mock.Mock(data=[{**self._payload, "id": 1}])
            if self._kind == "insert":
                self._outer.inserts.append(self._payload)
                return mock.Mock(data=[{**self._payload, "id": 1}])
            # select：回放最近一次 update / insert 的行
            rows = [{**self._payload, "id": 1}] if self._payload else []
            return mock.Mock(data=rows)

    def table(self, name):
        self.last_table = name
        return self

    def update(self, payload):
        return self._Chain(self, "update", payload)

    def insert(self, payload):
        return self._Chain(self, "insert", payload)

    def select(self, *_args):
        return self._Chain(self, "select", self._last_payload())

    def _last_payload(self):
        if self.updates:
            return self.updates[-1]
        if self.inserts:
            return self.inserts[-1]
        return {}


SECRET = "sk-memory-failure-secret-1234567890"




class RuminationFailureScrubTests(unittest.TestCase):
    def test_mark_failed_scrubs_message(self):
        client = _CaptureClient()
        with mock.patch.object(memory_rumination, "get_client", lambda: client), \
                mock.patch.object(
                    __import__("gateway.config", fromlist=["cfg"]).cfg,
                    "UPSTREAM_API_KEY", SECRET):
            memory_rumination._mark_failed(9, "pipeline_error", f"x {SECRET}")
        self.assertEqual(len(client.updates), 1)
        self.assertNotIn(SECRET, client.updates[0]["error_message"])

    def test_public_run_projection_scrubs_legacy_rows(self):
        with mock.patch.object(
                __import__("gateway.config", fromlist=["cfg"]).cfg,
                "UPSTREAM_API_KEY", SECRET):
            projected = memory_rumination._public_run({
                "id": 3, "error_message": f"old {SECRET}"})
        self.assertNotIn(SECRET, projected["error_message"])


class ContinuityFailureScrubTests(unittest.TestCase):
    def test_mark_failed_scrubs_message(self):
        from gateway import memory_continuity

        client = _CaptureClient()
        with mock.patch.object(memory_continuity, "get_client", lambda: client), \
                mock.patch.object(
                    __import__("gateway.config", fromlist=["cfg"]).cfg,
                    "UPSTREAM_API_KEY", SECRET):
            memory_continuity._mark_failed(5, "pipeline_error", f"y {SECRET}")
        self.assertEqual(len(client.updates), 1)
        self.assertNotIn(SECRET, client.updates[0]["error_message"])

    def test_public_run_projection_scrubs_legacy_rows(self):
        from gateway import memory_continuity

        with mock.patch.object(
                __import__("gateway.config", fromlist=["cfg"]).cfg,
                "UPSTREAM_API_KEY", SECRET):
            projected = memory_continuity._public_run({
                "id": 4, "error_message": f"old {SECRET}"})
        self.assertNotIn(SECRET, projected["error_message"])


if __name__ == "__main__":
    unittest.main()

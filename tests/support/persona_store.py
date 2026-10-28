"""In-memory PostgREST fixture; never connects to deployment data."""
from copy import deepcopy
from threading import RLock
from types import SimpleNamespace

STAMP = "2026-10-28T12:00:00+00:00"


class Store:
    def __init__(self):
        self.lock = RLock()
        self.fail = False
        self.rows = {
            "persona": [{"id": 1, "name": "默认人设", "content": "初始化原文\n  保留空格与标点！  ",
                         "is_active": True, "updated_at": STAMP}],
            "app_settings": [{"key": "persona.collection." + channel,
                              "value": {"schema_version": 2, "active_id": "initial",
                                        "profiles": [{"id": "initial", "name": name,
                                                      "content": "初始化原文\n  保留空格与标点！  "}]},
                              "updated_at": STAMP} for channel, name in
                             (("qq", "QQBot 人设"), ("sky", "光遇人设"), ("default", "默认人设"))],
        }

    def table(self, name):
        return Query(self, name)


class Query:
    def __init__(self, store, name):
        self.store, self.name = store, name
        self.filters, self.orders = [], []
        self.start, self.stop = 0, 1000
        self.payload = None

    def select(self, *args, **kwargs):
        return self

    def eq(self, key, value):
        self.filters.append((key, value))
        return self

    def order(self, key, desc=False):
        self.orders.append((key, desc))
        return self

    def range(self, start, end):
        self.start, self.stop = start, end + 1
        return self

    def limit(self, limit):
        self.stop = limit
        return self

    def update(self, payload):
        self.payload = deepcopy(payload)
        return self

    def execute(self):
        with self.store.lock:
            if self.store.fail:
                raise ValueError("private database response must not leak")
            rows = [row for row in self.store.rows[self.name]
                    if all(row.get(key) == value for key, value in self.filters)]
            for key, desc in reversed(self.orders):
                rows = sorted(rows, key=lambda row: row[key], reverse=desc)
            if self.payload is not None:
                for row in rows:
                    row.update(deepcopy(self.payload))
            return SimpleNamespace(data=deepcopy(rows[self.start:self.stop]), count=len(rows))

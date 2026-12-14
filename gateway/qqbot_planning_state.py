"""Task reminder preferences, isolated from QQ chat pacing and pause state."""
from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path

from .qqbot_submission import database_identity, SubmissionChanges


class PlanningPreferences:
    def __init__(self, path, scope):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.submission_identity = database_identity(path)
        self.conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=5)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript('''
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS binding(scope TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS preferences(
                task_id INTEGER PRIMARY KEY, start INTEGER NOT NULL, end INTEGER NOT NULL,
                version INTEGER NOT NULL, updated REAL NOT NULL);
        ''')
        with self.lock:
            self.conn.execute('BEGIN IMMEDIATE')
            try:
                row = self.conn.execute('SELECT scope FROM binding').fetchone()
                if row and row['scope'] != scope:
                    raise ValueError('待办提醒存储已绑定其他QQ身份')
                if row is None:
                    self.conn.execute('INSERT INTO binding VALUES(?)', (scope,))
                self.conn.execute('COMMIT')
            except BaseException:
                self.conn.execute('ROLLBACK')
                self.conn.close()
                raise

    def close(self):
        with self.lock:
            self.conn.close()

    def get(self, task_id):
        with self.lock:
            row = self.conn.execute('SELECT * FROM preferences WHERE task_id=?', (task_id,)).fetchone()
            return self._present(row) if row else dict(task_id=task_id, start=False, end=False, version=0, updated=0)

    @staticmethod
    def _present(row):
        return {**dict(row), 'start': bool(row['start']), 'end': bool(row['end'])}

    def all(self):
        with self.lock:
            return {r['task_id']: self._present(r) for r in self.conn.execute('SELECT * FROM preferences')}

    def save(self, task_id, payload, now):
        if (not isinstance(payload, dict) or set(payload) != {'start', 'end', 'version'}
                or type(payload['start']) is not bool or type(payload['end']) is not bool
                or type(payload['version']) is not int or payload['version'] < 0):
            raise ValueError('请提交开始、结束提醒布尔值和当前版本')
        with self.lock, SubmissionChanges(self.submission_identity) as changes:
            self.conn.execute('BEGIN IMMEDIATE')
            try:
                old = self.get(task_id)
                if old['version'] != payload['version']:
                    raise ValueError('提醒设置已改变，请重新打开后保存')
                if (old['start'], old['end']) != (payload['start'], payload['end']):
                    changes.touch(('preference',task_id))
                    self.conn.execute('INSERT OR REPLACE INTO preferences VALUES(?,?,?,?,?)',
                        (task_id, payload['start'], payload['end'], old['version'] + 1, now))
                result = self.get(task_id)
                self.conn.execute('COMMIT')
                return result
            except BaseException:
                self.conn.execute('ROLLBACK')
                raise


def preference_identity(config):
    return json.dumps([config.account_id, config.owner_id, config.assistant_id])

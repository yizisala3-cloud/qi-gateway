"""Reminder history retention; the worker runs even with QQ sending disabled."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3

from .qqbot_planning_state import preference_identity

HISTORY_SECONDS = 72 * 3600
TERMINAL_STATES = {'completed', 'cancelled'}


def archive_time(row):
    if row.get('archived_at') is not None:
        return row['archived_at']
    if row['state'] == 'cancelled':
        return row['updated']
    from .qqbot_reminders import timestamp
    return timestamp(row['at'])


def archive_event(row):
    from .qqbot_reminders import iso
    at = archive_time(row)
    return dict(key=f"archive:{row['id']}:{row['version']}", reminder_id=row['id'],
        version=row['version'], content=row['content'], source='independent', repeat=row['repeat'],
        task_id=row.get('task_id'), all_day=row.get('all_day', True), status=row['state'],
        due=at, at=iso(at), scheduled_at=row['at'], archived_plan=True)


def public_history(events, now):
    from .qqbot_reminders import iso
    recorded = {(event.get('reminder_id'),event['due']) for event in events
        if not event.get('archived_plan') and event['status'] != 'cancelled'}
    return [{**event, 'expires_at': iso(event['due'] + HISTORY_SECONDS)}
        for event in events if event['due'] > now - HISTORY_SECONDS
        and not (event.get('archived_plan') and event['status'] == 'completed'
                 and (event.get('reminder_id'),event['due']) in recorded)]


def _tables(connection):
    return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _reconcile_send_receipts(config, ledger_path, now):
    from types import SimpleNamespace
    from .qqbot_store import QQStore
    from .qqbot_planning import PlanningAssistant
    from .qqbot_reminders import record_reminder_receipt
    ledger = QQStore(ledger_path,preference_identity(config))
    runtime = SimpleNamespace(store=ledger,config=config,now=lambda:now,stopped=False,closed=False)
    try:
        service = PlanningAssistant(runtime)
        ledger.planning_close = service.close
        ledger.planning_receipt = service.receipt
        ledger.reminder_receipt = lambda event,status,at:record_reminder_receipt(service,event,status,at)
        # Apply only known reminder outcomes. Do not recover or send other chat work.
        ledger.retry_receipts(now,kinds=('reminder','planning'))
    finally:
        runtime.stopped = True
        ledger.close()
        runtime.closed = True


def cleanup_reminders(config, now, *, ledger_path=None):
    """Open existing identity-bound stores only; never start QQ or recover chat."""
    from .qqbot_reminders import ReminderStore
    ledger_path = str(ledger_path or config.store_path)
    sidecar = Path(ledger_path + '.planning')
    ledger = Path(ledger_path)
    connection = store = None
    try:
        tables = set()
        if ledger.is_file():
            connection = sqlite3.connect(ledger.resolve().as_uri() + '?mode=rw', uri=True,
                isolation_level=None, timeout=5)
            connection.row_factory = sqlite3.Row
            scope = connection.execute("SELECT value FROM meta WHERE key='scope'").fetchone()
            if not scope or scope[0] != preference_identity(config):
                raise ValueError('QQ账本身份不匹配，拒绝清理')
            tables = _tables(connection)
        if not sidecar.is_file() and connection is None:
            return
        if sidecar.is_file():
            store = ReminderStore(str(sidecar), preference_identity(config))

        if connection is not None and 'send_receipts' in tables and connection.execute(
                "SELECT 1 FROM send_receipts r JOIN outbox o ON o.id=r.task_id "
                "WHERE o.kind IN ('reminder','planning') LIMIT 1").fetchone():
            _reconcile_send_receipts(config,ledger_path,now)

        pending_ids, receipts = set(), []
        if connection is not None and 'planning_meta' in tables:
            receipts = connection.execute(
                "SELECT key,value FROM planning_meta WHERE key GLOB 'reminder_receipt:*'").fetchall()
            if store:
                for receipt in receipts:
                    result = json.loads(receipt['value'])
                    store.settle(result['event'], result['status'], result['at'], retention_now=now)
        columns = {r['name'] for r in connection.execute('PRAGMA table_info(outbox)')} if connection else set()
        if 'planning_context' in columns:
            connection.execute("UPDATE outbox SET status='failed',error='expired',payload='[]' "
                "WHERE kind IN ('reminder','planning') AND status='queued' AND expires<=?",(now,))
            rows = connection.execute("SELECT status,error,planning_context FROM outbox "
                "WHERE kind='reminder' AND planning_context IS NOT NULL").fetchall()
            for row in rows:
                event = json.loads(row['planning_context'])
                if row['status'] in {'queued', 'in_flight'} and event['due'] > now-HISTORY_SECONDS:
                    pending_ids.add(event['reminder_id'])
                elif store and row['status'] in {'confirmed', 'unknown', 'failed'}:
                    status = 'missed' if row['error'] == 'expired' else row['status']
                    store.settle(event, status, now, retention_now=now)
        if store:
            store.prune(now, pending_ids=pending_ids)

        if connection is None:
            return
        connection.execute('BEGIN IMMEDIATE')
        try:
            if 'planning_context' in columns:
                old = "kind IN ('reminder','planning') AND planning_context IS NOT NULL AND json_extract(planning_context,'$.due')<=?"
                if 'send_receipts' in tables:
                    connection.execute('DELETE FROM send_receipts WHERE task_id IN (SELECT id FROM outbox WHERE '+old+')',
                        (now-HISTORY_SECONDS,))
                connection.execute('DELETE FROM outbox WHERE '+old, (now-HISTORY_SECONDS,))
            if 'planning_meta' in tables:
                # A replay must not reintroduce a snapshot already outside retention.
                for receipt in receipts:
                    result = json.loads(receipt['value'])
                    if store or result['event']['due'] <= now-HISTORY_SECONDS:
                        connection.execute('DELETE FROM planning_meta WHERE key=? AND value=?',
                            (receipt['key'], receipt['value']))
                for key, field in [('reminder_reference','at'), ('reminder_proposal','created'), ('reference','at')]:
                    connection.execute("DELETE FROM planning_meta WHERE key=? AND json_extract(value,?)<=?",
                        (key, '$.'+field, now-HISTORY_SECONDS))
                followups = connection.execute("SELECT value FROM planning_meta WHERE key='followups'").fetchone()
                if followups:
                    entries = json.loads(followups[0])
                    retained = {key:value for key,value in entries.items() if value['due'] > now-HISTORY_SECONDS}
                    if retained != entries:
                        connection.execute("UPDATE planning_meta SET value=? WHERE key='followups' AND value=?",
                            (json.dumps(retained,ensure_ascii=False),followups[0]))
            connection.execute('COMMIT')
        except BaseException:
            connection.execute('ROLLBACK')
            raise
    finally:
        if store is not None:
            store.close()
        if connection is not None:
            connection.close()

"""Durable, owner-confirmed reminders, independent of the planning lifecycle."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta
import hashlib
import json
import logging
import re
import threading
from uuid import uuid4
from zoneinfo import ZoneInfo

from .qqbot_outbox import PreparedDelivery
from .qqbot_planning_state import PlanningPreferences, preference_identity
from .qqbot_reminder_retention import HISTORY_SECONDS, TERMINAL_STATES, archive_time, archive_event, public_history
from .qqbot_submission import SubmissionChanges, submission_revision

log = logging.getLogger('gateway.qqbot.reminders')
ZONE = ZoneInfo('Asia/Shanghai')
GENERATION_SECONDS = 15


class ReminderValidationError(ValueError):
    def __init__(self, message, field):
        super().__init__(message)
        self.field = field


def timestamp(value):
    if not isinstance(value, str):
        raise ReminderValidationError('请选择完整的提醒日期和时间', 'at')
    try:
        at = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError as exc:
        raise ReminderValidationError('提醒时间格式无效，请重新选择日期和时间', 'at') from exc
    if at.utcoffset() is None:
        raise ReminderValidationError('提醒时间必须包含时区', 'at')
    return at.timestamp()


def iso(value):
    return datetime.fromtimestamp(value, ZONE).isoformat()


def record_reminder_receipt(service, context, status, now):
    """Persist receipt effects in the chat-ledger transaction, online or offline."""
    if status in {'confirmed', 'unknown', 'failed'}:
        expired = False
        if status == 'failed':
            row = service.runtime.store.conn.execute(
                "SELECT error FROM outbox WHERE kind='reminder' AND task_key=?",(context['key'],)).fetchone()
            expired = row is not None and row[0] == 'expired'
        result = 'missed' if status == 'failed' and (expired or now >= context['due']+60) else status
        service.put('reminder_receipt:'+context['key'],{'event':context,'status':result,'at':now})
    if status in {'confirmed', 'unknown'}:
        service.count_receipt(now)
    if status == 'confirmed':
        service.put('reminder_reference',{'id':context['reminder_id'],'at':now})


def next_after(anchor, repeat, after):
    if anchor > after:
        return anchor
    if repeat == 'once':
        return None
    step = 1 if repeat == 'daily' else 7
    first, current = datetime.fromtimestamp(anchor, ZONE), datetime.fromtimestamp(after, ZONE)
    days = max(0, (current.date() - first.date()).days // step * step)
    candidate = first + timedelta(days=days)
    if candidate.timestamp() <= after:
        candidate += timedelta(days=step)
    return candidate.timestamp()


class ReminderStore(PlanningPreferences):
    """Share the identity-bound reminder sidecar; never open the chat ledger via API."""
    def __init__(self, path, scope):
        super().__init__(path, scope)
        self.conn.executescript('''
            CREATE TABLE IF NOT EXISTS reminder_plans(id TEXT PRIMARY KEY, document TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS reminder_operations(key TEXT PRIMARY KEY, signature TEXT NOT NULL, result TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS reminder_expired_operations(key_hash TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS reminder_history(key TEXT PRIMARY KEY, document TEXT NOT NULL, created REAL NOT NULL);
        ''')

    @contextmanager
    def transaction(self):
        with self.lock, SubmissionChanges(self.submission_identity) as changes:
            self.conn.execute('BEGIN IMMEDIATE')
            self.submission_changes = changes
            try:
                yield
                self.conn.execute('COMMIT')
            except BaseException:
                self.conn.execute('ROLLBACK')
                raise
            finally:
                self.submission_changes = None

    def plans(self):
        with self.lock:
            return [json.loads(r[0]) for r in self.conn.execute('SELECT document FROM reminder_plans ORDER BY rowid DESC')]

    def plan(self, identity):
        with self.lock:
            row = self.conn.execute('SELECT document FROM reminder_plans WHERE id=?', (identity,)).fetchone()
            if row is None:
                raise ValueError('提醒不存在，请重新读取')
            return json.loads(row[0])

    def _write(self, row):
        self.submission_changes.touch(('reminder',row['id']))
        self.conn.execute('INSERT OR REPLACE INTO reminder_plans VALUES(?,?)', (row['id'], json.dumps(row, ensure_ascii=False)))

    def save(self, payload, key, now, source='web', evidence='网页保存具体提醒'):
        allowed = {'id', 'version', 'content', 'at', 'repeat', 'task_id', 'action'}
        if not isinstance(payload, dict) or set(payload) - allowed:
            raise ValueError('提醒字段无效')
        if not isinstance(key, str) or not 8 <= len(key) <= 200:
            raise ValueError('缺少有效的操作标识')
        signature = json.dumps([payload, source, evidence], sort_keys=True, ensure_ascii=False)
        with self.transaction():
            if self.conn.execute('SELECT 1 FROM reminder_expired_operations WHERE key_hash=?',
                    (hashlib.sha256(key.encode()).hexdigest(),)).fetchone():
                raise ValueError('操作标识已过期，请刷新后核对现有提醒')
            old_op = self.conn.execute('SELECT signature,result FROM reminder_operations WHERE key=?', (key,)).fetchone()
            if old_op:
                if json.loads(old_op['result']).get('expired'):
                    raise ValueError('操作标识已过期，请刷新后核对现有提醒')
                if old_op['signature'] != signature:
                    raise ValueError('操作标识已用于其他请求')
                return json.loads(old_op['result'])
            old = self.plan(payload['id']) if payload.get('id') else None
            if old and (type(payload.get('version')) is not int or old['version'] != payload['version']):
                raise ValueError('提醒已改变，请重新读取后操作')
            action = payload.get('action', 'save')
            if action not in {'save', 'pause', 'resume', 'cancel'} or (not old and action != 'save'):
                raise ValueError('提醒操作无效')
            row = dict(old or {'id': uuid4().hex, 'created': now, 'version': 0})
            if action == 'save':
                content = payload.get('content')
                if not isinstance(content, str) or not content.strip() or len(content) > 1000:
                    raise ReminderValidationError('提醒内容须为1到1000字', 'content')
                at, repeat = timestamp(payload.get('at')), payload.get('repeat', 'once')
                same_schedule = bool(old and at == timestamp(old['at']) and repeat == old['repeat'])
                if repeat not in {'once', 'daily', 'weekly'}:
                    raise ReminderValidationError('请选择单次、每天或每周的重复规则', 'repeat')
                if at <= now and not same_schedule:
                    raise ReminderValidationError('提醒时间已过去，请选择未来时间', 'at')
                task_id = payload.get('task_id', old.get('task_id') if old else None)
                if task_id is not None and (type(task_id) is not int or task_id <= 0):
                    raise ReminderValidationError('关联待办编号无效，请重新选择', 'task_id')
                if source not in {'web', 'qq_direct', 'qq_confirm'}:
                    raise ValueError('独立提醒需要用户明确授权')
                row.update(content=content.strip(), task_id=task_id)
                if not same_schedule:
                    row.pop('archived_at', None)
                    row.update(at=iso(at), repeat=repeat, next_at=at,
                               state='paused' if old and old['state'] == 'paused' else 'active',
                               source=source, evidence=evidence, all_day=True)
            elif action == 'resume':
                if row['state'] == 'cancelled':
                    raise ValueError('已取消的提醒请重新新建')
                due = next_after(timestamp(row['at']), row['repeat'], now)
                if due is None:
                    raise ReminderValidationError('单次提醒时间已过，请编辑新的时间', 'at')
                row.update(state='active', next_at=due)
                row.pop('archived_at', None)
            else:
                row['state'] = 'paused' if action == 'pause' else 'cancelled'
                if action == 'cancel':
                    row['archived_at'] = now
            row.update(version=row['version'] + 1, updated=now)
            self._write(row)
            if row['state'] in TERMINAL_STATES:
                self._record_archive(row)
            result = {'ok': True, 'saved': True, 'reminder': row}
            self.conn.execute('INSERT INTO reminder_operations VALUES(?,?,?)', (key, signature, json.dumps(result, ensure_ascii=False)))
            return result

    def _record_archive(self, row):
        if row['state'] == 'completed' and self.conn.execute(
                "SELECT 1 FROM reminder_history WHERE json_extract(document,'$.reminder_id')=? "
                "AND json_extract(document,'$.due')=? AND json_extract(document,'$.status')<>'cancelled' LIMIT 1",
                (row['id'],archive_time(row))).fetchone():
            return
        event = archive_event(row)
        self.conn.execute('INSERT OR IGNORE INTO reminder_history VALUES(?,?,?)',
            (event['key'],json.dumps(event,ensure_ascii=False),event['due']))

    def settle(self, event, status, now, *, retention_now=None):
        if status not in {'confirmed', 'unknown', 'failed', 'missed'}:
            return
        with self.transaction():
            stored = self.conn.execute('SELECT document FROM reminder_plans WHERE id=?', (event['reminder_id'],)).fetchone()
            if stored is None:
                return
            row = json.loads(stored[0])
            if event['due'] > (now if retention_now is None else retention_now)-HISTORY_SECONDS:
                self.conn.execute('INSERT OR IGNORE INTO reminder_history VALUES(?,?,?)',
                    (event['key'], json.dumps({**event, 'status': status}, ensure_ascii=False), now))
            if (row.get('next_at') == event['due']
                    and (row['version'] == event['version'] or status in {'confirmed', 'unknown'})):
                due = next_after(timestamp(row['at']), row['repeat'], max(now, event['due']))
                row.update(next_at=due, state='completed' if due is None and row['state'] == 'active' else row['state'])
                if row['state'] == 'completed':
                    row.setdefault('archived_at', event['due'])
                self._write(row)

    def prune(self, now, *, pending_ids=()):
        cutoff, removed = now-HISTORY_SECONDS, set()
        with self.transaction():
            for row in self.plans():
                if (row['state'] == 'active' and row['repeat'] == 'once'
                        and timestamp(row['at'])+60 <= now and row['id'] not in pending_ids):
                    row.update(state='completed',next_at=None,archived_at=timestamp(row['at']))
                    self._write(row)
                if row['state'] not in TERMINAL_STATES:
                    continue
                row.setdefault('archived_at', archive_time(row))
                if row['archived_at'] <= cutoff:
                    removed.add(row['id'])
                    self.submission_changes.touch(('reminder',row['id']))
                    self.conn.execute('DELETE FROM reminder_plans WHERE id=?',(row['id'],))
                else:
                    self._write(row)
                    self._record_archive(row)
            self.conn.execute("DELETE FROM reminder_history WHERE json_extract(document,'$.due')<=?",(cutoff,))
            for operation in self.conn.execute('SELECT key,signature,result FROM reminder_operations').fetchall():
                result = json.loads(operation['result'])
                reminder = result.get('reminder')
                if reminder and (reminder['id'] in removed or reminder.get('updated',reminder['created']) <= cutoff):
                    # Keep only an opaque command identity; never replay expired business data.
                    self.conn.execute('INSERT OR IGNORE INTO reminder_expired_operations VALUES(?)',
                        (hashlib.sha256(operation['key'].encode()).hexdigest(),))
                    self.conn.execute('DELETE FROM reminder_operations WHERE key=?',(operation['key'],))

    def history(self, now=None):
        with self.lock:
            rows = self.conn.execute('SELECT document FROM reminder_history '
                "WHERE (? IS NULL OR json_extract(document,'$.due')>?) ORDER BY created DESC,rowid DESC LIMIT 100",
                (now,None if now is None else now-HISTORY_SECONDS))
            events = [json.loads(r[0]) for r in rows]
            return public_history(events,now) if now is not None else events


class ReminderAssistant:
    def __init__(self, runtime):
        self.runtime, self._store = runtime, None
        self._store_lock = threading.RLock()
        self._store_closed = False
        self.next_cleanup = 0
        self.scan_lock = asyncio.Lock()
        self.prepared = {}

    @property
    def store(self):
        # Scans and QQ tools run on separate threads. Publish one fully opened
        # connection, and serialize cache resets with that same initialization.
        with self._store_lock:
            if self._store_closed or self.runtime.closed:
                raise ValueError('QQ运行时已关闭，不能打开提醒侧库')
            if self._store is None:
                self._store = ReminderStore(self.runtime.planning.preference_path, preference_identity(self.runtime.config))
            return self._store

    def close(self):
        with self._store_lock:
            if self.runtime.stopped or self.runtime.closed:
                self._store_closed = True
            if self._store is not None:
                self._store.close()
                self._store = None

    def valid(self, event):
        if not self.runtime.planning.enabled() or not self.runtime.config.enabled:
            return False
        try:
            row = self.store.plan(event['reminder_id'])
        except ValueError:
            return False
        if not (row['state'] == 'active' and row['version'] == event['version']
                and row['next_at'] == event['due'] and event['due'] <= self.runtime.now() < event['due'] + 60):
            return False
        # Content edits invalidate unsent versions, but cannot replay an instant
        # whose earlier version was already submitted or has an unknown result.
        with self.runtime.store.lock:
            submitted = self.runtime.store.conn.execute(
                "SELECT 1 FROM outbox WHERE kind='reminder' AND task_key<>? "
                "AND status IN ('in_flight','confirmed','unknown') "
                "AND json_extract(planning_context,'$.reminder_id')=? "
                "AND json_extract(planning_context,'$.due')=? LIMIT 1",
                (event['key'], event['reminder_id'], event['due'])).fetchone()
        return submitted is None

    def submission_revisions(self, event):
        return (submission_revision(self.runtime.planning.sidecar_identity,
                                    ('reminder',event['reminder_id'])),)

    async def scan(self):
        if self.scan_lock.locked():
            return
        async with self.scan_lock:
            now = self.runtime.now()
            self.prepared = {key: item for key,item in self.prepared.items() if item.expires > now}
            job = asyncio.create_task(asyncio.to_thread(self._scan))
            try:
                events = await asyncio.shield(job)
            except asyncio.CancelledError:
                await job
                raise
            # Include time waiting for the shared model lock in each deadline,
            # so a slow generation cannot hold the whole reminder batch open.
            results = await asyncio.gather(*(self._queue(event) for event in events), return_exceptions=True)
            for event, result in zip(events, results):
                if isinstance(result, asyncio.CancelledError):
                    raise result
                if isinstance(result, Exception):
                    log.error('主动提醒准备失败 reminder=%s key=%s due=%s',
                        event['reminder_id'], event['key'], event['due'],
                        exc_info=(type(result), result, result.__traceback__))

    def _ready(self, event):
        runtime = self.runtime
        if (runtime.stopped or not runtime.leader or not runtime.transport.ready
                or not runtime.store.owns(runtime.owner, runtime.now()) or not self.valid(event)):
            return False
        with runtime.store.lock:
            return runtime.store.conn.execute('SELECT 1 FROM outbox WHERE task_key=?',
                (event['key'],)).fetchone() is None

    async def _queue(self, event):
        runtime = self.runtime
        pending = self.prepared.get(event['key'])
        if pending is not None and not pending.ready(runtime.now()):
            return
        if not (await self.runtime.db_call(self._ready,event)):
            return
        attempts = await runtime.db_call(runtime.store.reminder_enqueue_attempts,event['key'],runtime.now())
        if attempts is None:
            return
        if pending is not None:
            if await pending.persist(runtime):
                self.prepared.pop(event['key'],None)
            return
        summary = '提醒你：' + event['content']
        segments = [{'type': 'text', 'data': {'text': summary}}]
        budget = min(GENERATION_SECONDS, event['due'] + 60 - runtime.now() - 5)
        if budget > 0 and attempts == 0:
            reserved = False
            try:
                async with asyncio.timeout(budget):
                    async with runtime.generate_lock:
                        if not (await self.runtime.db_call(self._ready,event)):
                            return
                        reserved = await runtime.db_call(runtime.store.reserve_reminder_generation,event['key'],
                                                        event['due']+60,runtime.owner,runtime.now())
                        if reserved:
                            query = '后台定时提醒已到点，请提醒主人：' + json.dumps({
                                'content': event['content'], 'at': event['at'], 'repeat': event['repeat'],
                                'task_id': event['task_id']}, ensure_ascii=False)
                            result = await runtime.model.generate(
                                (await self.runtime.db_call(runtime.store.conversation_history,runtime.config.history_limit)), query, reminder=True)
                            if not result.get('send', True):
                                raise ValueError('到点提醒不可静默')
                            generated, text = runtime._segments(result, '')
                            if not any(segment['type'] == 'text' and segment['data']['text'].strip()
                                       for segment in generated):
                                raise ValueError('到点提醒必须包含文字')
                            segments, summary = generated, text
            except asyncio.CancelledError:
                if reserved and not runtime.stopped:
                    try:
                        await runtime.db_call(runtime.store.cancel_reminder_reservation,event['key'],
                                              runtime.owner,runtime.now())
                    except Exception as exc:
                        log.warning('QQ取消后保留提醒标记 key=%s type=%s',event['key'],type(exc).__name__,exc_info=exc)
                raise
            except Exception:
                log.exception('主动提醒生成失败，使用原提醒内容 reminder=%s key=%s due=%s',
                    event['reminder_id'], event['key'], event['due'])
        pending = PreparedDelivery(event['key'],'reminder',segments,summary,event['due']+60,
                                   planning_context=event)
        # Keep the result before even reading SQLite again. A read failure or a
        # lost lease here must not cause another model request for this event.
        self.prepared[event['key']] = pending
        if (await self.runtime.db_call(self._ready,event)) and await pending.persist(runtime):
            self.prepared.pop(event['key'],None)

    def _scan(self):
        runtime, now = self.runtime, self.runtime.now()
        if not runtime.store.owns(runtime.owner, now):
            return []
        # Drain committed receipts regardless of the current plan/version/switch.
        # A pause or edit between delivery and this scan must not erase history.
        with runtime.store.lock:
            receipts = runtime.store.conn.execute(
                "SELECT key,value FROM planning_meta WHERE key GLOB 'reminder_receipt:*' LIMIT 100").fetchall()
        for receipt in receipts:
            result = json.loads(receipt['value'])
            self.store.settle(result['event'], result['status'], result['at'], retention_now=now)
            with runtime.store.transaction():
                runtime.store.conn.execute('DELETE FROM planning_meta WHERE key=? AND value=?',
                    (receipt['key'], receipt['value']))
        if now >= self.next_cleanup:
            from .qqbot_reminder_retention import cleanup_reminders
            cleanup_reminders(runtime.config,now,ledger_path=runtime.planning.preference_path.removesuffix('.planning'))
            self.next_cleanup = now+60
        if not runtime.planning.enabled():
            return []
        events = []
        for row in self.store.plans():
            if row['state'] != 'active' or row['next_at'] > now:
                continue
            event = reminder_event(row, row['next_at'])
            with runtime.store.lock:
                queued = runtime.store.conn.execute('SELECT status,error FROM outbox WHERE task_key=?', (event['key'],)).fetchone()
            if queued:
                if queued['status'] not in {'queued', 'in_flight'}:
                    self.store.settle(event, 'missed' if queued['error'] == 'expired' else queued['status'], now)
                continue
            if now >= event['due'] + 60:
                self.store.settle(event, 'missed', now)
                continue
            if not runtime.transport.ready:
                continue
            events.append(event)
        return sorted(events, key=lambda event: event['due'])


def reminder_event(row, due):
    return {'key': f"reminder:{row['id']}:{row['version']}:{due}", 'reminder_id': row['id'],
            'version': row['version'], 'due': due, 'at': iso(due), 'content': row['content'],
            'source': 'independent', 'repeat': row['repeat'], 'task_id': row.get('task_id'), 'all_day': True}


def overview(store, now, days=7, service=None, config=None):
    """Project real known occurrences; no invented future planning rounds."""
    from . import planning
    from .qqbot_planning import due_events, schedule_hash
    end, events, all_events = now + days * 86400, [], []
    stored_plans = store.plans()
    # Identity/version facts are complete and independent of the 100-item
    # presentation history. Derive both collections from the same row snapshot.
    reminder_states = [{'id': row['id'], 'version': row['version'], 'state': row['state']}
        for row in stored_plans]
    plans = [row for row in stored_plans if row['state'] not in TERMINAL_STATES]
    history = store.history(now)
    for row in stored_plans:
        if row['state'] in TERMINAL_STATES and archive_time(row) > now-HISTORY_SECONDS:
            if row['state'] == 'cancelled' or not any(event.get('reminder_id') == row['id']
                    and event['due'] == archive_time(row) and event['status'] != 'cancelled' for event in history):
                event = archive_event(row)
                if not any(old['key'] == event['key'] for old in history):
                    history.append(event)
    history = public_history(sorted(history,key=lambda event:event['due'],reverse=True),now)[:100]
    for row in plans:
        row['next_valid_at'] = next_after(timestamp(row['at']), row['repeat'], now)
        if row['state'] != 'active':
            continue
        due = row['next_at']
        if due < now:
            due = next_after(timestamp(row['at']), row['repeat'], now - 60)
        if due is not None and due >= now:
            all_events.append(reminder_event(row, due))
        while due is not None and due < end:
            if due >= now:
                events.append(reminder_event(row, due))
            due = next_after(timestamp(row['at']), row['repeat'], due)
    warning, truncated, planning_ids = '', False, set()
    try:
        rows = planning.list_occurrences(include_inactive=False, limit=1000)
        truncated = len(rows) >= 500
        for row in rows:
            preference = store.get(row['task_id'])
            if (row.get('task_is_active') is not False and not row.get('superseded_at')
                    and row['status'] in {'pending','in_progress','partial','deferred'}
                    and (preference['start'] or preference['end'])):
                planning_ids.add(row['task_id'])
            seen = set()
            for field in ('est_start', 'est_end', 'window_end_at'):
                if not row.get(field):
                    continue
                target = timestamp(row[field])
                for moment in (target - 300, target):
                    if moment < now:
                        continue
                    for event in due_events(row, preference, moment):
                        if event['key'] in seen:
                            continue
                        seen.add(event['key'])
                        planning_ids.add(row['task_id'])
                        projected = {**event, 'source': 'planning', 'content': row['content'],
                            'at': iso(event['due']), 'all_day': event['hard']}
                        all_events.append(projected)
                        if moment < end:
                            events.append(projected)
        if service:
            by_id = {row['id']: row for row in rows}
            for event in service.get('followups', {}).values():
                row = by_id.get(event['occurrence_id'])
                budget = service.get('followup_budget:' + str(event['occurrence_id']), {'incoming':0,'count':0})
                if (row and row['status'] in {'pending','in_progress','partial','deferred'}
                        and row.get('task_is_active') is not False and not row.get('superseded_at')
                        and event.get('incoming',0) == budget['incoming'] and budget['count'] < 2
                        and event.get('schedule_hash') == schedule_hash(row)
                        and store.get(row['task_id'])['version'] == event.get('preference_version', 0)
                        and now <= event['due']):
                    planning_ids.add(row['task_id'])
                    projected = {**event, 'source': 'followup', 'content': row['content'],
                                 'at': iso(event['due']), 'all_day': bool(event.get('confirmed_time'))}
                    all_events.append(projected)
                    if event['due'] < end:
                        events.append(projected)
    except Exception:
        log.exception('主动提醒的待办安排汇总失败')
        warning = '待办提醒暂时读取失败，当前汇总仅含可读取的提醒，请刷新重试。'
    if config is not None:
        for event in events + all_events:
            clock = datetime.fromtimestamp(event['due'], ZoneInfo(config.timezone)).strftime('%H:%M')
            start, stop = config.active_start, config.active_end
            active = start == stop or (start <= clock < stop if start < stop else clock >= start or clock < stop)
            event['blocked_by_window'] = not event['all_day'] and not active
    events.sort(key=lambda event: event['due'])
    all_events.sort(key=lambda event: event['due'])
    today = datetime.fromtimestamp(now, ZONE).date()
    today_start = datetime.fromtimestamp(now, ZONE).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    return {'plans': plans, 'reminder_states': reminder_states,
        'events': events, 'all_events': all_events, 'history': history, 'days': days,
        'server_now': iso(now), 'history_keep_seconds': HISTORY_SECONDS,
        'today_start': iso(today_start), 'today_end': iso(today_start + 86400),
        'timezone': 'Asia/Shanghai', 'warning': warning, 'planning_truncated': truncated,
        'plan_count': sum(r['state'] == 'active' and (r['repeat'] != 'once' or r['next_at'] >= now - 60) for r in plans) + len(planning_ids),
        'upcoming_count': sum(not e.get('blocked_by_window') for e in events),
        'today_count': sum(not e.get('blocked_by_window') and datetime.fromtimestamp(e['due'], ZONE).date() == today for e in events)}


def tool(name, description, properties, required=()):
    return {'type': 'function', 'function': {'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties, 'required': list(required), 'additionalProperties': False}}}


REMINDER_TOOLS = [
    tool('reminders_read', '查询独立提醒、待办提醒与未来七天安排；修改前读取，编号不能猜测。', {}),
    tool('reminder_save', '新建或完整编辑独立提醒。不创建待办。用户指令逐字引用instruction；主动建议留空等待确认。稍后提醒可沿用原内容新建单次，不改变原重复规则。', {
        'id': {'type': 'string'}, 'version': {'type': 'integer'}, 'content': {'type': 'string'},
        'at': {'type': 'string', 'description': '完整日期与时区ISO时间'},
        'repeat': {'type': 'string', 'enum': ['once','daily','weekly']}, 'task_id': {'type': 'integer'},
        'instruction': {'type': 'string'}}, ['content','at','repeat']),
    tool('reminder_control', '暂停、恢复或取消已读取的独立提醒，须引用当前明确指令。', {
        'id': {'type': 'string'}, 'version': {'type': 'integer'},
        'action': {'type': 'string', 'enum': ['pause','resume','cancel']}, 'instruction': {'type': 'string'}}, ['id','version','action','instruction']),
    tool('reminder_confirm', '用户明确同意刚才具体提醒方案后执行；仅确认对应方案。', {}),
]


class ReminderTools:
    def __init__(self, turn):
        self.turn, self.read = turn, {}

    def call(self, name, args):
        from .qqbot_planning import CONFIRM
        turn, runtime = self.turn, self.turn.service.runtime
        if turn.cancelled or runtime.stopped or runtime.closed:
            raise ValueError('本次QQ工具调用已取消')
        store, now = runtime.reminders.store, runtime.now()
        if name == 'reminders_read':
            result = overview(store, now, service=turn.service, config=runtime.config)
            result['reference'] = turn.service.get('reminder_reference')
            self.read = {r['id']: r for r in result['plans']}
            return result
        if turn.cancelled or turn.background and (name != 'reminder_save' or args.get('instruction')):
            raise ValueError('后台不能创建或修改独立提醒，请先向用户提出具体方案')
        source, evidence = 'qq_direct', args.get('instruction', '')
        if name == 'reminder_confirm':
            if turn.service.get('latest_proposal_kind', 'reminder') != 'reminder':
                raise ValueError('最近提出的是待办方案，不能用本次确认执行旧提醒方案')
            proposal = turn.service.get('reminder_proposal')
            if not CONFIRM.fullmatch(turn.query.strip()) or not proposal or now - proposal['created'] > 3600:
                raise ValueError('没有可确认的具体提醒方案，请重新说明')
            payload, key = proposal['payload'], proposal['key']
            source, evidence = 'qq_confirm', proposal['evidence']
        else:
            payload = {k: v for k, v in args.items() if k != 'instruction'}
            if payload.get('id') and (payload['id'] not in self.read or self.read[payload['id']]['version'] != payload.get('version')):
                raise ValueError('请先读取并明确选择要修改的提醒及版本')
            if payload.get('id'):
                row = self.read[payload['id']]
                reference = turn.service.get('reminder_reference', {})
                named = [r for r in self.read.values() if r['content'] in turn.query]
                if (payload['id'] not in turn.query and not (len(named) == 1 and named[0]['id'] == payload['id'])
                        and not (reference.get('id') == payload['id'] and now - reference.get('at', 0) < 86400 and not named)):
                    raise ValueError('当前输入未明确对应提醒，有多个候选时请追问')
            if payload.get('task_id') is not None:
                from . import planning
                planning.get_task(payload['task_id'])
            if name == 'reminder_control':
                words = {'pause':'暂停|先停', 'resume':'恢复|继续|开启', 'cancel':'取消|删除|别再|不用再|不要再|不需要.*提醒'}[payload['action']]
                authorized = explicit_instruction(turn.query, evidence) and bool(re.search(words, evidence))
                if payload['action'] == 'cancel':
                    authorized = (isinstance(evidence,str) and bool(evidence) and evidence in turn.query
                        and bool(re.search(words,evidence))
                        and not re.search(r'如果|假如|例如|比如|他说|她说|备注|笔记|[“”「」"<>]|吗|是否|能不能',turn.query))
            else:
                authorized = confirmed_time(turn, args['at'], evidence)
                prior = self.read.get(payload.get('id'))
                unchanged_time = bool(prior and payload['repeat'] == prior['repeat']
                    and timestamp(payload['at']) in {timestamp(prior['at']), prior.get('next_at')})
                content_edit = (unchanged_time and explicit_instruction(turn.query, evidence)
                    and bool(re.search(r'修改|改成|改为|内容|改一下', evidence)))
                authorized = authorized or content_edit
                if content_edit:
                    payload['at'] = prior['at']
                if authorized and not content_edit and (
                        re.search(r'再(?:提醒|通知|叫我)|(?:稍后|晚点).*(?:提醒|通知|叫我)', turn.query)
                        or not re.search(r'提醒|通知|叫我', evidence) and not payload.get('id')):
                    self._snooze(payload, now)
                if payload['repeat'] == 'daily' and not content_edit:
                    authorized = authorized and bool(re.search('每天|每日|天天', evidence))
                if payload['repeat'] == 'weekly' and not content_edit:
                    authorized = authorized and bool(re.search('每周|每星期|每礼拜', evidence))
            key = 'qq-reminder:' + hashlib.sha256(json.dumps([turn.identity, name, payload], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
            if not authorized:
                if name == 'reminder_control':
                    raise ValueError('请明确说明要操作哪条提醒以及暂停、恢复或取消')
                # A proposal is never executable until a new owner turn confirms it.
                if evidence:
                    raise ValueError('当前输入未明确授权这个提醒时间，请追问或提出具体方案')
                turn.service.put('reminder_proposal', {'payload': payload, 'key': key,
                    'created': now, 'evidence': json.dumps(payload, ensure_ascii=False)})
                turn.service.put('latest_proposal_kind', 'reminder')
                return {'ok': True, 'saved': False, 'requires_confirmation': True, 'proposal': payload}
        result = store.save(payload, key, now, source, evidence)
        turn.service.put('reminder_reference', {'id': result['reminder']['id'], 'at': now})
        return result

    def _snooze(self, payload, now):
        if payload.get('id') or payload['repeat'] != 'once':
            raise ValueError('稍后提醒须新建单次安排，不传原计划ID，原计划和重复规则保持')
        turn, store = self.turn, self.turn.service.runtime.reminders.store
        plans = store.plans()
        explicit_ids = {value.lower() for value in re.findall(r'(?<![0-9A-Za-z])[0-9a-fA-F]{32}(?![0-9A-Za-z])', turn.query)}
        named = [row for row in plans if row['content'] in turn.query]
        if explicit_ids:
            if len(explicit_ids) != 1:
                raise ValueError('请仅指定一条要稍后提醒的编号')
            prior = next((row for row in plans if row['id'] in explicit_ids), None)
            if prior is None:
                raise ValueError('指定的提醒编号不存在，请重新读取')
            if named and not any(row['id'] == prior['id'] for row in named):
                raise ValueError('提醒编号与本轮明确标题不一致，请核对对象')
        elif len(named) > 1:
            raise ValueError('有多个候选提醒，请先明确要稍后提醒哪一条')
        elif named:
            prior = named[0]
        elif payload['content'] and payload['content'] in turn.query:
            # The owner supplied the full subject, so no earlier reminder is needed.
            return
        else:
            reference = turn.service.get('reminder_reference') or {}
            if not reference.get('id') or now - reference.get('at', 0) >= 86400:
                raise ValueError('没有明确的提醒对象，请先询问要稍后提醒什么')
            prior = store.plan(reference['id'])
        if payload['content'] != prior['content'] or payload.get('task_id', prior.get('task_id')) != prior.get('task_id'):
            raise ValueError('稍后提醒须沿用对应提醒的内容和关联对象')
        payload.setdefault('task_id', prior.get('task_id'))


def explicit_instruction(query, instruction):
    return (isinstance(instruction, str) and bool(instruction) and instruction in query
            and not re.search(r'不要|不想|不需要|不许|不能|如果|假如|例如|比如|他说|她说|备注|笔记|[“”「」"<>]|吗|是否|能不能', query))


def chinese_number(word):
    if word.isdigit():
        return int(word)
    digits = dict(zip('零〇一二两三四五六七八九', (0,0,1,2,2,3,4,5,6,7,8,9)))
    if '十' in word:
        left, right = word.split('十', 1)
        return digits.get(left, 1) * 10 + digits.get(right, 0)
    return digits.get(word)


def confirmed_time(turn, at, instruction):
    """Authorize only a time expression in the current owner input, never model flags."""
    if turn.background or not explicit_instruction(turn.query, instruction):
        return False
    reference = turn.service.get('reminder_reference') or turn.service.get('reference') or {}
    if not re.search(r'提醒|通知|叫我', instruction) and turn.service.runtime.now() - reference.get('at',0) >= 86400:
        return False
    # Relative seconds/minutes/hours are checked against the actual turn clock.
    due, now = timestamp(at), turn.started_at
    number = r'(?:\d+|[零〇一二两三四五六七八九十]+|半)'
    relative = re.search(rf'({number})\s*(?:个)?(秒|分钟|小时|天)\s*(?:后|以后|之后)', instruction)
    if relative is None:
        relative = re.search(rf'(?:再)?过\s*({number})\s*(?:个)?(秒|分钟|小时|天)', instruction)
    if relative:
        value = 0.5 if relative[1] == '半' else chinese_number(relative[1])
        if value is None:
            return False
        delta = value * {'秒':1,'分钟':60,'小时':3600,'天':86400}[relative[2]]
        return abs(due - now - delta) <= min(30, max(2, delta * 0.02))
    local = datetime.fromtimestamp(due, ZONE)
    clock = re.search(rf'({number})\s*(?:[:：]|点|时)\s*(一刻|三刻|{number})?', instruction)
    if not clock:
        return False
    hour = chinese_number(clock[1])
    if hour is None or hour > 23:
        return False
    if hour == 12 and re.search('凌晨|午夜|半夜|晚上|今晚', instruction):
        hour = 0
    elif re.search('下午|晚上|今晚', instruction) and hour < 12:
        hour += 12
    minute = {'半':30,'一刻':15,'三刻':45}.get(clock[2]) if clock[2] in {'半','一刻','三刻'} else chinese_number(clock[2] or '0')
    if local.hour != hour or local.minute != minute:
        return False
    current = datetime.fromtimestamp(now, ZONE).date()
    if '后天' in instruction:
        return local.date() == current + timedelta(days=2)
    if '明天' in instruction or '明早' in instruction or '明晚' in instruction:
        return local.date() == current + timedelta(days=1)
    if re.search('每天|每日|天天|每周|每星期|每礼拜', instruction):
        if re.search('每周|每星期|每礼拜', instruction):
            day = re.search(r'(?:每周|每星期|每礼拜)([一二三四五六日天])', instruction)
            if not day or local.weekday() != '一二三四五六日'.index(day[1].replace('天','日')):
                return False
        return 0 <= (local.date() - current).days <= 7
    date = re.search(r'(\d{4})[-年](\d{1,2})[-月](\d{1,2})', instruction)
    if date:
        return local.strftime('%Y-%m-%d') == f'{int(date[1]):04}-{int(date[2]):02}-{int(date[3]):02}'
    return local.date() in {current, current + timedelta(days=1)}

"""Note-only snapshots and atomic saves, independent of the maintenance mutex."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
from datetime import date
from uuid import UUID

from . import planning_common as common, planning_cycles as cycles
from . import planning_detail_edit as detail, planning_generation as generation
from . import planning_runtime as runtime, planning_tasks as tasks
from .config import cfg
from .planning_domain import planning_cycle_at


def _rpc(client, name, params):
    try:
        return client.rpc(name, params).execute().data
    except Exception as exc:
        if common._is_rpc_concurrency_rejection(exc):
            raise common.ConcurrencyRejected('concurrent_modified',
                '待办或生效范围已改变，请重读生效范围；草稿已保留', 409) from exc
        code = getattr(exc, 'sqlstate', None) or getattr(exc, 'code', None)
        if code in ('PN404', 'PN422', 'PN400'):
            status = {'PN404': 404, 'PN422': 422, 'PN400': 400}[code]
            raise common.PlanningError('not_found' if status == 404 else 'invalid_transition',
                                       '待办不存在或已不可编辑，请刷新后重试', status) from exc
        raise


def _sign(data):
    value = base64.urlsafe_b64encode(json.dumps(data, separators=(',', ':')).encode()).decode()
    signature = hmac.new(cfg.GATEWAY_TOKEN.encode(), value.encode(), hashlib.sha256).hexdigest()
    return value + '.' + signature


def _verify(token, task_id, occurrence_id):
    try:
        if not isinstance(token, str) or len(token) > 2048:
            raise ValueError('invalid token')
        value, signature = token.split('.')
        expected = hmac.new(cfg.GATEWAY_TOKEN.encode(), value.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError('invalid signature')
        data = json.loads(base64.urlsafe_b64decode(value))
        if data['task_id'] != task_id or data['occurrence_id'] != occurrence_id:
            raise ValueError('different selection')
        if not isinstance(data['snapshot'], str) or len(data['snapshot']) != 64:
            raise ValueError('invalid snapshot')
        common._parse_dt(data['before'], 'note_context_deadline')
        return data
    except (ValueError, TypeError, AttributeError, KeyError) as exc:
        raise common.ConcurrencyRejected('concurrent_modified',
            '备注编辑范围已失效，请重读生效范围；草稿已保留', 409) from exc


def _maintenance(raw, now):
    task = raw['task']
    configured, transition, absorbed = cycles._parse_boundary_state(
        raw['settings'].get(common.PLANNING_BOUNDARY_STATE_KEY), now)
    cycle = planning_cycle_at(now, configured, transition)
    before = cycle.end
    if not task.get('is_active') or task.get('refresh_mode') not in common._FIXED_EXPIRING_MODES:
        return False, before
    rows = raw['maintenance']
    carry = any(r.get('round_key') and r.get('display_cycle_date')
                and date.fromisoformat(r['display_cycle_date']) < cycle.key for r in rows)
    if task.get('refresh_enabled') is False:
        return carry, before
    events = generation._fixed_rounds(task, cycle, now, configured, transition, absorbed)
    through = task.get('refresh_generated_through')
    missing = task.get('time_mode') != 'explicit' and any(
        not through or day > date.fromisoformat(through) for day, _ in events)
    expires = [common._parse_dt(r['fixed_expires_at'], 'fixed_expires_at') for r in rows
               if r.get('source') == 'schedule' and r.get('fixed_due_at') and r.get('fixed_expires_at')]
    if events:
        following = generation._following_fixed_event(task, *events[-1], configured, transition, absorbed)
        if following:
            before = min(before, following)
    elif task.get('refresh_anchor_at'):
        before = min(before, common._parse_dt(task['refresh_anchor_at'], 'refresh_anchor_at'))
    if expires:
        before = min(before, min(expires))
    return carry or missing or any(value <= now for value in expires), before


def get_context(task_id: int, occurrence_id: int | None = None, now=None):
    now = now or runtime._now()
    client = runtime._require_client()
    params = {'p_task_id': task_id, 'p_occurrence_id': occurrence_id}
    raw = _rpc(client, 'planning_note_read', params)
    reconcile, before = _maintenance(raw, now)
    if reconcile:
        # The common path never takes the global mutex. Genuine lifecycle debt
        # retains the established reconciliation protocol; re-read after waiting
        # so another maintainer's work or a rule edit cannot become stale input.
        with runtime._maintenance_lock:
            raw = _rpc(client, 'planning_note_read', params)
            reconcile, before = _maintenance(raw, now)
            if reconcile:
                tasks._close_out_recurrence_before_switch(client, raw['task'], now)
                raw = _rpc(client, 'planning_note_read', params)
        reconcile, before = _maintenance(raw, now)
        if reconcile:
            raise common.ConcurrencyRejected('concurrent_modified', '待办轮次正在更新，请重试读取；草稿已保留', 409)
    scope = detail._scope(raw['occurrences'])
    selected = next((r for r in raw['occurrences'] if r['id'] == raw['occurrence_id']), None)
    scope['name'] = ('current_and_future' if selected['status'] in common.OPEN_STATUSES else 'future') \
        if selected and selected.get('phase') else scope['text']
    result = detail._result({**raw, 'scope': scope}, now)
    result.update(occurrence_id=raw['occurrence_id'], note_only=True, token=_sign({
        'task_id': task_id, 'occurrence_id': raw['occurrence_id'],
        'snapshot': raw['snapshot'], 'before': common._iso(before),
    }))
    return result


def command(task_id: int, payload, *, idempotency_key: str | None, now=None):
    if not isinstance(payload, dict) or set(payload) != {'occurrence_id', 'token', 'changes'} \
            or not isinstance(payload['changes'], dict) or set(payload['changes']) != {'note'}:
        raise common.PlanningError('invalid_payload', '此入口只接受备注修改', 400)
    occurrence_id = payload['occurrence_id']
    if occurrence_id is not None and (type(occurrence_id) is not int or occurrence_id < 1):
        raise common.PlanningError('invalid_payload', '当前轮次身份无效', 400)
    try:
        key = str(UUID(idempotency_key))
    except (ValueError, TypeError, AttributeError) as exc:
        raise common.PlanningError('invalid_payload', '需要有效的 Idempotency-Key', 400) from exc
    note = tasks.validate_task_payload(payload['changes'], partial=True)['note']
    token = _verify(payload['token'], task_id, occurrence_id)
    now = now or runtime._now()
    raw = _rpc(runtime._require_client(), 'planning_note_command', {
        'p_task_id': task_id, 'p_occurrence_id': occurrence_id, 'p_snapshot': token['snapshot'],
        'p_valid_before': token['before'], 'p_note': note, 'p_request_key': key,
        'p_intent': {'task_id': task_id, **payload}, 'p_now': common._iso(now),
    })
    return detail._result(raw, now)

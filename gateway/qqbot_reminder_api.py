"""Admin reminder CRUD and a bounded projection of upcoming notifications."""
import asyncio
import json
import logging
from pathlib import Path
import sqlite3
import time

from starlette.responses import JSONResponse
from starlette.routing import Route

from . import planning
from .planning_api import _authorized
from .qqbot_planning_state import preference_identity
from .qqbot_reminders import ReminderStore, ReminderValidationError, overview, iso
from .qqbot_reminder_retention import HISTORY_SECONDS, public_history

log = logging.getLogger('gateway.qqbot.reminder_api')


class LedgerView:
    """Read an existing ledger while QQ is off; never create or recover it."""
    def __init__(self, config):
        self.config = config

    def get(self, key, default=None):
        path = Path(self.config.store_path)
        if not path.exists():
            return default
        connection = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=5)
        try:
            scope = connection.execute("SELECT value FROM meta WHERE key='scope'").fetchone()
            if not scope or scope[0] != preference_identity(self.config):
                raise ValueError('QQ账本身份不匹配')
            exists = connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='planning_meta'").fetchone()
            if not exists:
                return default
            row = connection.execute('SELECT value FROM planning_meta WHERE key=?', (key,)).fetchone()
            return json.loads(row[0]) if row else default
        finally:
            connection.close()

    def history(self, now=None):
        path = Path(self.config.store_path)
        if not path.exists():
            return []
        connection = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=5)
        connection.row_factory = sqlite3.Row
        try:
            scope = connection.execute("SELECT value FROM meta WHERE key='scope'").fetchone()
            if not scope or scope[0] != preference_identity(self.config):
                raise ValueError('QQ账本身份不匹配')
            columns = {r['name'] for r in connection.execute('PRAGMA table_info(outbox)')}
            if 'planning_context' not in columns:
                return []
            rows = connection.execute("SELECT planning_context,summary,status,created,error FROM outbox "
                "WHERE kind IN ('planning','reminder') AND planning_context IS NOT NULL "
                "AND (? IS NULL OR json_extract(planning_context,'$.due')>?) ORDER BY id DESC LIMIT 100",
                (now,None if now is None else now-HISTORY_SECONDS)).fetchall()
            result = []
            for row in rows:
                event = json.loads(row['planning_context'])
                result.append({**event, 'at': iso(event['due']), 'content': row['summary'],
                    'status': 'missed' if row['error'] == 'expired' else row['status'],
                    'error': row['error'], 'source': event.get('source', 'planning')})
            return public_history(result,now) if now is not None else result
        finally:
            connection.close()


async def reminders(request):
    headers = {'Cache-Control': 'no-store'}
    if not _authorized(request):
        return JSONResponse({'error': '未登录或令牌无效'}, status_code=401, headers=headers)
    manager = getattr(request.app.state, 'qqbot_settings', None)
    if manager is None or manager.read_error:
        return JSONResponse({'error': 'QQ配置尚未就绪，请先配置QQ通道'}, status_code=503, headers=headers)
    try:
        config = manager.config(manager.flags)
        runtime = getattr(manager, 'runtime', None)
        running = runtime is not None and not runtime.stopped
        body = None
        if request.method != 'GET':
            raw = await request.body()
            if len(raw) > 16384:
                raise ValueError('提醒请求过长')
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError('提醒请求必须为对象')
            if request.method == 'PATCH':
                if body.get('id') not in (None, request.path_params['reminder_id']):
                    raise ValueError('提醒编号不一致')
                body['id'] = request.path_params['reminder_id']
            elif body.get('id'):
                raise ValueError('修改提醒请使用对应提醒地址')
            if body.get('task_id') is not None:
                task = await asyncio.to_thread(planning.get_task, body['task_id'])
                if not task.get('is_active'):
                    raise ValueError('关联待办已失效')
        days = int(request.query_params.get('days', '7'))
        if not 1 <= days <= 30:
            raise ValueError('查询范围须为1到30天')

        def run():
            store = ReminderStore(config.store_path + '.planning', preference_identity(config))
            try:
                if body is not None:
                    return store.save(body, request.headers.get('Idempotency-Key', ''), time.time())
                now = time.time()
                result = overview(store, now, days, runtime.planning if running else LedgerView(config), config=config)
                try:
                    history = {event['key']: event for event in LedgerView(config).history(now)}
                    history.update({event['key']: event for event in result['history']})
                    result['history'] = public_history(sorted(history.values(),
                        key=lambda event: event['due'], reverse=True),now)[:100]
                except Exception:
                    log.exception('主动提醒发送记录读取失败')
                    result['warning'] += ' 待办发送记录暂时读取失败，请刷新重试。'
                result['enabled'] = bool(manager.flags['enabled'] and config.planning_enabled and not config.planning_paused)
                result['connected'] = bool(running and runtime.transport.ready)
                result['active_window'] = f'{config.active_start}–{config.active_end}'
                return result
            finally:
                store.close()

        result = await asyncio.to_thread(run)
        return JSONResponse(result, headers=headers)
    except planning.PlanningError as exc:
        return JSONResponse({'error': str(exc)}, status_code=exc.status_code, headers=headers)
    except ReminderValidationError as exc:
        return JSONResponse({'error': str(exc), 'error_code': 'reminder_validation',
            'details': {'field': exc.field}}, status_code=400, headers=headers)
    except (ValueError, TypeError, OverflowError) as exc:
        return JSONResponse({'error': str(exc)}, status_code=409 if '已改变' in str(exc) or '操作标识已' in str(exc) else 400, headers=headers)
    except Exception:
        log.exception('主动提醒接口失败 method=%s', request.method)
        return JSONResponse({'error': '提醒读取或保存结果未确认，请重新读取核实'}, status_code=503, headers=headers)


reminder_routes = [Route('/admin/api/qqbot/reminders', reminders, methods=['GET','POST']),
    Route('/admin/api/qqbot/reminders/{reminder_id:str}', reminders, methods=['PATCH'])]

"""Authenticated dashboard access to persistent task-level QQ preferences."""
import asyncio
import logging
import time

from starlette.responses import JSONResponse
from starlette.routing import Route

from . import planning
from .planning_api import _authorized
from .qqbot_planning_state import PlanningPreferences, preference_identity

log = logging.getLogger('gateway.qqbot.planning_api')


async def task_reminders(request):
    headers = {'Cache-Control': 'no-store'}
    if not _authorized(request):
        return JSONResponse({'error': '未登录或令牌无效'}, status_code=401, headers=headers)
    manager = getattr(request.app.state, 'qqbot_settings', None)
    if manager is None:
        return JSONResponse({'error': 'QQ配置服务未就绪'}, status_code=503, headers=headers)
    try:
        task_id = request.path_params['task_id']
        task = await asyncio.to_thread(planning.get_task, task_id)
        if not task.get('is_active'):
            raise ValueError('该待办已删除，不能设置提醒')
        config = manager.config(manager.flags)
        payload = await request.json() if request.method == 'PUT' else None

        def run():
            preferences = PlanningPreferences(config.store_path + '.planning', preference_identity(config))
            try:
                return preferences.save(task_id, payload, time.time()) if request.method == 'PUT' else preferences.get(task_id)
            finally:
                preferences.close()

        result = await asyncio.to_thread(run)
        running = getattr(manager,'runtime',None)
        result['delivery'] = (await running.db_call(running.planning.task_status,task_id) if running is not None and not running.stopped
            else {'message':'QQ未运行，恢复连接后按有效设置提醒','status':None,'next_at':None})
        return JSONResponse(result, headers=headers)
    except planning.PlanningError as exc:
        return JSONResponse({'error': str(exc)}, status_code=exc.status_code, headers=headers)
    except ValueError as exc:
        return JSONResponse({'error': str(exc)}, status_code=409 if '已改变' in str(exc) else 400, headers=headers)
    except Exception:
        log.exception('待办QQ提醒设置失败 task=%s method=%s', request.path_params['task_id'], request.method)
        return JSONResponse({'error': '提醒设置暂时不可用，请检查QQ配置与持久化存储'}, status_code=503, headers=headers)


planning_qq_routes = [Route('/admin/api/planning/tasks/{task_id:int}/qq-reminders', task_reminders, methods=['GET', 'PUT'])]

"""Local 10.26 acceptance page: real planning APIs, disposable PostgreSQL."""
import json
import logging
import os
from datetime import timedelta
from pathlib import Path
from unittest import mock
from uuid import uuid4

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from gateway import config, db, planning, planning_commands, planning_detail_edit as edit
from gateway import planning_runtime as runtime
from gateway.planning_api import planning_api_routes
from tests.test_planning_phase1r_pgserver_integration import PlanningInvariantsOnPostgresTests as Fixture
from tests.support.planning_goal_sql import GoalSqlClient

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT/'tests/planning-visual-order-20261026'
TOKEN = 'local-visual-order-preview'
log = logging.getLogger('preview.planning_visual_order')


def main():
    import uvicorn
    config.cfg.SUPABASE_URL = ''
    os.environ['QIGATEWAY_PG_PLANNING_TEST'] = '1'
    Fixture.setUpClass()
    client = GoalSqlClient(Fixture.conn)
    now = runtime._now().replace(hour=8, minute=0, second=0, microsecond=0)
    patches = [mock.patch.object(runtime, 'get_client', return_value=client),
               mock.patch.object(db, 'get_client', return_value=client),
               mock.patch.object(runtime, '_now', return_value=now),
               mock.patch.object(config.cfg, 'GATEWAY_TOKEN', TOKEN)]
    try:
        for patch in patches:
            patch.start()
        Fixture.conn.execute("set timezone='Asia/Shanghai'")
        Fixture.conn.execute('truncate planning_task,planning_occurrence restart identity cascade')
        Fixture.conn.execute("insert into app_settings(key,value) values ('planning.auto_recompute_enabled','false') on conflict(key) do update set value=excluded.value")
        ids = {}
        for index, (key, title, kind) in enumerate([
            ('first','整理网关前端改版思路','daily'),
            ('later','阅读二十分钟，记下新的想法','daily'),
            ('earlier','练习书法与整理字帖','daily'),
            ('parked','整理本周笔记与备忘录','weekly'),
            ('idle','有空时挑一张新的桌面壁纸','idle'),
        ]):
            body = {'content':title,'task_type':kind,'estimated_minutes':30,
                    **({'weekdays':[now.weekday()]} if kind=='weekly' else {})}
            task = planning.create_task(body, now)
            occurrence = Fixture.conn.execute('select id from planning_occurrence where task_id=%s', (task['id'],)).fetchone()[0]
            Fixture.conn.execute('update planning_occurrence set sort_order=%s where id=%s', (index,occurrence))
            ids[key] = {'task':task['id'],'occurrence':occurrence}
            if key in ('earlier','later'):
                planning_commands.occurrence_command(occurrence, {'status':'in_progress','request_key':str(uuid4())},
                                                    now-timedelta(minutes=10 if key=='earlier' else 5))
            if key=='parked':
                ctx = edit.get_context(task['id'],occurrence,now)
                edit.command(task['id'], {'occurrence_id':occurrence,'token':ctx['token'],'parked':True},
                             idempotency_key=str(uuid4()),now=now)
        async def auth(request):
            ok = request.headers.get('authorization') == 'Bearer '+TOKEN
            return JSONResponse({'authenticated':ok},status_code=200 if ok else 401)
        async def health(request):
            return JSONResponse({'status':'isolated local preview'})
        async def admin(request):
            html = (ROOT/'admin/index.html').read_text(encoding='utf-8')
            html = html.replace('<head>', "<head><script>localStorage.setItem('qi-token','"+TOKEN+"');</script>")
            html = html.replace('</body>', '<div style="position:fixed;right:18px;bottom:14px;pointer-events:none;font:12px sans-serif">本地隔离预览 · 待办排程视觉优化</div></body>')
            return HTMLResponse(html,headers={'Cache-Control':'no-store'})
        async def empty(request):
            return JSONResponse([])
        async def stop(request):
            if request.headers.get('authorization') != 'Bearer '+TOKEN:
                return JSONResponse({},status_code=401)
            server.should_exit = True
            return JSONResponse({'stopping':True})
        app = Starlette(routes=[Route('/health',health),Route('/status',health),Route('/admin/',admin),
            Route('/admin/api/auth',auth),*planning_api_routes,Route('/admin/api/memo/tags',empty),
            Route('/__local/stop',stop,methods=['POST']),Mount('/admin',StaticFiles(directory=ROOT/'admin',html=True))])
        OUTPUT.mkdir(exist_ok=True)
        (OUTPUT/'fixture.json').write_text(json.dumps({'ids':ids,'token':TOKEN,'now':now.isoformat(),
            'url':'http://127.0.0.1:8030/admin/#/planning'},ensure_ascii=False),encoding='utf-8')
        server = uvicorn.Server(uvicorn.Config(app,host='127.0.0.1',port=8030,log_level='warning',timeout_graceful_shutdown=3))
        log.info('isolated_visual_order_preview_ready',extra={'port':8030})
        server.run()
    finally:
        try:
            if Fixture.conn is not None:
                Fixture.conn.close()
                Fixture.conn = None
            if Fixture.server is not None:
                from pgserver._commands import pg_ctl
                pg_ctl(['-w','-m','fast','-t','10','stop'],pgdata=Fixture.pgdata,
                       user=Fixture.server.system_user,timeout=15)
                Fixture.server.cleanup_mode = None
            Fixture.tearDownClass()
        finally:
            for patch in reversed(patches):
                patch.stop()


if __name__=='__main__':
    logging.basicConfig(level=logging.INFO)
    try:
        main()
    except Exception:
        log.exception('isolated_visual_order_preview_failed')
        raise

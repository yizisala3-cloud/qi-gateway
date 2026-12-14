"""Persist dashboard switches and daily limits; identities stay in the environment."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
import time
from dataclasses import replace
from pathlib import Path

from starlette.responses import JSONResponse
from starlette.routing import Route

from .qqbot import QQRuntime
from .qqbot_config import (QQConfig, _flag, _number, active_time,
                           DEFAULT_TIMEZONE, DEFAULT_ACTIVE_START, DEFAULT_ACTIVE_END)

log = logging.getLogger('gateway.qqbot.settings')


class SettingsError(Exception):
    def __init__(self,message,status=503):
        super().__init__(message)
        self.status = status


def _daily_limit(value):
    if type(value) is not int or not 1 <= value <= 100:
        raise ValueError('每日主动消息上限必须是1到100之间的整数。')
    return value


class QQSettings:
    def __init__(self, app, client, *, env=None, path=None, runtime_factory=QQRuntime):
        self.app,self.client = app,client
        self.env = dict(os.environ if env is None else env)
        self.path = Path(path or self.env.get('QQBOT_SETTINGS_PATH') or 'data/qqbot-settings.json')
        self.runtime_factory = runtime_factory
        self.runtime = None
        self.lock = asyncio.Lock()
        self.closing = False
        self.retention_task = None
        self.read_error = ''
        self.apply_error = ''
        self.source = 'environment'
        self.flags = {'enabled':False,'proactive_enabled':False,'planning_enabled':False,'planning_paused':False,'daily_limit':3,
            'active_start':self.env.get('QQBOT_ACTIVE_START','').strip() or DEFAULT_ACTIVE_START,
            'active_end':self.env.get('QQBOT_ACTIVE_END','').strip() or DEFAULT_ACTIVE_END}
        try:
            if self.path.exists():
                if self.path.stat().st_size>4096:
                    raise ValueError('settings_file_too_large')
                flags = json.loads(self.path.read_text(encoding='utf-8'))
                if (not isinstance(flags,dict) or not {'enabled','proactive_enabled'} <= set(flags) <= set(self.flags)
                        or any(not isinstance(flags[key],bool) for key in ('enabled','proactive_enabled'))
                        or any(type(flags[key]) is not bool for key in ('planning_enabled','planning_paused') if key in flags)
                        or (flags['proactive_enabled'] and not flags['enabled'])):
                    raise ValueError('invalid_settings_file')
                flags['daily_limit'] = (_daily_limit(flags['daily_limit']) if 'daily_limit' in flags
                    else _number(self.env,'QQBOT_DAILY_LIMIT',3,1,100))
                for key in ('active_start','active_end'):
                    if key in flags:
                        active_time(flags[key],end=key=='active_end')
                self.flags.update(flags)
                self.source = 'file'
            else:
                enabled = _flag(self.env,'QQBOT_ENABLED')
                self.flags.update(enabled=enabled,proactive_enabled=enabled and _flag(self.env,'QQBOT_PROACTIVE_ENABLED'),
                    daily_limit=_number(self.env,'QQBOT_DAILY_LIMIT',3,1,100))
        except (OSError,ValueError) as exc:
            self.read_error = 'QQBot开关读取失败，请检查本地配置文件后重启网关。'
            log.error('QQ开关读取失败 type=%s',type(exc).__name__,exc_info=exc)

    def config(self, flags):
        flags = {**self.flags,**flags}
        config = QQConfig.from_env({**self.env,'QQBOT_ENABLED':'true',
            'QQBOT_DAILY_LIMIT':str(flags['daily_limit']),
            'QQBOT_ACTIVE_START':flags['active_start'],'QQBOT_ACTIVE_END':flags['active_end'],
            'QQBOT_PROACTIVE_ENABLED':'true' if flags['proactive_enabled'] else 'false'})
        return replace(config, planning_enabled=flags['planning_enabled'], planning_paused=flags['planning_paused'])

    def readiness(self, proactive=False):
        required = [('QQBOT_TOKEN','连接令牌'),('QQBOT_ACCOUNT_ID','机器人QQ号'),
                    ('QQBOT_OWNER_ID','主人QQ号'),('QQBOT_ASSISTANT_ID','角色')]
        missing = [label for key,label in required if not self.env.get(key,'').strip()]
        if missing:
            return False,'请先配置'+ '、'.join(missing)+'。'
        try:
            self.config(dict(proactive_enabled=proactive))
        except ValueError as exc:
            return False,str(exc)
        return True,''

    def snapshot(self):
        configured,note = self.readiness()
        proactive_configured,proactive_note = self.readiness(True)
        running = bool(self.runtime and not self.runtime.stopped)
        runtime_state,status_error = {},''
        if running:
            try:
                runtime_state = self.runtime.status()
            except Exception as exc:
                status_error = 'QQBot运行状态读取失败，可关闭总开关后重试。'
                runtime_state = {'connected':self.runtime.transport.ready}
                log.warning('QQ运行状态读取失败 type=%s',type(exc).__name__,exc_info=exc)
        return {**self.flags,'timezone':self.env.get('QQBOT_TIMEZONE','').strip() or DEFAULT_TIMEZONE,
            'writable':not self.read_error and not self.closing,'source':self.source,
            'configured':configured,'configuration_note':note,
            'proactive_configured':proactive_configured,'proactive_note':proactive_note,
            'running':running,'connected':bool(runtime_state.get('connected')),
            'owner_paused':bool(runtime_state.get('paused')),'silence_until':runtime_state.get('silence_until',0),
            'proactive_evaluation':self.runtime.evaluation_status() if running else None,
            'planning_counter':self.runtime.planning.public_counter() if running and hasattr(self.runtime,'planning') else None,
            'error':self.read_error or self.apply_error or status_error}

    async def resume_evaluation(self, version):
        async with self.lock:
            if self.closing or self.read_error:
                raise SettingsError(self.read_error or '网关正在关闭，请稍后重试。')
            if not self.runtime or self.runtime.stopped or not self.flags['enabled']:
                raise SettingsError('请先开启QQBot总开关后再恢复调用。',409)
            try:
                await asyncio.to_thread(self.runtime.resume_evaluation,version)
            except ValueError as exc:
                raise SettingsError(str(exc),409) from exc
            except Exception as exc:
                log.error('QQ主动评估恢复失败',exc_info=exc,extra={'evt':{
                    'module':'qqbot','operation':'proactive_resume','error_code':'proactive_resume_failed',
                    'message_zh':'QQ主动评估未能恢复，请检查本地存储后重试','outcome':'failed'}})
                raise SettingsError('主动评估未能恢复，请检查本地存储后重试。') from exc
            return await asyncio.to_thread(self.snapshot)

    def _write(self, flags):
        self.path.parent.mkdir(parents=True,exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w',encoding='utf-8',dir=self.path.parent,
                    prefix=self.path.name+'.',delete=False) as file:
                temporary = Path(file.name)
                json.dump(flags,file,ensure_ascii=False)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary,self.path)
        finally:
            if temporary is not None and temporary.exists():
                try:
                    temporary.unlink()
                except OSError as exc:
                    log.warning('QQ开关临时文件清理失败 type=%s',type(exc).__name__,exc_info=exc)

    async def startup(self):
        async with self.lock:
            if not self.read_error and self.flags['enabled']:
                try:
                    await self._apply()
                except Exception as exc:
                    self.apply_error = 'QQBot未能启动，请检查账号配置和本地存储。'
                    log.error('QQ开关启动应用失败 type=%s',type(exc).__name__,exc_info=exc)
        if self.retention_task is None and not self.closing:
            self.retention_task = asyncio.create_task(self._retention_loop())

    async def cleanup_reminders(self, now=None):
        from .qqbot_reminder_retention import cleanup_reminders
        async with self.lock:
            if self.closing or self.read_error or not self.readiness()[0]:
                return
            config = self.config(self.flags)
            current_time = getattr(self.runtime,'now',time.time)() if now is None else now
            job = asyncio.create_task(asyncio.to_thread(cleanup_reminders,config,current_time))
            try:
                await asyncio.shield(job)
            except asyncio.CancelledError:
                await job
                raise

    async def _retention_loop(self, interval=60):
        while not self.closing:
            try:
                await self.cleanup_reminders()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception('QQ提醒历史清理失败，将在下轮重试')
            await asyncio.sleep(interval)

    async def _stop(self):
        if self.runtime is None:
            return
        self.app.state.qqbot = None
        await self.runtime.stop()
        self.runtime = None

    async def _apply(self):
        if not self.flags['enabled'] or self.closing:
            await self._stop()
            return
        config = self.config(self.flags)
        if self.runtime is not None and self.runtime.stopped:
            await self._stop()
        if self.runtime is None:
            runtime = await asyncio.to_thread(self.runtime_factory,config,self.client)
            self.runtime = runtime
            runtime.discard_proactive_on_activation = True
            try:
                if isinstance(runtime,QQRuntime):
                    await runtime.start_async()
                else:
                    runtime.start()
            except Exception:
                runtime.stopped = True
                await self._stop()
                raise
            self.app.state.qqbot = runtime
        else:
            runtime = self.runtime
            if runtime.config == config and not self.apply_error:
                return
            planning = getattr(runtime, 'planning', None)
            if planning is not None and any(getattr(runtime.config,key) != getattr(config,key)
                    for key in ('planning_enabled','planning_paused','active_start','active_end','timezone')):
                await asyncio.to_thread(planning.invalidate,
                    clear_followups=runtime.config.planning_enabled and not config.planning_enabled)
            if replace(runtime.config, planning_enabled=config.planning_enabled,
                       planning_paused=config.planning_paused) == config:
                runtime.config = config
                return
            # Gate sending before any database operation; turning it on always
            # invalidates the old generation first, including delayed receipts.
            runtime.config = replace(runtime.config,proactive_enabled=False)
            if runtime.proactive_generation is not None:
                runtime.proactive_generation.cancel()
            if runtime.leader:
                await asyncio.to_thread(runtime.store.invalidate_proactive,'settings_changed')
            runtime.config = config

    async def save(self, payload):
        async with self.lock:
            if self.closing or self.read_error:
                raise SettingsError(self.read_error or '网关正在关闭，请稍后重试。')
            flags = {**self.flags,**payload}
            if any(type(flags[key]) is not bool for key in ('enabled','proactive_enabled','planning_enabled','planning_paused')):
                raise SettingsError('请提交布尔开关。',422)
            try:
                _daily_limit(flags['daily_limit'])
                active_time(flags['active_start'])
                active_time(flags['active_end'],end=True)
            except ValueError as exc:
                raise SettingsError(str(exc),422) from exc
            if not flags['enabled']:
                if payload.get('proactive_enabled') is True:
                    raise SettingsError('请先开启QQBot总开关。',409)
                flags['proactive_enabled'] = False
            if flags['enabled']:
                try:
                    self.config(flags)
                except ValueError as exc:
                    raise SettingsError(str(exc),422) from exc
            try:
                await asyncio.to_thread(self._write,flags)
            except OSError as exc:
                log.error('QQ开关保存失败 type=%s',type(exc).__name__,exc_info=exc)
                raise SettingsError('开关未能保存，请检查本地存储后重试。') from exc
            self.flags,self.source = flags,'file'
            try:
                await self._apply()
            except Exception as exc:
                self.apply_error = '设置已保存，但QQBot未能完成切换，请检查本地存储后重试。'
                log.error('QQ开关运行切换失败 enabled=%s proactive=%s type=%s',flags['enabled'],flags['proactive_enabled'],type(exc).__name__,exc_info=exc)
                raise SettingsError(self.apply_error) from exc
            self.apply_error = ''
            return await asyncio.to_thread(self.snapshot)

    async def shutdown(self):
        self.closing = True
        if self.retention_task is not None:
            self.retention_task.cancel()
            await asyncio.gather(self.retention_task,return_exceptions=True)
            self.retention_task = None
        async with self.lock:
            await self._stop()


async def settings_endpoint(request):
    from .main import verify_token
    if not verify_token(request):
        return JSONResponse({'error':'unauthorized'},status_code=401,headers={'Cache-Control':'no-store'})
    manager = getattr(request.app.state,'qqbot_settings',None)
    if manager is None:
        return JSONResponse({'error':'QQBot配置服务未就绪'},status_code=503,headers={'Cache-Control':'no-store'})
    try:
        if request.method=='PUT':
            try:
                payload = await request.json()
            except (ValueError,UnicodeDecodeError):
                raise SettingsError('请求正文必须为合法JSON。',400) from None
            if (not isinstance(payload,dict) or not payload or not set(payload)<={'enabled','proactive_enabled','planning_enabled','planning_paused','daily_limit','active_start','active_end'}
                    or any(not isinstance(value,bool) for key,value in payload.items() if key in {'enabled','proactive_enabled','planning_enabled','planning_paused'})
                    or any(not isinstance(value,str) for key,value in payload.items() if key in {'active_start','active_end'})
                    or ('daily_limit' in payload and type(payload['daily_limit']) is not int)):
                raise SettingsError('请提交QQBot布尔开关、整数每日上限或HH:mm格式的发送时段。',400)
            data = await manager.save(payload)
        else:
            async with manager.lock:
                data = await asyncio.to_thread(manager.snapshot)
    except SettingsError as exc:
        return JSONResponse({'error':str(exc)},status_code=exc.status,headers={'Cache-Control':'no-store'})
    return JSONResponse(data,headers={'Cache-Control':'no-store'})


async def resume_evaluation_endpoint(request):
    from .main import verify_token
    headers = {'Cache-Control':'no-store'}
    if not verify_token(request):
        return JSONResponse({'error':'unauthorized'},status_code=401,headers=headers)
    manager = getattr(request.app.state,'qqbot_settings',None)
    if manager is None:
        return JSONResponse({'error':'QQBot配置服务未就绪'},status_code=503,headers=headers)
    try:
        try:
            payload = await request.json()
        except (ValueError,UnicodeDecodeError):
            raise SettingsError('请求正文必须为合法JSON。',400) from None
        if (not isinstance(payload,dict) or set(payload) != {'fault_version'}
                or type(payload['fault_version']) is not int or payload['fault_version'] < 0):
            raise SettingsError('请提交当前故障版本后恢复调用。',400)
        return JSONResponse(await manager.resume_evaluation(payload['fault_version']),headers=headers)
    except SettingsError as exc:
        return JSONResponse({'error':str(exc)},status_code=exc.status,headers=headers)


qqbot_settings_routes = [Route('/admin/api/qqbot/settings',settings_endpoint,methods=['GET','PUT']),
    Route('/admin/api/qqbot/proactive/resume',resume_evaluation_endpoint,methods=['POST'])]

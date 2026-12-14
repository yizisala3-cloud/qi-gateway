"""Owner-only private chat and proactive runtime. Disabled unless explicitly configured."""
from __future__ import annotations

import asyncio
from contextlib import ExitStack
import json
import logging
import re
import time
from collections import Counter
from datetime import datetime, timedelta
from uuid import uuid4
from zoneinfo import ZoneInfo

from starlette.responses import JSONResponse
from starlette.routing import Route, WebSocketRoute

from .config import cfg
from .qqbot_config import QQConfig
from .qqbot_memory import export_message
from .qqbot_model import QQModel
from .qqbot_outbox import PreparedDelivery
from .qqbot_media import MediaLoader, parse_message, history_text
from .qqbot_stickers import StickerCatalog, split_sticker_summaries
from .qqbot_store import QQStore, EvaluationLeaseLost
from .qqbot_transport import OneBotConnection, NotSubmitted, SendCancelled
from .qqbot_proactive import initial_state, public_status, classify_failure, ERROR_MESSAGES
from .logging_events import emit_error
from .qqbot_planning import PlanningAssistant
from .qqbot_reminders import ReminderAssistant, record_reminder_receipt
from .qqbot_async import database_call, runtime_operation
from .qqbot_submission import submission_revision

log = logging.getLogger("gateway.qqbot")


class ReplyAuthorityLost(RuntimeError):
    """A private reply may no longer start a model request."""


def control_action(text):
    value = re.sub(r"[。！!\s]+$","",text.strip())
    return {"暂停主动消息":"pause","暂停主动聊天":"pause","/主动消息 暂停":"pause",
            "恢复主动消息":"resume","恢复主动聊天":"resume","/主动消息 恢复":"resume",
            "今天先别找我":"today","今天别主动找我":"today",
            "主动消息状态":"status","查看主动消息状态":"status","/主动消息 状态":"status"}.get(value)


def multiple_stickers(text):
    return bool(re.search(r"(?:多发|连发|发(?:给我)?几[张个]|[两二三四五六七八九十2-9]\s*[张个]).{0,12}(?:表情|猫猫|狗狗)|(?:表情包?).{0,10}(?:多[张个]|[两二三四五六七八九十2-9][张个])",text))


class QQRuntime:
    def __init__(self, config, client=None, *, store=None, model=None, catalog=None,
                 transport=None, exporter=export_message, now=time.time, reply_client=None):
        self.config, self.now, self.exporter = config, now, exporter
        self.catalog = catalog if catalog is not None else StickerCatalog(config.sticker_manifest)
        self.model = model if model is not None else QQModel(client,config,self.catalog,reply_client=reply_client)
        self.store = store if store is not None else QQStore(config.store_path,
            json.dumps([config.account_id,config.owner_id,config.assistant_id]))
        self.transport = transport if transport is not None else OneBotConnection(config,self.ingest,now,
            before_submit=self._submit_check,on_received=self.ingest_received)
        self.media = MediaLoader(client,self.transport)
        self.owner = uuid4().hex
        self.leader = False
        self.stopped = False
        self.closed = False
        self.discard_proactive_on_activation = False
        self.tasks = []
        self.tool_jobs = set()
        self.operation_jobs = set()
        self.database_jobs = set()
        self.read_jobs = set()
        self.send_jobs = set()
        self.validation_pending = {}
        self.validation_retry = {}
        self._stop_lock = asyncio.Lock()
        self.generate_lock = asyncio.Lock()
        self.send_lock = asyncio.Lock()
        self.claim_lock = asyncio.Lock()
        self.export_lock = asyncio.Lock()
        self.export_pending = None
        self.proactive_generation = None
        self.sending_task = None
        self.proactive_state_error = False
        self.last_evaluation_state = initial_state()
        self.evaluation_recovery_pending = False
        self.pending_evaluation_result = None
        self.reply_delivery = None

        self.planning = PlanningAssistant(self)
        self.reminders = ReminderAssistant(self)
        self.store.planning_receipt = self.planning.receipt
        self.store.planning_close = self.planning.close
        self.store.reminder_close = self.reminders.close
        self.store.reminder_receipt = self._reminder_receipt

    async def db_call(self, function, *args, **kwargs):
        return await database_call(self,function,*args,**kwargs)

    async def _submit_check(self):
        task, config = self.sending_task, self.config
        version = self.store.eligibility_version
        authority = self.store.authority_version
        context = json.loads(task['planning_context']) if task['kind'] in {'planning','reminder'} else None
        def check():
            revisions = (self.planning.submission_revisions(context) if task['kind'] == 'planning'
                         else self.reminders.submission_revisions(context) if task['kind'] == 'reminder' else ())
            witnesses = tuple((revision,revision.token) for revision in revisions)
            self._before_submit()
            return self.store.authority_deadline(self.owner), witnesses
        deadline, witnesses = await self.db_call(check)
        def verify():
            # This callback runs on the event loop immediately before send_json,
            # with no await or SQLite access between the fence and write start.
            if (self.stopped or self.closed or not self.leader or not self.transport.ready
                    or self.sending_task is not task or self.now() >= deadline):
                raise NotSubmitted('submission_authority_changed')
            if self.store.authority_version != authority:
                raise NotSubmitted('submission_authority_changed')
            if self.now() >= task['expires']:
                raise SendCancelled('expired')
            if task['kind'] == 'proactive' and (
                    self.config is not config or self.store.eligibility_version != version
                    or not self._active(self.now())[0]):
                raise SendCancelled('proactive_permission_changed')
            if context is not None:
                if not self.config.enabled or not self.planning.enabled():
                    raise SendCancelled('reminders_disabled')
                if self.config is not config or any(token[1] or revision.token != token
                                                    for revision,token in witnesses):
                    # A concurrent transaction may have rolled back. Requeue
                    # for full validation rather than discard a valid reminder.
                    raise NotSubmitted('reminder_permission_changed')
                if task['kind'] == 'planning' and not self.planning.time_allowed(context,self.now()):
                    raise SendCancelled('planning_outside_window')
                if task['kind'] == 'reminder' and not context['due'] <= self.now() < context['due']+60:
                    raise SendCancelled('reminder_expired')
        def fence():
            with ExitStack() as guards:
                for revision,_ in witnesses:
                    if not revision.lock.acquire(blocking=False):
                        raise NotSubmitted('reminder_change_in_progress')
                    guards.callback(revision.lock.release)
                verify()
                # Keep writers out until the socket write completes. They
                # wait on worker threads; the event loop never waits for them.
                return guards.pop_all().close
        return fence

    async def read_call(self, function, *args):
        if len(self.read_jobs) >= 2:
            raise TimeoutError('qq_remote_reads_busy')
        job = asyncio.create_task(asyncio.to_thread(function,*args))
        self.read_jobs.add(job)
        def finished(job):
            self.read_jobs.discard(job)
            if not job.cancelled() and (error := job.exception()) is not None:
                log.warning('QQ远端只读核验失败 type=%s',type(error).__name__,
                    exc_info=(type(error),error,error.__traceback__))
        job.add_done_callback(finished)
        return await asyncio.shield(job)

    def _reminder_receipt(self, context, status, now):
        # Only update the chat ledger in this receipt transaction. The scanner
        # reconciles the sidecar from durable outbox results after a crash too.
        record_reminder_receipt(self.planning,context,status,now)

    def activate(self):
        self.leader = self.store.acquire(self.owner,self.now())
        if self.leader:
            self._recover_activation()
        return self.leader

    def _recover_activation(self):
        self._recover()
        self._recover_evaluation()
        self.planning.invalidate()
        if self.discard_proactive_on_activation:
            self.store.invalidate_proactive('settings_activation')

    def _recover_evaluation(self):
        # A lease gap may outlive a provider call, or end while it is still
        # active. Only the former is an orphan that can be settled here.
        if self.proactive_generation is not None:
            self.evaluation_recovery_pending = True
            return
        try:
            pending = self.pending_evaluation_result
            if pending is not None:
                if not self.store.owns(self.owner,self.now()):
                    return
                recovered = self.store.finish_evaluation(pending['attempt'],pending['outcome'],
                    self.now(),pending['delay'],self.owner,completed_at=pending['completed_at'],
                    **pending['failure'])
                self.pending_evaluation_result = None
                # Dropping this result does not discharge the new owner's
                # separate duty to reconcile the current ledger on renewal.
                self.evaluation_recovery_pending = recovered is None
                if recovered:
                    self.last_evaluation_state = recovered
                    if recovered['outcome']=='error':
                        self._log_evaluation_failure(pending['exc'],pending['failure']['code'],
                            recovered,pending['status'])
                # A newer attempt must never receive this old outcome. Leave
                # its independent reconciliation to the next authority check.
                return
            recovered = self.store.recover_evaluation(self.now(),self.config.check_seconds,self.owner)
            if recovered:
                self.last_evaluation_state = recovered
                if recovered['outcome']=='error':
                    self._log_evaluation_failure(None,'interrupted',recovered)
            self.evaluation_recovery_pending = False
        except EvaluationLeaseLost:
            # The lease may expire or change after the preliminary check.
            # Retain the same known result for a later authorized settlement.
            self.evaluation_recovery_pending = True
        except Exception as exc:
            self._evaluation_storage_failed(exc)

    def _recover(self):
        self.store.recover(self.now(),datetime.fromtimestamp(self.now(),ZoneInfo(self.config.timezone)).date().isoformat())

    def start(self):
        self.activate()
        self._start_tasks()

    async def start_async(self):
        await self.db_call(self.activate)
        self._start_tasks()

    def _start_tasks(self):
        self.tasks = [asyncio.create_task(self._loop()),asyncio.create_task(self._send_loop()),
                      asyncio.create_task(self._lease_loop()),asyncio.create_task(self._planning_loop())]

    async def stop(self):
        async with self._stop_lock:
            if self.closed:
                return
            self.stopped = True
            await self.transport.close()
            callers = set(self.tasks) | self.operation_jobs
            callers.discard(asyncio.current_task())
            for task in callers:
                task.cancel()
            await asyncio.gather(*callers,return_exceptions=True)
            for task in tuple(self.send_jobs):
                task.cancel()
            await asyncio.gather(*self.send_jobs,return_exceptions=True)
            # Cancelling an asyncio waiter does not terminate its tool thread.
            # Include callers outside self.tasks, and never cancel these jobs.
            while self.tool_jobs:
                await asyncio.gather(*(asyncio.shield(job) for job in tuple(self.tool_jobs)),
                    return_exceptions=True)
            while self.database_jobs:
                await asyncio.gather(*(asyncio.shield(job) for job in tuple(self.database_jobs)),return_exceptions=True)
            while self.read_jobs:
                await asyncio.gather(*(asyncio.shield(job) for job in tuple(self.read_jobs)),return_exceptions=True)
            if (await self.db_call(self.store.owns,self.owner,self.now())):
                (await self.db_call(self._recover))
                if self.pending_evaluation_result is not None:
                    (await self.db_call(self._recover_evaluation))
                (await self.db_call(self.store.release,self.owner))
            (await self.db_call(self.store.close))
            self.pending_evaluation_result = None
            self.reply_delivery = None
            self.closed = True

    def status(self):
        state = self.store.state()
        return {"enabled":True,"leader":self.leader,"connected":self.transport.ready,
                "proactive_enabled":self.config.proactive_enabled,"paused":state["paused"],
                "silence_until":state["silence_until"],"timezone":self.config.timezone,
                "outbox":self.store.counts(),"stickers":len(self.catalog.entries),
                "proactive_evaluation":self.evaluation_status()}

    def evaluation_status(self):
        if not self.proactive_state_error:
            try:
                self.last_evaluation_state = self.store.evaluation_state()
            except Exception as exc:
                self._evaluation_storage_failed(exc)
        result = public_status(self.last_evaluation_state)
        result['recovery_pending'] = (self.evaluation_recovery_pending and result['in_flight']
            and self.proactive_generation is None)
        if self.proactive_state_error:
            result.update(fault_stopped=True,last_error_code='state_unavailable',
                last_error_message=ERROR_MESSAGES['state_unavailable'],next_check_at=0)
        return result

    def resume_evaluation(self, version):
        if self.proactive_generation is not None:
            raise ValueError('主动评估仍在结束，请稍后重试。')
        self.last_evaluation_state = self.store.resume_evaluation(self.now(),self.config.check_seconds,
            self.owner,version,force=self.proactive_state_error)
        self.proactive_state_error = False
        if not self.last_evaluation_state['in_flight']:
            self.evaluation_recovery_pending = False
            self.pending_evaluation_result = None

    def _evaluation_storage_failed(self, exc):
        first = not self.proactive_state_error
        self.proactive_state_error = True
        if first:
            emit_error('qqbot','proactive_state','proactive_state_unavailable',
                'QQ主动评估状态不可用，已停止调用，请检查存储后到配置页恢复',
                exc=exc,outcome='failed',safe_context={'reason_code':'state_unavailable'})

    def _log_evaluation_failure(self, exc, code, evaluation, status=None):
        stopped = evaluation['fault_stopped']
        message = ERROR_MESSAGES[code] + ('；已停止调用，请到配置页恢复' if stopped else '；稍后按退避规则重试')
        emit_error('qqbot','proactive_evaluation','proactive_calls_stopped' if stopped else 'proactive_'+code,
            message,level='ERROR' if stopped else 'WARNING',exc=exc,
            outcome='failed' if stopped else 'degraded',upstream_status=status,
            safe_context={'attempts':evaluation['failure_streak'],'reason_code':code,
                'retry':not stopped,'timeout_seconds':max(0,evaluation['next_check_at']-self.now())})

    def _finish_evaluation(self, attempt, outcome, *, exc=None, status=None, **failure):
        completed_at, delay = self.now(), self.config.check_seconds
        try:
            result = self.store.finish_evaluation(attempt,outcome,completed_at,delay,
                self.owner,completed_at=completed_at,**failure)
            if result:
                self.last_evaluation_state = result
            self.evaluation_recovery_pending = result is None
            self.pending_evaluation_result = None
            return result
        except EvaluationLeaseLost:
            # Keep one known result, not a generated message. A restarted
            # process has no such result and still recovers as interrupted.
            self.pending_evaluation_result = dict(
                attempt={key:attempt[key] for key in ('attempt_id','generation','attempt_revision')},
                outcome=outcome,completed_at=completed_at,delay=delay,
                failure=dict(failure),exc=exc,status=status)
            self.evaluation_recovery_pending = True
            return None
        except Exception as exc:
            self._evaluation_storage_failed(exc)
            return None

    @runtime_operation
    async def ingest(self, event):
        return await self._ingest(event)

    async def ingest_received(self, event):
        # Only the verified transport calls this handoff. Already received
        # owner input must reach the ledger even while stopping or losing lease.
        if self.closed:
            raise ValueError('QQ运行时已关闭，不能接管已接收消息')
        return await self._ingest(event, received=True)

    async def _ingest(self, event, *, received=False):
        c = self.config
        if (not received and (self.stopped or not self.leader
                or not await self.db_call(self.store.owns,self.owner,self.now()))):
            return False
        if (not isinstance(event,dict) or event.get("post_type")!="message" or event.get("message_type")!="private"
                or event.get("group_id") is not None or str(event.get("self_id"))!=c.account_id
                or str(event.get("user_id"))!=c.owner_id or event.get("sub_type") not in (None,"friend")):
            return False
        mid = event.get("message_id")
        if not isinstance(mid,(int,str)) or isinstance(mid,bool) or not str(mid) or len(str(mid))>100:
            return False
        # No downloads or protocol actions here: the socket must keep reading
        # heartbeats and the very replies that get_image will await later.
        text, media_parts = parse_message(event.get('message'))
        if not text or len(text)>8000:
            return False
        now = self.now()
        # Only the owner's actual text authorizes control. Attachment labels
        # belong in model/history views, not in the exact command match.
        command_text = (''.join(part['text'] for part in media_parts if part['type']=='text')
                        if media_parts else text)
        action = control_action(command_text)
        reply, tomorrow = None, 0
        if action:
            local = datetime.fromtimestamp(now,ZoneInfo(c.timezone))
            tomorrow = (local+timedelta(days=1)).replace(hour=0,minute=0,second=0,microsecond=0).timestamp()
            state = (await self.db_call(self.store.state))
            if action in {'resume','status'} and (await self.db_call(self.evaluation_status))['fault_stopped']:
                reply = '主动评估因故障已停止，请到配置页点击恢复调用；你仍可正常私聊。'
            elif not c.proactive_enabled:
                reply = "服务器尚未启用主动消息；你的控制选择已保存。"
            elif action=="pause":
                reply = "好，主动消息已暂停。你仍然可以正常和我聊天。"
            elif action=="resume":
                reply = "主动消息已恢复，会按允许的时段和最近交流情况安排。"
            elif action=="today":
                reply = "好，今天先不主动找你，明天再按设置安排。"
            else:
                reply = "主动消息当前"+("已暂停。" if state["paused"] else
                    "今天已静默。" if state["silence_until"]>now else "已开启。")
        if not (await self.db_call(self.store.accept,mid,text,now,action=action,silence_until=tomorrow,reply=reply,media_parts=media_parts)):
            return False
        if self.proactive_generation is not None:
            self.proactive_generation.cancel()
        return True

    def _segments(self, result, query):
        text = result.get("text","")
        keys = result.get("sticker_ids",[])
        if not isinstance(text,str) or not isinstance(keys,list):
            raise ValueError("qq_invalid_generation")
        text, references = split_sticker_summaries(text)
        keys = [key for key in keys if isinstance(key,str) and key in self.catalog.entries]
        represented = Counter(keys)
        for reference in references:
            key = reference["id"]
            if key not in self.catalog.entries:
                continue
            if represented[key]:
                represented[key] -= 1
            else:
                keys.append(key)
        segments = [{"type":"text","data":{"text":text}}] if text else []
        summaries = [text] if text else []
        limit = 10 if multiple_stickers(query) else 1
        for key in keys[:limit]:
            if isinstance(key,str) and key in self.catalog.entries:
                try:
                    segments.append(self.catalog.segment(key))
                    summaries.append(self.catalog.summary(key))
                except (OSError,ValueError) as exc:
                    log.warning("QQ表情素材不可用 type=%s",type(exc).__name__,exc_info=exc)
        if not segments:
            raise ValueError("qq_empty_generation")
        return segments,"\n".join(summaries)

    async def _clear_reply_reservation(self, key, *, unsubmitted=False):
        try:
            await self.db_call(self.store.cancel_reply_reservation,key,self.owner,self.now(),unsubmitted=unsubmitted)
        except Exception as exc:
            log.warning('QQ取消后保留回复标记 key=%s type=%s',key,type(exc).__name__,exc_info=exc)

    @runtime_operation
    async def reply_once(self):
        if self.generate_lock.locked():
            return
        async with self.generate_lock:
            if self.reply_delivery is not None:
                if await self.reply_delivery.persist(self):
                    self.reply_delivery = None
                return
            lease_revision = submission_revision(self.store.submission_identity,'lease')
            lease_token = lease_revision.token
            batch = (await self.db_call(self.store.batch,self.now(),self.config.debounce_seconds,self.config.max_batch_wait,owner=self.owner))
            if not batch:
                return
            try:
                key = batch[0]['generation_key']
                if key is not None:
                    summary = '上次处理这条消息时中断了。若涉及待办或提醒变更，请先核实保存结果。'
                    self.reply_delivery = PreparedDelivery(key,'reply',
                        [{'type':'text','data':{'text':summary}}],summary,batch=tuple(batch))
                    if await self.reply_delivery.persist(self):
                        self.reply_delivery = None
                    return
                history = (await self.db_call(self.store.batch_history,batch,self.config.history_limit))
                selected = {r["history_id"] for r in batch}
                query = "\n".join(history_text(r) for r in history if r["id"] in selected)
                key = f"reply:{batch[0]['id']}:{batch[-1]['id']}"
                media_notes = {}
                turn = None
                preparation_error = None
                deadline = asyncio.get_running_loop().time() + min(self.config.generation_seconds,
                    cfg.UPSTREAM_READ_TIMEOUT)
                try:
                    async with asyncio.timeout_at(deadline):
                        history = await self.media.prepare(history,selected)
                    media_notes = {r['id']:r['media_notes'] for r in history if 'media_notes' in r}
                    turn = self.planning.turn(query,key,
                        inputs=[r for r in history if r['id'] in selected])
                except Exception as exc:
                    preparation_error = exc
                # Media can take long enough for another runtime to take over.
                # Reserve only when ready to invoke the model or queue a fallback.
                if self.stopped or lease_token[1] or lease_revision.token != lease_token:
                    return
                try:
                    reserved = await self.db_call(self.store.reserve_reply,key,batch,self.owner,self.now())
                except (Exception, asyncio.CancelledError):
                    # The storage worker may have committed before the error
                    # reached us. No model has been invoked on this path.
                    await self._clear_reply_reservation(key,unsubmitted=True)
                    raise
                if not reserved:
                    return
                request_started = False

                async def check_authority():
                    try:
                        lease_deadline = await self.db_call(self.store.authority_deadline,self.owner)
                    except Exception as exc:
                        raise ReplyAuthorityLost('qq_reply_authority_unavailable') from exc
                    if (self.stopped or not self.leader or self.now() >= lease_deadline
                            or lease_revision.token != lease_token):
                        raise ReplyAuthorityLost('qq_reply_authority_changed')

                async def before_request():
                    await check_authority()

                    async def mark_started(*, verify=True):
                        nonlocal request_started
                        if verify:
                            # Pool waits can outlive the snapshot even though
                            # the same owner renewed its lease in the meantime.
                            await check_authority()
                        request_started = True

                    return mark_started

                try:
                    await check_authority()
                    if preparation_error is not None:
                        raise preparation_error
                    async with asyncio.timeout_at(deadline):
                        if isinstance(self.model, QQModel):
                            result = await self.model.generate(history,query,planning_turn=turn,
                                                               before_request=before_request)
                        else:
                            request_started = True
                            result = await self.model.generate(history,query)
                    if result.get("send",True) is False:
                        raise ValueError("qq_direct_request_silent")
                    segments, summary = self._segments(result,query)
                    observed = {item['id']:item['description'] for item in result.get('image_descriptions',[])}
                    for notes in media_notes.values():
                        for note in notes:
                            if note['id'] in observed:
                                note['description'] = observed[note['id']]
                except ReplyAuthorityLost as exc:
                    log.info('QQ私聊停止生成 key=%s reason=%s request_started=%s',key,exc,request_started)
                    if not request_started:
                        await self._clear_reply_reservation(key,unsubmitted=True)
                    return
                except asyncio.CancelledError:
                    # An explicit cancellation in a running runtime can be
                    # retried if the turn did not start any write tool. During
                    # shutdown the durable reservation remains for recovery.
                    if not request_started:
                        await self._clear_reply_reservation(key,unsubmitted=True)
                    elif not self.stopped and (turn is None or not turn.mutation_started):
                        await self._clear_reply_reservation(key)
                    raise
                except Exception as exc:
                    log.warning("QQ私聊生成失败 type=%s",type(exc).__name__,exc_info=exc)
                    summary = "刚才这条消息暂时没能处理完成，你可以稍后再问我。"
                    if turn is not None and turn.effects:
                        summary = '部分待办或提醒操作已保存，但后续回复生成失败。请在待办页面核实具体结果，勿重复提交刚才的调整。'
                    elif turn is not None and turn.uncertain:
                        summary = '待办操作结果暂时未能确认，请先在待办页面核实，勿重复提交刚才的调整。'
                    segments = [{"type":"text","data":{"text":summary}}]
                self.reply_delivery = PreparedDelivery(key,'reply',segments,summary,
                    batch=tuple(batch),media_descriptions=media_notes)
                if await self.reply_delivery.persist(self):
                    self.reply_delivery = None
            finally:
                if self.reply_delivery is None:
                    try:
                        (await self.db_call(self.store.release_batch,batch,self.owner,self.now()))
                    except Exception as exc:
                        log.error('QQ批次释放失败 first=%s last=%s type=%s',batch[0]['id'],batch[-1]['id'],type(exc).__name__,exc_info=exc)

    def _active(self, now):
        local = datetime.fromtimestamp(now,ZoneInfo(self.config.timezone))
        value = local.strftime("%H:%M")
        a,b = self.config.active_start,self.config.active_end
        return (a==b or (a<=value<b if a<b else value>=a or value<b)),local

    def _proactive_expiry(self, now):
        active, local = self._active(now)
        if not active:
            return now
        if self.config.active_start==self.config.active_end:
            return now+self.config.proactive_ttl
        hour, minute = map(int,self.config.active_end.split(":"))
        end = local.replace(hour=hour % 24,minute=minute,second=0,microsecond=0)
        if hour==24 or end<=local:
            end += timedelta(days=1)
        return min(now+self.config.proactive_ttl,end.timestamp())

    def _proactive_timing_error(self, state, now):
        c = self.config
        if self.proactive_state_error or self.store.evaluation_state()['fault_stopped']:
            return 'evaluation_fault_stopped'
        active,local = self._active(now)
        if not c.proactive_enabled or not active:
            return 'outside_active_window'
        if now-state['last_incoming']<c.quiet_seconds:
            return 'owner_quiet_period'
        if state['day']==local.date().isoformat() and state['count']>=c.daily_limit:
            return 'daily_limit'
        if now-state['last_sent']<min(604800,c.cooldown_seconds*2**max(0,state['unanswered']-1)):
            return 'proactive_cooldown'
        return None

    @runtime_operation
    async def proactive_once(self):
        c, now = self.config,self.now()
        if not c.proactive_enabled or self.proactive_state_error:
            return
        evaluation = (await self.db_call(self.evaluation_status))
        if evaluation['fault_stopped'] or evaluation['in_flight'] or evaluation['next_check_at'] > now:
            return
        state = (await self.db_call(self.store.state))
        if (not c.proactive_enabled or not self.transport.ready or self.generate_lock.locked()
                or (await self.db_call(self.store.pending)) or state["paused"] or state["silence_until"]>now
                or (await self.db_call(self.store.open_proactive))
                or state["next_check"]>now or (await self.db_call(self._proactive_timing_error,state,now))):
            return
        async with self.generate_lock:
            try:
                attempt = (await self.db_call(self.store.begin_evaluation,now,c.check_seconds,self.owner))
                if attempt is None:
                    return
                self.last_evaluation_state = attempt
                history = (await self.db_call(self.store.conversation_history,c.history_limit))
            except Exception as exc:
                self._evaluation_storage_failed(exc)
                return
            if not history:
                (await self.db_call(self._finish_evaluation,attempt,'cancelled'))
                return
            query = "\n".join(r["content"] for r in history if r["role"]=="user")[-1600:]
            try:
                self.proactive_generation = asyncio.create_task(self.model.generate(history,query,proactive=True))
                result = await self.proactive_generation
                if not isinstance(result,dict) or type(result.get('send')) is not bool:
                    raise ValueError('qq_invalid_proactive_result')
                if not result.get("send",False):
                    outcome = 'silent'
                else:
                    segments, summary = self._segments(result,"")
                    outcome = 'ready'
            except asyncio.CancelledError:
                (await self.db_call(self._finish_evaluation,attempt,'cancelled'))
                if asyncio.current_task().cancelling():
                    raise
                return
            except Exception as exc:
                code,fatal,retry_after,status = classify_failure(exc)
                finished = (await self.db_call(self._finish_evaluation,attempt,'error',exc=exc,status=status,
                    code=code,fatal=fatal,retry_after=retry_after))
                if finished and finished['outcome']=='error':
                    self._log_evaluation_failure(exc,code,finished,status)
                elif self.proactive_state_error:
                    failed = {**attempt,'fault_stopped':True,'failure_streak':min(5,attempt['failure_streak']+1),'next_check_at':0}
                    self._log_evaluation_failure(exc,code,failed,status)
                return
            finally:
                self.proactive_generation = None
            finished = (await self.db_call(self._finish_evaluation,attempt,outcome))
            if not finished or finished['outcome'] != 'ready':
                return
            current = self.now()
            active_now, _ = self._active(current)
            if active_now and self.transport.ready and not self.stopped:
                try:
                    (await self.db_call(self.store.queue,"proactive:"+uuid4().hex,"proactive",segments,summary,current,
                        self._proactive_expiry(current),revision=attempt['attempt_revision'],owner=self.owner))
                except Exception as exc:
                    self._evaluation_storage_failed(exc)

    def _before_submit(self):
        try:
            now = self.now()
            if self.stopped or not self.leader or not self.store.owns(self.owner,now) or not self.transport.ready:
                raise NotSubmitted('sender_not_ready')
            reason = self.store.submission_error(self.sending_task['id'],now)
            if not reason and self.sending_task['kind']=='proactive':
                reason = self._proactive_timing_error(self.store.state(),now)
            if not reason and self.sending_task['kind']=='planning':
                context = json.loads(self.sending_task['planning_context'])
                if not self.planning.local_valid(context):
                    reason = 'planning_cancelled'
            if not reason and self.sending_task['kind'] == 'reminder':
                if not self.reminders.valid(json.loads(self.sending_task['planning_context'])):
                    reason = 'reminder_cancelled'
        except NotSubmitted:
            raise
        except Exception as exc:
            log.warning('QQ发送前资格读取失败 task=%s type=%s',self.sending_task['id'] if self.sending_task else None,type(exc).__name__,exc_info=exc)
            raise NotSubmitted('send_eligibility_unavailable') from exc
        if reason:
            raise SendCancelled(reason)

    @runtime_operation
    async def send_once(self):
        if self.stopped or self.send_lock.locked():
            return
        await self.db_call(self.store.retry_receipts,self.now())
        if not self.transport.ready:
            return
        async with self.claim_lock:
            if self.stopped or self.send_lock.locked():
                return
            self.validation_retry = {key:until for key,until in self.validation_retry.items() if until > self.now()}
            excluded = tuple(self.validation_retry)
            task = await self.db_call(self.store.claim_send,self.now(),owner=self.owner,
                exclude=excluded,skip_planning=len(self.validation_pending)>=2)
            if not task:
                return
        current = asyncio.current_task()
        self.send_jobs.add(current)
        if task['kind'] == 'planning':
            self.validation_pending[task['id']] = current
        try:
            await self._deliver(task,validate=task['kind']=='planning')
        finally:
            self.send_jobs.discard(current)
            self.validation_pending.pop(task['id'],None)

    async def _deliver(self, task, *, validate=False):
        status,mid,error = 'queued',None,'not_submitted'
        try:
            if validate:
                try:
                    async with asyncio.timeout(self.config.validation_seconds):
                        valid = await self.planning.validate_send(json.loads(task['planning_context']))
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self.validation_retry[task['id']] = self.now()+5
                    log.warning('QQ待办发送核验失败 task=%s attempt=%s phase=validation type=%s',
                        task['id'],task['send_attempt'],type(exc).__name__,exc_info=exc)
                    return
                if not valid:
                    raise SendCancelled('planning_stale')
                self.validation_retry.pop(task['id'],None)
            async with self.send_lock:
                self.sending_task = task
                try:
                    await self.db_call(self._before_submit)
                    status,error = 'unknown','send_interrupted'
                    status,mid,error = await self.transport.send(json.loads(task['payload']))
                finally:
                    self.sending_task = None
        except SendCancelled as exc:
            status,error = 'failed',str(exc)
        except NotSubmitted:
            status,error = 'queued','not_submitted'
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning('QQ投递异常 task=%s attempt=%s kind=%s type=%s',
                task['id'],task['send_attempt'],task['kind'],type(exc).__name__,exc_info=exc)
        finally:
            if status in {'failed','unknown'}:
                log.warning('QQ投递未确认 task=%s attempt=%s kind=%s status=%s reason=%s',
                    task['id'],task['send_attempt'],task['kind'],status,error)
            received = self.now()
            await self.db_call(self.store.finish_send,task['id'],status,received,mid,error,
                day=datetime.fromtimestamp(received,ZoneInfo(self.config.timezone)).date().isoformat(),
                cooldown=self.config.cooldown_seconds,attempt_id=task['send_attempt'])

    @runtime_operation
    async def export_once(self):
        if self.export_lock.locked():
            return
        async with self.export_lock:
            rows = [self.export_pending[0]] if self.export_pending else (await self.db_call(self.store.exports,self.now()))
            for row in rows:
                if self.export_pending is None:
                    job = asyncio.create_task(asyncio.to_thread(self.exporter,self.config,
                        self.store.export_key(row['message_key']),row))
                    self.export_pending = (row,job,False)
                _,job,timed_out = self.export_pending
                try:
                    # A timed-out sync RPC may still be running. Retain one job;
                    # never overlap it with retries or later conversation rows.
                    await asyncio.wait_for(asyncio.shield(job),self.config.export_timeout)
                except Exception as exc:
                    if not timed_out or job.done():
                        (await self.db_call(self.store.export_result,row['id'],False,self.now()))
                        log.warning('QQ记忆同步等待重试 row=%s type=%s',row['id'],type(exc).__name__,exc_info=exc)
                    self.export_pending = None if job.done() else (row,job,True)
                    break
                else:
                    (await self.db_call(self.store.export_result,row['id'],True,self.now()))
                    self.export_pending = None

    async def _export_loop(self):
        try:
            while not self.stopped:
                try:
                    if self.leader and (await self.db_call(self.store.owns,self.owner,self.now())):
                        await self.export_once()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    log.error('QQ记忆后台循环失败 type=%s',type(exc).__name__,exc_info=exc)
                await asyncio.sleep(5)
        finally:
            if self.export_pending is not None:
                job = self.export_pending[1]
                job.cancel()
                await asyncio.gather(job,return_exceptions=True)

    async def _loop(self):
        export_task = asyncio.create_task(self._export_loop())
        try:
            while not self.stopped:
                try:
                    if self.leader:
                        await self.reply_once()
                        await self.proactive_once()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    log.error("QQ后台循环失败 type=%s",type(exc).__name__,exc_info=exc)
                await asyncio.sleep(0.2)
        finally:
            export_task.cancel()
            await asyncio.gather(export_task,return_exceptions=True)

    async def _planning_loop(self):
        # Each scanner can await model I/O. Keep their polling independent so
        # one notification cannot consume the other kind's recovery grace.
        scanners = [asyncio.create_task(self._reminder_scan_loop(name, scan))
            for name, scan in (('独立提醒', self.reminders.scan), ('待办提醒', self.planning.scan))]
        try:
            # Let the finally block deliver cancellation once; a second cancel
            # would interrupt a scanner already draining shielded SQLite work.
            await asyncio.gather(*(asyncio.shield(task) for task in scanners))
        finally:
            # Scan cancellation also drains shielded SQLite work. Do not let
            # either child outlive shutdown and access an already closed store.
            for task in scanners:
                task.cancel()
            await asyncio.gather(*scanners, return_exceptions=True)

    async def _reminder_scan_loop(self, name, scan):
        while not self.stopped:
            try:
                if self.leader and (await self.db_call(self.store.owns,self.owner, self.now())):
                    await scan()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception('QQ提醒调度失败 kind=%s', name)
            await asyncio.sleep(1)

    async def _lease_loop(self):
        while not self.stopped:
            await self.renew_once()
            await asyncio.sleep(5)

    @runtime_operation
    async def renew_once(self):
        try:
            previous = self.leader
            now = self.now()
            self.leader = (await self.db_call(self.store.acquire,self.owner,now))
            if self.leader and not previous:
                (await self.db_call(self._recover_activation))
            elif self.leader:
                # Reconciliation is an obligation of every current owner,
                # independent of whether an older result was discarded.
                (await self.db_call(self._recover_evaluation))
            elif previous and not self.leader:
                await self.transport.close()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.leader = False
            log.error("QQ运行租约续期失败 type=%s",type(exc).__name__,exc_info=exc)
            await self.transport.close()

    async def _send_loop(self):
        workers = set()
        def finished(job):
            workers.discard(job)
            if not job.cancelled() and (error := job.exception()) is not None:
                log.error('QQ发送循环失败 type=%s',type(error).__name__,
                    exc_info=(type(error),error,error.__traceback__))
        try:
            while not self.stopped:
                if self.leader and len(workers) < 3:
                    job = asyncio.create_task(self.send_once())
                    workers.add(job)
                    job.add_done_callback(finished)
                await asyncio.sleep(.2)
        finally:
            for job in tuple(workers):
                job.cancel()
            await asyncio.gather(*workers,return_exceptions=True)


async def websocket_endpoint(ws):
    runtime = getattr(ws.app.state,"qqbot",None)
    if runtime is None or not runtime.leader or runtime.stopped or not await runtime.db_call(runtime.store.owns,runtime.owner,runtime.now()):
        await ws.close(code=1008 if runtime is None else 1013)
        return
    await runtime.transport.serve(ws)


async def status_endpoint(request):
    from .main import verify_token
    if not verify_token(request):
        return JSONResponse({"error":"unauthorized"},status_code=401)
    runtime = getattr(request.app.state,"qqbot",None)
    return JSONResponse(await runtime.db_call(runtime.status) if runtime else {"enabled":False})


qqbot_routes = [WebSocketRoute("/qqbot/onebot",websocket_endpoint),
                Route("/admin/api/qqbot/status",status_endpoint,methods=["GET"])]

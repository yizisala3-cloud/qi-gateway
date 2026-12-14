"""Authenticated OneBot v11 reverse WS; socket writes are never delivery receipts."""
from __future__ import annotations

import asyncio
from contextlib import ExitStack
import hmac
import json
import logging
import time
import inspect
from uuid import uuid4

from anyio import BrokenResourceError, ClosedResourceError
from starlette.websockets import WebSocketDisconnect

log = logging.getLogger("gateway.qqbot.transport")


class NotSubmitted(RuntimeError):
    """No send action was written; retrying later is safe."""

class SendCancelled(NotSubmitted):
    """No action was written and its delivery permission has been revoked."""


class OneBotConnection:
    def __init__(self, config, on_event, now=time.time, *, before_submit=None, on_received=None):
        self.config, self.on_event, self.now = config, on_event, now
        self.before_submit = before_submit
        self.on_received = on_received or on_event
        self.receiver_task = None
        self.closing = False
        self.socket = None
        self.verified = False
        self.online = False
        self.last_seen = 0
        self.pending = {}
        self.write_lock = asyncio.Lock()
        self.close_task = None

    @property
    def ready(self):
        return bool(self.socket and self.verified and self.online
                    and self.now()-self.last_seen <= self.config.heartbeat_timeout)

    async def action(self, action, params, *, before_submit=None):
        socket = self.socket
        if socket is None:
            raise NotSubmitted("qq_disconnected")
        echo = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self.pending[echo] = future
        writing = False
        written = False
        try:
            async with asyncio.timeout(self.config.action_timeout):
                async with self.write_lock:
                    with ExitStack() as submission:
                        if self.socket is not socket:
                            raise NotSubmitted("qq_connection_changed")
                        if before_submit is not None:
                            check = before_submit()
                            if inspect.isawaitable(check):
                                check = await check
                            if callable(check):
                                release = check()
                                if release is not None:
                                    submission.callback(release)
                        if self.socket is not socket:
                            raise NotSubmitted('qq_connection_changed')
                        writing = True
                        await socket.send_json({"action":action,"params":params,"echo":echo})
                        written = True
                return await future
        except (TimeoutError,asyncio.CancelledError) as exc:
            # A fully written image lookup has no delivery side effects. Its
            # late echo can be discarded after removing this pending future.
            # Incomplete writes and submitted sends retain the original close
            # protection: their wire/delivery outcome cannot be assumed safe.
            if writing and not (written and action == 'get_image'):
                self.verified = self.online = False
                if self.close_task is None or self.close_task.done():
                    self.close_task = asyncio.create_task(self._bounded_close(socket,1011))
            elif not writing and isinstance(exc,TimeoutError):
                raise NotSubmitted('qq_write_lock_timeout') from exc
            raise
        finally:
            self.pending.pop(echo,None)
            if not future.done():
                future.cancel()

    async def send(self, segments):
        if not self.ready:
            raise NotSubmitted("qq_not_ready")
        result = await self.action("send_private_msg", {"user_id":int(self.config.owner_id),"message":segments},
                                   before_submit=self.before_submit)
        # Protocol descriptions may echo message content or signed URLs. Keep
        # machine fields and bounded lengths, never raw peer-supplied strings.
        if not isinstance(result,dict):
            log.warning('QQ异常回执 reason=invalid_receipt')
            return 'unknown',None,'invalid_receipt'
        if result.get('status') != 'ok' or result.get('retcode') != 0:
            description = ' '.join(value for key in ('message','wording') if isinstance((value := result.get(key)),str)).lower()
            reason = next((code for code, words in (
                ('permission_denied',('permission denied','权限不足','没有权限')),
                ('rate_limited',('rate limit','频率','频繁')),
                ('not_logged_in',('not logged','未登录')),
                ('send_failed',('send failed','发送失败')))
                if any(word in description for word in words)), 'peer_rejected')
            log.warning('QQ非成功回执 retcode=%s status=%s reason=%s message_chars=%s wording_chars=%s',
                result.get('retcode') if type(result.get('retcode')) is int else None,
                result.get('status') if result.get('status') in {'ok','failed','async'} else 'invalid',
                reason,
                len(result.get('message','')) if isinstance(result.get('message',''),str) else None,
                len(result.get('wording','')) if isinstance(result.get('wording',''),str) else None)
        if result.get("status")=="async" or result.get("retcode")==1200:
            return "unknown", None, "async_receipt"
        if result.get("status")=="ok" and result.get("retcode")==0:
            data = result.get('data')
            message_id = data.get('message_id') if isinstance(data,dict) else None
            if isinstance(message_id,(int,str)) and not isinstance(message_id,bool) and str(message_id):
                return "confirmed", str(message_id), None
            return "unknown", None, "missing_message_id"
        return "failed", None, "onebot_rejected"

    async def _bounded_close(self, socket, code):
        try:
            async with asyncio.timeout(1):
                await socket.close(code=code)
        except (RuntimeError,WebSocketDisconnect,TimeoutError,BrokenResourceError,ClosedResourceError) as exc:
            log.debug('QQ连接关闭未完成 code=%s type=%s',code,type(exc).__name__,exc_info=exc)

    async def _identify(self, socket, identified):
        try:
            info = await self.action("get_login_info", {})
            if self.socket is not socket:
                return
            data = info.get("data") or {}
            if info.get("status")!="ok" or info.get("retcode")!=0 or str(data.get("user_id"))!=self.config.account_id:
                await self._bounded_close(socket,1008)
                return
            status = await self.action("get_status", {})
            if self.socket is socket:
                if status.get('status')!='ok' or status.get('retcode')!=0:
                    await self._bounded_close(socket,1011)
                    return
                self.verified = True
                self.online = (status.get('data') or {}).get('online') is True
                identified.set()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("QQ账号核验失败 type=%s",type(exc).__name__,exc_info=exc)
            if self.socket is socket:
                await self._bounded_close(socket,1011)

    async def serve(self, ws):
        auth = ws.headers.get("authorization","")
        token = auth.removeprefix("Bearer ")
        if (not auth.startswith("Bearer ") or not hmac.compare_digest(token.encode(),self.config.token.encode())
                or ws.headers.get("x-self-id","")!=self.config.account_id):
            await ws.close(code=1008)
            return
        if self.socket is not None or self.receiver_task is not None:
            await ws.close(code=1013)
            return
        await ws.accept()
        self.socket = ws
        self.receiver_task = asyncio.current_task()
        self.closing = False
        self.verified = self.online = False
        self.last_seen = self.now()
        incoming, identified = asyncio.Queue(maxsize=64),asyncio.Event()
        buffered_bytes = 0
        overflow = None
        async def deliver():
            nonlocal buffered_bytes
            await identified.wait()
            while True:
                item = await incoming.get()
                if item is None:
                    incoming.task_done()
                    return
                data,size = item
                try:
                    while True:
                        try:
                            await self.on_received(data)
                            break
                        except Exception as exc:
                            # This handoff only persists idempotent owner input.
                            # Retain it through a temporary storage outage.
                            log.error('QQ已接收消息等待入库 type=%s',type(exc).__name__,exc_info=exc)
                            await asyncio.sleep(.2)
                finally:
                    buffered_bytes -= size
                    incoming.task_done()
        delivery = asyncio.create_task(deliver())
        identify = asyncio.create_task(self._identify(ws,identified))
        try:
            while True:
                raw = await asyncio.wait_for(ws.receive_text(),self.config.heartbeat_timeout)
                if len(raw)>1024*1024:
                    await ws.close(code=1009)
                    break
                try:
                    data = json.loads(raw)
                except json.JSONDecodeError:
                    log.warning("QQ忽略无效JSON事件")
                    continue
                if not isinstance(data,dict):
                    continue
                self.last_seen = self.now()
                echo = data.get("echo")
                if isinstance(echo,str) and echo in self.pending:
                    future = self.pending[echo]
                    if not future.done():
                        future.set_result(data)
                    continue
                if str(data.get("self_id")) != self.config.account_id:
                    continue
                if data.get("post_type")=="meta_event":
                    if data.get("meta_event_type")=="heartbeat":
                        self.online = (data.get("status") or {}).get("online") is True
                    continue
                if (data.get('post_type')!='message' or data.get('message_type')!='private'
                        or str(data.get('user_id'))!=self.config.owner_id or data.get('group_id') is not None):
                    continue
                if delivery.done():
                    await delivery
                size = len(raw.encode('utf-8'))
                if incoming.full() or buffered_bytes+size>262144:
                    if identified.is_set():
                        # One extra, already read event crosses the cap. Close
                        # receiving now, then hand it off after the bounded queue.
                        overflow = (data,size)
                    log.warning('QQ收包暂存达到上限 count=%s bytes=%s',incoming.qsize(),buffered_bytes)
                    await self._bounded_close(ws,1013)
                    break
                buffered_bytes += size
                incoming.put_nowait((data,size))
        except WebSocketDisconnect:
            log.info("QQ协议连接断开")
        except asyncio.CancelledError:
            if not self.closing:
                raise
        except Exception as exc:
            log.warning("QQ协议连接结束 type=%s",type(exc).__name__,exc_info=exc)
        finally:
            async def finish():
                nonlocal buffered_bytes
                try:
                    identify.cancel()
                    await asyncio.gather(identify,return_exceptions=True)
                    if self.socket is ws:
                        self.socket = None
                        self.verified = self.online = False
                        for future in list(self.pending.values()):
                            if not future.done():
                                future.set_exception(ConnectionError('qq_disconnected'))
                        await self._bounded_close(ws,1001)
                    if self.close_task is not None:
                        await asyncio.gather(self.close_task,return_exceptions=True)
                        self.close_task = None
                    if identified.is_set():
                        if overflow is not None:
                            buffered_bytes += overflow[1]
                            await incoming.put(overflow)
                        await incoming.put(None)
                        await delivery
                    else:
                        # An unverified connection never authorizes persistence.
                        delivery.cancel()
                        await asyncio.gather(delivery,return_exceptions=True)
                finally:
                    self.receiver_task = None
            finishing = asyncio.create_task(finish())
            cancelled = None
            while not finishing.done():
                try:
                    await asyncio.shield(finishing)
                except asyncio.CancelledError as exc:
                    # Cancellation is propagated after the trusted handoff;
                    # repeated cancellation cannot detach pending input.
                    cancelled = exc
            finishing.result()
            if cancelled is not None and not self.closing:
                # Preserve the cancellation object, including AnyIO's scope
                # token; a fresh CancelledError escapes its originating scope.
                raise cancelled

    async def close(self):
        receiver = self.receiver_task
        self.closing = True
        if self.socket:
            self.verified = self.online = False
            await self._bounded_close(self.socket,1001)
        if receiver is not None and receiver is not asyncio.current_task():
            if not receiver.done():
                receiver.cancel()
            await asyncio.gather(asyncio.shield(receiver),return_exceptions=True)

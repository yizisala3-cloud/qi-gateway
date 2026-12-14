"""Terminal QQ shutdown drains actual tool threads before closing SQLite."""
import asyncio
from pathlib import Path
import sqlite3
import threading
from unittest.mock import patch

import pytest

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_reminders import ReminderTools, iso
from tests.test_qqbot import Clock, Model, Transport
from tests.test_qqbot_planning import occurrence


def runtime_at(path):
    runtime = QQRuntime(QQConfig(enabled=True, account_id='12345', owner_id='67890',
        assistant_id='tool-shutdown', planning_enabled=True, store_path=str(path/'qq.db')),
        now=Clock(), model=Model(), transport=Transport())
    runtime.activate()
    return runtime


async def wait_for(condition):
    async with asyncio.timeout(3):
        while not condition():
            await asyncio.sleep(0.01)


@pytest.mark.parametrize('kind', ['reminders', 'preferences'])
@pytest.mark.parametrize('preopen', [False, True])
def test_terminal_stop_rejects_first_open_and_reopen_for_both_caches(tmp_path, kind, preopen):
    async def check():
        runtime = runtime_at(tmp_path)
        get = (lambda: runtime.reminders.store) if kind == 'reminders' else (lambda: runtime.planning.preferences)
        old = get() if preopen else None
        await runtime.stop()
        with pytest.raises(ValueError, match='已关闭'):
            await asyncio.to_thread(get)
        if old is not None:
            with pytest.raises(sqlite3.ProgrammingError, match='closed'):
                old.conn.execute('select 1')
        assert runtime.reminders._store is None and runtime.planning._preferences is None
        assert not runtime.tool_jobs
    asyncio.run(check())


@pytest.mark.parametrize('branch', ['reminder', 'snapshot', 'target', 'execute'])
@pytest.mark.parametrize('owned', [False, True])
def test_stop_waits_for_each_tool_thread_branch_including_external_callers(tmp_path, branch, owned):
    async def check():
        runtime = runtime_at(tmp_path)
        turn = runtime.planning.turn('开始阅读', 'shutdown-'+branch)
        turn.read = True
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()
        if branch == 'reminder':
            name, arguments, owner, attribute = 'reminders_read', {}, turn.reminder_tools, 'call'
        elif branch == 'snapshot':
            name, arguments, owner, attribute = 'planning_read', {}, runtime.planning, 'snapshot'
        elif branch == 'target':
            name, arguments, owner, attribute = 'planning_change', dict(
                action='start', occurrence_id=1, instruction='开始阅读'), turn, '_check_target'
        else:
            name, arguments, owner, attribute = 'planning_confirm', {}, turn, '_execute'
        original = getattr(owner, attribute)
        observations = []

        def blocked(*args):
            entered.set()
            assert release.wait(3), 'tool worker was not released'
            try:
                observations.append((runtime.closed, runtime.store.conn.execute('select 1').fetchone()[0]))
                return original(*args)
            finally:
                finished.set()

        caller = stop = None
        try:
            with patch.object(owner, attribute, side_effect=blocked), \
                    patch('gateway.planning.today_board', return_value=dict(progress=[], attention=[])), \
                    patch('gateway.planning.list_occurrences', return_value=[]), \
                    patch('gateway.planning.get_occurrence', return_value=occurrence(runtime.now())):
                caller = asyncio.create_task(turn.call(name, arguments))
                if owned:
                    runtime.tasks = [caller]
                await wait_for(entered.is_set)
                stop = asyncio.create_task(runtime.stop())
                await asyncio.sleep(0.03)
                assert not stop.done() and not runtime.closed
                assert runtime.tool_jobs
                release.set()
                await asyncio.wait_for(stop, 2)
                await asyncio.gather(caller, return_exceptions=True)
                assert finished.is_set() and observations == [(False, 1)]
                assert runtime.closed and not runtime.tool_jobs
        finally:
            release.set()
            if stop is not None:
                await asyncio.gather(stop, return_exceptions=True)
            if caller is not None:
                await asyncio.gather(caller, return_exceptions=True)
            await runtime.stop()
    asyncio.run(check())


def test_repeated_caller_cancellation_cannot_detach_a_worker_from_shutdown(tmp_path):
    async def check():
        runtime = runtime_at(tmp_path)
        turn = runtime.planning.turn('看看待办', 'repeated-cancel')
        entered, release = threading.Event(), threading.Event()

        def blocked(*args):
            entered.set()
            assert release.wait(3)
            assert not runtime.closed
            return dict(progress=[], attention=[], done=[])

        caller = stop = None
        try:
            with patch.object(runtime.planning, 'snapshot', side_effect=blocked):
                caller = asyncio.create_task(turn.call('planning_read', {}))
                await wait_for(entered.is_set)
                caller.cancel()
                await wait_for(lambda: turn.cancelled)
                caller.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await caller
                assert runtime.tool_jobs
                stop = asyncio.create_task(runtime.stop())
                await asyncio.sleep(0.03)
                assert not stop.done()
                release.set()
                await asyncio.wait_for(stop, 2)
                assert runtime.closed and not runtime.tool_jobs
        finally:
            release.set()
            if stop is not None:
                await asyncio.gather(stop, return_exceptions=True)
            if caller is not None:
                await asyncio.gather(caller, return_exceptions=True)
            await runtime.stop()
    asyncio.run(check())


def test_cancelled_stop_keeps_stores_open_until_retry_drains_worker(tmp_path):
    async def check():
        runtime = runtime_at(tmp_path)
        turn = runtime.planning.turn('看看待办', 'stop-retry')
        entered, release = threading.Event(), threading.Event()

        def blocked(*args):
            entered.set()
            assert release.wait(3)
            assert runtime.store.conn.execute('select 1').fetchone()[0] == 1
            return dict(progress=[], attention=[], done=[])

        caller = stop = None
        try:
            with patch.object(runtime.planning, 'snapshot', side_effect=blocked):
                caller = asyncio.create_task(turn.call('planning_read', {}))
                await wait_for(entered.is_set)
                stop = asyncio.create_task(runtime.stop())
                await asyncio.sleep(0.03)
                stop.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await stop
                assert not runtime.closed and runtime.tool_jobs
                release.set()
                await asyncio.wait_for(caller, 2)
                with patch.object(runtime.store, 'close', wraps=runtime.store.close) as close:
                    await asyncio.gather(runtime.stop(), runtime.stop())
                    assert close.call_count == 1
                assert runtime.closed and not runtime.tool_jobs
        finally:
            release.set()
            if caller is not None:
                await asyncio.gather(caller, return_exceptions=True)
            await runtime.stop()
    asyncio.run(check())


def test_cancelled_worker_failure_is_logged_and_does_not_skip_closure(tmp_path, caplog):
    async def check():
        runtime = runtime_at(tmp_path)
        turn = runtime.planning.turn('看看待办', 'worker-error')
        entered, release = threading.Event(), threading.Event()

        def blocked(*args):
            entered.set()
            assert release.wait(3)
            raise OSError('worker failure during cancellation')

        caller = stop = None
        try:
            with patch.object(runtime.planning, 'snapshot', side_effect=blocked):
                caller = asyncio.create_task(turn.call('planning_read', {}))
                runtime.tasks = [caller]
                await wait_for(entered.is_set)
                stop = asyncio.create_task(runtime.stop())
                await wait_for(lambda: turn.cancelled)
                release.set()
                await asyncio.wait_for(stop, 2)
                assert runtime.closed and not runtime.tool_jobs
                assert 'worker failure during cancellation' in caplog.text
        finally:
            release.set()
            if stop is not None:
                await asyncio.gather(stop, return_exceptions=True)
            await runtime.stop()
    asyncio.run(check())


def test_shutdown_rejects_a_paused_reminder_write_before_opening_sidecar(tmp_path):
    async def check():
        runtime = runtime_at(tmp_path)
        query = '一分钟后提醒我喝水'
        turn = runtime.planning.turn(query, 'cancelled-write')
        entered, release = threading.Event(), threading.Event()
        original = ReminderTools.call

        def blocked(tools, *args):
            entered.set()
            assert release.wait(3)
            return original(tools, *args)

        caller = stop = None
        try:
            with patch.object(ReminderTools, 'call', blocked):
                caller = asyncio.create_task(turn.call('reminder_save', dict(content='喝水',
                    at=iso(runtime.now()+60), repeat='once', instruction=query)))
                runtime.tasks = [caller]
                await wait_for(entered.is_set)
                stop = asyncio.create_task(runtime.stop())
                await wait_for(lambda: turn.cancelled)
                release.set()
                await asyncio.wait_for(stop, 2)
                assert runtime.closed and runtime.reminders._store is None
                assert not Path(runtime.planning.preference_path).exists()
        finally:
            release.set()
            if stop is not None:
                await asyncio.gather(stop, return_exceptions=True)
            await runtime.stop()
    asyncio.run(check())


def test_calls_after_stop_are_rejected_before_ledger_or_sidecar_access(tmp_path):
    async def check():
        runtime = runtime_at(tmp_path)
        turn = runtime.planning.turn('看看提醒', 'late-call')
        await runtime.stop()
        with patch.object(runtime.store, 'owns', side_effect=AssertionError('closed ledger accessed')):
            result = await turn.call('reminders_read', {})
            assert result['ok'] is False and result['saved'] is False
            with pytest.raises(ValueError, match='已取消'):
                turn.reminder_tools.call('reminders_read', {})
        assert not runtime.tool_jobs and runtime.reminders._store is None
    asyncio.run(check())

"""Real SQLite cache ownership under concurrent initialization and shutdown."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from types import SimpleNamespace
import sqlite3
import threading
from unittest.mock import patch

import pytest

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_planning_state import PlanningPreferences
from gateway.qqbot_reminders import ReminderStore, iso
from tests.test_qqbot import Clock, Model, Transport


@pytest.fixture(params=['reminders', 'preferences'])
def cache(request, tmp_path):
    clock = Clock()
    runtime = QQRuntime(QQConfig(enabled=True, account_id='12345', owner_id='67890',
        assistant_id='lifecycle', planning_enabled=True, store_path=str(tmp_path/'qq.db')),
        now=clock, model=Model(), transport=Transport())
    opened = []
    if request.param == 'reminders':
        service, attribute, target, factory = runtime.reminders, 'store', \
            'gateway.qqbot_reminders.ReminderStore', ReminderStore
    else:
        service, attribute, target, factory = runtime.planning, 'preferences', \
            'gateway.qqbot_planning.PlanningPreferences', PlanningPreferences

    def create(*args):
        store = factory(*args)
        opened.append(store)
        return store

    state = SimpleNamespace(runtime=runtime, service=service, target=target,
        get=lambda: getattr(service, attribute), create=create, opened=opened, clock=clock,
        kind=request.param)
    yield state
    runtime.store.close()
    # Also release connections leaked by the old implementation in negative controls.
    for store in opened:
        store.close()


def assert_closed(stores):
    for store in stores:
        with pytest.raises(sqlite3.ProgrammingError, match='closed'):
            store.conn.execute('select 1')


def test_concurrent_first_access_has_one_instance_and_no_leaked_connection(cache):
    entered, release, second_started = threading.Event(), threading.Event(), threading.Event()
    factory_lock = threading.Lock()

    def slow_create(*args):
        with factory_lock:
            store = cache.create(*args)
            first = len(cache.opened) == 1
        if first:
            entered.set()
            assert release.wait(3), 'first initialization was not released'
        return store

    def second_get():
        second_started.set()
        return cache.get()

    with patch(cache.target, side_effect=slow_create), ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cache.get)
        try:
            assert entered.wait(3)
            second = workers.submit(second_get)
            assert second_started.wait(3)
            with pytest.raises(FutureTimeout):
                second.result(0.05)
        finally:
            release.set()
        stores = [first.result(3), second.result(3)]
    assert stores[0] is stores[1]
    assert len(cache.opened) == 1
    cache.runtime.store.close()
    assert_closed(cache.opened)


def test_close_waits_for_initialization_and_closes_the_published_instance(cache):
    entered, release, closing = threading.Event(), threading.Event(), threading.Event()

    def slow_create(*args):
        store = cache.create(*args)
        entered.set()
        assert release.wait(3), 'initialization was not released'
        return store

    def close():
        closing.set()
        cache.service.close()

    with patch(cache.target, side_effect=slow_create), ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cache.get)
        try:
            assert entered.wait(3)
            last = workers.submit(close)
            assert closing.wait(3)
            with pytest.raises(FutureTimeout):
                last.result(0.05)
        finally:
            release.set()
        first.result(3)
        last.result(3)
    assert_closed(cache.opened)


def test_concurrent_closes_close_the_cached_connection_once(cache):
    with patch(cache.target, side_effect=cache.create):
        store = cache.get()
    entered, release, closing = threading.Event(), threading.Event(), threading.Event()
    original = store.close

    def slow_close():
        entered.set()
        assert release.wait(3), 'close was not released'
        original()

    def close_again():
        closing.set()
        cache.service.close()

    with patch.object(store, 'close', side_effect=slow_close) as closed, \
            ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cache.service.close)
        try:
            assert entered.wait(3)
            second = workers.submit(close_again)
            assert closing.wait(3)
            with pytest.raises(FutureTimeout):
                second.result(0.05)
        finally:
            release.set()
        first.result(3)
        second.result(3)
        assert closed.call_count == 1
    assert_closed(cache.opened)


def test_initialization_failure_releases_waiter_and_allows_retry(cache):
    entered, release, waiting = threading.Event(), threading.Event(), threading.Event()
    calls = 0

    def failing_create(*args):
        nonlocal calls
        calls += 1
        if calls == 1:
            entered.set()
            assert release.wait(3), 'failed initialization was not released'
            raise OSError('sidecar unavailable')
        return cache.create(*args)

    def retry_get():
        waiting.set()
        return cache.get()

    with patch(cache.target, side_effect=failing_create), ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cache.get)
        try:
            assert entered.wait(3)
            second = workers.submit(retry_get)
            assert waiting.wait(3)
        finally:
            release.set()
        with pytest.raises(OSError, match='sidecar unavailable'):
            first.result(3)
        recovered = second.result(3)
        assert cache.get() is recovered
    assert calls == 2 and len(cache.opened) == 1
    cache.service.close()
    assert_closed(cache.opened)


def test_active_cache_can_reopen_without_losing_saved_data(cache):
    with patch(cache.target, side_effect=cache.create):
        first = cache.get()
        if cache.kind == 'reminders':
            saved = first.save(dict(content='保留事项', at=iso(cache.clock()+60), repeat='once'),
                'reopen-lifecycle-operation', cache.clock())['reminder']
        else:
            saved = first.save(10, dict(start=True, end=False, version=0), cache.clock())
        cache.service.close()
        assert_closed([first])
        second = cache.get()
        assert second is not first
        restored = second.plan(saved['id']) if cache.kind == 'reminders' else second.get(10)
        assert restored == saved
        cache.service.close()
        cache.service.close()
    assert len(cache.opened) == 2
    assert_closed(cache.opened)


def test_close_failure_preserves_cached_instance_for_retry(cache):
    with patch(cache.target, side_effect=cache.create):
        store = cache.get()
        with patch.object(store, 'close', side_effect=OSError('close unavailable')):
            with pytest.raises(OSError, match='close unavailable'):
                cache.service.close()
        assert cache.get() is store
        cache.service.close()
    assert_closed(cache.opened)


def test_real_scan_and_qq_tool_share_one_cached_store(tmp_path):
    clock = Clock()
    runtime = QQRuntime(QQConfig(enabled=True, account_id='12345', owner_id='67890',
        assistant_id='scan-tool', planning_enabled=True, store_path=str(tmp_path/'qq.db')),
        now=clock, model=Model(), transport=Transport())
    runtime.activate()
    runtime.reminders.next_cleanup = clock()+60
    turn = runtime.planning.turn('看看提醒', 'scan-tool-turn')
    entered, release, tool_started = threading.Event(), threading.Event(), threading.Event()
    opened = []

    def slow_create(*args):
        store = ReminderStore(*args)
        opened.append(store)
        if len(opened) == 1:
            entered.set()
            assert release.wait(3), 'scan initialization was not released'
        return store

    def read_tool():
        tool_started.set()
        return turn.reminder_tools.call('reminders_read', {})

    try:
        with patch('gateway.planning.list_occurrences', return_value=[]), \
                patch('gateway.qqbot_reminders.ReminderStore', side_effect=slow_create), \
                ThreadPoolExecutor(max_workers=2) as workers:
            scan = workers.submit(runtime.reminders._scan)
            try:
                assert entered.wait(3)
                tool = workers.submit(read_tool)
                assert tool_started.wait(3)
                with pytest.raises(FutureTimeout):
                    tool.result(0.05)
            finally:
                release.set()
            assert scan.result(3) == []
            assert tool.result(3)['plans'] == []
        assert len(opened) == 1
        runtime.store.close()
        assert_closed(opened)
    finally:
        runtime.store.close()
        for store in opened:
            store.close()

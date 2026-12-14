"""Receipt snapshots and cached outcomes cannot cross send-attempt boundaries."""
import json
import sqlite3
import threading
from unittest.mock import patch

import pytest

from gateway.qqbot_store import QQStore


@pytest.fixture
def ledgers(tmp_path):
    path = tmp_path/'messages.sqlite3'
    first, second = QQStore(path,'attempt-test'), QQStore(path,'attempt-test')
    first.queue('attempt-job','reply',[{'type':'text','data':{'text':'test'}}],'test',100,10000)
    task = first.claim_send(101)
    try:
        yield first,second,task
    finally:
        first.close();second.close()


def journal(store, task, status):
    store.conn.execute("CREATE TRIGGER hold_receipt BEFORE UPDATE OF status ON outbox "
        "WHEN OLD.status='in_flight' BEGIN SELECT RAISE(ABORT,'hold result'); END")
    try:
        with pytest.raises(sqlite3.IntegrityError):
            store.finish_send(task['id'],status,102,attempt_id=task['send_attempt'])
    finally:
        store.conn.execute('DROP TRIGGER hold_receipt')
    return store.conn.execute('SELECT receipt FROM send_receipts WHERE task_id=?',(task['id'],)).fetchone()[0]


def test_old_cached_and_late_callback_outcomes_cannot_requeue_new_attempt(ledgers):
    first,second,old = ledgers
    journal(first,old,'queued')
    second.retry_receipts(103)
    new = second.claim_send(104)
    assert new['send_attempt'] != old['send_attempt']
    first.retry_receipts(105)
    assert first.counts() == {'in_flight':1}
    assert first.conn.execute('SELECT count(*) FROM send_receipts').fetchone()[0] == 0
    second.finish_send(new['id'],'confirmed',106,'new-ack',attempt_id=new['send_attempt'])
    first.finish_send(old['id'],'queued',107,attempt_id=old['send_attempt'])
    assert first.counts() == {'confirmed':1}
    assert len(first.history()) == 1


@pytest.mark.parametrize('status',['confirmed','unknown'])
def test_stale_snapshot_cannot_remove_new_durable_result(ledgers,status):
    first,second,old = ledgers
    stale = journal(first,old,'queued')
    second.retry_receipts(103)
    new = second.claim_send(104)
    fresh = journal(second,new,status)
    first._apply_receipt(**json.loads(stale),receipt_snapshot=stale,current_time=105)
    assert first.counts() == {'in_flight':1}
    assert first.conn.execute('SELECT receipt FROM send_receipts').fetchone()[0] == fresh
    second.retry_receipts(106)
    first.retry_receipts(107)
    assert first.counts() == {status:1}
    assert len(first.history()) == (1 if status=='confirmed' else 0)


def test_matching_journal_for_old_attempt_does_not_change_new_inflight_row(ledgers):
    first,second,old = ledgers
    stale = journal(first,old,'queued')
    second.retry_receipts(103)
    new = second.claim_send(104)
    first.conn.execute('INSERT INTO send_receipts VALUES(?,?)',(old['id'],stale))
    first._apply_receipt(**json.loads(stale),receipt_snapshot=stale,current_time=105)
    assert first.counts() == {'in_flight':1}
    second.finish_send(new['id'],'confirmed',106,'ack',attempt_id=new['send_attempt'])
    assert first.counts() == {'confirmed':1}


def test_two_replayers_apply_one_durable_outcome(ledgers):
    first,second,task = ledgers
    journal(first,task,'confirmed')
    start=threading.Barrier(2);errors=[]
    def replay(store):
        try:
            start.wait(timeout=3);store.retry_receipts(103)
        except BaseException as error:
            errors.append(error)
    threads=[threading.Thread(target=replay,args=(store,)) for store in (first,second)]
    for thread in threads:thread.start()
    for thread in threads:thread.join(timeout=5)
    assert not errors and not any(thread.is_alive() for thread in threads)
    assert first.counts() == {'confirmed':1} and len(first.history()) == 1


@pytest.mark.parametrize('status',['confirmed','unknown','queued'])
def test_pre_upgrade_journal_reconciles_with_nullable_legacy_attempt(tmp_path,status):
    path=tmp_path/'legacy.sqlite3'
    with sqlite3.connect(path) as old:
        old.executescript('''
            CREATE TABLE outbox(id INTEGER PRIMARY KEY,task_key TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL,payload TEXT NOT NULL,summary TEXT NOT NULL,
                created REAL NOT NULL,expires REAL NOT NULL,status TEXT NOT NULL,
                provider_id TEXT,error TEXT);
            CREATE TABLE send_receipts(task_id INTEGER PRIMARY KEY,receipt TEXT NOT NULL);
            INSERT INTO outbox VALUES(1,'legacy','reply','[]','legacy',100,10000,'in_flight',NULL,NULL);
        ''')
        old.execute('INSERT INTO send_receipts VALUES(?,?)',(1,json.dumps(dict(
            task_id=1,status=status,now=102,provider_id=None,error=None,day='',cooldown=3600))))
    current=QQStore(path,'legacy-attempt')
    try:
        current.retry_receipts(103)
        assert current.counts() == {status:1}
        assert len(current.history()) == (1 if status=='confirmed' else 0)
        if status=='queued':
            new=current.claim_send(104)
            assert new['send_attempt']
            current.finish_send(new['id'],'confirmed',105,attempt_id=new['send_attempt'])
            assert current.counts() == {'confirmed':1}
    finally:
        current.close()


def test_runtime_attempt_keeps_observed_result_before_failed_local_io(ledgers):
    first,second,task=ledgers
    with patch.object(first,'_journal_receipts',side_effect=sqlite3.OperationalError('offline')):
        with pytest.raises(sqlite3.OperationalError):
            first.finish_send(task['id'],'confirmed',102,'ack',attempt_id=task['send_attempt'])
    first.retry_receipts(103)
    assert second.counts() == {'confirmed':1} and len(second.history()) == 1


def orphan_after_queued_result(first, second, task, *, legacy=False):
    if legacy:
        first.conn.execute('UPDATE outbox SET send_attempt=NULL WHERE id=?',(task['id'],))
        task = {**task,'send_attempt':None}
    stale = journal(first,task,'queued')
    second.retry_receipts(103)
    newer = second.claim_send(104)
    assert newer['send_attempt'] != task['send_attempt']
    return stale,newer


@pytest.mark.parametrize('legacy',[False,True])
@pytest.mark.parametrize('location',['cache','journal','both'])
def test_recovery_ignores_old_attempt_protection_after_receipt_retry_failure(ledgers,legacy,location):
    first,second,task = ledgers
    stale,newer = orphan_after_queued_result(first,second,task,legacy=legacy)
    recovering = first if location != 'journal' else second
    if location != 'cache':
        first.conn.execute('INSERT INTO send_receipts VALUES(?,?)',(task['id'],stale))
    with patch.object(recovering,'_journal_receipts',side_effect=sqlite3.OperationalError('busy')):
        recovering.recover(105,'2026-11-01')
    assert recovering.counts() == {'unknown':1}
    assert recovering.conn.execute('SELECT send_attempt FROM outbox').fetchone()[0] == newer['send_attempt']
    for _ in range(3):
        first.retry_receipts(106)
        second.recover(106,'2026-11-01')
        assert second.claim_send(106) is None
    assert recovering.counts() == {'unknown':1}
    assert not first._pending_receipts
    assert recovering.conn.execute('SELECT count(*) FROM send_receipts').fetchone()[0] == 0
    assert recovering.history() == []


@pytest.mark.parametrize('legacy',[False,True])
@pytest.mark.parametrize('location',['cache','journal'])
@pytest.mark.parametrize('status',['confirmed','unknown','queued'])
def test_recovery_preserves_current_known_result_until_storage_recovers(ledgers,legacy,location,status):
    first,second,task = ledgers
    if legacy:
        first.conn.execute('UPDATE outbox SET send_attempt=NULL WHERE id=?',(task['id'],))
        task = {**task,'send_attempt':None}
    if location == 'cache':
        with patch.object(first,'_journal_receipts',side_effect=sqlite3.OperationalError('busy')):
            with pytest.raises(sqlite3.OperationalError):
                first.finish_send(task['id'],status,102,attempt_id=task['send_attempt'])
        assert first.conn.execute('SELECT count(*) FROM send_receipts').fetchone()[0] == 0
        recovering = first
    else:
        raw = journal(first,task,status)
        if legacy:
            receipt = json.loads(raw)
            del receipt['attempt_id']  # Persisted before the attempt column existed.
            first.conn.execute('UPDATE send_receipts SET receipt=?',(json.dumps(receipt),))
        recovering = second  # A fresh owner has no live result cache.
    with patch.object(recovering,'_journal_receipts',side_effect=sqlite3.OperationalError('busy')):
        recovering.recover(103,'2026-11-01')
    assert recovering.counts() == {'in_flight':1}
    assert recovering.history() == []
    for _ in range(3):
        recovering.retry_receipts(104)
    assert recovering.counts() == {status:1}
    assert len(recovering.history()) == (1 if status == 'confirmed' else 0)
    if status == 'queued':
        newer = recovering.claim_send(105)
        assert newer['send_attempt'] and newer['send_attempt'] != task['send_attempt']
    else:
        assert recovering.claim_send(105) is None


@pytest.mark.parametrize('kind',['proactive','planning','reminder'])
def test_stale_attempt_recovery_counts_and_callbacks_settle_once(ledgers,kind):
    first,second,task = ledgers
    stale,newer = orphan_after_queued_result(first,second,task)
    first.conn.execute("UPDATE outbox SET kind=?,planning_context=? WHERE id=?",
        (kind,json.dumps({'key':'orphan'}),newer['id']))
    first.conn.execute('INSERT INTO send_receipts VALUES(?,?)',(task['id'],stale))
    callbacks = []
    first.planning_receipt = lambda *args:callbacks.append(args)
    first.reminder_receipt = lambda *args:callbacks.append(args)
    with patch.object(first,'_journal_receipts',side_effect=sqlite3.OperationalError('busy')):
        first.recover(105,'2026-11-01')
    for _ in range(3):
        first.retry_receipts(106)
        first.recover(106,'2026-11-01')
    assert first.counts() == {'unknown':1}
    assert first.claim_send(106) is None
    if kind == 'proactive':
        assert first.state()['count'] == first.state()['unanswered'] == 1
        assert callbacks == []
    else:
        assert callbacks == [({'key':'orphan'},'unknown',105)]

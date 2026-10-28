"""Real PostgreSQL migration replays and multi-process compare-and-swap writes."""
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from uuid import uuid4
import pytest
from test_channel_persona_pgserver import database, db, ROOT, MIGRATION, ORIGINAL
from gateway import channel_persona as cp

COLLECTIONS = ROOT / 'supabase/migrations/20261028020000_channel_persona_collections.sql'


class SQLQuery:
    def __init__(self, uri):
        self.uri, self.filters, self.payload = uri, [], None
    def select(self, fields): return self
    def limit(self, limit): return self
    def eq(self, key, value):
        assert key in ('key', 'updated_at')
        self.filters.append((key, value))
        return self
    def update(self, payload):
        self.payload = payload
        return self
    def execute(self):
        import psycopg
        from psycopg.types.json import Jsonb
        where = ' and '.join(key + '=%s' for key, _ in self.filters)
        args = [value for _, value in self.filters]
        with psycopg.connect(self.uri, autocommit=True) as conn:
            if self.payload is None:
                rows = conn.execute('select key,value,updated_at from app_settings where ' + where, args).fetchall()
            else:
                rows = conn.execute('update app_settings set value=%s,updated_at=%s where ' + where
                    + ' returning key,value,updated_at', [Jsonb(self.payload['value']), self.payload['updated_at'], *args]).fetchall()
        return SimpleNamespace(data=[{'key': r[0], 'value': r[1], 'updated_at': r[2].isoformat()} for r in rows])


@pytest.fixture
def collection(db, database, monkeypatch):
    db.execute(MIGRATION.read_text(encoding='utf8'))
    db.execute(COLLECTIONS.read_text(encoding='utf8'))
    class Client:
        def table(self, name):
            assert name == 'app_settings'
            return SQLQuery(database[1])
    monkeypatch.setattr(cp.db, 'get_client', lambda: Client())
    return db


def test_migration_preserves_all_default_rows_and_both_channel_texts(collection):
    doc = cp.read_persona('default')
    assert doc['content'] == ORIGINAL
    assert len(doc['profiles']) == 2
    assert sum(p['is_active'] for p in doc['profiles']) == 1
    assert any(p['content'] == 'inactive' for p in doc['profiles'])
    for channel in ('qq', 'sky'):
        assert cp.read_persona(channel)['content'] == ORIGINAL
        assert collection.execute('select value from app_settings where key=%s', ('persona.' + channel,)).fetchone()[0] == {'content': ORIGINAL}
    assert collection.execute('select count(*) from persona').fetchone()[0] == 2


@pytest.mark.parametrize('channel', ['default', 'qq', 'sky'])
def test_replay_keeps_new_profiles_edits_and_active_selection(collection, channel):
    doc = cp.read_persona(channel)
    identity = str(uuid4())
    doc = cp.create_persona(channel, identity, 'second', '\r\nnew text\r\n  ', doc['updated_at'])
    cp.activate_persona(channel, identity, doc['updated_at'])
    before = collection.execute('select key,value,updated_at from app_settings order by key').fetchall()
    collection.execute(MIGRATION.read_text(encoding='utf8'))
    collection.execute(COLLECTIONS.read_text(encoding='utf8'))
    assert collection.execute('select key,value,updated_at from app_settings order by key').fetchall() == before
    assert cp.load_channel_persona(channel) == '\r\nnew text\r\n  '


def test_concurrent_real_connections_cannot_enable_two_or_erase_each_other(collection):
    doc = cp.read_persona('qq')
    a, b = str(uuid4()), str(uuid4())
    doc = cp.create_persona('qq', a, 'A', 'content-a', doc['updated_at'])
    doc = cp.create_persona('qq', b, 'B', 'content-b', doc['updated_at'])
    def switch(identity):
        try:
            return cp.activate_persona('qq', identity, doc['updated_at'])
        except cp.PersonaConflict:
            return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(switch, (a, b)))
    assert sum(result is not None for result in outcomes) == 1
    current = cp.read_persona('qq')
    assert current['active_id'] in (a, b)
    assert len(current['profiles']) == 3
    assert sum(p['is_active'] for p in current['profiles']) == 1


def test_missing_earlier_migration_rolls_back_every_collection_change(db):
    import psycopg
    with pytest.raises(psycopg.errors.RaiseException):
        db.execute(COLLECTIONS.read_text(encoding='utf8'))
    db.execute('rollback')
    assert db.execute("select count(*) from app_settings where key like 'persona.%'").fetchone()[0] == 0


def test_parallel_collection_initialization_keeps_one_copy(db, database):
    import psycopg
    db.execute(MIGRATION.read_text(encoding='utf8'))
    def initialize(_):
        with psycopg.connect(database[1], autocommit=True) as conn:
            conn.execute(COLLECTIONS.read_text(encoding='utf8'))
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(initialize, range(3)))
    assert db.execute("select count(*) from app_settings where key like 'persona.collection.%'").fetchone()[0] == 3

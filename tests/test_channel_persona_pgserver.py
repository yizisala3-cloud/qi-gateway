"""Disposable PostgreSQL: exact copying, replays, concurrency and RLS."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase/migrations/20261028010000_split_channel_personas.sql"
ORIGINAL = '  原主人设完整原文\n【身份】\n引号"与反斜线\\以及末尾空格  '


@pytest.fixture(scope="module")
def database(request, tmp_path_factory):
    if not request.config.getoption("--db"):
        pytest.skip("use --db for disposable PostgreSQL")
    import pgserver
    import psycopg
    server = pgserver.get_server(tmp_path_factory.mktemp("channel-persona-pg"), cleanup_mode="stop")
    conn = None
    try:
        conn = psycopg.connect(server.get_uri(), autocommit=True)
        conn.execute("""create role anon nologin; create role authenticated nologin;
            create role service_role nologin bypassrls;
            grant usage on schema public to anon, authenticated, service_role;
            create table public.persona(id integer generated always as identity primary key,
                name text not null, content text not null, is_active boolean not null default true,
                updated_at timestamptz not null default now());""")
        conn.execute((ROOT / "supabase/migrations/20260920010000_create_app_settings.sql").read_text(encoding="utf8"))
        yield conn, server.get_uri()
    finally:
        if conn is not None:
            conn.close()
        server.cleanup()


@pytest.fixture
def db(database):
    conn = database[0]
    conn.execute("truncate public.persona, public.app_settings restart identity")
    conn.execute("insert into persona(name,content,is_active,updated_at) values('历史人设','inactive',false,'2026-01-01')")
    conn.execute("insert into persona(name,content,updated_at) values('栖-主人设',%s,'2026-07-26T16:56:23+00:00')", (ORIGINAL,))
    conn.execute("insert into app_settings(key,value) values('sky.enabled','false'::jsonb)")
    return conn


def snapshot(conn):
    return conn.execute("select key,value,updated_at from app_settings order by key").fetchall()


def test_exact_copy_rename_and_unrelated_data(db):
    before = db.execute("select content,updated_at,is_active from persona where id=2").fetchone()
    db.execute(MIGRATION.read_text(encoding="utf8"))
    for key in ("persona.qq", "persona.sky"):
        assert db.execute("select value->>'content' from app_settings where key=%s", (key,)).fetchone()[0] == ORIGINAL
    assert db.execute("select name from persona where id=2").fetchone()[0] == "默认人设"
    assert db.execute("select content,updated_at,is_active from persona where id=2").fetchone() == before
    assert db.execute("select content from persona where id=1").fetchone()[0] == "inactive"
    assert db.execute("select value from app_settings where key='sky.enabled'").fetchone()[0] is False


def test_replay_preserves_channel_edits_and_source_changes(db):
    from psycopg.types.json import Jsonb
    db.execute(MIGRATION.read_text(encoding="utf8"))
    db.execute("update app_settings set value=%s where key='persona.qq'", (Jsonb({"content": "QQ edited"}),))
    db.execute("update app_settings set value=%s where key='persona.sky'", (Jsonb({"content": "Sky edited"}),))
    db.execute("update persona set content='new default',name='custom default' where id=2")
    before = snapshot(db)
    db.execute(MIGRATION.read_text(encoding="utf8"))
    db.execute(MIGRATION.read_text(encoding="utf8"))
    assert snapshot(db) == before
    assert db.execute("select name,content from persona where id=2").fetchone() == ("custom default", "new default")


def test_missing_source_rolls_back_without_creating_empty_personas(db):
    import psycopg
    db.execute("update persona set is_active=false")
    before = snapshot(db)
    with pytest.raises(psycopg.errors.RaiseException):
        db.execute(MIGRATION.read_text(encoding="utf8"))
    db.execute("rollback")
    assert snapshot(db) == before


def test_parallel_replays_seed_each_channel_once(db, database):
    import psycopg
    def run(_):
        with psycopg.connect(database[1], autocommit=True) as other:
            other.execute(MIGRATION.read_text(encoding="utf8"))
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(run, range(3)))
    assert db.execute("select count(*) from app_settings where key in ('persona.qq','persona.sky')").fetchone()[0] == 2
    assert all(row[1] == {"content": ORIGINAL} for row in snapshot(db) if row[0].startswith("persona."))


@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_channel_prompts_remain_server_only(db, role):
    import psycopg
    db.execute(MIGRATION.read_text(encoding="utf8"))
    db.execute("set role " + role)
    try:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute("select value from app_settings where key='persona.qq'")
    finally:
        db.execute("reset role")
    db.execute("set role service_role")
    try:
        assert db.execute("select value->>'content' from app_settings where key='persona.sky'").fetchone()[0] == ORIGINAL
    finally:
        db.execute("reset role")

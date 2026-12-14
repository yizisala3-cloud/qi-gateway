-- Retire only the legacy executor's write RPC. Shared history, locks, cursors
-- and the continuity / rumination commit functions remain intact.
begin;

drop function if exists public.commit_memory_digest_run(bigint, jsonb);

commit;

-- Long-lived order belongs to task/phase identities, not expiring occurrences.
-- Apply after 20261027010000. Existing clients and RPC signatures stay compatible.
begin;

create table if not exists public.planning_order_memory (
    task_id bigint not null references public.planning_task(id) on delete cascade,
    phase text not null check (phase in ('', 'start', 'end')),
    position integer not null check (position >= 0),
    updated_at timestamptz not null,
    primary key (task_id, phase)
);
alter table public.planning_order_memory enable row level security;
revoke all on public.planning_order_memory from public, anon, authenticated;
grant select, insert, update, delete on public.planning_order_memory to service_role;

create or replace function public.planning_remember_order(p_order jsonb, p_now timestamptz)
returns void language plpgsql set search_path = public, pg_temp as $$
declare
    previous text[];
    submitted text[];
    known text[];
    merged text[];
    pending_new text[] := '{}';
    entry text;
    last_known text;
    slot integer;
    next_known integer := 1;
begin
    -- Called inside the validated order transaction, under its table locks.
    -- Hidden parked rows belong to the membership guard, not the user's draft.
    select coalesce(array_agg(task_id::text || ':' || phase order by position, task_id, phase), '{}')
      into previous from public.planning_order_memory;
    select coalesce(array_agg(identity order by first_position), '{}') into submitted
      from (select o.task_id::text || ':' || coalesce(o.phase, '') as identity,
                   min(c.ordinality) as first_position
              from jsonb_array_elements_text(p_order) with ordinality c(id, ordinality)
              join public.planning_occurrence o on o.id = c.id::bigint
             where not o.is_parked
             group by o.task_id, o.phase) candidates;
    select coalesce(array_agg(value order by ordinality), '{}') into known
      from unnest(submitted) with ordinality candidate(value, ordinality)
     where value = any(previous);

    -- Replace only participating slots. Missing/closed/parked identities stay put.
    merged := previous;
    if cardinality(previous) > 0 then
        for slot in 1..cardinality(previous) loop
            if previous[slot] = any(submitted) then
                merged[slot] := known[next_known];
                next_known := next_known + 1;
            end if;
        end loop;
    end if;
    -- New identities follow the user's submitted anchors, including when dragged
    -- into the middle. A submission containing only new entries goes in front.
    foreach entry in array submitted loop
        if entry = any(previous) then
            slot := array_position(merged, entry);
            merged := merged[1:slot-1] || pending_new || merged[slot:cardinality(merged)];
            pending_new := '{}';
            last_known := entry;
        else
            pending_new := array_append(pending_new, entry);
        end if;
    end loop;
    if cardinality(pending_new) > 0 then
        if last_known is null then
            merged := pending_new || merged;
        else
            slot := array_position(merged, last_known);
            merged := merged[1:slot] || pending_new || merged[slot+1:cardinality(merged)];
        end if;
    end if;
    insert into public.planning_order_memory(task_id, phase, position, updated_at)
      select split_part(value, ':', 1)::bigint, split_part(value, ':', 2), ordinality - 1, p_now
        from unnest(merged) with ordinality candidate(value, ordinality)
    on conflict (task_id, phase) do update
      set position = excluded.position, updated_at = excluded.updated_at;
end;
$$;
revoke all on function public.planning_remember_order(jsonb,timestamptz) from public,anon,authenticated;
grant execute on function public.planning_remember_order(jsonb,timestamptz) to service_role;

-- Preserve the complete-member, optimistic-input and idempotency contracts of
-- 20261012010000; the additional memory write shares every rollback boundary.
create or replace function public.planning_save_order(
    p_order jsonb, p_cycle_date date, p_expected jsonb, p_tasks jsonb,
    p_settings jsonb, p_now timestamptz, p_request_key uuid,
    p_recompute_enabled boolean
) returns jsonb
language plpgsql set search_path = public, pg_temp as $$
declare
    v_ids bigint[];
    v_current bigint[];
    v_result jsonb;
    v_replay public.planning_reorder_request%rowtype;
    v_future_cycle date;
begin
    if jsonb_typeof(p_order) is distinct from 'array'
       or jsonb_typeof(p_expected) is distinct from 'array'
       or jsonb_typeof(p_tasks) is distinct from 'array'
       or jsonb_typeof(p_settings) is distinct from 'object'
       or p_cycle_date is null or p_now is null or p_recompute_enabled is null then
        raise exception 'planning_save_order: invalid payload';
    end if;
    select array_agg(value::bigint order by ordinality) into v_ids
      from jsonb_array_elements_text(p_order) with ordinality;
    v_ids := coalesce(v_ids, '{}'::bigint[]);
    if cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) x)
       or exists(select 1 from unnest(v_ids) x where x is null or x < 1) then
        raise exception 'planning_save_order: invalid order';
    end if;

    begin
        lock table public.planning_task, public.planning_occurrence,
                   public.app_settings, public.planning_recompute_state,
                   public.planning_order_memory
          in exclusive mode nowait;
    exception when lock_not_available then
        raise exception 'planning_save_order: inputs changed (concurrent write)'
          using errcode = 'PC001';
    end;

    if p_request_key is not null then
        select * into v_replay from public.planning_reorder_request
          where request_key = p_request_key;
        if found then
            if v_replay.ordered_ids is distinct from p_order then
                raise exception 'planning_save_order: inputs changed (request reused)'
                  using errcode = 'PC001';
            end if;
            return v_replay.result;
        end if;
    end if;

    select coalesce(array_agg(id order by id), '{}'::bigint[]) into v_current
      from public.planning_occurrence
     where display_cycle_date = p_cycle_date
       and status in ('pending', 'in_progress', 'deferred', 'partial');
    if v_current is distinct from (select coalesce(array_agg(x order by x), '{}'::bigint[])
                                   from unnest(v_ids) x)
       or jsonb_array_length(p_expected) <> cardinality(v_ids)
       or v_current is distinct from (
         select coalesce(array_agg((e->>'id')::bigint order by (e->>'id')::bigint), '{}'::bigint[])
           from jsonb_array_elements(p_expected) e)
       or exists (
         select 1 from jsonb_array_elements(p_expected) e
         left join public.planning_occurrence o on o.id = (e->>'id')::bigint
         where o.id is null
            or to_jsonb(o) is distinct from
               to_jsonb(jsonb_populate_record(null::public.planning_occurrence, e)))
       or (select count(distinct (e->>'id')::bigint) from jsonb_array_elements(p_expected) e)
          <> cardinality(v_ids) then
        raise exception 'planning_save_order: inputs changed (members or occurrences)'
          using errcode = 'PC001';
    end if;
    if (select count(distinct task_id) from public.planning_occurrence where id = any(v_ids))
          <> jsonb_array_length(p_tasks)
       or exists (
         select 1 from jsonb_array_elements(p_tasks) e
         left join public.planning_task t on t.id = (e->>'id')::bigint
         where t.id is null or not exists (
            select 1 from public.planning_occurrence o where o.id = any(v_ids) and o.task_id = t.id)
            or to_jsonb(t) is distinct from
               to_jsonb(jsonb_populate_record(null::public.planning_task, e)))
       or (select count(distinct (e->>'id')::bigint) from jsonb_array_elements(p_tasks) e)
          <> jsonb_array_length(p_tasks) then
        raise exception 'planning_save_order: inputs changed (tasks)'
          using errcode = 'PC001';
    end if;
    if not p_settings ?& array['planning.refresh_boundary_state', 'planning.auto_recompute_enabled']
       or exists (
         select 1 from jsonb_each(p_settings) s
          where s.value is distinct from coalesce(
            (select value from public.app_settings where key = s.key), 'null'::jsonb)) then
        raise exception 'planning_save_order: inputs changed (settings)'
          using errcode = 'PC001';
    end if;

    update public.planning_occurrence o
       set sort_order = candidate.ordinality - 1, updated_at = p_now
      from unnest(v_ids) with ordinality candidate(id, ordinality)
     where o.id = candidate.id;
    perform public.planning_remember_order(p_order, p_now);
    -- Future rows may already have their final display date, so no carry UPDATE
    -- will fire when that day arrives. Keep those open cycles on the new memory.
    for v_future_cycle in select distinct display_cycle_date from public.planning_occurrence
        where display_cycle_date > p_cycle_date and status in ('pending','in_progress','deferred','partial')
        order by display_cycle_date
    loop
        perform public.planning_apply_order_memory(v_future_cycle, p_now);
    end loop;
    if p_recompute_enabled then
        perform public.planning_request_recompute('reorder', p_now);
    end if;
    v_result := jsonb_build_object('saved', cardinality(v_ids),
                                  'recompute_enabled', p_recompute_enabled);
    if p_request_key is not null then
        insert into public.planning_reorder_request(request_key, ordered_ids, result, created_at)
          values(p_request_key, p_order, v_result, p_now);
    end if;
    return v_result;
end;
$$;
revoke all on function public.planning_save_order(jsonb,date,jsonb,jsonb,jsonb,timestamptz,uuid,boolean)
  from public, anon, authenticated;
grant execute on function public.planning_save_order(jsonb,date,jsonb,jsonb,jsonb,timestamptz,uuid,boolean)
  to service_role;

create or replace function public.planning_apply_order_memory(p_cycle_date date, p_now timestamptz)
returns void language plpgsql set search_path = public, pg_temp as $$
begin
    if not exists(select 1 from public.planning_order_memory) then return; end if;
    -- An insert/carry already holds its task/occurrence locks. Never wait for a
    -- global lock while holding those: reject contention so maintenance retries.
    begin
        lock table public.planning_occurrence, public.planning_order_memory in exclusive mode nowait;
    exception when lock_not_available then
        raise exception 'planning order inheritance: concurrent write' using errcode = 'PC001';
    end;
    -- Normalize the complete cycle, not just the new row: carried dense ranks
    -- and new task-id defaults cannot be compared directly. Unknown entries go
    -- first; parking remains an independent group. Only order/timestamp change.
    with ranked as (
        select o.id, o.task_id, o.round_key, o.phase,
               (row_number() over (order by o.is_parked, m.position is not null,
                   m.position, o.task_id, case when o.phase = 'end' then 1 else 0 end,
                   o.schedule_date, o.id) - 1)::integer as position
          from public.planning_occurrence o
          left join public.planning_order_memory m on m.task_id = o.task_id and m.phase = coalesce(o.phase, '')
         where o.display_cycle_date = p_cycle_date
           and o.status in ('pending','in_progress','deferred','partial')
    ), pairs as (
        select task_id, round_key, min(position) as start_position, max(position) as end_position
          from ranked where phase in ('start','end')
         group by task_id, round_key having count(*) = 2 and count(distinct phase) = 2
    ), positions as (
        -- If a stage was absent during a previous confirmation, its remembered
        -- slot may cross its sibling. The existing start-before-end rule wins.
        select r.id, case when r.phase = 'start' and p.task_id is not null then p.start_position
                          when r.phase = 'end' and p.task_id is not null then p.end_position
                          else r.position end as position
          from ranked r left join pairs p on p.task_id = r.task_id and p.round_key = r.round_key
    )
    update public.planning_occurrence o set sort_order = p.position, updated_at = greatest(o.updated_at, p_now)
      from positions p where o.id = p.id and o.sort_order is distinct from p.position;
end;
$$;
revoke all on function public.planning_apply_order_memory(date,timestamptz) from public,anon,authenticated;
grant execute on function public.planning_apply_order_memory(date,timestamptz) to service_role;

create or replace function public.planning_inherit_order_memory()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
    if new.status not in ('pending','in_progress','deferred','partial') then return null; end if;
    if tg_op = 'UPDATE' and old.display_cycle_date is not distinct from new.display_cycle_date then
        return null;
    end if;
    perform public.planning_apply_order_memory(new.display_cycle_date, new.updated_at);
    return null;
end;
$$;
revoke all on function public.planning_inherit_order_memory() from public,anon,authenticated;
grant execute on function public.planning_inherit_order_memory() to service_role;
-- AFTER ROW sees the whole inserted round. Its name orders it after replacement
-- cleanup; UPDATE of sort_order cannot recursively invoke this trigger.
drop trigger if exists zz_planning_order_memory_inherit on public.planning_occurrence;
create trigger zz_planning_order_memory_inherit after insert or update of display_cycle_date
on public.planning_occurrence for each row execute function public.planning_inherit_order_memory();

notify pgrst, 'reload schema';
commit;

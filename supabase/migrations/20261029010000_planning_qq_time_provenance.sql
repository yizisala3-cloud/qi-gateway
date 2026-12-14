-- Endpoint provenance for QQ reminders. Apply before deploying this gateway.
-- Nullable timestamp witnesses preserve intent without guessing legacy origin.
begin;
alter table public.planning_occurrence
    add column if not exists user_est_start_at timestamptz,
    add column if not exists user_est_end_at timestamptz;

create or replace function public.planning_clear_stale_user_estimate()
returns trigger language plpgsql set search_path=pg_catalog,public as $$
begin
    if new.estimated_time_source is distinct from 'manual'
       or new.user_est_start_at is distinct from new.est_start then
        new.user_est_start_at := null;
    end if;
    if new.estimated_time_source is distinct from 'manual'
       or new.user_est_end_at is distinct from new.est_end then
        new.user_est_end_at := null;
    end if;
    return new;
end;
$$;
drop trigger if exists planning_user_estimate_provenance on public.planning_occurrence;
create trigger planning_user_estimate_provenance before insert or update on public.planning_occurrence
    for each row execute function public.planning_clear_stale_user_estimate();

-- Keep the existing round lock, validation and concurrency implementation.
-- The wrapper adds witnesses inside the same transaction after its validation.
do $$
begin
    if to_regprocedure('public.planning_patch_round_before_qq(bigint,bigint,jsonb,jsonb,jsonb)') is null then
        alter function public.planning_patch_occurrence_round(bigint,bigint,jsonb,jsonb,jsonb)
            rename to planning_patch_round_before_qq;
    end if;
end;
$$;

create or replace function public.planning_patch_occurrence_round(
    p_target_id bigint, p_sibling_id bigint, p_target_patch jsonb,
    p_sibling_patch jsonb, p_expected jsonb default null
) returns void language plpgsql set search_path=pg_catalog,public as $$
begin
    perform public.planning_patch_round_before_qq(p_target_id,p_sibling_id,
        p_target_patch - 'user_est_start_at' - 'user_est_end_at',
        p_sibling_patch - 'user_est_start_at' - 'user_est_end_at',p_expected);
    if p_target_patch ?| array['user_est_start_at','user_est_end_at'] then
        update public.planning_occurrence set
            user_est_start_at=case when p_target_patch ? 'user_est_start_at'
                then (p_target_patch->>'user_est_start_at')::timestamptz else user_est_start_at end,
            user_est_end_at=case when p_target_patch ? 'user_est_end_at'
                then (p_target_patch->>'user_est_end_at')::timestamptz else user_est_end_at end
            where id=p_target_id;
    end if;
    if p_sibling_patch ?| array['user_est_start_at','user_est_end_at'] then
        update public.planning_occurrence set
            user_est_start_at=case when p_sibling_patch ? 'user_est_start_at'
                then (p_sibling_patch->>'user_est_start_at')::timestamptz else user_est_start_at end,
            user_est_end_at=case when p_sibling_patch ? 'user_est_end_at'
                then (p_sibling_patch->>'user_est_end_at')::timestamptz else user_est_end_at end
            where id=p_sibling_id;
    end if;
end;
$$;
revoke all on function public.planning_patch_round_before_qq(bigint,bigint,jsonb,jsonb,jsonb) from public,anon,authenticated;
revoke all on function public.planning_patch_occurrence_round(bigint,bigint,jsonb,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.planning_patch_round_before_qq(bigint,bigint,jsonb,jsonb,jsonb) to service_role;
grant execute on function public.planning_patch_occurrence_round(bigint,bigint,jsonb,jsonb,jsonb) to service_role;
-- Preserve the existing guarded implementation; extend only endpoint witnesses.
create or replace function public.planning_start_occurrence_guarded(
    p_expected_task jsonb, p_expected_occurrence jsonb, p_patch jsonb,
    p_expected_sibling jsonb default null, p_sibling_patch jsonb default null
) returns jsonb language plpgsql set search_path = pg_catalog, public as $$
declare
    task public.planning_task%rowtype;
    occurrence public.planning_occurrence%rowtype;
    proposed public.planning_occurrence%rowtype;
    sibling public.planning_occurrence%rowtype;
begin
    if jsonb_typeof(p_expected_task) is distinct from 'object'
       or jsonb_typeof(p_expected_occurrence) is distinct from 'object'
       or jsonb_typeof(p_patch) is distinct from 'object'
       or p_patch->>'status' is distinct from 'in_progress'
       or not (p_patch ? 'updated_at')
       or (p_expected_sibling is null) <> (p_sibling_patch is null)
       or exists(select 1 from jsonb_object_keys(p_patch) key where key not in (
           'status','updated_at','actual_start','actual_end','actual_minutes','actual_time_source',
           'closed_at','partial_note','est_start','est_end','nominal_start',
           'user_est_start_at','user_est_end_at','estimated_time_source','fixed_source','schedule_managed','is_fixed',
           'display_cycle_date','display_reason')) then
        raise exception using errcode='PO400',message='开始操作参数无效';
    end if;
    -- No row-level UPDATE or occurrence lock is allowed before this task lock.
    select * into task from public.planning_task
     where id=(p_expected_task->>'id')::bigint for update;
    if not found then
        raise exception using errcode='PO404',message='待办任务不存在';
    end if;
    if to_jsonb(task) is distinct from p_expected_task then
        raise exception 'planning start: task changed' using errcode='PC001';
    end if;
    perform id from public.planning_occurrence where task_id=task.id order by id for update;
    select * into occurrence from public.planning_occurrence
     where id=(p_expected_occurrence->>'id')::bigint;
    if not found then
        raise exception using errcode='PO404',message='待办记录不存在';
    end if;
    if occurrence.task_id<>task.id or to_jsonb(occurrence) is distinct from p_expected_occurrence
       or occurrence.round_key is null
       or occurrence.status not in ('pending','deferred','partial') then
        raise exception 'planning start: occurrence changed' using errcode='PC001';
    end if;
    if p_expected_sibling is not null then
        if jsonb_typeof(p_expected_sibling) is distinct from 'object'
           or jsonb_typeof(p_sibling_patch) is distinct from 'object' then
            raise exception using errcode='PO400',message='关联阶段参数无效';
        end if;
        select * into sibling from public.planning_occurrence
         where id=(p_expected_sibling->>'id')::bigint;
        if not found or to_jsonb(sibling) is distinct from p_expected_sibling
           or sibling.task_id<>task.id then
            raise exception 'planning start: sibling changed' using errcode='PC001';
        end if;
        -- Reuse the existing paired-edit contract while the task and every
        -- occurrence are already locked in the common task -> id order.
        perform public.planning_patch_occurrence_round(occurrence.id,sibling.id,p_patch,p_sibling_patch,null);
        select * into occurrence from public.planning_occurrence where id=occurrence.id;
    else
        proposed:=jsonb_populate_record(null::public.planning_occurrence,to_jsonb(occurrence)||p_patch);
        update public.planning_occurrence set
            status=proposed.status,updated_at=proposed.updated_at,
            actual_start=proposed.actual_start,actual_end=proposed.actual_end,
            actual_minutes=proposed.actual_minutes,actual_time_source=proposed.actual_time_source,
            closed_at=proposed.closed_at,partial_note=proposed.partial_note,
            est_start=proposed.est_start,est_end=proposed.est_end,nominal_start=proposed.nominal_start,
            user_est_start_at=proposed.user_est_start_at,user_est_end_at=proposed.user_est_end_at,
            estimated_time_source=proposed.estimated_time_source,fixed_source=proposed.fixed_source,
            schedule_managed=proposed.schedule_managed,is_fixed=proposed.is_fixed,
            display_cycle_date=proposed.display_cycle_date,display_reason=proposed.display_reason
          where id=occurrence.id returning * into occurrence;
    end if;
    return to_jsonb(occurrence);
end $$;

-- Preserve the existing guarded implementation; extend only endpoint witnesses.
create or replace function public.planning_commit_detail_edit(
    p_expected_task jsonb, p_expected_round jsonb, p_task_patch jsonb,
    p_occurrence_patches jsonb, p_request_key uuid, p_intent jsonb, p_now timestamptz
) returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare
    v_task public.planning_task%rowtype;
    v_occ public.planning_occurrence%rowtype;
    v_receipt public.planning_detail_edit_request%rowtype;
    v_patch jsonb;
    v_columns text;
    v_id bigint;
    v_ids bigint[];
    v_current_ids bigint[];
    v_round jsonb;
    v_scope jsonb;
    v_result jsonb;
    v_anchor public.planning_occurrence%rowtype;
    v_future public.planning_occurrence%rowtype;
begin
    if p_request_key is null or p_now is null or jsonb_typeof(p_intent) is distinct from 'object'
       or jsonb_typeof(p_expected_task) is distinct from 'object'
       or jsonb_typeof(p_expected_round) is distinct from 'array'
       or jsonb_typeof(p_task_patch) is distinct from 'object'
       or jsonb_typeof(p_occurrence_patches) is distinct from 'array' then
        raise exception 'planning detail edit: invalid payload';
    end if;
    -- Same-key replays serialize before any task/occurrence lock. This lock
    -- namespace is independent of goal commands and the existing round locks.
    perform pg_advisory_xact_lock(170101, hashtext(p_request_key::text));
    select * into v_receipt from public.planning_detail_edit_request where request_key=p_request_key;
    if found then
        if v_receipt.intent is distinct from p_intent then
            raise exception 'planning detail edit: request reused' using errcode='PC001';
        end if;
        return v_receipt.result || jsonb_build_object('replayed',true);
    end if;
    select * into v_task from public.planning_task where id=(p_expected_task->>'id')::bigint for update;
    if not found or to_jsonb(v_task) is distinct from p_expected_task then
        raise exception 'planning detail edit: schedule inputs drifted (task)' using errcode='PC001';
    end if;
    -- Notes synchronize every open row, so take the complete task's occurrence
    -- locks in stable order before touching any field or invoking its trigger.
    perform 1 from public.planning_occurrence where task_id=v_task.id order by id for update;
    select coalesce(array_agg((e->>'id')::bigint order by (e->>'id')::bigint),'{}'::bigint[])
      into v_ids from jsonb_array_elements(p_expected_round) e;
    if cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) x) then
        raise exception 'planning detail edit: invalid round';
    end if;
    if exists(select 1 from jsonb_array_elements(p_expected_round) e
       left join public.planning_occurrence o on o.id=(e->>'id')::bigint
       where o.id is null or o.task_id<>v_task.id or to_jsonb(o) is distinct from e) then
        raise exception 'planning detail edit: schedule inputs drifted (round)' using errcode='PC001';
    end if;
    -- Generation takes this same task lock. An empty once context is an
    -- expected absence, not permission to ignore a newly generated sole round.
    if v_task.task_type='once' and cardinality(v_ids)=0
       and exists(select 1 from public.planning_occurrence where task_id=v_task.id) then
        raise exception 'planning detail edit: schedule inputs drifted (once generated)' using errcode='PC001';
    end if;
    if cardinality(v_ids)>0 then
        select * into v_occ from public.planning_occurrence where id=v_ids[1];
        select coalesce(array_agg(id order by id),'{}'::bigint[]) into v_current_ids
          from public.planning_occurrence where task_id=v_task.id
           and (id=v_occ.id or (v_occ.phase is not null and round_key=v_occ.round_key
                and phase_group=v_occ.phase_group));
        if v_ids is distinct from v_current_ids then
            raise exception 'planning detail edit: schedule inputs drifted (members)' using errcode='PC001';
        end if;
    end if;
    if exists(select 1 from jsonb_object_keys(p_task_patch) k where k not in (
       'content','note','hollow_start_content','hollow_end_content','estimated_minutes','hollow_start_minutes','hollow_end_minutes',
       'window_start_tod','window_end_tod','alarm_start','alarm_end','timer_minutes','is_parked','updated_at')) then
        raise exception 'planning detail edit: invalid task patch';
    end if;
    if exists(select 1 from jsonb_array_elements(p_occurrence_patches) e
       where jsonb_typeof(e) is distinct from 'object' or not e ?& array['id','updated_at']
       or not (e->>'id')::bigint=any(v_ids)
       or exists(select 1 from jsonb_object_keys(e) k where k not in (
          'id','updated_at','content_snapshot','display_content','planned_minutes',
          'user_est_start_at','user_est_end_at','window_start_at','window_end_at','est_start','est_end','estimated_time_source',
          'fixed_source','schedule_managed','is_fixed','is_parked','nominal_start',
          'display_cycle_date','display_reason')))
       or (select count(distinct e->>'id') from jsonb_array_elements(p_occurrence_patches) e)
          <> jsonb_array_length(p_occurrence_patches) then
        raise exception 'planning detail edit: invalid occurrence patch';
    end if;
    if exists(select 1 from jsonb_array_elements(p_occurrence_patches) e where e ? 'is_parked')
       and (jsonb_array_length(p_occurrence_patches)<>cardinality(v_ids)
            or exists(select 1 from jsonb_array_elements(p_occurrence_patches) e where not e ? 'is_parked')
            or (select count(distinct e->'is_parked') from jsonb_array_elements(p_occurrence_patches) e)<>1) then
        raise exception 'planning detail edit: parking must cover the whole round';
    end if;
    -- Parking changes the selected complete round and the future template in
    -- the same transaction. Older callers may omit the template patch.
    if p_task_patch ? 'is_parked' and (
        jsonb_typeof(p_task_patch->'is_parked') is distinct from 'boolean'
        or jsonb_array_length(p_occurrence_patches)=0
        or exists(select 1 from jsonb_array_elements(p_occurrence_patches) e
            where e->'is_parked' is distinct from p_task_patch->'is_parked')) then
        raise exception 'planning detail edit: parking template must match the whole round';
    end if;
    if exists(select 1 from jsonb_array_elements(p_occurrence_patches) e where e ? 'is_parked') then
        if jsonb_typeof(p_occurrence_patches->0->'is_parked') is distinct from 'boolean' then
            raise exception 'planning detail edit: invalid parking value';
        end if;
        p_task_patch := p_task_patch || jsonb_build_object(
            'is_parked',p_occurrence_patches->0->'is_parked','updated_at',p_now);
    end if;
    select jsonb_build_object(
        'name',case when exists(select 1 from public.planning_occurrence where id=any(v_ids)
                     and status in ('pending','in_progress','deferred','partial')
                     and (p_task_patch ? 'content' or (phase='start' and p_task_patch ? 'hollow_start_content')
                          or (phase='end' and p_task_patch ? 'hollow_end_content')))
                    then 'current_and_future' else 'future' end,
        'text',case when exists(select 1 from public.planning_occurrence where id=any(v_ids)
                     and status in ('pending','in_progress','deferred','partial'))
                    then 'current_and_future' else 'future' end,
        'time',case when cardinality(v_ids)>0 and not exists(
                     select 1 from public.planning_occurrence where id=any(v_ids) and (
                        status not in ('pending','deferred') or actual_start is not null
                        or actual_end is not null or partial_at is not null
                        or handled_at is not null or closed_at is not null))
                    then 'current_and_future' else 'future' end) into v_scope;
    for v_patch in select * from jsonb_array_elements(p_occurrence_patches) loop
        select * into v_occ from public.planning_occurrence where id=(v_patch->>'id')::bigint;
        if v_occ.status not in ('pending','in_progress','deferred','partial') then
            raise exception 'planning detail edit: round already closed' using errcode='PC001';
        end if;
        if exists(select 1 from jsonb_object_keys(v_patch) k
                  where k not in ('id','updated_at','content_snapshot','display_content'))
           and v_scope->>'time'<>'current_and_future' then
            raise exception 'planning detail edit: schedule inputs drifted (execution facts)' using errcode='PC001';
        end if;
        if v_patch ? 'is_parked' and (
            v_occ.window_end_at <= p_now or v_occ.fixed_expires_at <= p_now
            or v_task.request_state='superseded') then
            raise exception 'planning detail edit: round already closed (deadline)' using errcode='PC001';
        end if;
    end loop;
    if p_task_patch ? 'is_parked' then
        select * into v_anchor from public.planning_occurrence where id=v_ids[1];
        -- Usually only the due round exists. Include any already-generated
        -- later rounds too; older rounds and terminal history stay frozen.
        for v_future in select o.* from public.planning_occurrence o
            where o.task_id=v_task.id and o.source='schedule'
              and o.status in ('pending','in_progress','deferred','partial')
              and o.round_key is distinct from v_anchor.round_key
              and (o.schedule_date>v_anchor.schedule_date
                or (o.schedule_date=v_anchor.schedule_date
                    and (coalesce(o.fixed_due_at,o.created_at),o.id)
                      >(coalesce(v_anchor.fixed_due_at,v_anchor.created_at),v_anchor.id)))
            order by o.id
        loop
            if exists(select 1 from public.planning_occurrence r
                where (r.id=v_future.id or (r.task_id=v_task.id and v_future.phase is not null
                    and r.round_key=v_future.round_key and r.phase_group=v_future.phase_group))
                and (r.status not in ('pending','deferred') or r.actual_start is not null
                    or r.actual_end is not null or r.partial_at is not null
                    or r.handled_at is not null or r.closed_at is not null)) then
                raise exception 'planning detail edit: schedule inputs drifted (future execution facts)' using errcode='PC001';
            end if;
            if v_future.window_end_at<=p_now or v_future.fixed_expires_at<=p_now
               or (not (p_task_patch->>'is_parked')::boolean
                   and (v_future.is_fixed or v_future.status='deferred') and v_future.est_end<=p_now) then
                raise exception 'planning detail edit: schedule inputs drifted (future deadline)' using errcode='PC001';
            end if;
            v_patch := jsonb_build_object('id',v_future.id,'is_parked',p_task_patch->'is_parked','updated_at',p_now);
            if not (p_task_patch->>'is_parked')::boolean and v_future.is_parked
                and not v_future.is_fixed and v_future.status='pending' then
                v_patch := v_patch || jsonb_build_object('est_start',null,'est_end',null,
                    'estimated_time_source','unassigned','fixed_source',null,'schedule_managed',true,'is_fixed',false);
            end if;
            p_occurrence_patches := p_occurrence_patches || jsonb_build_array(v_patch);
        end loop;
    end if;
    -- One UPDATE per row, with a hard column whitelist and typed JSON decoding.
    -- Any constraint/trigger/late-row failure rolls back the template and round.
    select string_agg(format('%I = r.%I',k,k),',') into v_columns from jsonb_object_keys(p_task_patch) k;
    if v_columns is not null then
        execute format('update public.planning_task t set %s from jsonb_populate_record(null::public.planning_task,$1) r where t.id=$2',v_columns)
          using p_task_patch,v_task.id;
    end if;
    for v_patch in select * from jsonb_array_elements(p_occurrence_patches) loop
        v_id := (v_patch->>'id')::bigint;
        select string_agg(format('%I = r.%I',k,k),',') into v_columns
          from jsonb_object_keys(v_patch) k where k<>'id';
        execute format('update public.planning_occurrence o set %s from jsonb_populate_record(null::public.planning_occurrence,$1) r where o.id=$2',v_columns)
          using v_patch,v_id;
    end loop;
    -- Scheduling work is registered in this same transaction, respecting the
    -- existing automatic switch when the worker consumes it. No completion or
    -- goal fact is synthesized by these commands.
    if p_task_patch ?| array['estimated_minutes','hollow_start_minutes','hollow_end_minutes','window_start_tod','window_end_tod']
       -- Current-only duration edits deliberately leave the template unchanged.
       -- Their instance change still needs the same atomic recompute request.
       or exists(select 1 from jsonb_array_elements(p_occurrence_patches) e where e ?| array['is_parked','planned_minutes']) then
        perform public.planning_request_recompute('detail_edit',p_now);
    end if;
    select * into v_task from public.planning_task where id=v_task.id;
    select coalesce(jsonb_agg(to_jsonb(o) order by o.id),'[]'::jsonb) into v_round
      from public.planning_occurrence o where id=any(v_ids);
    v_result := jsonb_build_object('task',to_jsonb(v_task),'occurrences',v_round,'scope',v_scope);
    insert into public.planning_detail_edit_request values(p_request_key,p_intent,v_result,p_now);
    return v_result;
end;
$$;
notify pgrst,'reload schema';
commit;

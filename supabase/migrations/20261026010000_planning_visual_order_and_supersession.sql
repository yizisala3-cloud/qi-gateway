-- Apply after 20261025010000. New-round replacement and parked start are atomic;
-- browsing-only pinning never changes sort_order.
begin;

alter table public.planning_occurrence add column if not exists superseded_at timestamptz;
comment on column public.planning_occurrence.superseded_at is
  'A newer schedule round replaced this unresolved round; retain history outside the current board.';

create or replace function public.planning_supersede_old_rounds(p_task_id bigint, p_now timestamptz)
returns void language plpgsql set search_path = pg_catalog, public as $$
declare
    task public.planning_task%rowtype;
    observed_at timestamptz;
begin
    select * into task from public.planning_task where id=p_task_id for update;
    if not found or not task.is_active or task.refresh_mode not in
       ('daily','fixed_interval','fixed_weekday','fixed_monthday') then return; end if;
    perform id from public.planning_occurrence where task_id=p_task_id order by id for update;
    -- A historical backfill can arrive after an already-visible newer round.
    -- Its old timestamp must not hide the newer round's persisted observation.
    select greatest(p_now,max(created_at)) into observed_at from public.planning_occurrence where task_id=p_task_id;
    -- Use persisted successor identities, never a task's edited recurrence rule.
    -- Early completions and future rounds not yet due cannot retire current work.
    with rounds as (
        select round_key,
               min(coalesce(fixed_due_at, schedule_date::timestamp at time zone 'Asia/Shanghai')) as due_at,
               bool_or(superseded_at is null and status in ('pending','in_progress','deferred','partial','timeout')) as unresolved
          from public.planning_occurrence
         where task_id=p_task_id and source='schedule' and round_key is not null
         group by round_key
    ), events as (
        select due_at,lead(due_at) over(order by due_at) as replaced_at
          from (select distinct due_at from rounds where due_at<=observed_at) dates
    ), replaced as (
        select old.round_key,event.replaced_at from rounds old join events event using(due_at)
         where old.unresolved and event.replaced_at is not null
    )
    update public.planning_occurrence o set
        superseded_at=r.replaced_at,
        status=case when o.status in ('pending','in_progress','deferred','partial') then 'timeout' else o.status end,
        closed_at=case when o.status in ('pending','in_progress','deferred','partial')
            then least(r.replaced_at,o.fixed_expires_at,o.window_end_at) else o.closed_at end,
        updated_at=observed_at
      from replaced r where o.task_id=p_task_id and o.round_key=r.round_key
       and o.superseded_at is null;
end $$;
revoke all on function public.planning_supersede_old_rounds(bigint,timestamptz) from public,anon,authenticated;
grant execute on function public.planning_supersede_old_rounds(bigint,timestamptz) to service_role;

create or replace function public.planning_supersede_inserted_rounds()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
declare inserted record;
begin
    for inserted in select task_id,max(updated_at) as observed_at
        from inserted_planning_rounds where source='schedule' group by task_id order by task_id loop
        perform public.planning_supersede_old_rounds(inserted.task_id,inserted.observed_at);
    end loop;
    return null;
end $$;
revoke all on function public.planning_supersede_inserted_rounds() from public,anon,authenticated;
grant execute on function public.planning_supersede_inserted_rounds() to service_role;
drop trigger if exists planning_supersede_inserted_rounds on public.planning_occurrence;
create trigger planning_supersede_inserted_rounds after insert on public.planning_occurrence
    referencing new table as inserted_planning_rounds for each statement
    execute function public.planning_supersede_inserted_rounds();

create or replace function public.planning_restore_parked_start()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
declare
    task public.planning_task%rowtype;
    duration_value integer;
    recompute_enabled boolean;
begin
    if new.status<>'in_progress' or old.status='in_progress' or not old.is_parked then return new; end if;
    select * into task from public.planning_task where id=old.task_id for update;
    perform id from public.planning_occurrence where task_id=old.task_id order by id for update;
    if exists(select 1 from public.planning_occurrence where task_id=old.task_id and round_key=old.round_key
        and (superseded_at is not null or window_end_at<=new.updated_at or fixed_expires_at<=new.updated_at)) then
        raise exception using errcode='PO422',message='当前轮已过期，不能开始，请刷新';
    end if;
    if exists(select 1 from public.planning_occurrence where task_id=old.task_id and round_key=old.round_key
        and (is_fixed or status='deferred') and est_end<=new.updated_at) then
        raise exception using errcode='PO422',message='原固定预估时间已失效，请先调整时段再开始';
    end if;
    update public.planning_task set is_parked=false,updated_at=new.updated_at where id=old.task_id;
    -- Restore the selected complete round and subsequent untouched rounds,
    -- matching the persistent parking preference without rewriting closed facts.
    update public.planning_occurrence set is_parked=false,updated_at=new.updated_at,
        est_start=case when status='pending' and not is_fixed then null else est_start end,
        est_end=case when status='pending' and not is_fixed then null else est_end end,
        nominal_start=case when status='pending' and not is_fixed then null else nominal_start end,
        estimated_time_source=case when status='pending' and not is_fixed then 'unassigned' else estimated_time_source end,
        fixed_source=case when status='pending' and not is_fixed then null else fixed_source end,
        schedule_managed=case when status='pending' and not is_fixed then true else schedule_managed end
      where task_id=old.task_id and id<>old.id and is_parked
        and status in ('pending','deferred') and superseded_at is null
        and (round_key=old.round_key or schedule_date>old.schedule_date)
        and actual_start is null and actual_end is null and partial_at is null and handled_at is null and closed_at is null;
    new.is_parked:=false;
    if old.status='pending' and not old.is_fixed then
        duration_value:=coalesce(old.planned_minutes,case old.phase
            when 'start' then task.hollow_start_minutes when 'end' then task.hollow_end_minutes
            else task.estimated_minutes end);
        new.est_start:=coalesce(new.actual_start,new.updated_at);
        new.est_end:=new.est_start+make_interval(mins=>duration_value);
        new.nominal_start:=new.est_start;
        new.estimated_time_source:='automatic'; new.fixed_source:=null; new.schedule_managed:=true;
    end if;
    select case when jsonb_typeof(value)='boolean' then value::text::boolean else true end
      into recompute_enabled from public.app_settings where key='planning.auto_recompute_enabled';
    if coalesce(recompute_enabled,true) then
        perform public.planning_request_recompute('parked_start',new.updated_at);
    end if;
    return new;
end $$;
revoke all on function public.planning_restore_parked_start() from public,anon,authenticated;
grant execute on function public.planning_restore_parked_start() to service_role;
drop trigger if exists planning_restore_parked_start on public.planning_occurrence;
create trigger planning_restore_parked_start before update of status on public.planning_occurrence
    for each row execute function public.planning_restore_parked_start();

-- Upgrade existing overlaps and already-timed-out backlog in this transaction.
do $$ declare task_id_value bigint;
begin
    for task_id_value in select id from public.planning_task where is_active
        and refresh_mode in ('daily','fixed_interval','fixed_weekday','fixed_monthday') order by id loop
        perform public.planning_supersede_old_rounds(task_id_value,statement_timestamp());
    end loop;
end $$;

-- The command definition below also refreshes its task snapshot after triggers.

create or replace function public.planning_occurrence_command(
    p_occurrence_id bigint, p_status text, p_request_key uuid,
    p_partial_note text, p_logged_seconds bigint, p_now timestamptz
) returns jsonb language plpgsql
set search_path = pg_catalog, public as $$
declare
    intent_value jsonb := jsonb_build_object('id', p_occurrence_id, 'status', p_status,
        'partial_note', p_partial_note, 'logged_seconds', p_logged_seconds);
    intent_digest jsonb := jsonb_build_object('sha256',
        encode(sha256(convert_to(intent_value::text, 'UTF8')), 'hex'));
    previous public.planning_occurrence_command_request%rowtype;
    occurrence public.planning_occurrence%rowtype;
    task public.planning_task%rowtype;
    task_id_value bigint;
    next_start timestamptz;
    next_end timestamptz;
    next_source text;
    minutes_value integer;
    raw_minutes numeric;
    newly_handled boolean;
    handled timestamptz;
    interval_minutes integer;
    recompute_enabled boolean;
    result_value jsonb;
begin
    if p_request_key is null or p_now is null or p_status is null
       or p_status not in ('in_progress', 'partial', 'completed')
       or (p_status = 'partial' and (nullif(btrim(p_partial_note), '') is null
                                   or length(p_partial_note) > 1000))
       or (p_logged_seconds is not null and
           (p_status <> 'completed' or p_logged_seconds not between 1 and 86400)) then
        raise exception using errcode = 'PO400', message = '待办操作参数无效';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(p_request_key::text, 20261025));
    select * into previous from public.planning_occurrence_command_request
     where request_key = p_request_key;
    if found then
        if previous.intent <> intent_value and previous.intent <> intent_digest then
            raise exception using errcode = 'PO409', message = '操作身份已用于其它内容，请核实原操作';
        end if;
        if previous.result ->> 'deleted' = 'true' then
            raise exception using errcode = 'PO404', message = '待办记录已删除';
        end if;
        return previous.result || jsonb_build_object('replayed', true);
    end if;
    select task_id into task_id_value from public.planning_occurrence where id = p_occurrence_id;
    if not found then
        raise exception using errcode = 'PO404', message = '待办记录不存在';
    end if;
    -- Same task/round lock order as the round editing/deletion commands.
    select * into task from public.planning_task where id = task_id_value for update;
    if not found then
        raise exception using errcode = 'PO404', message = '待办任务不存在';
    end if;
    perform id from public.planning_occurrence where task_id = task_id_value
      and round_key = (select round_key from public.planning_occurrence where id = p_occurrence_id)
      order by id for update;
    select * into occurrence from public.planning_occurrence where id = p_occurrence_id;
    if not found then
        raise exception using errcode = 'PO404', message = '待办记录不存在';
    end if;
    if occurrence.round_key is null then
        raise exception using errcode = 'PO409', message = '旧实例须在受控升级后处理';
    end if;
    if (p_status = 'in_progress' and occurrence.status not in ('pending','deferred','partial'))
       or (p_status = 'partial' and occurrence.status not in ('pending','in_progress','deferred','partial'))
       or (p_status = 'completed' and occurrence.status not in
           ('pending','in_progress','deferred','partial','completed','discarded','discarded_this')) then
        raise exception using errcode = 'PO422', message = '待办状态已改变，请刷新后重试';
    end if;
    next_start := occurrence.actual_start;
    next_end := occurrence.actual_end;
    next_source := occurrence.actual_time_source;
    if p_status = 'in_progress' and next_start is null then
        next_start := p_now;
        next_source := 'user';
    end if;
    if p_status = 'completed' and next_end is null then
        next_end := p_now;
        next_source := case when next_start is null then 'user'
                            else coalesce(next_source, 'system') end;
    end if;
    minutes_value := occurrence.actual_minutes;
    if p_status = 'completed' or next_start is distinct from occurrence.actual_start then
        minutes_value := null;
        if next_start is not null and next_end is not null then
            if next_end < next_start then
                raise exception using errcode = 'PO400', message = '实际结束时间不能早于实际开始时间';
            end if;
            -- Python round(): ties round to the nearest even minute.
            raw_minutes := extract(epoch from (next_end - next_start)) / 60;
            minutes_value := floor(raw_minutes)::integer;
            if raw_minutes - floor(raw_minutes) > 0.5
               or (raw_minutes - floor(raw_minutes) = 0.5 and minutes_value % 2 = 1) then
                minutes_value := minutes_value + 1;
            end if;
        end if;
    end if;
    newly_handled := p_status = 'completed' and occurrence.handled_at is null;
    update public.planning_occurrence set
        status = p_status, actual_start = next_start, actual_end = next_end,
        actual_time_source = next_source, actual_minutes = minutes_value,
        actual_logged_seconds = coalesce(p_logged_seconds, actual_logged_seconds),
        partial_note = case when p_status = 'partial' then p_partial_note else partial_note end,
        partial_at = case when p_status = 'partial' then p_now else partial_at end,
        handled_at = case when p_status = 'partial' then null
                          when newly_handled then p_now else handled_at end,
        closed_at = case when p_status <> 'completed' then null
                         when occurrence.status in ('pending','in_progress','deferred','partial')
                         then p_now else closed_at end,
        updated_at = p_now
     where id = p_occurrence_id returning * into occurrence;
    if newly_handled and task.task_type = 'interval'
       and task.refresh_mode = 'after_completion' and task.is_active then
        select case when bool_and(status in ('completed','discarded_this') and handled_at is not null)
                    then max(handled_at) end into handled
          from public.planning_occurrence where task_id = task.id and round_key = occurrence.round_key;
        if handled is not null then
            interval_minutes := coalesce(task.after_completion_minutes, task.interval_days * 1440);
            if interval_minutes is null or interval_minutes not between 1 and 525600 then
                raise exception using errcode = 'PO409', message = '处理后刷新间隔无效，无法推进下一轮';
            end if;
            update public.planning_task set last_handled_at = handled,
                refresh_next_due_at = handled + make_interval(mins => interval_minutes),
                updated_at = p_now where id = task.id returning * into task;
        end if;
    end if;
    if p_status = 'completed' then
        select case when jsonb_typeof(value) = 'boolean' then value::text::boolean else true end
          into recompute_enabled from public.app_settings where key = 'planning.auto_recompute_enabled';
        if coalesce(recompute_enabled, true) then
            perform public.planning_request_recompute('status_change', p_now);
        end if;
    end if;
    select * into task from public.planning_task where id=task_id_value;
    result_value := jsonb_build_object('occurrence', to_jsonb(occurrence), 'task', to_jsonb(task));
    insert into public.planning_occurrence_command_request(request_key, intent, result, created_at)
      values(p_request_key, intent_digest, result_value, p_now);
    return result_value;
end $$;
revoke all on function public.planning_occurrence_command(bigint,text,uuid,text,bigint,timestamptz)
  from public, anon, authenticated;
grant execute on function public.planning_occurrence_command(bigint,text,uuid,text,bigint,timestamptz)
  to service_role;

commit;

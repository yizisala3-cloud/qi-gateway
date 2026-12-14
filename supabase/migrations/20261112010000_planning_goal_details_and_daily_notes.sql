begin;

alter table public.planning_goal add column if not exists detail text;
-- NULL means the count is the input; the per-execution estimate is then derived.
alter table public.planning_goal add column if not exists amount_per_execution text;
alter table public.planning_occurrence add column if not exists goal_detail_snapshot text;

create table if not exists public.planning_goal_daily_note (
    goal_id bigint not null references public.planning_goal(id) on delete cascade,
    day date not null,
    body text not null check (char_length(body) <= 50000),
    revision bigint not null check (revision > 0),
    primary key (goal_id, day)
);
alter table public.planning_goal_daily_note enable row level security;
revoke all on public.planning_goal_daily_note from public, anon, authenticated;

create or replace function public.planning_current_task_goal_detail(p_task_id bigint) returns text
language sql stable security definer set search_path = pg_catalog, public as $$
    select g.detail
    from public.planning_goal_link l join public.planning_goal g on g.id = l.goal_id
    where l.task_id = p_task_id and l.ended_at is null
$$;

create or replace function public.planning_capture_task_goal_detail() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
    -- Read the committed goal visible when the task closes; never lock the goal
    -- from this trigger or fan goal writes out to task/occurrence rows.
    if new.status not in ('pending','in_progress','deferred','partial') then
        if tg_op = 'INSERT' then
            new.goal_detail_snapshot := public.planning_current_task_goal_detail(new.task_id);
        elsif old.status in ('pending','in_progress','deferred','partial') then
            new.goal_detail_snapshot := public.planning_current_task_goal_detail(new.task_id);
        else
            new.goal_detail_snapshot := old.goal_detail_snapshot;
        end if;
    else
        new.goal_detail_snapshot := null;
    end if;
    return new;
end $$;

drop trigger if exists planning_capture_task_goal_detail on public.planning_occurrence;
create trigger planning_capture_task_goal_detail
before insert or update of status, goal_detail_snapshot on public.planning_occurrence
for each row execute function public.planning_capture_task_goal_detail();

create or replace function public.planning_task_goal_detail(p_task_id bigint, p_occurrence_id bigint default null)
returns jsonb language sql stable security definer set search_path = pg_catalog, public as $$
    select jsonb_build_object('detail', case when p_occurrence_id is null then
        public.planning_current_task_goal_detail(p_task_id)
    else (select case when o.status in ('pending','in_progress','deferred','partial')
        then public.planning_current_task_goal_detail(p_task_id) else o.goal_detail_snapshot end
        from public.planning_occurrence o where o.id = p_occurrence_id and o.task_id = p_task_id) end)
$$;

create or replace function public.planning_goal_note_dates(p_goal_id bigint) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
    select coalesce(jsonb_agg(day order by day desc), '[]'::jsonb)
    from (select day from public.planning_goal_daily_note where goal_id = p_goal_id
          and btrim(body, E' \t\n\r') <> '' order by day desc limit 30) recent
$$;

create or replace function public.planning_goal_daily_note_entry(
    p_goal_id bigint, p_day date, p_body text default null, p_revision bigint default null
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
    entry public.planning_goal_daily_note%rowtype;
begin
    if p_day is null or p_day > ((statement_timestamp() at time zone 'Asia/Shanghai') - interval '6 hours')::date then
        raise exception using errcode = 'PG400', message = '请选择今天或更早的日期';
    end if;
    if p_body is null then
        perform 1 from public.planning_goal where id = p_goal_id;
    else
        -- Keep the parent alive during a write without taking the goal command lock.
        perform 1 from public.planning_goal where id = p_goal_id for key share;
    end if;
    if not found then raise exception using errcode = 'PG404', message = '目标已删除或不存在'; end if;
    if p_body is null then
        select * into entry from public.planning_goal_daily_note where goal_id = p_goal_id and day = p_day;
    elsif p_revision is null or p_revision < 0 or p_revision >= 9007199254740991 or char_length(p_body) > 50000 then
        raise exception using errcode = 'PG400', message = '每日备注或版本无效';
    else
        if p_revision = 0 then
            insert into public.planning_goal_daily_note(goal_id, day, body, revision)
            values (p_goal_id, p_day, p_body, 1) on conflict do nothing returning * into entry;
        else
            update public.planning_goal_daily_note set body = p_body, revision = revision + 1
            where goal_id = p_goal_id and day = p_day and revision = p_revision returning * into entry;
        end if;
        if not found then
            select * into entry from public.planning_goal_daily_note where goal_id = p_goal_id and day = p_day;
            if not found or entry.body is distinct from p_body then
                raise exception using errcode = 'PG409', message = '这天的备注已有更新，请重新读取后确认';
            end if;
        end if;
    end if;
    return jsonb_build_object('day', p_day, 'body', coalesce(entry.body, ''), 'revision', coalesce(entry.revision, 0));
end $$;

revoke all on function public.planning_current_task_goal_detail(bigint), public.planning_capture_task_goal_detail(),
    public.planning_task_goal_detail(bigint,bigint), public.planning_goal_note_dates(bigint),
    public.planning_goal_daily_note_entry(bigint,date,text,bigint) from public, anon, authenticated;
grant execute on function public.planning_task_goal_detail(bigint,bigint), public.planning_goal_note_dates(bigint),
    public.planning_goal_daily_note_entry(bigint,date,text,bigint) to service_role;

create or replace function public.planning_goal_command(
    p_action text, p_goal_id bigint, p_payload jsonb, p_request_key uuid
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
    intent_value jsonb := jsonb_build_object('action', p_action, 'goal_id', p_goal_id, 'payload', p_payload);
    previous public.planning_goal_operation%rowtype;
    goal public.planning_goal%rowtype;
    task public.planning_task%rowtype;
    value_number numeric;
    per_execution numeric;
    detail_value text;
    amount_value text;
    total_count bigint;
    target_task bigint;
    result_value jsonb;
begin
    perform public.planning_goal_lock();
    if p_request_key is null or jsonb_typeof(p_payload) is distinct from 'object'
       or p_action is null or p_action not in ('create','edit','link','adjust','delete') then
        raise exception using errcode = 'PG400', message = '目标请求参数无效';
    end if;
    select * into previous from public.planning_goal_operation where request_key = p_request_key;
    if found then
        if previous.intent <> intent_value then
            raise exception using errcode = 'PG409', message = '操作身份已用于其它内容，请先核实原操作';
        end if;
        return previous.result;
    end if;
    if p_action <> 'create' then
        select * into goal from public.planning_goal where id = p_goal_id;
        if not found then raise exception using errcode = 'PG404', message = '目标已删除或不存在'; end if;
        if jsonb_typeof(p_payload->'expected_version') is distinct from 'number'
           or p_payload->>'expected_version' !~ '^[0-9]+$'
           or (p_payload->>'expected_version')::numeric <> goal.version then
            raise exception using errcode = 'PG409', message = '目标已被其它操作修改，请重新读取后再提交';
        end if;
    end if;
    if p_action in ('create','edit') then
        if jsonb_typeof(p_payload->'content') is distinct from 'string'
           or nullif(btrim(p_payload->>'content'), '') is null
           or jsonb_typeof(p_payload->'unit') is distinct from 'string'
           or nullif(btrim(p_payload->>'unit'), '') is null
           or jsonb_typeof(p_payload->'target_value') not in ('string','number')
           or p_payload->>'target_value' is null then
            raise exception using errcode = 'PG400', message = '请填写目标内容、正数数值和单位';
        end if;
        begin
            value_number := (p_payload->>'target_value')::numeric;
        exception when invalid_text_representation or numeric_value_out_of_range then
            raise exception using errcode = 'PG400', message = '目标数值必须为正数';
        end;
        if value_number <= 0 or value_number::text in ('NaN','Infinity','-Infinity') then
            raise exception using errcode = 'PG400', message = '目标数值必须为有限正数';
        end if;
        if jsonb_typeof(p_payload->'planned_count') is distinct from 'number'
           or p_payload->>'planned_count' !~ '^[0-9]+$'
           or (p_payload->>'planned_count')::numeric not between 1 and 9007199254740991 then
            raise exception using errcode = 'PG400', message = '计划执行次数须为正整数';
        end if;
        if p_payload ? 'detail' then
            if jsonb_typeof(p_payload->'detail') not in ('null','string')
               or char_length(p_payload->>'detail') > 50000 then
                raise exception using errcode = 'PG400', message = '目标详情须为不超过 50000 字的文本';
            end if;
            if btrim(p_payload->>'detail', E' \t\n\r') <> '' then
                detail_value := p_payload->>'detail';
            end if;
        else
            detail_value := goal.detail;
        end if;
        if p_payload ? 'amount_per_execution' then
            if jsonb_typeof(p_payload->'amount_per_execution') <> 'null' then
                if jsonb_typeof(p_payload->'amount_per_execution') not in ('string','number') then
                    raise exception using errcode = 'PG400', message = '预计每次完成量必须为正数';
                end if;
                begin
                    per_execution := (p_payload->>'amount_per_execution')::numeric;
                exception when invalid_text_representation or numeric_value_out_of_range then
                    raise exception using errcode = 'PG400', message = '预计每次完成量必须为正数';
                end;
                if per_execution <= 0 or per_execution::text in ('NaN','Infinity','-Infinity') then
                    raise exception using errcode = 'PG400', message = '预计每次完成量必须为正数';
                end if;
                -- div/mod avoid numeric division rounding just above an integer.
                if div(value_number, per_execution) + (mod(value_number, per_execution) <> 0)::integer
                   <> (p_payload->>'planned_count')::bigint then
                    raise exception using errcode = 'PG400', message = '计划执行次数与每次完成量不一致';
                end if;
                amount_value := trim_scale(per_execution)::text;
            end if;
        elsif goal.target_value = value_number and goal.planned_count = (p_payload->>'planned_count')::bigint then
            amount_value := goal.amount_per_execution;
        end if;
        if p_action = 'create' then
            insert into public.planning_goal(content, target_value, unit, planned_count, detail, amount_per_execution)
            values (btrim(p_payload->>'content'), value_number, btrim(p_payload->>'unit'),
                    (p_payload->>'planned_count')::bigint, detail_value, amount_value) returning * into goal;
        else
            update public.planning_goal set content = btrim(p_payload->>'content'),
                target_value = value_number, unit = btrim(p_payload->>'unit'),
                planned_count = (p_payload->>'planned_count')::bigint,
                detail = detail_value, amount_per_execution = amount_value,
                version = version + 1, updated_at = clock_timestamp()
            where id = goal.id;
        end if;
    elsif p_action = 'adjust' then
        if jsonb_typeof(p_payload->'executed_count') is distinct from 'number'
           or p_payload->>'executed_count' !~ '^[0-9]+$'
           or (p_payload->>'executed_count')::numeric not between 0 and 9007199254740991 then
            raise exception using errcode = 'PG400', message = '已执行次数须为非负整数';
        end if;
        select count(*) into total_count from public.planning_goal_contribution where goal_id = goal.id and active;
        update public.planning_goal set manual_adjustment = (p_payload->>'executed_count')::bigint - total_count,
            version = version + 1, updated_at = clock_timestamp() where id = goal.id;
    elsif p_action = 'link' then
        if not (p_payload ? 'task_id') then
            raise exception using errcode = 'PG400', message = '请选择待办或明确解除关联';
        end if;
        if p_payload->'task_id' <> 'null'::jsonb then
            if jsonb_typeof(p_payload->'task_id') is distinct from 'number'
               or p_payload->>'task_id' !~ '^[0-9]+$'
               or (p_payload->>'task_id')::numeric not between 1 and 9007199254740991 then
                raise exception using errcode = 'PG400', message = '待办身份无效';
            end if;
            target_task := (p_payload->>'task_id')::bigint;
            -- Plain MVCC reads only. Never acquire task/occurrence row locks
            -- while holding the goal lock: existing writers lock those first.
            select * into task from public.planning_task where id = target_task;
            if not found or not task.is_active or task.deleted_at is not null
               or task.task_type not in ('daily','interval','weekly','monthly') then
                raise exception using errcode = 'PG400', message = '仅可关联有效的重复待办';
            end if;
            if exists(select 1 from public.planning_goal_link where task_id = target_task
                      and ended_at is null and goal_id <> goal.id) then
                raise exception using errcode = 'PG409', message = '该待办已关联其它目标，请先解除原关联';
            end if;
        end if;
        if not exists(select 1 from public.planning_goal_link where goal_id = goal.id
                      and task_id = target_task and ended_at is null) then
            update public.planning_goal_link set ended_at = clock_timestamp(), end_reason = 'unlinked'
            where goal_id = goal.id and ended_at is null;
            if target_task is not null then
                insert into public.planning_goal_link(goal_id, task_id, task_content, task_type)
                values (goal.id, task.id, task.content, task.task_type);
            end if;
            update public.planning_goal set version = version + 1, updated_at = clock_timestamp() where id = goal.id;
        end if;
    else
        delete from public.planning_goal where id = goal.id;
    end if;
    result_value := case when p_action = 'delete' then jsonb_build_object('id', goal.id, 'deleted', true)
                         else public.planning_goal_read(goal.id) end;
    insert into public.planning_goal_operation(request_key, intent, result) values (p_request_key, intent_value, result_value);
    return result_value;
end $$;

notify pgrst, 'reload schema';
commit;

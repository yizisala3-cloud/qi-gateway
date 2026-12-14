-- Keep journal text separate from the task facts used by live summaries.
create table public.planning_summary_entry (
    kind text not null check (kind in ('day', 'week', 'month')),
    period_start date not null,
    title text not null check (char_length(title) <= 120),
    body text not null check (char_length(body) <= 50000 and btrim(body) <> ''),
    revision integer not null default 1,
    updated_at timestamptz not null default clock_timestamp(),
    primary key (kind, period_start),
    check (kind = 'day' or (kind = 'week' and extract(isodow from period_start) = 1)
           or (kind = 'month' and extract(day from period_start) = 1))
);

create table public.planning_summary_capture (
    id boolean primary key default true check (id),
    started_at timestamptz not null default clock_timestamp()
);

-- No FK to live tasks: cleanup and deletion must leave past days readable.
create table public.planning_summary_event (
    id bigint generated always as identity primary key,
    occurrence_id bigint not null,
    recorded_at timestamptz not null,
    shown_day date,
    fact_day date,
    deferred_from date,
    state jsonb not null
);
create index planning_summary_event_occ_idx
    on public.planning_summary_event (occurrence_id, recorded_at desc, id desc);
create index planning_summary_event_shown_idx
    on public.planning_summary_event (shown_day, recorded_at);
create index planning_summary_event_fact_idx
    on public.planning_summary_event (fact_day) where fact_day is not null;
create index planning_summary_event_defer_idx
    on public.planning_summary_event (recorded_at, deferred_from)
    where deferred_from is not null;

alter table public.planning_summary_entry enable row level security;
alter table public.planning_summary_capture enable row level security;
alter table public.planning_summary_event enable row level security;
revoke all on public.planning_summary_entry, public.planning_summary_capture,
    public.planning_summary_event from public, anon, authenticated;
grant select on public.planning_summary_entry, public.planning_summary_capture,
    public.planning_summary_event to service_role;

create function public.planning_summary_business_day(moment timestamptz) returns date
language sql immutable strict set search_path = '' as $$
    select ((moment at time zone 'Asia/Shanghai') - interval '6 hours')::date;
$$;

create function public.planning_summary_state(o public.planning_occurrence) returns jsonb
language sql stable strict set search_path = '' as $$
    select jsonb_build_object(
        'content', coalesce(nullif(o.display_content, ''), nullif(o.content_snapshot, ''),
                           (select t.content from public.planning_task t where t.id = o.task_id),
                           '待办 #' || o.id),
        'status', case when o.superseded_at is not null
                            and o.status in ('pending', 'in_progress', 'partial', 'deferred')
                       then 'superseded' else o.status end,
        'day', coalesce(o.display_cycle_date, o.schedule_date, o.for_date),
        'fact_day', public.planning_summary_business_day(case
            when o.status = 'completed' then coalesce(
                case when o.actual_time_source = 'user' then o.actual_end end,
                o.handled_at, o.closed_at)
            when o.status = 'discarded_this' then coalesce(o.handled_at, o.closed_at)
            -- A task expiring exactly at the end of a day belongs to the day that ended.
            when o.status = 'timeout' then o.closed_at - interval '1 microsecond'
            when o.status = 'partial' then o.partial_at end),
        'seconds', case when o.status = 'completed' then coalesce(
            o.actual_logged_seconds,
            case when o.actual_time_source = 'user' and o.actual_end > o.actual_start
                 then greatest(1, floor(extract(epoch from o.actual_end - o.actual_start))::bigint)
            end) end
    );
$$;

create function public.planning_summary_capture_occurrence() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
    before_state jsonb;
    after_state jsonb;
    deferred date;
    occurrence bigint;
begin
    if tg_op <> 'INSERT' then
        before_state := public.planning_summary_state(old);
    end if;
    if tg_op = 'DELETE' then
        if before_state->>'status' not in ('pending', 'in_progress', 'partial', 'deferred', 'superseded') then
            return null;
        end if;
        occurrence := old.id;
        after_state := before_state || '{"status":"removed","day":null,"fact_day":null}'::jsonb;
    else
        occurrence := new.id;
        after_state := public.planning_summary_state(new);
        if tg_op = 'UPDATE' and (
            (new.status = 'deferred' and old.status <> 'deferred')
            or (new.display_reason = 'manual_defer'
                and (after_state->>'day')::date > (before_state->>'day')::date)
        ) then
            -- The previous assignment establishes eligibility, not the day of the action.
            deferred := (before_state->>'day')::date;
        elsif tg_op = 'UPDATE' and new.status = 'pending' and old.status <> 'pending' then
            after_state := after_state || '{"deferral_reset":true}'::jsonb;
        end if;
    end if;
    if after_state is distinct from before_state then
        insert into public.planning_summary_event
            (occurrence_id, recorded_at, shown_day, fact_day, deferred_from, state)
        values (occurrence, clock_timestamp(), (after_state->>'day')::date,
                (after_state->>'fact_day')::date, deferred, after_state);
    end if;
    return null;
end;
$$;

-- The trigger and its baseline are installed under the same occurrence-table lock.
lock table public.planning_occurrence in share row exclusive mode;
insert into public.planning_summary_capture default values;
insert into public.planning_summary_event (occurrence_id, recorded_at, shown_day, fact_day, state)
select o.id, capture.started_at, (s.state->>'day')::date, (s.state->>'fact_day')::date, s.state
from public.planning_occurrence o
cross join public.planning_summary_capture capture
cross join lateral (select public.planning_summary_state(o) as state) s;
create trigger planning_summary_capture_occurrence
after insert or update of status, superseded_at, display_cycle_date, schedule_date, for_date,
    display_reason, display_content, content_snapshot, actual_time_source, actual_start, actual_end,
    handled_at, closed_at, partial_at, actual_logged_seconds or delete on public.planning_occurrence
for each row execute function public.planning_summary_capture_occurrence();

create function public.planning_summary_save(
    p_kind text, p_start date, p_title text, p_body text, p_revision integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    entry public.planning_summary_entry%rowtype;
begin
    if p_revision = 0 then
        insert into public.planning_summary_entry (kind, period_start, title, body)
        values (p_kind, p_start, p_title, p_body) on conflict do nothing
        returning * into entry;
        if found then
            return to_jsonb(entry);
        end if;
    end if;
    select * into entry from public.planning_summary_entry
    where kind = p_kind and period_start = p_start for update;
    if not found then
        return '{"conflict":true}'::jsonb;
    end if;
    if entry.title = p_title and entry.body = p_body then
        return to_jsonb(entry);
    end if;
    if entry.revision <> p_revision then
        return '{"conflict":true}'::jsonb;
    end if;
    update public.planning_summary_entry
    set title = p_title, body = p_body, revision = revision + 1, updated_at = clock_timestamp()
    where kind = p_kind and period_start = p_start
    returning * into entry;
    return to_jsonb(entry);
end;
$$;

create function public.planning_summary_facts(p_start date, p_end date) returns jsonb
language sql stable set search_path = '' as $$
    with days as (
        select day,
            (day + time '06:00') at time zone 'Asia/Shanghai' as opens,
            least(((day + 1) + time '06:00') at time zone 'Asia/Shanghai',
                  statement_timestamp()) as cutoff
        from (select p_start + n as day
              from generate_series(0, least(p_end - p_start, 31) - 1) n) dates
    ),
    -- Include actions on overdue assignments even when automatic carry has not run yet.
    last_assignment as (
        select distinct on (d.day, e.occurrence_id) d.*, e.occurrence_id, e.recorded_at, e.id,
               bool_or(e.deferred_from <= d.day and e.recorded_at >= d.opens)
                   over (partition by d.day, e.occurrence_id) as deferred_on_day
        from days d join public.planning_summary_event e
          on e.shown_day = d.day or (e.deferred_from <= d.day and e.recorded_at >= d.opens)
        where e.recorded_at < d.cutoff and d.opens < d.cutoff
        order by d.day, e.occurrence_id, e.recorded_at desc, e.id desc
    ),
    assigned as (
        select a.* from last_assignment a
        left join lateral (
            select recorded_at from public.planning_summary_event e
            where e.occurrence_id = a.occurrence_id
              and (e.recorded_at, e.id) > (a.recorded_at, a.id)
            order by e.recorded_at, e.id limit 1
        ) next_event on true
        where a.deferred_on_day or next_event.recorded_at is null or next_event.recorded_at > a.opens
    ),
    relevant as (
        select occurrence_id from assigned
        union
        select occurrence_id from public.planning_summary_event
        where fact_day >= p_start and fact_day < p_end
    ),
    -- Corrections supersede old facts, while past open states use the day's cutoff.
    current_facts as materialized (
        select r.occurrence_id, e.fact_day, e.state from relevant r
        cross join lateral (
            select fact_day, state from public.planning_summary_event
            where occurrence_id = r.occurrence_id
            order by recorded_at desc, id desc limit 1
        ) e
    ),
    -- Preserve a timeout on its own day when the user resolves it on a later day.
    timeouts as materialized (
        select distinct on (d.day, e.occurrence_id)
               d.day, e.occurrence_id, e.state->>'content' as content
        from days d join public.planning_summary_event e on e.fact_day = d.day
        join current_facts f on f.occurrence_id = e.occurrence_id
        left join lateral (
            select fact_day, recorded_at from public.planning_summary_event later
            where later.occurrence_id = e.occurrence_id
              and (later.recorded_at, later.id) > (e.recorded_at, e.id)
              and later.state->>'status' <> 'timeout'
            order by later.recorded_at, later.id limit 1
        ) resolution on true
        where d.opens < d.cutoff and e.state->>'status' = 'timeout'
          and coalesce(resolution.fact_day > d.day, resolution.recorded_at >= d.cutoff, true)
          and (f.fact_day is null or f.fact_day > d.day
               or f.state->>'status' not in ('completed', 'discarded_this'))
        order by d.day, e.occurrence_id, e.recorded_at desc, e.id desc
    ),
    items as (
        select f.fact_day as day, f.occurrence_id, f.state->>'content' as content,
               case f.state->>'status'
                   when 'completed' then 'completed' when 'discarded_this' then 'skipped'
                   else 'unfinished' end as category,
               case f.state->>'status' when 'partial' then '部分完成' end as reason,
               (f.state->>'seconds')::bigint as seconds
        from current_facts f join days d on d.day = f.fact_day and d.opens < d.cutoff
        where f.state->>'status' in ('completed', 'discarded_this', 'partial')
        union all
        select day, occurrence_id, content, 'unfinished', '超时', null::bigint
        from timeouts
        union all
        select a.day, a.occurrence_id, e.state->>'content', 'unfinished',
               case when e.state->>'status' = 'partial' then '部分完成'
               when e.state->>'status' = 'in_progress' then '进行中'
               when e.state->>'status' = 'superseded' then '旧轮已结束'
               when a.deferred_on_day and (
                   select action.deferred_from is not null
                   from public.planning_summary_event action
                   where action.occurrence_id = a.occurrence_id
                     and action.recorded_at >= a.opens and action.recorded_at < a.cutoff
                     and (action.deferred_from <= a.day or action.state ? 'deferral_reset')
                   order by action.recorded_at desc, action.id desc limit 1
               ) then '主动延后'
               else '待完成' end, null::bigint
        from assigned a join current_facts f using (occurrence_id)
        left join timeouts expired on expired.day = a.day and expired.occurrence_id = a.occurrence_id
        cross join lateral (
            select state from public.planning_summary_event
            where occurrence_id = a.occurrence_id and recorded_at < a.cutoff
            order by recorded_at desc, id desc limit 1
        ) e
        where expired.occurrence_id is null
          and e.state->>'status' in ('pending', 'in_progress', 'partial', 'deferred', 'superseded')
          and (f.fact_day is null or f.fact_day > a.day
               or (f.fact_day < a.day and f.state->>'status' = 'partial'))
    )
    select jsonb_build_object(
        'history_incomplete', (select started_at > ((p_start + time '06:00') at time zone 'Asia/Shanghai')
                               from public.planning_summary_capture),
        'items', coalesce((select jsonb_agg(to_jsonb(items) order by day desc, occurrence_id desc)
                           from items), '[]'::jsonb)
    );
$$;

revoke all on function public.planning_summary_business_day(timestamptz),
    public.planning_summary_state(public.planning_occurrence),
    public.planning_summary_capture_occurrence(),
    public.planning_summary_save(text, date, text, text, integer),
    public.planning_summary_facts(date, date) from public, anon, authenticated;
grant execute on function public.planning_summary_save(text, date, text, text, integer),
    public.planning_summary_facts(date, date) to service_role;

begin;

alter table public.planning_occurrence
    add column if not exists goal_link_snapshot_id bigint,
    add column if not exists goal_link_snapshot_recorded boolean not null default false;

create or replace function public.planning_capture_task_goal_detail() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
    if tg_op = 'INSERT' or new.status in ('pending','in_progress','deferred','partial') then
        new.goal_detail_snapshot := null;
        new.goal_link_snapshot_id := null;
        new.goal_link_snapshot_recorded := false;
    else
        new.goal_detail_snapshot := old.goal_detail_snapshot;
        new.goal_link_snapshot_id := old.goal_link_snapshot_id;
        new.goal_link_snapshot_recorded := old.goal_link_snapshot_recorded;
    end if;
    return new;
end $$;

create or replace function public.planning_snapshot_closed_task_goal() returns trigger
language plpgsql volatile security definer set search_path = pg_catalog, public as $$
declare
    goal_detail text;
    goal_link_id bigint;
begin
    if new.status in ('pending','in_progress','deferred','partial') then return null; end if;
    if tg_op = 'UPDATE' and old.status not in ('pending','in_progress','deferred','partial') then
        return null;
    end if;

    -- Resolve ownership in the same order as the completion facts and goal commands.
    perform public.planning_goal_lock();
    select l.id, g.detail into goal_link_id, goal_detail
    from public.planning_goal_link l join public.planning_goal g on g.id = l.goal_id
    where l.task_id = new.task_id and l.ended_at is null;

    -- A recorded NULL means the task was unbound, even if the request timestamp
    -- predates the unlink. Only rows written before this migration use inference.
    update public.planning_occurrence
    set goal_detail_snapshot = goal_detail,
        goal_link_snapshot_id = goal_link_id,
        goal_link_snapshot_recorded = true
    where id = new.id;
    return null;
end $$;

create or replace function public.planning_goal_daily_history(
    p_goal_id bigint, p_today date, p_before date, p_limit integer
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
    history jsonb;
begin
    if not exists (select 1 from public.planning_goal where id = p_goal_id) then
        raise exception using errcode = 'PG404', message = '目标已删除或不存在';
    end if;

    with occurrences as (
        -- Prefer the association observed at closure. Legacy closures use the
        -- contribution or closing time, and open work uses the current association.
        select distinct o.id, o.for_date as day, o.phase, o.status,
               coalesce(o.display_content, o.content_snapshot, t.content, l.task_content) as content
        from public.planning_goal_link l
        join public.planning_occurrence o on o.task_id = l.task_id
        left join public.planning_task t on t.id = l.task_id
        left join public.planning_goal_contribution c on c.task_id = o.task_id and c.round_key = o.round_key
        where l.goal_id = p_goal_id
          and o.for_date <= p_today and (p_before is null or o.for_date < p_before)
          and case
              when o.status in ('pending','in_progress','deferred','partial') then l.ended_at is null
              when o.goal_link_snapshot_recorded then o.goal_link_snapshot_id = l.id
              when c.goal_id is not null then c.link_id = l.id
              else coalesce(o.closed_at, o.handled_at, o.updated_at) >= l.linked_at
                  and (l.ended_at is null or coalesce(o.closed_at, o.handled_at, o.updated_at) < l.ended_at)
          end
    ), notes as (
        select day, body from public.planning_goal_daily_note
        where goal_id = p_goal_id and body ~ '[^[:space:]]'
          and day <= p_today and (p_before is null or day < p_before)
    ), days as (
        select day from occurrences union select day from notes
        order by day desc limit least(31, greatest(1, p_limit))
    ), entries as (
        select d.day, n.body as note,
            coalesce(jsonb_agg(jsonb_build_object(
                'content', o.content, 'phase', o.phase, 'status', o.status
            ) order by o.id) filter (where o.id is not null), '[]'::jsonb) as occurrences
        from days d left join notes n on n.day = d.day left join occurrences o on o.day = d.day
        group by d.day, n.body
    )
    select coalesce(jsonb_agg(to_jsonb(entries) order by day desc), '[]'::jsonb)
    into history from entries;
    return history;
end $$;

revoke all on function public.planning_goal_daily_history(bigint,date,date,integer) from public, anon, authenticated;
grant execute on function public.planning_goal_daily_history(bigint,date,date,integer) to service_role;

commit;

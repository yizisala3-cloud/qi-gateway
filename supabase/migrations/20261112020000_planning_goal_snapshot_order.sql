begin;

create or replace function public.planning_capture_task_goal_detail() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
    if tg_op = 'INSERT' or new.status in ('pending','in_progress','deferred','partial') then
        new.goal_detail_snapshot := null;
    else
        new.goal_detail_snapshot := old.goal_detail_snapshot;
    end if;
    return new;
end $$;

drop trigger if exists planning_capture_task_goal_detail on public.planning_occurrence;
create trigger planning_capture_task_goal_detail
before insert or update of status on public.planning_occurrence
for each row execute function public.planning_capture_task_goal_detail();

create or replace function public.planning_snapshot_closed_task_goal() returns trigger
language plpgsql volatile security definer set search_path = pg_catalog, public as $$
declare
    goal_detail text;
begin
    if new.status in ('pending','in_progress','deferred','partial') then return null; end if;
    if tg_op = 'UPDATE' and old.status not in ('pending','in_progress','deferred','partial') then
        return null;
    end if;

    -- Run after the status statement has taken its row locks. The goal round
    -- trigger uses the same lock, which stays held until this transaction ends.
    perform public.planning_goal_lock();
    select public.planning_current_task_goal_detail(new.task_id) into goal_detail;
    if goal_detail is not null then
        update public.planning_occurrence set goal_detail_snapshot = goal_detail where id = new.id;
    end if;
    return null;
end $$;

-- The name sorts after planning_goal_occurrence_sync for the same event.
drop trigger if exists planning_goal_snapshot_closed on public.planning_occurrence;
create trigger planning_goal_snapshot_closed
after insert or update of status on public.planning_occurrence
for each row execute function public.planning_snapshot_closed_task_goal();

revoke all on function public.planning_snapshot_closed_task_goal() from public, anon, authenticated;

commit;

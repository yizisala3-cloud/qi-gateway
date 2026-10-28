-- The compatibility /start and /status routes must acquire the task lock before
-- any occurrence lock, including before the parked-start row trigger runs.
-- Apply after 20261026010000, before deploying the matching gateway code.
begin;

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
           'estimated_time_source','fixed_source','schedule_managed','is_fixed',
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
            estimated_time_source=proposed.estimated_time_source,fixed_source=proposed.fixed_source,
            schedule_managed=proposed.schedule_managed,is_fixed=proposed.is_fixed,
            display_cycle_date=proposed.display_cycle_date,display_reason=proposed.display_reason
          where id=occurrence.id returning * into occurrence;
    end if;
    return to_jsonb(occurrence);
end $$;
revoke all on function public.planning_start_occurrence_guarded(jsonb,jsonb,jsonb,jsonb,jsonb)
    from public,anon,authenticated;
grant execute on function public.planning_start_occurrence_guarded(jsonb,jsonb,jsonb,jsonb,jsonb)
    to service_role;

commit;

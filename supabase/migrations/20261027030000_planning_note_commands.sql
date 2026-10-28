-- Notes use one snapshot read and one atomic command, without the process-wide
-- maintenance mutex. Apply after the existing detail-edit/parking migrations.
begin;

create or replace function public.planning_note_read(p_task_id bigint, p_occurrence_id bigint)
returns jsonb language plpgsql stable set search_path = pg_catalog, public set timezone='UTC' as $$
declare
    task public.planning_task%rowtype;
    target public.planning_occurrence%rowtype;
    members jsonb := '[]'::jsonb;
    settings jsonb;
    maintenance jsonb;
begin
    select * into task from public.planning_task where id=p_task_id;
    if not found then raise exception using errcode='PN404', message='待办任务不存在'; end if;
    if p_occurrence_id is null and task.task_type='once' then
        select id into p_occurrence_id from public.planning_occurrence where task_id=task.id order by id limit 1;
    end if;
    if p_occurrence_id is not null then
        select * into target from public.planning_occurrence where id=p_occurrence_id and task_id=task.id;
        if not found then raise exception using errcode='PN404', message='所选待办轮次不存在'; end if;
        select jsonb_agg(to_jsonb(o) order by id) into members from public.planning_occurrence o
          where task_id=task.id and (id=target.id or (target.phase is not null
            and round_key=target.round_key and phase_group=target.phase_group));
        if target.phase is not null and jsonb_array_length(members)<>2 then
            raise exception using errcode='PC001', message='中空待办缺少同轮关联阶段';
        end if;
    end if;
    select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) into settings from public.app_settings
      where key in ('planning.refresh_boundary_state','planning.daily_refresh_enabled');
    select coalesce(jsonb_agg(jsonb_build_object('round_key',round_key,'display_cycle_date',display_cycle_date,
        'source',source,'fixed_due_at',fixed_due_at,'fixed_expires_at',fixed_expires_at,'window_end_at',window_end_at)),
        '[]'::jsonb) into maintenance from public.planning_occurrence
      where task_id=task.id and status in ('pending','in_progress','deferred','partial');
    return jsonb_build_object('task',to_jsonb(task),'occurrences',members,'occurrence_id',p_occurrence_id,
        'settings',settings,'maintenance',maintenance,'snapshot',
        encode(sha256(convert_to(jsonb_build_array(to_jsonb(task),members,settings)::text,'UTF8')),'hex'));
end $$;

create or replace function public.planning_note_command(
    p_task_id bigint, p_occurrence_id bigint, p_snapshot text, p_valid_before timestamptz,
    p_note text, p_request_key uuid, p_intent jsonb, p_now timestamptz
) returns jsonb language plpgsql set search_path = pg_catalog, public set timezone='UTC' as $$
declare
    previous public.planning_detail_edit_request%rowtype;
    task public.planning_task%rowtype;
    context jsonb;
begin
    if p_request_key is null or p_now is null or p_valid_before is null
       or jsonb_typeof(p_intent) is distinct from 'object' then
        raise exception using errcode='PN400',message='备注保存请求无效';
    end if;
    -- Share the existing command namespace and receipt. Replay precedes expiry
    -- and current-state checks, so a lost response remains safely retryable.
    perform pg_advisory_xact_lock(170101,hashtext(p_request_key::text));
    select * into previous from public.planning_detail_edit_request where request_key=p_request_key;
    if found then
        if previous.intent is distinct from p_intent then
            raise exception using errcode='PC001',message='该请求身份已用于其他编辑';
        end if;
        return previous.result || jsonb_build_object('replayed',true);
    end if;
    select * into task from public.planning_task where id=p_task_id for update;
    if not found then raise exception using errcode='PN404',message='待办任务不存在'; end if;
    perform id from public.planning_occurrence where task_id=p_task_id order by id for update;
    context := public.planning_note_read(p_task_id,p_occurrence_id);
    if context->>'snapshot' is distinct from p_snapshot
       or p_now+(clock_timestamp()-statement_timestamp())>=p_valid_before then
        raise exception using errcode='PC001',message='待办或生效范围已改变，请重读生效范围；草稿已保留';
    end if;
    if not task.is_active or task.deleted_at is not null then
        raise exception using errcode='PN422',message='该待办已停用或删除，备注不可修改';
    end if;
    if task.task_type='once' and jsonb_array_length(context->'occurrences')>0
       and not exists(select 1 from jsonb_array_elements(context->'occurrences') o
         where o->>'status' in ('pending','in_progress','deferred','partial')) then
        raise exception using errcode='PN422',message='该单次待办已经结束，历史备注不可修改';
    end if;
    -- Reuse the established task -> occurrence lock order, snapshot/membership
    -- guards, open-note trigger and immutable-history rules in one transaction.
    return public.planning_commit_detail_edit(context->'task',context->'occurrences',
        jsonb_build_object('note',p_note,'updated_at',p_now),'[]'::jsonb,p_request_key,p_intent,p_now);
end $$;

revoke all on function public.planning_note_read(bigint,bigint) from public,anon,authenticated;
revoke all on function public.planning_note_command(bigint,bigint,text,timestamptz,text,uuid,jsonb,timestamptz)
  from public,anon,authenticated;
grant execute on function public.planning_note_read(bigint,bigint) to service_role;
grant execute on function public.planning_note_command(bigint,bigint,text,timestamptz,text,uuid,jsonb,timestamptz)
  to service_role;
notify pgrst,'reload schema';
commit;

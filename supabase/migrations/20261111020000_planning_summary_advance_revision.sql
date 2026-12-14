-- Confirm a revert to the saved text without resending the superseded text.
create function public.planning_summary_advance_revision(
    p_kind text, p_start date, p_title text, p_body text, p_revision integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    entry public.planning_summary_entry%rowtype;
begin
    select * into entry from public.planning_summary_entry
    where kind = p_kind and period_start = p_start for update;
    if not found or entry.revision < p_revision
        or entry.title is distinct from p_title or entry.body is distinct from p_body then
        return '{"conflict":true}'::jsonb;
    end if;
    if entry.revision = p_revision then
        update public.planning_summary_entry
        set revision = revision + 1
        where kind = p_kind and period_start = p_start
        returning * into entry;
    end if;
    return to_jsonb(entry);
end;
$$;

revoke all on function public.planning_summary_advance_revision(text, date, text, text, integer)
    from public, anon, authenticated;
grant execute on function public.planning_summary_advance_revision(text, date, text, text, integer)
    to service_role;

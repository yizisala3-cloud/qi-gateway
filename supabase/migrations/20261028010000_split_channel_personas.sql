-- Copy the active default persona once. Never overwrite channel edits on replay.
begin;
do $migration$
declare
    source_persona public.persona%rowtype;
begin
    -- Also serialize parallel migration replays against the selected source.
    select * into source_persona from public.persona
    where is_active = true order by updated_at desc, id desc limit 1 for update;

    if not exists (select 1 from public.app_settings where key = 'persona.qq')
       or not exists (select 1 from public.app_settings where key = 'persona.sky') then
        if source_persona.id is null or source_persona.content is null
           or btrim(source_persona.content) = '' then
            raise exception 'An active nonempty default persona is required before channel initialization';
        end if;
        insert into public.app_settings(key, value)
        values ('persona.qq', jsonb_build_object('content', source_persona.content)),
               ('persona.sky', jsonb_build_object('content', source_persona.content))
        on conflict (key) do nothing;
    end if;

    -- Do not touch the prompt text or updated_at/activation order.
    update public.persona set name = '默认人设'
    where id = source_persona.id and name = '栖-主人设';
end
$migration$;
commit;

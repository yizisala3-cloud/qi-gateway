-- Run after 20261028010000. New keys keep earlier code/data readable.
begin;
do $migration$
declare
    source_persona public.persona%rowtype;
    initial_profiles jsonb;
    channel text;
    source_value jsonb;
    target_key text;
    item record;
begin
    if not exists(select 1 from public.app_settings where key='persona.collection.default') then
        select * into source_persona from public.persona where is_active=true
        order by updated_at desc,id desc limit 1 for update;
        if source_persona.id is null or btrim(source_persona.content)='' then
            raise exception 'A nonempty active default persona is required';
        end if;
        select jsonb_agg(jsonb_build_object('id','legacy-'||id,'name',name,'content',content)
                         order by id) into initial_profiles from public.persona;
        insert into public.app_settings(key,value)
        values('persona.collection.default',jsonb_build_object('schema_version',2,
            'active_id','legacy-'||source_persona.id,'profiles',initial_profiles))
        on conflict(key) do nothing;
    end if;
    foreach channel in array array['qq','sky'] loop
        target_key := 'persona.collection.'||channel;
        if not exists(select 1 from public.app_settings where key=target_key) then
            select value into source_value from public.app_settings where key='persona.'||channel for update;
            if source_value is null or jsonb_typeof(source_value->'content') is distinct from 'string'
               or btrim(source_value->>'content')='' then
                raise exception 'Apply the channel persona initialization migration first';
            end if;
            insert into public.app_settings(key,value)
            values(target_key,jsonb_build_object('schema_version',2,'active_id','initial',
                'profiles',jsonb_build_array(jsonb_build_object('id','initial',
                'name',case channel when 'qq' then 'QQBot 人设' else '光遇人设' end,
                'content',source_value->>'content'))))
            on conflict(key) do nothing;
        end if;
    end loop;
    for item in select value from public.app_settings where key in
                ('persona.collection.default','persona.collection.qq','persona.collection.sky')
                order by key for update loop
        if item.value->>'schema_version' is distinct from '2'
           or jsonb_typeof(item.value->'profiles') is distinct from 'array' then
            raise exception 'Invalid persona collection';
        end if;
        if (select count(*) from jsonb_array_elements(item.value->'profiles') p
            where p->>'id'=item.value->>'active_id' and btrim(p->>'content')<>'')<>1 then
            raise exception 'One nonempty active persona is required';
        end if;
    end loop;
end
$migration$;
commit;

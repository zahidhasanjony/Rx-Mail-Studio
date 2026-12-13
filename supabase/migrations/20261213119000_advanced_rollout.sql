alter table rxm_private.dashboard_clock add column advanced_modes jsonb not null default '{"specialty":true,"ff":true,"targets":true}';
create or replace function public.rxm_dashboard_version() returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if rxm_private.rxm_role() is null then raise exception 'Workspace access required';end if;
 return(select jsonb_build_array(rev,enabled,(select coalesce(jsonb_agg(id::text order by id),'[]') from public.rxm_datasets where active and complete),advanced_modes) from rxm_private.dashboard_clock);
end$$;
create or replace function public.rxm_analysis(q jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare k text:=md5((q-'offset'-'limit'-'minimum')::text); r bigint; result jsonb; failure text;
begin
 if rxm_private.rxm_role() is null then raise exception 'Workspace access required';end if;
 select rev into r from rxm_private.dashboard_clock;
 if r is distinct from (q->>'revision')::bigint then raise exception 'Sources changed. Refresh data.';end if;
 if not (q->>'kind'=any(array['specialty','ff','targets','facts','comparison'])) then raise exception 'Unknown analysis';end if;
 select a.result into result from rxm_private.analysis_results a where key=k and revision=r;
 if result ? 'children' and exists(
 select from jsonb_array_elements_text(result->'children') k where not exists(select from rxm_private.analysis_results a where a.key=k and a.revision=r)
 ) then delete from rxm_private.analysis_results where key=k;result:=null;end if;
 if result is not null then
 result:=rxm_private.calculate_analysis(q);
 if q->>'kind'='ff' and q->>'view'='overall' then result:=result-'preparations';end if;
 return result;
 end if;
 select error into failure from rxm_private.analysis_queue where key=k;
 if failure is not null then raise exception '%',failure;end if;
 insert into rxm_private.analysis_queue(key,q) values(k,q) on conflict do nothing;
 return jsonb_build_object('pending',true,'rows','[]'::jsonb);
end$$;


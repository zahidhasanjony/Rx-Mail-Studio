create or replace function public.rxm_analysis(q jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare k text:=md5((q-'offset'-'limit'-'minimum')::text); r bigint; result jsonb; failure text;
begin
 if rxm_private.rxm_role() is null then raise exception 'Workspace access required';end if;
 select rev into r from rxm_private.dashboard_clock;
 if r is distinct from (q->>'revision')::bigint then raise exception 'Sources changed. Refresh data.';end if;
 if not (q->>'kind'=any(array['specialty','ff','targets','facts','comparison'])) then raise exception 'Unknown analysis';end if;
 select a.result into result from rxm_private.analysis_results a where key=k and revision=r;
 if result ? 'children' and exists(
 select from jsonb_array_elements_text(result->'children') child(value) where not exists(select from rxm_private.analysis_results a where a.key=child.value and a.revision=r)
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


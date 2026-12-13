create or replace function rxm_private.prepare_analysis(batch_size int default 100,only_month text default null) returns int
language plpgsql security definer set search_path='' set jit='off' as $$
declare n int;
begin
 if not pg_try_advisory_xact_lock(7123893) then return 0;end if;
 with todo as materialized (
 select c.* from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id
 where d.active and d.complete and (only_month is null or c.month=only_month)
 and not exists(select from rxm_private.analysis_chunks a where a.id=c.id)
 order by c.month desc,c.id limit batch_size for share of c skip locked
 ), compact as (
 select id,dataset_id,month,generic,jsonb_agg(jsonb_build_array(
 f->>'date',f->>'generic',f->>'brand',f->>'company',rxm_private.preparation_form(f->>'form'),rxm_private.analysis_strength(f->>'strength'),
 rxm_private.analysis_normalize(f->>'doctorCode'),f->>'doctorName',coalesce(nullif(rxm_private.analysis_normalize(f->>'specialty'),''),'Not specified'),rxm_private.analysis_normalize(f->>'acdRegion'),rxm_private.analysis_normalize(f->>'acdAse'),rxm_private.analysis_normalize(f->>'acdMpe'),
 rxm_private.analysis_normalize(f->>'ccdRegion'),rxm_private.analysis_normalize(f->>'ccdAse'),rxm_private.analysis_normalize(f->>'ccdMpe'),(f->>'count')::bigint,rxm_private.preparation_market(f->>'form'), (rxm_private.analysis_normalize(f->>'company') ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)'),rxm_private.preparation_key(f->>'generic',f->>'brand',f->>'company',f->>'form')) order by ord) facts
 from todo cross join lateral jsonb_array_elements(payload) with ordinality f(f,ord) group by 1,2,3,4)
 insert into rxm_private.analysis_chunks select * from compact on conflict do nothing;
 get diagnostics n=row_count;return n;
end$$;
revoke all on function rxm_private.prepare_analysis(int,text) from public,anon,authenticated;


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
 ), raw as materialized (select todo.id,todo.dataset_id,todo.month,todo.generic,f,ord from todo cross join lateral jsonb_array_elements(payload) with ordinality f(f,ord)),
 keys as materialized (select distinct f->>'generic' g,f->>'brand' b,f->>'company' co,f->>'form' fo from raw),
 products as materialized (select *,rxm_private.preparation_form(fo) form,rxm_private.preparation_market(fo) market,rxm_private.preparation_key(g,b,co,fo) key,(rxm_private.dashboard_normalize(co) ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)') own from keys),
 strengths as materialized(select v,rxm_private.analysis_strength(v) strength from (select distinct coalesce(f->>'strength','') v from raw) x),
 norm as materialized (select jsonb_object_agg(v,rxm_private.dashboard_normalize(v)) dict from
 (select distinct coalesce(v,'') v from raw cross join lateral (values(f->>'doctorCode'),(f->>'specialty'),(f->>'acdRegion'),(f->>'acdAse'),(f->>'acdMpe'),(f->>'ccdRegion'),(f->>'ccdAse'),(f->>'ccdMpe')) a(v)) x),
 projected as materialized (
 select id,dataset_id,month,generic,ord,jsonb_build_array(
 f->>'date',f->>'generic',f->>'brand',f->>'company',p.form,st.strength,
 (select dict from norm)->>coalesce(f->>'doctorCode',''),f->>'doctorName',coalesce(nullif((select dict from norm)->>coalesce(f->>'specialty',''),''),'Not specified'),(select dict from norm)->>coalesce(f->>'acdRegion',''),(select dict from norm)->>coalesce(f->>'acdAse',''),(select dict from norm)->>coalesce(f->>'acdMpe',''),
 (select dict from norm)->>coalesce(f->>'ccdRegion',''),(select dict from norm)->>coalesce(f->>'ccdAse',''),(select dict from norm)->>coalesce(f->>'ccdMpe',''),(f->>'count')::bigint,p.market, p.own,p.key) item
 from raw join products p on coalesce(p.g,'')=coalesce(f->>'generic','') and coalesce(p.b,'')=coalesce(f->>'brand','') and coalesce(p.co,'')=coalesce(f->>'company','') and coalesce(p.fo,'')=coalesce(f->>'form','') join strengths st on st.v=coalesce(f->>'strength','') ), compact as (select id,dataset_id,month,generic,jsonb_agg(item order by ord) facts from projected group by 1,2,3,4)
 insert into rxm_private.analysis_chunks select * from compact on conflict do nothing;
 get diagnostics n=row_count;return n;
end$$;
revoke all on function rxm_private.prepare_analysis(int,text) from public,anon,authenticated;


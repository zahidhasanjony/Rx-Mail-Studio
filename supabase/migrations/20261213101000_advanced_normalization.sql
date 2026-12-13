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
 rxm_private.dashboard_normalize(f->>'doctorCode'),f->>'doctorName',coalesce(nullif(rxm_private.dashboard_normalize(f->>'specialty'),''),'Not specified'),rxm_private.dashboard_normalize(f->>'acdRegion'),rxm_private.dashboard_normalize(f->>'acdAse'),rxm_private.dashboard_normalize(f->>'acdMpe'),
 rxm_private.dashboard_normalize(f->>'ccdRegion'),rxm_private.dashboard_normalize(f->>'ccdAse'),rxm_private.dashboard_normalize(f->>'ccdMpe'),(f->>'count')::bigint,rxm_private.preparation_market(f->>'form'), (rxm_private.dashboard_normalize(f->>'company') ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)'),rxm_private.preparation_key(f->>'generic',f->>'brand',f->>'company',f->>'form')) order by ord) facts
 from todo cross join lateral jsonb_array_elements(payload) with ordinality f(f,ord) group by 1,2,3,4)
 insert into rxm_private.analysis_chunks select * from compact on conflict do nothing;
 get diagnostics n=row_count;return n;
end$$;
revoke all on function rxm_private.prepare_analysis(int,text) from public,anon,authenticated;
create or replace view rxm_private.analysis_facts as
select c.id chunk,c.dataset_id,c.month,o.ord, v->>0 date,v->>1 generic,v->>2 brand,v->>3 company,
 v->>4 form,v->>5 strength,
 v->>6 code,v->>7 name,v->>8 specialty,
 v->>9 ar,v->>10 aa,v->>11 am,
 v->>12 cr,v->>13 ca,v->>14 cm,
 (v->>15)::bigint rx, (v->>17)::boolean own,v->>16 market,v->>18 preparation_key
from rxm_private.analysis_chunks c cross join lateral jsonb_array_elements(c.facts) with ordinality o(v,ord);
revoke all on rxm_private.analysis_facts from public,anon,authenticated;
create or replace function public.rxm_analysis(q jsonb) returns jsonb language plpgsql security definer set search_path='' set jit='off' set work_mem='32MB' as $$
declare r bigint; cachekey text; output jsonb; f text:=q->>'from'; t text:=q->>'to'; kind text:=q->>'kind';
begin
 if rxm_private.rxm_role() is null then raise exception 'Workspace access required';end if;
 if f!~'^\d{4}-(0[1-9]|1[0-2])$' or t!~'^\d{4}-(0[1-9]|1[0-2])$' or f>t or f is null or t is null then raise exception 'Choose a valid month range';end if;
 select rev into r from rxm_private.dashboard_clock;
 if r is distinct from (q->>'revision')::bigint then raise exception 'Sources changed. Refresh data.';end if;
 if exists(select from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month between f and t and not exists(select from rxm_private.analysis_chunks a where a.id=c.id)) then raise exception 'Analytics preparation is in progress. Please retry shortly.';end if;
 if exists(select from public.rxm_datasets a join public.rxm_datasets b on a.id<b.id and a.from_date<=b.to_date and b.from_date<=a.to_date where a.active and a.complete and b.active and b.complete and exists(select from public.rxm_fact_chunks c join public.rxm_fact_chunks e on c.month=e.month and c.generic=e.generic where c.dataset_id=a.id and e.dataset_id=b.id and c.month between f and t)) then raise exception 'Active source dates overlap';end if;
 cachekey:=md5((q-'offset'-'limit'-'minimum')::text);
 select result into output from rxm_private.analysis_results where key=cachekey and revision=r;
 if output is null then
 -- Materialize the selected territory once. Product filters must not shrink specialty population.
 with raw as materialized (
 select a.*,case when kind='ff' then coalesce(o.tg,nullif(case when d.payload->'preparationGroups' ? a.preparation_key
 then d.payload->'preparationGroups'->>a.preparation_key else tax.tg end,''),'Unclassified') else '' end tg
 from rxm_private.analysis_facts a join public.rxm_datasets d on d.id=a.dataset_id
 left join public.rxm_dashboard_preparation_overrides o on kind='ff' and o.key=a.preparation_key
 left join public.rxm_dashboard_preparation_taxonomy tax on kind='ff' and tax.key=a.preparation_key
 where d.active and d.complete and a.month between f and t
 ), territory as materialized (
 select *,case when q->>'structure'='CCD' then cr else ar end region,
 case when q->>'structure'='CCD' then ca else aa end ase,case when q->>'structure'='CCD' then cm else am end mpe
 from raw
 where coalesce(q->>'structure','')='' or
 ((case when q->>'structure'='CCD' then cr else ar end)<>''
 and (coalesce(q->>'region','')='' or (case when q->>'structure'='CCD' then cr else ar end)=q->>'region')
 and (coalesce(q->>'ase','')='' or (case when q->>'structure'='CCD' then ca else aa end)=q->>'ase')
 and (coalesce(q->>'mpe','')='' or (case when q->>'structure'='CCD' then cm else am end)=q->>'mpe'))
 ), doctors as materialized (
 select distinct on(code) code,specialty,name from territory order by code,date desc,dataset_id,chunk,ord
 ), selected as materialized (
 select * from territory where (coalesce(q->>'form','')='' or form=q->>'form') and (coalesce(q->>'strength','')='' or strength=q->>'strength')
 and (kind='specialty' or coalesce(q->>'specialty','')='' or specialty=q->>'specialty')
 ), product as materialized (
 select * from selected where (coalesce(q->>'generic','')='' or rxm_private.dashboard_normalize(generic)=rxm_private.dashboard_normalize(q->>'generic'))
 and (coalesce(q->>'marketKey','')='' or market=q->>'marketKey')
 ), specialty_counts as (
 select d.specialty,count(distinct d.code) doctors,coalesce(sum(p.rx),0) generic,
 coalesce(sum(p.rx) filter(where p.own and rxm_private.dashboard_normalize(p.brand)=rxm_private.dashboard_normalize(q->>'brand')),0) brand,
 count(distinct p.code) gp,count(distinct p.code) filter(where p.own and rxm_private.dashboard_normalize(p.brand)=rxm_private.dashboard_normalize(q->>'brand')) bp
 from doctors d left join product p on p.code=d.code group by d.specialty
 ), specialty_brands as (
 select d.specialty,p.brand,p.company,sum(p.rx) rx from product p join doctors d using(code) group by 1,2,3
 ), ff_scope as materialized (
 select * from selected s where region<>'' and
 (q->>'view' is distinct from 'tg-ff' or coalesce(q->>'tg','')='' or tg=q->>'tg') and
 (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or exists(select from selected b where b.own and b.brand=q->>'brand' and rxm_private.dashboard_normalize(b.generic)=rxm_private.dashboard_normalize(s.generic) and b.market=s.market))
 ), ff as (
 select case q->>'level' when 'mpe' then mpe when 'ase' then ase else region end code,
 sum(rx) total,coalesce(sum(rx) filter(where own and (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or rxm_private.dashboard_normalize(brand)=rxm_private.dashboard_normalize(q->>'brand'))),0) own,
 count(distinct code) doctors,count(distinct code) filter(where own and (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or rxm_private.dashboard_normalize(brand)=rxm_private.dashboard_normalize(q->>'brand'))) own_doctors
 from ff_scope group by 1
 ), preparations as (
 select tg,generic,brand,company,form,sum(rx) rx from selected where region<>'' group by 1,2,3,4,5
 ), profiles as materialized (
 select p from jsonb_array_elements(coalesce(q->'profiles','[]')) p where coalesce(p->>'company','BEXIMCO') ~* 'BEXIMCO'
 ), eligible as materialized (
 select s.*,p->>'brand' target, rxm_private.dashboard_normalize(p->>'generic') target_generic
 from product s join profiles on rxm_private.dashboard_normalize(s.generic)=rxm_private.dashboard_normalize(p->>'generic')
 where exists(select from jsonb_array_elements_text(p->'forms') x where rxm_private.preparation_form(x)=s.form)
 and (s.strength='Not specified' or not exists(select from jsonb_array_elements(coalesce(p->'variants','[]')) v where rxm_private.preparation_form(v->>'form')=s.form and coalesce(v->>'strength','')<>'')
 or exists(select from jsonb_array_elements(coalesce(p->'variants','[]')) v where rxm_private.preparation_form(v->>'form')=s.form and rxm_private.analysis_strength(v->>'strength')=s.strength))
 ), target_months as (select target,target_generic,market,array_agg(distinct month order by month desc) months from eligible group by 1,2,3),
 target_stats as (
 select target,target_generic,market,code,sum(rx) total,coalesce(sum(rx) filter(where own and rxm_private.dashboard_normalize(brand)=rxm_private.dashboard_normalize(target)),0) own,
 (array_agg(name order by date desc,dataset_id,chunk,ord))[1] name,(array_agg(specialty order by date desc,dataset_id,chunk,ord))[1] specialty,
 coalesce(sum(rx) filter(where month=months[1]),0) current_total,coalesce(sum(rx) filter(where month=months[1] and own and rxm_private.dashboard_normalize(brand)=rxm_private.dashboard_normalize(target)),0) current_own,
 coalesce(sum(rx) filter(where month=months[2]),0) previous_total,coalesce(sum(rx) filter(where month=months[2] and own and rxm_private.dashboard_normalize(brand)=rxm_private.dashboard_normalize(target)),0) previous_own,
 jsonb_agg(distinct jsonb_build_array(ar,aa,am,cr,ca,cm)) assignments
 from eligible join target_months using(target,target_generic,market) group by 1,2,3,4
 ), target_brands as (select target,target_generic,market,code,brand,company,sum(rx) rx from eligible group by 1,2,3,4,5,6),
 candidates as (
 select s.*,case when own=0 then 0 when own::numeric/total<0.5 then 1 else 2 end priority,
 current_total>0 and previous_total>0 and current_own::numeric/current_total<previous_own::numeric/previous_total declining,
 (select jsonb_agg(jsonb_build_object('brand',brand,'company',company,'count',rx) order by rx desc,brand) from target_brands b where (b.target,b.target_generic,b.market,b.code)=(s.target,s.target_generic,s.market,s.code)) brands
 from target_stats s where own=0 or own::numeric/total<0.5 or (current_total>0 and previous_total>0 and current_own::numeric/current_total<previous_own::numeric/previous_total)
 )
 select case kind
 when 'specialty' then jsonb_build_object('rows',coalesce((select jsonb_agg(to_jsonb(x) order by generic desc,specialty) from specialty_counts x),'[]'),
 'standing',coalesce((select jsonb_agg(to_jsonb(x)) from specialty_brands x),'[]'))
 when 'ff' then jsonb_build_object('rows',coalesce((select jsonb_agg(to_jsonb(x) order by own desc,code) from ff x where code<>''),'[]'),
 'preparations',coalesce((select jsonb_agg(to_jsonb(x)) from preparations x),'[]'))
 when 'targets' then jsonb_build_object('rows',coalesce((select jsonb_agg(to_jsonb(x) order by priority,total desc,code,target) from candidates x),'[]'))
 else null end into output;
 if output is null then raise exception 'Unknown analysis';end if;
 insert into rxm_private.analysis_results values(cachekey,r,output,now()) on conflict(key) do update set revision=r,result=excluded.result,saved=now();
 end if;
 if kind='targets' then
  return jsonb_build_object('total',(select count(*) from jsonb_array_elements(output->'rows') x where (x->>'total')::bigint>=coalesce((q->>'minimum')::int,5)),
  'rows',(select coalesce(jsonb_agg(v),'[]') from (select x v from jsonb_array_elements(output->'rows') with ordinality a(x,n) where (x->>'total')::bigint>=coalesce((q->>'minimum')::int,5) order by n limit least(coalesce((q->>'limit')::int,50),1000) offset greatest(coalesce((q->>'offset')::int,0),0)) page));
 end if;
 return output;
end$$;
revoke all on function public.rxm_analysis(jsonb) from public,anon;
grant execute on function public.rxm_analysis(jsonb) to authenticated;

delete from rxm_private.analysis_results;
delete from rxm_private.analysis_chunks;

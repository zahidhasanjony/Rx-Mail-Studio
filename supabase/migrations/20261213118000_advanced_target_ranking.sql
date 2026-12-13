create or replace function rxm_private.calculate_analysis(q jsonb) returns jsonb language plpgsql security definer set search_path='' set jit='off' set work_mem='32MB' as $$
declare r bigint; cachekey text; output jsonb; f text:=q->>'from'; t text:=q->>'to'; kind text:=q->>'kind';
begin

 if f!~'^\d{4}-(0[1-9]|1[0-2])$' or t!~'^\d{4}-(0[1-9]|1[0-2])$' or f>t or f is null or t is null then raise exception 'Choose a valid month range';end if;
 select rev into r from rxm_private.dashboard_clock;
 if r is distinct from (q->>'revision')::bigint then raise exception 'Sources changed. Refresh data.';end if;
 if exists(select from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month between f and t and not exists(select from rxm_private.analysis_chunks a where a.id=c.id)) then raise exception 'Analytics preparation is in progress. Please retry shortly.';end if;
 if exists(select from public.rxm_datasets a join public.rxm_datasets b on a.id<b.id and a.from_date<=b.to_date and b.from_date<=a.to_date where a.active and a.complete and b.active and b.complete and exists(select from public.rxm_fact_chunks c join public.rxm_fact_chunks e on c.month=e.month and c.generic=e.generic where c.dataset_id=a.id and e.dataset_id=b.id and c.month between f and t)) then raise exception 'Active source dates overlap';end if;
 cachekey:=md5((q-'offset'-'limit'-'minimum')::text);
 select result into output from rxm_private.analysis_results where key=cachekey and revision=r;
 if output ? 'children' then
  return jsonb_build_object('total',(select count(*) from jsonb_array_elements_text(output->'children') k join rxm_private.analysis_results a on a.key=k cross join lateral jsonb_array_elements(a.result->'rows') x where (x->>'total')::bigint>=coalesce((q->>'minimum')::int,5)),
   'rows',(select coalesce(jsonb_agg(x),'[]') from (
    select x from jsonb_array_elements_text(output->'children') k join rxm_private.analysis_results a on a.key=k cross join lateral jsonb_array_elements(a.result->'rows') x
    where (x->>'total')::bigint>=coalesce((q->>'minimum')::int,5)
    order by (x->>'priority')::int,(x->>'total')::bigint desc,x->>'code',x->>'target'
    limit least(coalesce((q->>'limit')::int,50),1000) offset greatest(coalesce((q->>'offset')::int,0),0)
   ) ranked));
 end if;
 if output is null then
 -- Materialize the selected territory once. Product filters must not shrink specialty population.
 with source_mappings as materialized (
 select d.id,m.key,m.value tg from public.rxm_datasets d
 cross join lateral jsonb_each_text(coalesce(d.payload->'preparationGroups','{}')) m
 where kind in ('ff','facts') and d.active and d.complete
 ),raw as materialized (
 select a.*,case when kind in ('ff','facts') then coalesce(o.tg,nullif(case when m.key is not null then m.tg else tax.tg end,''),'Unclassified') else '' end tg
 from rxm_private.analysis_facts a join public.rxm_datasets d on d.id=a.dataset_id
 left join source_mappings m on m.id=a.dataset_id and m.key=a.preparation_key
 left join public.rxm_dashboard_preparation_overrides o on kind in ('ff','facts') and o.key=a.preparation_key
 left join public.rxm_dashboard_preparation_taxonomy tax on kind in ('ff','facts') and tax.key=a.preparation_key
 where d.active and d.complete and a.month between f and t
 and (kind<>'targets' or a.generic_key=rxm_private.analysis_normalize(q->'profiles'->0->>'generic')) and (kind<>'facts' or (coalesce(q->>'doctor','')<>'' and a.code=q->>'doctor') or (coalesce(q->>'doctor','')='' and rxm_private.analysis_normalize(a.generic)=rxm_private.analysis_normalize(q->>'generic')))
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
 select * from selected where (coalesce(q->>'generic','')='' or rxm_private.analysis_normalize(generic)=rxm_private.analysis_normalize(q->>'generic'))
 and (coalesce(q->>'marketKey','')='' or market=q->>'marketKey')
 ), specialty_counts as (
 select d.specialty,count(distinct d.code) doctors,coalesce(sum(p.rx),0) generic,
 coalesce(sum(p.rx) filter(where p.own and rxm_private.analysis_normalize(p.brand)=rxm_private.analysis_normalize(q->>'brand')),0) brand,
 count(distinct p.code) gp,count(distinct p.code) filter(where p.own and rxm_private.analysis_normalize(p.brand)=rxm_private.analysis_normalize(q->>'brand')) bp
 from doctors d left join product p on p.code=d.code group by d.specialty
 ), specialty_brands as (
 select d.specialty,p.brand,p.company,sum(p.rx) rx from product p join doctors d using(code) group by 1,2,3
 ), ff_scope as materialized (
 select * from selected s where region<>'' and
 (q->>'view' is distinct from 'tg-ff' or coalesce(q->>'tg','')='' or tg=q->>'tg') and
 (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or exists(select from selected b where b.own and b.brand=q->>'brand' and rxm_private.analysis_normalize(b.generic)=rxm_private.analysis_normalize(s.generic) and b.market=s.market))
 ), ff as (
 select case q->>'level' when 'mpe' then mpe when 'ase' then ase else region end code,
 sum(rx) total,coalesce(sum(rx) filter(where own and (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(q->>'brand'))),0) own,
 count(distinct code) doctors,count(distinct code) filter(where own and (q->>'view' is distinct from 'brand-ff' or coalesce(q->>'brand','')='' or rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(q->>'brand'))) own_doctors
 from ff_scope group by 1
 ), preparations as (
 select tg,generic,brand,company,form,sum(rx) rx from selected where region<>'' group by 1,2,3,4,5
 ), profiles as materialized (
 select p from jsonb_array_elements(coalesce(q->'profiles','[]')) p where coalesce(nullif(p->>'company',''),'BEXIMCO') ~* '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)'
 ), eligible as materialized (
 select s.*,p->>'brand' target, rxm_private.analysis_normalize(p->>'generic') target_generic
 from product s join profiles on rxm_private.analysis_normalize(s.generic)=rxm_private.analysis_normalize(p->>'generic')
 where exists(select from jsonb_array_elements_text(p->'forms') x where rxm_private.preparation_form(x)=s.form)
 and (s.strength='Not specified' or not exists(select from jsonb_array_elements(coalesce(p->'variants','[]')) v where rxm_private.preparation_form(v->>'form')=s.form and coalesce(v->>'strength','')<>'')
 or exists(select from jsonb_array_elements(coalesce(p->'variants','[]')) v where rxm_private.preparation_form(v->>'form')=s.form and rxm_private.analysis_strength(v->>'strength')=s.strength))
 ), target_months as (select target,target_generic,market,array_agg(distinct month order by month desc) months from eligible group by 1,2,3),
 target_stats as (
 select target,target_generic,market,code,sum(rx) total,coalesce(sum(rx) filter(where own and rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(target)),0) own,
 (array_agg(name order by date desc,dataset_id,chunk,ord))[1] name,(array_agg(specialty order by date desc,dataset_id,chunk,ord))[1] specialty,
 coalesce(sum(rx) filter(where month=months[1]),0) current_total,coalesce(sum(rx) filter(where month=months[1] and own and rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(target)),0) current_own,
 coalesce(sum(rx) filter(where month=months[2]),0) previous_total,coalesce(sum(rx) filter(where month=months[2] and own and rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(target)),0) previous_own,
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
 when 'facts' then jsonb_build_object('rows',coalesce((select jsonb_agg(jsonb_build_object(
 'date',date,'generic',generic,'brand',brand,'company',company,'form',form,'strength',strength,
 'doctorCode',code,'doctorName',name,'specialty',specialty,'acdRegion',ar,'acdAse',aa,'acdMpe',am,
 'ccdRegion',cr,'ccdAse',ca,'ccdMpe',cm,'count',rx,'sourceRow',0,'sheet','','datasetId',dataset_id,'tg',tg
 ) order by date,chunk,ord) from raw where (coalesce(q->>'doctor','')<>'' and code=q->>'doctor') or
 (coalesce(q->>'doctor','')='' and coalesce(q->>'generic','')<>'' and rxm_private.analysis_normalize(generic)=rxm_private.analysis_normalize(q->>'generic'))),'[]'))
 when 'comparison' then jsonb_build_object('rows',coalesce((select jsonb_agg(to_jsonb(x)) from
 (select date,sum(rx) total,coalesce(sum(rx) filter(where own and (coalesce(q->>'brand','')='' or rxm_private.analysis_normalize(brand)=rxm_private.analysis_normalize(q->>'brand'))),0) own from product group by date) x),'[]'),
 'days',coalesce((select jsonb_agg(distinct date) from territory where coalesce(q->>'specialty','')='' or specialty=q->>'specialty'),'[]'))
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

create or replace function rxm_private.work_analysis() returns int language plpgsql security definer set search_path='' as $$
declare job record; n int:=0; p jsonb; child jsonb; ck text; missing boolean; combined jsonb; started timestamptz:=clock_timestamp(); failure text;
begin
 if not pg_try_advisory_xact_lock(7123894) then return 0;end if;
 delete from rxm_private.analysis_queue where (q->>'revision')::bigint<>(select rev from rxm_private.dashboard_clock);
 delete from rxm_private.analysis_results where revision<>(select rev from rxm_private.dashboard_clock) or saved<now()-interval '7 days';
 for job in select * from rxm_private.analysis_queue where error is null order by created limit 10 for update skip locked loop
  begin
   if exists(select from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month between job.q->>'from' and job.q->>'to' and not exists(select from rxm_private.analysis_chunks a where a.id=c.id)) then return n;end if;
   if job.q->>'kind'='targets' and jsonb_array_length(job.q->'profiles')>1 then
    missing:=false;combined:='[]'::jsonb;
    for p in select v from jsonb_array_elements(job.q->'profiles') v where coalesce(job.q->>'generic','')='' or rxm_private.analysis_normalize(v->>'generic')=rxm_private.analysis_normalize(job.q->>'generic') loop
     child:=jsonb_set(job.q,'{profiles}',jsonb_build_array(p));
     ck:=md5((child-'offset'-'limit'-'minimum')::text);
     select result->'rows' into p from rxm_private.analysis_results where key=ck and revision=(job.q->>'revision')::bigint;
     if p is null then
      select error into failure from rxm_private.analysis_queue where key=ck;
      if failure is not null then raise exception '%',failure;end if;
      insert into rxm_private.analysis_queue(key,q) values(ck,child) on conflict do nothing;
      missing:=true;
     else combined:=combined||jsonb_build_array(ck);
     end if;
    end loop;
    if missing then update rxm_private.analysis_queue set created=clock_timestamp()+interval '1 second' where key=job.key;
    else
     insert into rxm_private.analysis_results(key,revision,result) values(job.key,(job.q->>'revision')::bigint,jsonb_build_object('children',combined)) on conflict(key) do update set revision=excluded.revision,result=excluded.result,saved=now();
     delete from rxm_private.analysis_queue where key=job.key;n:=n+1;
    end if;
   else
    perform rxm_private.calculate_analysis(job.q);
    delete from rxm_private.analysis_queue where key=job.key;n:=n+1;
   end if;
  exception when others then update rxm_private.analysis_queue set error=sqlerrm where key=job.key;
  end;
  exit when clock_timestamp()-started>interval '15 seconds';
 end loop;
 return n;
end$$;
do $block$ begin
 if exists(select from pg_extension where extname='pg_cron') then
  perform cron.schedule('rxm-advanced-results','10 seconds','select rxm_private.work_analysis()');
 end if;
end $block$;


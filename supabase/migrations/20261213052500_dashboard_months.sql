-- Disposable private per-chunk summaries. Never run aggregation inside an upload.
create table rxm_private.dashboard_parts (
 id bigint primary key references public.rxm_fact_chunks(id) on delete cascade,
 products jsonb not null, choices jsonb not null, days jsonb not null
);
create table rxm_private.dashboard_clock (singleton boolean primary key check(singleton), rev bigint default 1, enabled boolean default true);
insert into rxm_private.dashboard_clock(singleton) values(true);
revoke all on rxm_private.dashboard_clock,rxm_private.dashboard_parts from public,anon,authenticated;

create function rxm_private.dashboard_changed() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if tg_table_name='rxm_fact_chunks' then
   if tg_op='UPDATE' then delete from rxm_private.dashboard_parts where id=old.id; end if;
   if tg_op='INSERT' and not exists(select from public.rxm_datasets where id=new.dataset_id and complete) then return null; end if;
 end if;
 update rxm_private.dashboard_clock set rev=rev+1;
 return null;
end$$;
revoke all on function rxm_private.dashboard_changed() from public,anon,authenticated;
create trigger dashboard_fact_change after insert or delete or update of payload,month,generic,dataset_id on public.rxm_fact_chunks for each row execute function rxm_private.dashboard_changed();
create trigger dashboard_source_change after insert or delete or update on public.rxm_datasets for each statement execute function rxm_private.dashboard_changed();
create trigger dashboard_map_change after insert or delete or update on public.rxm_dashboard_preparation_overrides for each statement execute function rxm_private.dashboard_changed();
create trigger dashboard_tax_change after insert or delete or update on public.rxm_dashboard_preparation_taxonomy for each statement execute function rxm_private.dashboard_changed();

create function rxm_private.prepare_dashboard(batch_size int default 250) returns int language plpgsql security definer set search_path='' as $$
declare n int;
begin
 if not pg_try_advisory_xact_lock(7123891) then return 0; end if;
 with todo as materialized (
 select c.id,c.payload,c.dashboard_preparation_summary s from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id
 where d.active and d.complete and c.dashboard_preparation_summary is not null and not exists(select from rxm_private.dashboard_parts p where p.id=c.id)
 order by c.month desc,c.id limit batch_size for share of c skip locked
 ), facts as materialized (
 select id,f->>'date' rxday,rxm_private.dashboard_normalize(f->>'brand') b,rxm_private.dashboard_normalize(f->>'company') co,
 rxm_private.preparation_form(f->>'form') form,(f->>'count')::bigint rx,f from todo cross join lateral jsonb_array_elements(payload) f
 ), products as (
 select id,b,co,form,sum(rx) rx,coalesce(sum(rx) filter(where (f->>'acdRegion') ~ '[^[:space:]]'),0) a,
 coalesce(sum(rx) filter(where (f->>'ccdRegion') ~ '[^[:space:]]'),0) c from facts group by 1,2,3,4
 ), daily as (
 select id,rxday,sum(rx) rx,coalesce(sum(rx) filter(where co ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)'),0) own from facts group by 1,2
 ), opts as (
 select id,jsonb_agg(distinct v) vals from facts cross join lateral (values
 (jsonb_build_array('f',form,f->>'strength')),(jsonb_build_array('s',f->>'specialty')),
 (jsonb_build_array('a',f->>'acdRegion',f->>'acdAse',f->>'acdMpe')),
 (jsonb_build_array('c',f->>'ccdRegion',f->>'ccdAse',f->>'ccdMpe'))) o(v) group by id
 )
 insert into rxm_private.dashboard_parts
 select id,items,vals,days from todo join
 (select id,jsonb_agg(jsonb_build_array(b,co,form,rx,a,c)) items,sum(rx) total from products group by id) p using(id)
 join opts using(id) join (select id,jsonb_agg(jsonb_build_array(rxday,rx,own)) days from daily group by id) dd using(id)
 where total=(select sum((e->>3)::bigint) from jsonb_array_elements(s) e)
 on conflict do nothing;
 get diagnostics n=row_count;
 return n;
end$$;
revoke all on function rxm_private.prepare_dashboard(int) from public,anon,authenticated;

create function public.rxm_dashboard_version() returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if rxm_private.rxm_role() is null then raise exception 'Workspace access required'; end if;
 return (select jsonb_build_array(rev,enabled,(select coalesce(jsonb_agg(id::text order by id),'[]') from public.rxm_datasets where active and complete)) from rxm_private.dashboard_clock);
end$$;
revoke all on function public.rxm_dashboard_version() from public,anon;
grant execute on function public.rxm_dashboard_version() to authenticated;
create function public.rxm_dashboard_month(from_month text,expected bigint,expanded boolean) returns jsonb
language plpgsql stable security definer set search_path='' set work_mem='16MB' as $$
declare result jsonb; to_month text:=from_month;
begin
 if (select rxm_private.rxm_role()) is null then raise exception 'Workspace access required'; end if;
 if from_month is null or to_month is null or from_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or to_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or from_month>to_month then raise exception 'Choose a valid month range'; end if;
 if exists(select 1 from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month between from_month and to_month and c.dashboard_preparation_summary is null) then raise exception 'Preparation summaries are being refreshed. Try again shortly.'; end if;
 if exists(select 1 from public.rxm_datasets a join public.rxm_datasets b on a.id<b.id and a.from_date<=b.to_date and b.from_date<=a.to_date
   where a.active and a.complete and b.active and b.complete and left(a.from_date::text,7)<=to_month and left(a.to_date::text,7)>=from_month
   and exists(select 1 from public.rxm_fact_chunks c join public.rxm_fact_chunks e on c.month=e.month and c.generic=e.generic where c.dataset_id=a.id and e.dataset_id=b.id and c.month between from_month and to_month)) then raise exception 'Active source dates overlap. Keep one version of each market before viewing the dashboard.'; end if;
 if not exists(select from rxm_private.dashboard_clock where enabled and rev=expected) then raise exception 'Dashboard changed. Refresh data.'; end if;
 if exists(select from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month=from_month and not exists(select from rxm_private.dashboard_parts p where p.id=c.id)) then return null; end if;
 with parts as materialized (
 select c.dataset_id,c.generic,p.* from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id join rxm_private.dashboard_parts p on p.id=c.id where d.active and d.complete and c.month=from_month
 ), sources as materialized (select id,coalesce(payload->'preparationGroups','{}'::jsonb) mapping from public.rxm_datasets where active and complete and from_date<(to_month||'-01')::date+interval '1 month' and to_date>=(from_month||'-01')::date), counts as materialized (
   select c.dataset_id,c.generic,s->>0 brand,s->>1 company,s->>2 form,sum((s->>3)::bigint) rx,sum((s->>4)::bigint) a,sum((s->>5)::bigint) cc
   from parts c join sources d on d.id=c.dataset_id
   cross join lateral jsonb_array_elements(c.products) s
   group by 1,2,3,4,5
 ), generics as materialized (
   select distinct generic from counts
 ), generic_keys as materialized (
   select generic,rxm_private.dashboard_normalize(generic) key from generics
 ), keyed as materialized (
   select c.*,g.key||chr(31)||c.brand||chr(31)||c.company||chr(31)||c.form key
   from counts c join generic_keys g using(generic)
 ), mappings as materialized (
   select d.id,m.key,m.value tg from sources d cross join lateral jsonb_each_text(d.mapping) m
 ), classified as (
   select coalesce(o.tg,nullif(case when m.key is not null then m.tg else t.tg end,''),'Unclassified') tg,
     c.generic,c.brand,c.company,c.rx,c.form,c.a,c.cc
   from keyed c left join mappings m on m.id=c.dataset_id and m.key=c.key
   left join public.rxm_dashboard_preparation_taxonomy t on t.key=c.key
   left join public.rxm_dashboard_preparation_overrides o on o.key=c.key
 ), totals as (
 select tg,case when expanded then generic else '' end g,
 case when expanded or company ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)' then brand else '' end b,
 case when expanded then company when company ~ '(^|[^A-Z0-9_])BEXIMCO([^A-Z0-9_]|$)' then 'BEXIMCO' else '' end co,
 case when expanded then form else '' end f,sum(rx) rx,sum(a) a,sum(cc) cc from classified group by 1,2,3,4,5
 ), daily as (select v->>0 rxday,sum((v->>1)::bigint) rx,sum((v->>2)::bigint) own from parts cross join lateral jsonb_array_elements(days) v group by 1)
 select jsonb_build_object('rows',coalesce(jsonb_agg(jsonb_build_array(tg,g,b,co,rx,f,a,cc)),'[]'),
 'choices',coalesce((select jsonb_agg(distinct v) from parts cross join lateral jsonb_array_elements(choices) v),'[]'),
 'days',coalesce((select jsonb_agg(jsonb_build_array(rxday,rx,own)) from daily),'[]')) into result from totals;
 return result;
end$$;
revoke all on function public.rxm_dashboard_month(text,bigint,boolean) from public,anon;
grant execute on function public.rxm_dashboard_month(text,bigint,boolean) to authenticated;

-- Optional on deployments with pg_cron. Local test databases run the worker directly.
do $block$
begin
 if exists(select from pg_available_extensions where name='pg_cron') then
  create extension if not exists pg_cron;
  perform cron.schedule('rxm-dashboard-prepare','* * * * *','select rxm_private.prepare_dashboard(500)');
 end if;
end $block$;


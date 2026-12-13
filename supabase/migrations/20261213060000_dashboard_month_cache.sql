-- Materialize the final JSON once per revision, including product drilldowns.
create table rxm_private.dashboard_month_cache (
 period text not null, detailed boolean not null, revision bigint not null,
 result jsonb not null, primary key(period,detailed)
);
revoke all on rxm_private.dashboard_month_cache from public,anon,authenticated;

create function rxm_private.build_month(from_month text,expected bigint,expanded boolean) returns jsonb
language plpgsql stable security definer set search_path='' set jit='off' set work_mem='16MB' as $$
declare result jsonb; to_month text:=from_month;
begin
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
 'choices',coalesce((select jsonb_agg(v) from (select distinct v from parts cross join lateral jsonb_array_elements(choices) v) options),'[]'),
 'days',coalesce((select jsonb_agg(jsonb_build_array(rxday,rx,own)) from daily),'[]')) into result from totals;
 return result;
end$$;

revoke all on function rxm_private.build_month(text,bigint,boolean) from public,anon,authenticated;

create function rxm_private.warm_months(max_months int default 2) returns int language plpgsql security definer set search_path='' as $$
declare r bigint; m text; detail boolean; body jsonb; n int:=0;
begin
 if not pg_try_advisory_xact_lock(7123892) then return 0; end if;
 select rev into r from rxm_private.dashboard_clock where enabled;
 if r is null then return 0; end if;
 delete from rxm_private.dashboard_month_cache where revision<>r;
 for m in select distinct c.month from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id
 where d.active and d.complete order by 1 desc loop
  foreach detail in array array[true,false] loop
   continue when exists(select from rxm_private.dashboard_month_cache where period=m and detailed=detail and revision=r);
   begin
    body:=rxm_private.build_month(m,r,detail);
    exit when body is null;
    insert into rxm_private.dashboard_month_cache values(m,detail,r,body)
    on conflict(period,detailed) do update set revision=excluded.revision,result=excluded.result;
    n:=n+1;
   exception when raise_exception then
    -- Invalid or changing coverage must also be checked on the live path.
    exit;
   end;
  end loop;
  exit when n>=2*max_months;
 end loop;
 return n;
end$$;
revoke all on function rxm_private.warm_months(int) from public,anon,authenticated;

create or replace function public.rxm_dashboard_month(from_month text,expected bigint,expanded boolean) returns jsonb
language plpgsql stable security definer set search_path='' set work_mem='16MB' as $$
declare result jsonb; to_month text:=from_month;
begin
 if (select rxm_private.rxm_role()) is null then raise exception 'Workspace access required'; end if;
 if from_month is null or to_month is null or from_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or to_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or from_month>to_month then raise exception 'Choose a valid month range'; end if;
 select c.result into result from rxm_private.dashboard_month_cache c
 join rxm_private.dashboard_clock k on k.enabled and k.rev=c.revision
 where c.period=from_month and c.detailed=expanded and c.revision=expected;
 if found then return result; end if;
 return rxm_private.build_month(from_month,expected,expanded);
end$$;

do $block$
begin
 if exists(select from pg_extension where extname='pg_cron') then
  perform cron.schedule('rxm-dashboard-months','* * * * *','select rxm_private.warm_months()');
 end if;
end $block$;

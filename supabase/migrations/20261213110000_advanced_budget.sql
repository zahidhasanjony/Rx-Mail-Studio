create or replace function rxm_private.work_analysis() returns int language plpgsql security definer set search_path='' as $$
declare job record; n int:=0;
begin
 if not pg_try_advisory_xact_lock(7123894) then return 0;end if;
 delete from rxm_private.analysis_queue where (q->>'revision')::bigint<>(select rev from rxm_private.dashboard_clock);
 delete from rxm_private.analysis_results where revision<>(select rev from rxm_private.dashboard_clock) or saved<now()-interval '7 days';
 delete from rxm_private.analysis_results where key in (
  select key from (select key,sum(pg_column_size(result)) over(order by saved desc) bytes from rxm_private.analysis_results) sizes where bytes>134217728);
 for job in select * from rxm_private.analysis_queue where error is null order by created limit 1 for update skip locked loop
  begin
   if exists(select from public.rxm_fact_chunks c join public.rxm_datasets d on d.id=c.dataset_id where d.active and d.complete and c.month between job.q->>'from' and job.q->>'to' and not exists(select from rxm_private.analysis_chunks a where a.id=c.id)) then return 0;end if;
   perform rxm_private.calculate_analysis(job.q);
   delete from rxm_private.analysis_queue where key=job.key;n:=n+1;
  exception when others then update rxm_private.analysis_queue set error=sqlerrm where key=job.key;
  end;
 end loop;
 return n;
end$$;
revoke all on function rxm_private.work_analysis() from public,anon,authenticated;
do $block$ begin if exists(select from pg_extension where extname='pg_cron') then perform cron.schedule('rxm-advanced-results','10 seconds','select rxm_private.work_analysis()');end if;end $block$;

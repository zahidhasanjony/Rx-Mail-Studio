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
     else combined:=combined||p;
     end if;
    end loop;
    if missing then update rxm_private.analysis_queue set created=clock_timestamp()+interval '1 second' where key=job.key;
    else
     select coalesce(jsonb_agg(x order by (x->>'priority')::int,(x->>'total')::bigint desc,x->>'code',x->>'target'),'[]') into combined from jsonb_array_elements(combined) x;
     insert into rxm_private.analysis_results(key,revision,result) values(job.key,(job.q->>'revision')::bigint,jsonb_build_object('rows',combined)) on conflict(key) do update set revision=excluded.revision,result=excluded.result,saved=now();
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


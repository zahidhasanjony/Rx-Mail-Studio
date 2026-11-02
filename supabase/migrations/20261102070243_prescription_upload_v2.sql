-- V2 retains and checks strength and prescription identity. V1 digests and grants stay compatible.
-- No saved facts, summaries, email batches or access policies are rewritten.
create or replace function rxm_private.begin_upload(source jsonb, manifest jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.rxm_datasets; n bigint; r bigint; x bigint;
begin
  if auth.uid() is null or rxm_private.rxm_role() is null or rxm_private.rxm_role() not in ('owner','editor') then raise exception 'Import access required'; end if;
  if jsonb_typeof(manifest->'parts') is distinct from 'array' or coalesce((manifest->>'version')::int,0) not in (1,2) or octet_length(manifest::text)>4000000 then raise exception 'Invalid upload manifest'; end if;
  n := jsonb_array_length(manifest->'parts');
  if n<1 or n>20000 then raise exception 'Invalid upload manifest size'; end if;
  select sum((p->>'records')::bigint),sum((p->>'rx')::bigint) into r,x from jsonb_array_elements(manifest->'parts') p;
  if r is null or x is null or r is distinct from (manifest->>'records')::bigint or x is distinct from (manifest->>'rx')::bigint or r<1 or x<r then raise exception 'Invalid upload totals'; end if;
  if exists(select 1 from jsonb_array_elements(manifest->'parts') with ordinality p(value,ord)
    where (value->>'part')::int is distinct from ord-1 or coalesce((value->>'records')::int,0) not between 1 and 1000
      or coalesce((value->>'rx')::bigint,0) < (value->>'records')::int or coalesce(value->>'hash','') !~ '^[0-9a-f]{64}$'
      or coalesce(value->>'month','') !~ '^\d{4}-\d{2}$' or coalesce(value->>'generic','')='') then raise exception 'Invalid upload part'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(source->>'hash',724101));
  select * into d from public.rxm_datasets where id=(source->>'id')::uuid;
  if found then
    if d.imported_by is distinct from auth.uid() then raise exception 'This upload belongs to another account'; end if;
    if d.upload_manifest is distinct from manifest or d.hash is distinct from source->>'hash' then raise exception 'The saved upload manifest does not match'; end if;
  else
    if exists(select 1 from public.rxm_datasets where hash=source->>'hash') then raise exception 'This file already has a saved or unfinished import. Check Source files before starting again.'; end if;
    insert into public.rxm_datasets(id,name,hash,from_date,to_date,imported_at,active,complete,payload,upload_manifest)
    values((source->>'id')::uuid,source->>'name',source->>'hash',(source->>'from')::date,(source->>'to')::date,(source->>'importedAt')::timestamptz,false,false,source,manifest)
    returning * into d;
  end if;
  return jsonb_build_object('complete',d.complete,'uploaded',coalesce((select jsonb_agg(jsonb_build_object('part',c.upload_part,'hash',c.upload_hash) order by c.upload_part) from public.rxm_fact_chunks c where c.dataset_id=d.id),'[]'::jsonb));
end $$;
revoke all on function rxm_private.begin_upload(jsonb,jsonb) from public,anon;
grant execute on function rxm_private.begin_upload(jsonb,jsonb) to authenticated;

create or replace function rxm_private.upload_batch(dataset uuid,parts jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare d public.rxm_datasets; p jsonb; expected jsonb; facts jsonb; part_no int; checksum text; records_count int; rx_count bigint; existing_hash text;
begin
  if auth.uid() is null or rxm_private.rxm_role() is null or rxm_private.rxm_role() not in ('owner','editor') then raise exception 'Import access required'; end if;
  select * into d from public.rxm_datasets where id=dataset;
  if not found or d.imported_by is distinct from auth.uid() or d.upload_manifest is null then raise exception 'Upload not found or access denied'; end if;
  if d.complete then raise exception 'This upload is already complete'; end if;
  if jsonb_typeof(parts) is distinct from 'array' or jsonb_array_length(parts) not between 1 and 64 or octet_length(parts::text)>1048576 then raise exception 'Upload request is too large'; end if;
  for p in select value from jsonb_array_elements(parts) loop
    part_no := (p->>'part')::int;
    if part_no is null or part_no<0 or part_no>=jsonb_array_length(d.upload_manifest->'parts') then raise exception 'Unexpected upload part'; end if;
    expected := d.upload_manifest->'parts'->part_no;
    facts := p->'payload';
    if jsonb_typeof(facts) is distinct from 'array' then raise exception 'Invalid prescription data'; end if;
    if octet_length(facts::text)>300000 then raise exception 'Upload part is too large'; end if;
    if exists(select 1 from jsonb_array_elements(facts) f where f - (array['date','generic','brand','company','form','doctorCode','doctorName','specialty','acdRegion','acdMpe','acdAse','ccdRegion','ccdMpe','ccdAse','count','sourceRow','sourceRows','sheet'] || case when (d.upload_manifest->>'version')::int=2 then array['strength','prescriptionKey'] else array[]::text[] end) <> '{}'::jsonb) then raise exception 'Unsupported prescription fields'; end if;
    select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_agg(jsonb_build_array(
      f->'date',f->'generic',f->'brand',f->'company',f->'form',f->'doctorCode',f->'doctorName',f->'specialty',
      f->'acdRegion',f->'acdMpe',f->'acdAse',f->'ccdRegion',f->'ccdMpe',f->'ccdAse',f->'count',f->'sourceRow',f->'sourceRows',f->'sheet') || case when (d.upload_manifest->>'version')::int=2 then jsonb_build_array(f->'strength',f->'prescriptionKey') else '[]'::jsonb end order by ord)::text,'UTF8')),'hex') into checksum
      from jsonb_array_elements(facts) with ordinality t(f,ord);
    if checksum is distinct from expected->>'hash' then raise exception 'Upload checksum mismatch'; end if;
    records_count := jsonb_array_length(facts);
    if exists(select 1 from jsonb_array_elements(facts) f where (f->>'count') is null or (f->>'count') !~ '^[1-9][0-9]*$'
      or upper(regexp_replace(btrim(f->>'generic'),'\s+',' ','g')) is distinct from expected->>'generic'
      or left(f->>'date',7) is distinct from expected->>'month') then raise exception 'Invalid market, month or prescription count'; end if;
    select sum((f->>'count')::bigint) into rx_count from jsonb_array_elements(facts) f;
    if records_count is distinct from (expected->>'records')::int or rx_count is distinct from (expected->>'rx')::bigint then raise exception 'Upload totals mismatch'; end if;
    insert into public.rxm_fact_chunks(dataset_id,month,generic,payload,upload_part,upload_hash,upload_records,upload_rx)
    values(dataset,expected->>'month',expected->>'generic',facts,part_no,checksum,records_count,rx_count)
    on conflict(dataset_id,upload_part) do nothing;
    select upload_hash into existing_hash from public.rxm_fact_chunks where dataset_id=dataset and upload_part=part_no;
    if existing_hash is distinct from checksum then raise exception 'Conflicting upload part'; end if;
  end loop;
end $$;
revoke all on function rxm_private.upload_batch(uuid,jsonb) from public,anon;
grant execute on function rxm_private.upload_batch(uuid,jsonb) to authenticated;

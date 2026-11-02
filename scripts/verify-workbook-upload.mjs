// Offline integration check using the real importer, staged upload and Postgres RPCs.
// Usage: node --import tsx scripts/verify-workbook-upload.mjs workbook.xlsx [...]
// Workbooks stay read-only; no cloud connection or prescription data is logged.
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { inspectWorkbook, importRx } from '../src/excel.ts';
import { automaticSourceSheet } from '../src/import-flow.ts';
import { stageFacts, clearStagedImport, clearRawStaging, uploadDb } from '../src/import-staging.ts';
import { prepareUpload, runUpload, hashUploadText } from '../src/upload.ts';

Object.assign(globalThis, { indexedDB, IDBKeyRange });
if (!process.argv[2]) throw new Error('Supply one or more workbook paths.');
const db = new PGlite();
try {
  await db.exec(`create role anon;create role authenticated;create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,is_anonymous boolean default false);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select jsonb_build_object('email',current_setting('request.jwt.claim.email',true))$$;
    grant usage on schema auth to authenticated;grant execute on function auth.uid(),auth.jwt() to authenticated;`);
  for (const path of ['schema.sql','admin-reporting.sql','brand-catalogue.sql',
    'migrations/20261017045737_brand_pair_deletion.sql','migrations/20261017100325_resumable_source_upload.sql',
    'migrations/20261024063336_dashboard_summaries.sql'])
    await db.exec(await readFile(new URL('../supabase/'+path, import.meta.url),'utf8'));
  const owner = crypto.randomUUID();
  // Inspect incomplete chunks independently of the production read policy,
  // which deliberately hides their payload until activation.
  await db.exec(`create function public.offline_payload(dataset uuid, part integer) returns jsonb language sql security definer set search_path='' as $$select payload from public.rxm_fact_chunks where dataset_id=dataset and upload_part=part$$;`);
  await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[owner,'owner@example.com']);
  await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claim.email','owner@example.com',false)",[owner]);
  await db.exec('set role authenticated');
  const call = async (fn, ...args) => (await db.query(`select public.${fn}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as result`,args.map(v=>typeof v==='object'?JSON.stringify(v):v))).rows[0].result;
  let upgraded=false;
  for (const path of process.argv.slice(2)) {
    const id=crypto.randomUUID(), started=performance.now();
    try {
      const file=new File([await openAsBlob(path)],basename(path));
      const sheet=automaticSourceSheet(await inspectWorkbook(file));
      assert.ok(sheet,'Workbook must have an unambiguous source sheet');
      let sequence=0, enriched=0, keyed=0;
      let lastLog=Date.now();
      const progress=(phase,details={})=>{if(Date.now()-lastLog>15000){console.log(JSON.stringify({file:basename(path),phase,...details}));lastLog=Date.now();}};
      const source=await importRx(file,[sheet],percent=>progress('parsing',{percent:Math.floor(percent)}),undefined,async facts=>{
        enriched+=facts.filter(f=>!!f.strength).length;
        keyed+=facts.filter(f=>!!f.prescriptionKey).length;
        sequence=await stageFacts(id,sequence,facts);
      });
      source.stagedImportId=id;
      assert.equal(source.invalidRows,0,'source contains invalid rows');
      const manifest=await prepareUpload(source);
      if (!upgraded) {
        // Reproduce the exact old RPC rejection using a real parsed workbook part.
        const local=await uploadDb();
        let row;
        try { row=await new Promise((resolve,reject)=>{
          const request=local.transaction('parts').objectStore('parts').get([id,0]);
          request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
        }); } finally { local.close(); }
        const legacySource={...source,id:crypto.randomUUID(),hash:source.hash+'-old-protocol-check'};
        const legacyPart={...manifest.parts[0],hash:await hashUploadText(row.payload_text,1)};
        await call('rxm_begin_upload',legacySource,{version:1,records:legacyPart.records,rx:legacyPart.rx,parts:[legacyPart]});
        await assert.rejects(call('rxm_upload_batch',legacySource.id,[{part:0,payload:JSON.parse(row.payload_text)}]),/Unsupported prescription fields/);
        console.log(JSON.stringify({file:basename(path),oldErrorReproduced:true,unsupportedFields:Object.keys(JSON.parse(row.payload_text)[0]).filter(k=>['strength','prescriptionKey'].includes(k))}));
        await db.exec('reset role');
        await db.query('delete from public.rxm_datasets where id=$1',[legacySource.id]);
        await db.exec(await readFile(new URL('../supabase/migrations/20261102070243_prescription_upload_v2.sql',import.meta.url),'utf8'));
        await db.exec('set role authenticated');upgraded=true;
      }
      await clearRawStaging(id);
      const job={id,ownerId:owner,source,manifest,createdAt:new Date().toISOString()};
      let checked=0;
      await runUpload(job,{
        begin:()=>call('rxm_begin_upload',source,manifest),
        send:async (_job,parts)=>{
          await call('rxm_upload_batch',source.id,parts);
          // Compare every persisted field, not just the totals or checksum.
          for (const part of parts) {
            const saved=(await db.query('select public.offline_payload($1,$2) as payload',[source.id,part.part])).rows[0].payload;
            assert.deepEqual(saved,part.payload);
            checked+=saved.length;
          }
        },
        finish:()=>call('rxm_finish_import',source.id),
      },new AbortController().signal,p=>progress(p.phase,{saved:p.saved,total:p.total}));
      assert.equal(checked,manifest.records);
      assert.equal(manifest.rx,source.rows);
      const totals=(await db.query('select sum(upload_rx)::int as rx,count(*)::int as parts from public.rxm_fact_chunks where dataset_id=$1',[source.id])).rows[0];
      assert.equal(totals.rx,source.rows);assert.equal(totals.parts,manifest.parts.length);
      assert.equal((await call('rxm_begin_upload',source,manifest)).complete,true);
      console.log(JSON.stringify({file:basename(path),rows:source.rows,invalidRows:source.invalidRows,records:checked,parts:totals.parts,withStrength:enriched,withPrescriptionKey:keyed,seconds:Math.round((performance.now()-started)/1000)}));
      await db.exec('reset role');
      await db.query('delete from public.rxm_datasets where id=$1',[source.id]);
      await db.exec('set role authenticated');
    } finally { await clearStagedImport(id); }
  }
} finally { await db.close(); }

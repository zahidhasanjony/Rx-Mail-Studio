import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile,readdir} from 'node:fs/promises';
import {specialtyProductivity,ffPerformance,opportunities,emptyAnalysisFilters,type AnalyticsFact} from '../src/analytics-model';
test('prepared analytics match existing specialty, field force and targeting calculations across months',async()=>{
 const db=new PGlite();
 try{
     await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,is_anonymous boolean default false);create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;create function auth.jwt() returns jsonb language sql stable as $$select jsonb_build_object('email',current_setting('request.jwt.claim.email',true))$$;grant usage on schema auth to authenticated;grant execute on function auth.uid(),auth.jwt() to authenticated;`);
    const migrations = await readdir(new URL('../supabase/migrations/', import.meta.url));
    for (const file of ['schema.sql', 'admin-reporting.sql', 'brand-catalogue.sql', ...migrations.sort().map(f => 'migrations/' + f)]) await db.exec(await readFile(new URL('../supabase/' + file, import.meta.url), 'utf8'));

 const uid='11111111-1111-4111-8111-111111111111',source='22222222-2222-4222-8222-222222222222';
 await db.exec("insert into auth.users(id,email,email_confirmed_at) values('"+uid+"','owner@example.com',now());select set_config('request.jwt.claim.sub','"+uid+"',false),set_config('request.jwt.claim.email','owner@example.com',false);");
 const base={date:'2026-06-10',generic:'Bilastine',brand:'OTHER',company:'OTHER',form:'TAB',strength:'20 MG',doctorCode:'D1',doctorName:'One',specialty:'MEDICINE',acdRegion:'A1',acdAse:'A10',acdMpe:'A11',ccdRegion:'C1',ccdAse:'C10',ccdMpe:'C11',count:5,sourceRow:1,sheet:'TRD',datasetId:source,tg:'Unclassified'};
 const facts:AnalyticsFact[]=[{...base},{...base,date:'2026-07-10',brand:'BILLI',company:'BEXIMCO',count:2},{...base,date:'2026-07-20',generic:'Other',specialty:'ENT',count:7},{...base,doctorCode:'D2',doctorName:'Two',count:10},{...base,doctorCode:'D3',generic:'Other',count:2}];
 await db.query("insert into rxm_datasets(id,name,hash,from_date,to_date,imported_at,active,complete,payload) values($1,'test','test','2026-06-01','2026-07-31',now(),true,true,'{}')",[source]);
 for(const month of ['2026-06','2026-07'])for(const generic of ['BILASTINE','OTHER']){
  const rows=facts.filter(f=>f.date.startsWith(month)&&f.generic.toUpperCase()===generic);
  if(rows.length)await db.query("insert into rxm_fact_chunks(dataset_id,month,generic,payload) values($1,$2,$3,$4)",[source,month,generic,JSON.stringify(rows)]);
 }
 await db.exec('select rxm_private.prepare_analysis(100);');
 const revision=(await db.query<{r:number}>('select rev r from rxm_private.dashboard_clock')).rows[0].r;
 async function call(q:Record<string,unknown>){
  const args={from:'2026-06',to:'2026-07',revision,...emptyAnalysisFilters,...q};
  await db.exec('set role authenticated');
  await db.query('select rxm_analysis($1)',[JSON.stringify(args)]);
  await db.exec('reset role;select rxm_private.work_analysis();select rxm_private.work_analysis();select rxm_private.work_analysis();set role authenticated');
  const result=(await db.query<{x:any}>('select rxm_analysis($1) x',[JSON.stringify(args)])).rows[0].x;
  await db.exec('reset role');
  return result;
 }
 const market={generic:'Bilastine',brand:'BILLI',marketKey:'ORAL'};
 const specialty=await call({kind:'specialty',...market});
 assert.ok(!specialty.pending);
 for(const expected of specialtyProductivity(facts,emptyAnalysisFilters,market)){
  const actual=specialty.rows.find((r:any)=>r.specialty===expected.specialty);
  assert.deepEqual([actual.doctors,actual.generic,actual.brand,actual.gp,actual.bp].map(Number),[expected.doctors,expected.generic,expected.brand,expected.genericPrescribers,expected.brandPrescribers]);
 }
 const ff=await call({kind:'ff',structure:'ACD',level:'region',view:'overall'});
 const expectedFF=ffPerformance(facts,'ACD','region')[0],actualFF=ff.rows[0];
 assert.deepEqual([actualFF.total,actualFF.own,actualFF.doctors,actualFF.own_doctors].map(Number),[expectedFF.total,expectedFF.own,expectedFF.doctors,expectedFF.ownDoctors]);
 const profiles=[{id:'b',brand:'BILLI',generic:'Bilastine',forms:['TAB'],variants:[{form:'TAB',strength:'20 MG'}]},{id:'b2',brand:'BILOTHER',generic:'Bilastine',forms:['TAB']}];
 const targets=await call({kind:'targets',profiles,minimum:1,limit:50,offset:0});
 const expected=opportunities(facts,profiles,1);
 assert.equal(targets.total,expected.length);
 for(const e of expected){const a=targets.rows.find((r:any)=>r.code===e.code&&r.target===e.brand);assert.deepEqual([Number(a.total),Number(a.own),a.priority,a.declining],[e.total,e.own,e.priority,e.declining]);}
 const next=await call({kind:'targets',profiles,minimum:1,limit:1,offset:1});
 assert.equal(next.total,targets.total);assert.deepEqual(next.rows,targets.rows.slice(1,2));
 await db.exec('set role anon');await assert.rejects(db.query('select rxm_analysis($1)',[JSON.stringify({kind:'specialty'})]),/permission denied/);
 }finally{await db.close();}
});

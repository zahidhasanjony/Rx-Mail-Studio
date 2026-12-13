import {useEffect,useState,useMemo} from 'react';
import {supabase} from './cloud-client';
import {useNavigationState} from './navigation';
import {createAnalyticsCache} from './analytics-cache';
import type {AnalysisFilters,Market} from './analytics-model';
import type {BrandProfile,Hierarchy} from './types';
import {csvText} from './analytics-model';
import {dashboardBrands,dashboardGroups} from './dashboard-model';
import {normalize} from './engine';
import {isBeximcoCompany} from './catalogue';
type Row=Record<string,any>;
type Result={pending?:boolean;days?:string[];rows:Row[];standing?:Row[];preparations?:Row[];total?:number};
const cache=createAnalyticsCache<{facts:Row[];data:Result}>('rxm-advanced-v1');
let generation=0;
const requests=new Map<string,Promise<Result>>();
export function clearAdvanced(){generation++;requests.clear();return cache.clear();}
async function request(owner:string,q:Row):Promise<Result>{
 const started=generation;
 const key=JSON.stringify([owner,q]);
 let pending=requests.get(key);if(pending)return pending;
 pending=(async()=>{
  const saved=await cache.get(key);if(saved)return saved.data;
  const {data,error}=await supabase!.rpc('rxm_analysis',{q});
  if(error)throw new Error(error.message);
  if(!data.pending&&started===generation)void cache.put(key,{facts:data.rows,data});return data;
 })().finally(()=>requests.delete(key));requests.set(key,pending);return pending;
}
const number=(n:unknown)=>Number(n||0).toLocaleString('en-GB');
const pct=(a:number,b:number)=>b?(a/b*100).toFixed(1)+'%':'N/A';
function download(name:string,headers:string[],rows:unknown[][]){
 const url=URL.createObjectURL(new Blob([csvText(headers,rows)],{type:'text/csv;charset=utf-8'}));
 const a=document.createElement('a');a.href=url;a.download=name+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export default function AdvancedAnalytics({kind,owner,revision,from,to,filters,market,profiles,hierarchies,onDoctor,onMarket,onFilters,onSpecialty}:{
 kind:'specialty'|'ff'|'targets';owner:string;revision:number;from:string;to:string;filters:AnalysisFilters;market:Market;
 profiles:BrandProfile[];hierarchies:Hierarchy[];onDoctor:(code:string)=>void;onMarket:(m:Market)=>void;
 onFilters:(f:AnalysisFilters)=>void;onSpecialty:(s:string)=>void;
}){
 const [view,setView]=useNavigationState('ff-view','overall',false),[level,setLevel]=useNavigationState<'region'|'ase'|'mpe'>('ff-level','region',false);
 const [tg,setTg]=useNavigationState('ff-tg','',false),[brand,setBrand]=useNavigationState('ff-brand','',false);
 const [minimum,setMinimum]=useNavigationState('target-minimum',5,false),[generic,setGeneric]=useNavigationState('target-generic','',false);
 const [offset,setOffset]=useState(0),[standing,setStanding]=useState(false),[measure,setMeasure]=useNavigationState('productivity-mode','rx',false);
 const [comparison,setComparison]=useState(false),[comparisonData,setComparisonData]=useState<Result>(),[comparisonError,setComparisonError]=useState('');
 const [first,setFirst]=useState(''),[second,setSecond]=useState('');
 const [retry,setRetry]=useState(0),[exporting,setExporting]=useState(false);
 const isTargets=kind==='targets'||kind==='ff'&&view==='doctors';
 const definitions=useMemo(()=>{
  const grouped=new Map<string,BrandProfile>();
  for(const p of profiles){
   const key=JSON.stringify([normalize(p.generic),normalize(p.brand)]),old=grouped.get(key);
   if(old){old.forms=[...new Set([...old.forms,...p.forms])];old.variants=[...(old.variants||[]),...(p.variants||[])];}
   else grouped.set(key,{...p,forms:[...p.forms],variants:[...(p.variants||[])]});
  }return [...grouped.values()];
 },[profiles]);
 const q=useMemo(()=>({from,to,revision,...filters,kind:isTargets?'targets':kind,
 ...(kind==='ff'?{structure:filters.structure||'ACD',view,level,tg,brand}:{}),
 ...(kind==='specialty'?market:{}),
 ...(isTargets?{profiles:definitions,generic,minimum,offset,limit:50}:{})}),
 [from,to,revision,filters,kind,isTargets,view,level,tg,brand,market,definitions,generic,minimum,offset]);
 const key=JSON.stringify(q);
 useEffect(()=>{
  if(!comparison)return;
  let active=true;let timer:ReturnType<typeof setTimeout>;
  setComparisonData(undefined);setComparisonError('');
  const load=async()=>{
   try{
    const d=await request(owner,{from,to,revision,...filters,kind:'comparison',...(kind==='specialty'?market:{})});
    if(!active)return;
    if(d.pending)timer=setTimeout(load,2500);else setComparisonData(d);
   }catch(e){if(active)setComparisonError((e as Error).message);}
  };void load();
  return()=>{active=false;clearTimeout(timer);};
 },[comparison,from,to,revision,filters,market,kind,owner]);
 const [state,setState]=useState<{key:string;data?:Result;error?:string}>({key:''});
 useEffect(()=>{
  let active=true;const timer=setTimeout(()=>request(owner,q).then(data=>{if(active){setState({key,data});if(data.pending)setTimeout(()=>{if(active)setRetry(n=>n+1);},2500);}}).catch(e=>{if(active)setState({key,error:e.message});}),180);
  return()=>{active=false;clearTimeout(timer);};
 },[owner,key,retry]);
 useEffect(()=>{setOffset(0);},[from,to,filters,generic,minimum]);
 const data=state.key===key?state.data:undefined;
 const rows=data?.pending?[]:data?.rows||[];
 const structure=filters.structure||'ACD';
 const headers=kind==='specialty'?['Specialty','Doctors','% of specialty','% of generic Rx','% of brand Rx','Generic index','Brand index','Generic Rx/doctor','Brand Rx/doctor']:
 isTargets?['Doctor / SFE ID','Specialty','Assignments','Generic','Generic Rx','Preferred brands','Brand','Brand Rx','Share','Reason']:
 ['FF code','Market Rx',brand&&view==='brand-ff'?brand+' Rx':'Beximco Rx','Rx share','Observed doctors','Prescribers','Rx/doctor'];
 const totals=rows.reduce((v,r)=>({doctors:v.doctors+Number(r.doctors),generic:v.generic+Number(r.generic),brand:v.brand+Number(r.brand)}),{doctors:0,generic:0,brand:0});
 // Specialty filtering is applied after retaining the full benchmark.
 const specialtyRows=rows.filter(r=>!filters.specialty||r.specialty===filters.specialty);
 const reason=(r:Row)=>r.priority===0?'Generic Rx recorded; no recorded brand Rx':r.priority===1?'Brand share below 50% of recorded generic Rx':
 'Observed share fell from '+pct(r.previous_own,r.previous_total)+' to '+pct(r.current_own,r.current_total)+'; check period completeness';
 const assignments=(r:Row)=>(r.assignments||[]).flatMap((v:string[])=>[v[0]?'ACD: '+v.slice(0,3).join(' / '):'',v[3]?'CCD: '+v.slice(3).join(' / '):'']).filter(Boolean).join('; ');
 const brandList=(r:Row)=>(r.brands||[]).map((b:Row)=>b.brand+' ('+number(b.count)+')').join(', ');
 const effective=hierarchies.filter(h=>h.effectiveFrom<=to+'-31').sort((a,b)=>b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
 const fields=(r:Row):unknown[]=>kind==='specialty'?[r.specialty,r.doctors,pct(r.doctors,totals.doctors),pct(r.generic,totals.generic),pct(r.brand,totals.brand),
 totals.generic&&r.doctors?(r.generic/totals.generic/(r.doctors/totals.doctors)).toFixed(2):'N/A',
 totals.brand&&r.doctors?(r.brand/totals.brand/(r.doctors/totals.doctors)).toFixed(2):'N/A',
 r.doctors?(r.generic/r.doctors).toFixed(2):'N/A',r.doctors?(r.brand/r.doctors).toFixed(2):'N/A']:
 isTargets?[r.name+' / '+r.code,r.specialty,assignments(r),r.target_generic,r.total,brandList(r),r.target,r.own,pct(r.own,r.total),reason(r)]:
 [r.code,r.total,r.own,pct(r.own,r.total),r.doctors,r.own_doctors,r.doctors?(r.own/r.doctors).toFixed(2):'N/A'];
 const exportRows=async()=>{
  setExporting(true);
  try{
   const version=await supabase!.rpc('rxm_dashboard_version');
   if(version.error)throw new Error(version.error.message);
   if(Number(version.data[0])!==revision)throw new Error('Sources changed. Refresh data before exporting.');
   let all=kind==='specialty'?specialtyRows:rows;
   if(isTargets){
    all=[];for(let i=0;i<(data?.total||0);i+=1000){
     const part=await request(owner,{...q,offset:i,limit:1000});all.push(...part.rows);
    }
   }
   if(kind==='ff'&&view==='ff-tg')download('field-force-tg',['TG','Market Rx','Beximco Rx','Share'],groups.map(g=>[g.name,g.market,g.own,pct(g.own,g.market)]));
   else if(kind==='ff'&&view==='ff-brand')download('field-force-brand',['TG','Brand','Generic','Rx','Share'],groups.flatMap(g=>dashboardBrands(preparationRows,g.name).map(b=>[g.name,b.name,b.generic,b.own,pct(b.own,b.market)])));
   else download(kind,headers,all.map(fields));
  }catch(e){setState({key,error:(e as Error).message});}
  finally{setExporting(false);}
 };
 const months=[...new Set((comparisonData?.days||[]).map(d=>d.slice(0,7)))].sort();
 const a=months.includes(first)?first:months.at(-2)||'',b=months.includes(second)?second:months.at(-1)||'';
 const ad=new Set((comparisonData?.days||[]).filter(d=>d.startsWith(a)).map(d=>d.slice(8)));
 const bd=new Set((comparisonData?.days||[]).filter(d=>d.startsWith(b)).map(d=>d.slice(8)));
 const tally=(m:string)=>(comparisonData?.rows||[]).filter(r=>r.date.startsWith(m)&&ad.has(r.date.slice(8))&&bd.has(r.date.slice(8))).reduce((v,r)=>({total:v.total+Number(r.total),own:v.own+Number(r.own)}),{total:0,own:0});
 const preparationRows=(data?.preparations||[]) as any;
 const groups=useMemo(()=>dashboardGroups(preparationRows),[data]);
 const open=(code:string)=>{
  onFilters({...filters,structure,[level]:code,...(level==='region'?{ase:'',mpe:''}:level==='ase'?{mpe:''}:{})});
  if(level==='region')setLevel('ase');else if(level==='ase')setLevel('mpe');else setView('doctors');
 };
 return <section className="analysis-panel">
  <details open={comparison} onToggle={e=>setComparison(e.currentTarget.open)}><summary>Compare equivalent periods</summary>
   {comparison&&(comparisonError?<p role="alert">{comparisonError}</p>:!comparisonData?<p role="status">Preparing comparison…</p>:months.length<2?<p>Select a range containing at least two months.</p>:<>
    <label>Previous month<select value={a} onChange={e=>setFirst(e.target.value)}>{months.map(m=><option key={m}>{m}</option>)}</select></label>
    <label>Current month<select value={b} onChange={e=>setSecond(e.target.value)}>{months.map(m=><option key={m}>{m}</option>)}</select></label>
    {a>=b?<p>Select a current month after the previous month.</p>:<><p>Uses the same {[...ad].filter(d=>bd.has(d)).length} observed day numbers in both months.</p><table><thead><tr><th>Period</th><th>Market Rx</th><th>Beximco Rx</th><th>Share</th></tr></thead><tbody>{[a,b].map(m=>{const v=tally(m);return <tr key={m}><td>{m}</td><td>{number(v.total)}</td><td>{number(v.own)}</td><td>{pct(v.own,v.total)}</td></tr>;})}</tbody></table></>}
   </>)}
  </details>
  <h2>{kind==='specialty'?'Specialty productivity':kind==='ff'?'Field Force Dashboard':'Doctors to target'}</h2>
  <div className="analysis-toolbar">
   {kind==='ff'&&<>
    <label className="analysis-control">View<select value={view} onChange={e=>setView(e.target.value)}>{[['overall','FF overall Rx'],['ff-tg','FF → TG'],['tg-ff','TG → FF'],['ff-brand','FF → Brand'],['brand-ff','Brand → FF'],['doctors','Doctor targeting']].map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
    <label className="analysis-control">Structure<select value={structure} onChange={e=>onFilters({...filters,structure:e.target.value as 'ACD'|'CCD',region:'',ase:'',mpe:''})}><option>ACD</option><option>CCD</option></select></label>
    <label className="analysis-control">FF level<select value={level} onChange={e=>setLevel(e.target.value as typeof level)}><option value="region">RSE</option><option value="ase">ASE</option><option value="mpe">MPE</option></select></label>
    {view==='tg-ff'&&<label>TG<select value={tg} onChange={e=>setTg(e.target.value)}><option value="">All TGs</option>{[...new Set(preparationRows.map((r:Row)=>r.tg))].map(v=><option key={String(v)}>{String(v)}</option>)}</select></label>}
    {view==='brand-ff'&&<label>Beximco brand<select value={brand} onChange={e=>setBrand(e.target.value)}><option value="">All brands</option>{[...new Set(preparationRows.filter((r:Row)=>isBeximcoCompany(r.company)).map((r:Row)=>r.brand))].map(v=><option key={String(v)}>{String(v)}</option>)}</select></label>}
   </>}
   {isTargets&&<>
    <label className="analysis-control">Minimum generic Rx<input type="number" min="1" step="1" value={minimum} onChange={e=>setMinimum(Math.max(1,Math.floor(Number(e.target.value)||1)))}/></label>
    <label className="analysis-control">Preferred generic<select value={generic} onChange={e=>setGeneric(e.target.value)}><option value="">All generics</option>{[...new Set(profiles.map(p=>p.generic))].sort().map(g=><option key={g}>{g}</option>)}</select></label>
   </>}
   <button className="analysis-action" disabled={!data||data.pending||exporting} onClick={exportRows}>{exporting?'Preparing export…':'Export table'}</button>
   {kind==='specialty'&&<><button className="analysis-action" onClick={()=>setStanding(!standing)}>{standing?'Hide':'Show'} Rx standing</button><label>Chart measure<select value={measure} onChange={e=>setMeasure(e.target.value)}><option value="rx">Rx per doctor</option><option value="index">Productivity index</option></select></label></>}
  </div>
  {state.key===key&&state.error?<p role="alert">{state.error} <button onClick={()=>setRetry(n=>n+1)}>Retry analysis</button></p>:!data||data.pending?<p role="status">Preparing complete results…</p>:<>
  {kind==='ff'&&(view==='ff-tg'||view==='ff-brand')?<div className="analysis-table-wrap"><table><thead><tr>{(view==='ff-tg'?['TG','Market Rx','Beximco Rx','Share']:['TG','Brand','Generic','Rx','Share of generic market']).map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>
   {view==='ff-tg'?groups.map(g=><tr key={g.name}><td><button onClick={()=>{setTg(g.name);setView('tg-ff');}}>{g.name}</button></td><td>{number(g.market)}</td><td>{number(g.own)}</td><td>{pct(g.own,g.market)}</td></tr>):groups.flatMap(g=>dashboardBrands(preparationRows,g.name).map(b=><tr key={JSON.stringify([g.name,b.name,b.generic,b.marketKey])}><td>{g.name}</td><td><button onClick={()=>onMarket({brand:b.name,generic:b.generic,marketKey:b.marketKey})}>{b.name}</button></td><td>{b.generic}</td><td>{number(b.own)}</td><td>{pct(b.own,b.market)}</td></tr>))}
  </tbody></table></div>:<div className="analysis-table-wrap"><table className="analysis-table"><thead><tr>{headers.map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{(kind==='specialty'?specialtyRows:rows).map((r,i)=><tr key={JSON.stringify([r.code,r.target,r.market,r.specialty,i])}>{fields(r).map((v,j)=><td key={j}>{j===0?<button onClick={()=>kind==='specialty'?onSpecialty(r.specialty):isTargets?onDoctor(r.code):open(r.code)}>{String(v)}{kind==='ff'&&!isTargets&&level==='region'&&<small>{effective?.rows.find(h=>h.structure===structure&&h.region===r.code)?.rseName||''}</small>}</button>:String(typeof v==='number'?number(v):v)}</td>)}</tr>)}</tbody></table></div>}
  {kind==='specialty'&&standing&&<div className="analysis-table-wrap"><table><thead><tr>{['Specialty','Generic prescribers','Brand prescribers','Brand share','Brand rank','Leading brands'].map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{specialtyRows.map(r=>{
   const brands=(data.standing||[]).filter(b=>b.specialty===r.specialty).sort((a,b)=>b.rx-a.rx||a.brand.localeCompare(b.brand));
   const rank=brands.findIndex(b=>normalize(b.brand)===normalize(market.brand)&&isBeximcoCompany(b.company));
   return <tr key={r.specialty}><td>{r.specialty}</td><td>{number(r.gp)}</td><td>{number(r.bp)}</td><td>{pct(r.brand,r.generic)}</td><td>{rank<0?'N/A':rank+1}</td><td>{brands.slice(0,3).map(b=>b.brand+' ('+number(b.rx)+')').join(', ')}</td></tr>;
  })}</tbody></table></div>}
  {kind==='specialty'&&<div className="analysis-bars" role="img" aria-label="Specialty-wise generic versus Beximco brand productivity">{specialtyRows.map(r=><div className="analysis-bar-row" key={r.specialty}><span>{r.specialty}</span><div>{[Number(r.generic),Number(r.brand)].map((n,i)=>{
   const den=i?totals.brand:totals.generic;const value=measure==='index'?(den&&r.doctors?n/den/(r.doctors/totals.doctors):null):(r.doctors?n/r.doctors:null);
   const max=Math.max(1,...specialtyRows.flatMap(v=>[v.generic,v.brand].map((n,j)=>measure==='index'?((j?totals.brand:totals.generic)&&v.doctors?Number(n)/(j?totals.brand:totals.generic)/(v.doctors/totals.doctors):0):(v.doctors?Number(n)/v.doctors:0))));
   return <div key={i} className="analysis-bar-track"><i className={i?'analysis-green':'analysis-blue'} style={{width:((value||0)/max*100)+'%'}}/><span>{value===null?'N/A':value.toFixed(2)}</span></div>;
  })}</div></div>)}</div>}
  {isTargets&&<div className="analysis-toolbar"><button disabled={offset===0} onClick={()=>setOffset(n=>Math.max(0,n-50))}>Previous 50</button><span>{data.total?offset+1:0}–{offset+rows.length} of {number(data.total)}</span><button disabled={offset+rows.length>=(data.total||0)} onClick={()=>setOffset(n=>n+50)}>Show next 50</button></div>}
  {!rows.length&&<p>No records match these filters.</p>}
  </>}
 </section>;
}


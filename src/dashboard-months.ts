import {supabase} from './cloud-client';
import {createAnalyticsCache} from './analytics-cache';
import {normalize} from './engine';
import type {DashboardRow} from './dashboard-model';
import type {AnalyticsFact} from './analytics-model';
import {strengthKey} from './analytics-model';

type Product = [string,string,string,string,number,string,number,number];
type Month = {rows:Product[],choices:string[][],days:[string,number,number][]};
export type PreparedRow = DashboardRow & {acd:number;ccd:number};
const hot=new Set<string>();
export function warmed(owner:string,rev:number,months:string[],expanded:boolean){return months.every(m=>hot.has(JSON.stringify([owner,rev,m,expanded])))}
const cache=createAnalyticsCache<{facts:Product[],data:Month}>('rxm-overview-v1',30*86400000);
const pending=new Map<string,Promise<Month|null>>();
let generation=0;
export function clearMonths(){generation++;hot.clear();pending.clear();return cache.clear();}
export let advancedModes:Record<string,boolean>={};
export async function version(active:string[]){
 const {error,data}=await supabase!.rpc('rxm_dashboard_version');
 if(error)throw new Error(error.message);
 if(JSON.stringify(active.sort())!==JSON.stringify(data[2]))throw new Error('Sources changed. Reopen the workspace to refresh.');
 advancedModes=data[3]||{};
 return data[1]?Number(data[0]):0;
}
export function getMonth(owner:string,rev:number,month:string,expanded:boolean){
 const key=JSON.stringify([owner,rev,month,expanded]), existing=pending.get(key);
 if(existing)return existing;
 const started=generation;
 const work=(async()=>{
  const hit=await cache.get(key);
  if(hit){if(started===generation)hot.add(key);return hit.data;}
  const {data,error}=await supabase!.rpc('rxm_dashboard_month',{from_month:month,expected:rev,expanded}).abortSignal(AbortSignal.timeout(30000));
  if(error)throw new Error(error.message);
  if(data&&started===generation){hot.add(key);void cache.put(key,{facts:data.rows,data});}
  return data as Month|null;
 })().finally(()=>{if(started===generation)pending.delete(key)});
 pending.set(key,work);
 return work;
}
export async function range(owner:string,rev:number,months:string[],expanded:boolean,signal:AbortSignal){
 const parts:Month[]=[];
 for(let i=0;i<months.length;i+=2){
  signal.throwIfAborted();
  const batch=await Promise.all(months.slice(i,i+2).map(m=>getMonth(owner,rev,m,expanded)));
  for(const part of batch){if(!part)return null;parts.push(part);}
 }
 const rows:PreparedRow[]=[], choices:AnalyticsFact[]=[], daily:AnalyticsFact[]=[];
 for(const part of parts){
  for(const [tg,generic,brand,company,rx,form,acd,ccd] of part.rows)
   rows.push({tg,generic,brand,company,rx,form,acd,ccd});
  for(const [date,total,own] of part.days)for(const [company,count] of [['BEXIMCO',own],['',total-own]] as const)
   daily.push({date,company,count} as AnalyticsFact);
  for(const [kind,x,y,z] of part.choices){
   const item=kind==='f'?{form:x,strength:strengthKey(y)}:kind==='s'?{specialty:normalize(x)||'Not specified'}:
    kind==='a'?{acdRegion:x,acdAse:y,acdMpe:z}:{ccdRegion:x,ccdAse:y,ccdMpe:z};
   choices.push(item as unknown as AnalyticsFact);
  }
 }
 return {rows,daily,choices};
}
export type Prepared=NonNullable<Awaited<ReturnType<typeof range>>>;


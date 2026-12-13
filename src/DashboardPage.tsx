import {supabase} from './cloud-client';
import {getMonth,range,warmed,version,advancedModes,type Prepared} from './dashboard-months';
import {share} from './analytics-model';
import { useEffect, useMemo, useState } from 'react';
import type { Dataset, BrandProfile, Hierarchy } from './types';
import type { Mode } from './storage';
import { cloudDashboard, cloudDashboardTGs, assignCloudDashboardTG, localDashboardTGs, assignLocalDashboardTG } from './storage';
import { coverage, eligibleDatasets, normalize } from './engine';
import { isBeximcoCompany } from './catalogue';
import { reportingMonths, reportingPeriod } from './reporting';
import { dashboardData, mappedDashboardRows, type DashboardRow } from './dashboard-model';
import { RxDashboardView } from './components/generated/RxDashboardTGToBrand';
import { preparationKey, normalizePreparation } from './preparations';
import NativeAnalytics, { DivisionKpis, type AnalysisRoute } from './NativeAnalytics';
import { analysisFacts, emptyAnalysisFilters, filterFacts, inMarket, summaryRows } from './analytics-model';
import { loadAnalytics, clearAnalyticsCache } from './analytics-data';
import { useNavigationState } from './navigation';

export default function DashboardPage({ datasets, mode, canEdit, profiles = [], hierarchies = [], owner = 'device' }: { datasets: Dataset[]; mode: Mode; canEdit: boolean; profiles?: BrandProfile[]; hierarchies?: Hierarchy[]; owner?: string }) {
  const months = useMemo(() => [...new Set(datasets.filter(d => d.active).flatMap(d => reportingMonths(d.from.slice(0, 7), d.to.slice(0, 7))))].sort(), [datasets]);
  const analyticsProfiles=useMemo(()=>profiles.map(p=>({...p,variants:[...(p.variants||[]),...datasets.flatMap(d=>d.catalog.filter(c=>normalize(c.brand)===normalize(p.brand)&&normalize(c.generic)===normalize(p.generic)).flatMap(c=>c.variants||[]))]})),[profiles,datasets]);
  const latest = months.at(-1) || '';
  const [scope, setScope] = useNavigationState('analysis-period:'+owner+':'+mode,{ from: latest, to: latest, range: false },false), [retry, setRetry] = useState(0);
  const [filters, setFilters] = useNavigationState('analysis-filters:'+owner+':'+mode,emptyAnalysisFilters,false);
  const [route, setRoute] = useNavigationState<AnalysisRoute>('analysis-route:'+owner+':'+mode,{page:'dashboard'});
  const from = scope.from || latest, to = scope.to || latest;
  const sourceVersion = datasets.map(d => [d.id, d.active, d.hash, d.importedAt, d.from, d.to].join(':')).sort().join('|');
  const [tg,setTG]=useNavigationState('dashboard-tg','');
  const hasFilters=Object.values(filters).some(Boolean);
  const advanced=advancedModes[route.page]!==false&&['specialty','ff','targets'].includes(route.page);
  const expanded=!advanced&&(!!tg||route.page!=='dashboard'||hasFilters);
  const [revision,setRevision]=useState<{source:string;rev:number;error?:string}>();
  useEffect(()=>{
    if(mode!=='cloud')return;
    let alive=true, checking=false;
    const check=async()=>{
      if(checking||document.hidden)return;
      checking=true;
      try{
        const rev=await version(datasets.filter(d=>d.active).map(d=>d.id));
        if(alive)setRevision({source:sourceVersion,rev});
      }catch(e){if(alive)setRevision({source:sourceVersion,rev:0,error:(e as Error).message});}
      finally{checking=false;}
    };
    void check();
    const timer=setInterval(check,60000);
    document.addEventListener("visibilitychange",check);
    window.addEventListener('focus',check);
    window.addEventListener('online',check);
    return ()=>{alive=false;clearInterval(timer);document.removeEventListener("visibilitychange",check);window.removeEventListener('focus',check);window.removeEventListener('online',check);};
  },[mode,sourceVersion,retry]);
  const rev=revision?.source===sourceVersion?revision.rev:undefined;
  const requestKey = `${owner}|${sourceVersion}|${from}|${to}|${retry}|${rev}|${expanded}`;

  const [remote, setRemote] = useState<{ key: string; rows: DashboardRow[]; prepared?:Prepared; pending?:boolean; label?:string; error?: string }>({ key: '', rows: [] });
  const [cloudTGs, setCloudTGs] = useState<string[]>([]), [tgOptionsError, setTGOptionsError] = useState('');
  const [mappings, setMappings] = useState<Record<string, string>>({}), [mappingReady, setMappingReady] = useState(mode !== 'local'), [mappingError, setMappingError] = useState('');
  const [savedNotice, setSavedNotice] = useState('');
  const current=remote.key===requestKey;
  const prepared=current?remote.prepared:undefined;
  const quick=!!prepared&&(advanced||!hasFilters&&route.page==='dashboard');
  const needDetails=mode==='cloud'&&current&&!remote.pending&&!remote.error&&!revision?.error&&!quick;
  const generic=prepared&&!hasFilters&&route.page==='prescribers'&&route.market?normalize(route.market.generic):undefined;
  const detailKey=JSON.stringify([requestKey,generic,route.page,route.market,route.doctor]);
  const [details, setDetails] = useState<{key:string;datasets:Dataset[];error?:string}>({key:'',datasets:[]}), [detailProgress,setDetailProgress]=useState(0);
  useEffect(() => {
    if(!needDetails||!from||!to)return;
    let alive=true;const controller=new AbortController();setDetailProgress(0);
    const scopeFacts=rev&&(route.page==='doctor'||route.page==='prescribers')?
      (async()=>{
       while(true){
        controller.signal.throwIfAborted();
        const {data,error}=await supabase!.rpc('rxm_analysis',{q:{kind:'facts',from,to,revision:rev,doctor:route.page==='doctor'?route.doctor:'',generic:route.market?.generic||generic||''}}).abortSignal(controller.signal);
        if(error)throw new Error(error.message);
        if(data.pending){await new Promise(resolve=>setTimeout(resolve,2500));continue;}
        return {data};
       }
      })().then(({data})=>{
        return datasets.map(d=>({...d,facts:data.rows.filter((f:import('./analytics-model').AnalyticsFact)=>f.datasetId===d.id)}));
      }):loadAnalytics(datasets,from,to,controller.signal,n=>{if(alive)setDetailProgress(n);},owner+"|"+rev,generic);
    Promise.resolve(scopeFacts)
      .then(data=>{if(alive)setDetails({key:detailKey,datasets:data});})
      .catch(e=>{if(alive)setDetails({key:detailKey,datasets:[],error:(e as Error).message});});
    return()=>{alive=false;controller.abort();};
  },[mode,detailKey,owner,needDetails]);
  useEffect(() => {
    if (mode !== 'local') return;
    let alive = true;
    localDashboardTGs().then(saved => { if (alive) { setMappings(saved); setMappingReady(true); setMappingError(''); } })
      .catch(e => { if (alive) { setMappingReady(true); setMappingError('Saved TG mappings could not load: ' + (e as Error).message); } });
    return () => { alive = false; };
  }, [mode, retry]);
  useEffect(() => {
    if (mode !== 'cloud' || !canEdit) return;
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 20000);
    let alive = true;
    setTGOptionsError('');
    cloudDashboardTGs(controller.signal).then(options => { if (alive) setCloudTGs(options); })
      .catch(() => { if (alive) setTGOptionsError('TG choices could not load. Retry to get the complete list.'); }).finally(() => clearTimeout(timeout));
    return () => { alive = false; clearTimeout(timeout); controller.abort(); };
  }, [mode, canEdit, sourceVersion, retry]);
  useEffect(() => {
    if (mode !== 'cloud' || !from || !to) return;
    if(rev===undefined||revision?.error)return;
    const controller=new AbortController();
    let refresh:ReturnType<typeof setTimeout>|undefined;
    const {signal}=controller;
    const load=async()=>{
      try{
        const data=rev?await range(owner,rev,reportingMonths(from,to),expanded,signal):null;
        signal.throwIfAborted();
        if(rev&&!data&&!expanded){
          const basic=await cloudDashboard(from,to,signal);
          if(!signal.aborted)setRemote({key:requestKey,rows:basic,pending:true});
          if(!signal.aborted)refresh=setTimeout(()=>setRetry(n=>n+1),45000);
          return;
        }
        const rows=data?.rows||await cloudDashboard(from,to,AbortSignal.any([signal,AbortSignal.timeout(30000)]));
        if(!signal.aborted)setRemote({key:requestKey,rows,label:reportingPeriod(from,to,'all',coverage(datasets,from,to)),prepared:data||undefined});
      }catch(e){if(!signal.aborted)setRemote({key:requestKey,rows:[],error:(e as Error).message});}
    };
    const timer=setTimeout(load,scope.range&&remote.key&&!warmed(owner,rev,reportingMonths(from,to),expanded)?270:0);
    return ()=>{clearTimeout(timer);clearTimeout(refresh);controller.abort();};
  },[mode,requestKey,revision?.error]);
  useEffect(()=>{
    if(!quick||expanded||!rev||document.hidden||route.page!=='dashboard')return;
    const connection=(navigator as Navigator & {connection?:{saveData:boolean;effectiveType:string}}).connection;
    if(connection?.saveData||connection?.effectiveType?.includes('2g'))return;
    let stop=false;
    const timer=setTimeout(async()=>{
      for(const m of months.slice(-6).reverse()){
        if(stop||document.hidden)return;
        if(m<from||m>to)try{await getMonth(owner,rev,m,false);}catch{return;}
      }
    },1500);
    return ()=>{stop=true;clearTimeout(timer);};
  },[quick,requestKey]);
  const metadata = useMemo(() => {
    const sources = eligibleDatasets(datasets, from, to), dates = coverage(sources, from, to);
    return { dates, missing: reportingMonths(from, to).filter(m => !dates.some(d => d.startsWith(m))), limited: sources.some(s => {
      if (!s.includedGenerics) return false;
      if (!s.availableGenerics) return true;
      const included = new Set(s.includedGenerics.map(normalize));
      return s.availableGenerics.some(g => !included.has(normalize(g)));
    }) };
  }, [datasets, from, to]);
  const local = useMemo<{ rows: DashboardRow[]; error?: string }>(() => {
    if (mode === 'cloud') return { rows: [] as DashboardRow[] };
    try { const data = dashboardData(datasets, from, to); return { rows: mappedDashboardRows(data.rows, mappings, datasets) }; } catch (e) { return { rows: [] as DashboardRow[], error: (e as Error).message }; }
  }, [datasets, mode, from, to, mappings]);
  const rows = mode === 'cloud' ? current ? remote.rows : [] : local.rows;
  const error = mode === 'cloud' ? revision?.error || (current ? remote.error : undefined) : mappingError || local.error;
  const tgOptions = [...new Set([...cloudTGs, ...rows.map(r => r.tg), ...datasets.flatMap(d => [...Object.values(d.therapeuticGroups || {}), ...Object.values(d.preparationGroups || {})])]
    .map(normalize).filter(tg => tg && tg !== 'UNCLASSIFIED'))].sort();
  async function assignTG(brand: string, generic: string, forms: string[], tg: string) {
    if (!canEdit) throw new Error('TG editing requires Admin or Editor access.');
    if (!tgOptions.includes(tg)) throw new Error('Select a TG from the list.');
    const companies = [...new Set(rows.filter(r => normalize(r.brand) === normalize(brand) && normalize(r.generic) === normalize(generic) && forms.includes(normalizePreparation(r.form || '')) && isBeximcoCompany(r.company)).map(r => normalize(r.company)))];
    if (!companies.length) throw new Error('This brand is no longer available. Refresh the dashboard.');
    const keys = companies.flatMap(company => forms.map(form => preparationKey(generic, brand, company, form)));
    if (mode === 'cloud') {
      await assignCloudDashboardTG(generic, brand, companies, forms, tg);
      setRevision(undefined); setRetry(n => n + 1);
    } else if (mode === 'local') setMappings(await assignLocalDashboardTG(keys, tg));
    else setMappings(previous => ({ ...previous, ...Object.fromEntries(keys.map(key => [key, tg])) }));
    setSavedNotice(`${brand} assigned to ${tg}.${mode === 'demo' ? ' This is a sample-only change.' : ''}`);
  }
  const notices = [];
  if(current&&remote.pending)notices.push('Preparing division totals and filters. This dashboard will update automatically.');
  if (savedNotice) notices.push(savedNotice);
  if (metadata.missing.length) notices.push(`No active source for ${metadata.missing.map(m => reportingPeriod(m)).join(', ')}. Totals include the available months only.`);
  if (metadata.limited) notices.push('Some sources contain selected generics only. These shares cover the imported markets.');
  const detailReady=mode!=='cloud'||quick||(needDetails&&details.key===detailKey&&!details.error&&current&&!remote.error);
  const factResult=useMemo(()=>{
    if(quick)return {facts:prepared!.daily};
    if(!detailReady)return {facts:[]};
    try{return {facts:analysisFacts(mode==='cloud'?details.datasets:datasets,from,to,mappings,mode==='cloud'?rows:undefined)};}
    catch(e){return {facts:[],error:(e as Error).message};}
  },[quick,prepared,detailReady,mode,details.datasets,datasets,from,to,mappings,rows]);
  const facts=factResult.facts;
  const selected=useMemo(()=>filterFacts(facts,filters),[facts,filters]);
  const filteredRows=useMemo(()=>hasFilters&&!advanced?summaryRows(selected):[],[hasFilters,selected]);
  const periodChange=(from:string,to:string,range:boolean)=>{setSavedNotice('');setScope({from,to,range});};
  const shortcut=(n:number)=>{
    const date=new Date(latest+'-01T00:00:00Z');
    date.setUTCMonth(n?date.getUTCMonth()-n+1:0);
    const start=date.toISOString().slice(0,7);
    periodChange(start,latest,n!==1);
  };
  const waiting=mode==='cloud'&&!error&&!!from&&!current;
  const keep=waiting&&rev!==undefined&&remote.key.endsWith('|'+rev+'|false')&&!!remote.prepared&&!expanded&&remote.key.startsWith(owner+'|'+sourceVersion+'|');
  const visible=keep?remote.prepared:prepared;
  const periodControls=<section className="rx-period" aria-label="Dashboard reporting period">{latest&&<div className="analysis-toolbar">{['Latest month','Last 3 months','Last 6 months','YTD'].map((label,i)=><button className="analysis-action" key={label} onClick={()=>shortcut([1,3,6,0][i])}>{label}</button>)}{mode==='cloud'&&<button className="analysis-action" onClick={()=>{setRevision(undefined);setRetry(n=>n+1);}}>Refresh data</button>}</div>}<div className="rx-period-top"><span>Reporting period</span><div className="rx-segment"><button aria-pressed={!scope.range} className={!scope.range?'is-active':''} onClick={()=>periodChange(to,to,false)}>Month</button><button aria-pressed={scope.range} className={scope.range?'is-active':''} onClick={()=>periodChange(from,to,true)}>Range</button></div></div><div className={`rx-months ${scope.range?'rx-range':''}`}><label><span>{scope.range?'From':'Month'}</span><select aria-label={scope.range?'Dashboard from month':'Dashboard month'} value={from} onChange={e=>periodChange(e.target.value,scope.range&&to>=e.target.value?to:e.target.value,scope.range)}>{!months.includes(from)&&from&&<option value={from}>{reportingPeriod(from)}</option>}{months.map(m=><option key={m} value={m}>{reportingPeriod(m)}</option>)}</select></label>{scope.range&&<label><span>To</span><select aria-label="Dashboard to month" value={to} onChange={e=>periodChange(e.target.value<from?e.target.value:from,e.target.value,true)}>{months.map(m=><option key={m} value={m}>{reportingPeriod(m)}</option>)}</select></label>}</div><div className="rx-period-bottom">{from?reportingPeriod(from,to,'all',metadata.dates):'No active sources'}</div></section>;
  const dashboard=<RxDashboardView selection={[tg,setTG]} embedded hidePeriod rows={keep?remote.rows:hasFilters?filteredRows:rows} months={months} from={from} to={to} range={scope.range}
    sample={mode === 'demo'} periodLabel={from ? reportingPeriod(from, to, 'all', metadata.dates) : 'No active sources'}
    loading={!error&&!keep&&!(details.key===detailKey&&details.error)&&(hasFilters?!detailReady:mode === 'cloud' ? waiting : !mappingReady)} error={error||factResult.error||(hasFilters&&details.key===detailKey?details.error:undefined)} notices={keep?['Updating selection. Showing '+remote.label]:notices}
    tgOptions={tgOptions} tgOptionsError={tgOptionsError} onAssignTG={canEdit&&!keep ? assignTG : undefined}
    onPrescribers={market=>setRoute({page:'prescribers',market})}
    extraKpis={(group,market)=>{
      if(visible&&!hasFilters){
        const subset=visible.rows.filter(f=>market?inMarket(f as unknown as import('./types').RxFact,market):!group||normalize(f.tg)===normalize(group));
        const totals=(['ACD','CCD'] as const).map(structure=>{
          let total=0,own=0;
          for(const row of subset){const count=structure==='ACD'?row.acd:row.ccd;total+=count;if(isBeximcoCompany(row.company))own+=count;}
          return {structure,total,own,share:share(own,total)};
        });
        return <DivisionKpis ready facts={[]} totals={totals}/>;
      }
      return <DivisionKpis ready={detailReady&&!factResult.error} facts={selected.filter(f=>market?inMarket(f,market):!group||normalize(f.tg)===normalize(group))}/>;
    }}
    onRetry={() => setRetry(n => n + 1)} onPeriodChange={periodChange}/>;
  return <NativeAnalytics advanced={mode==='cloud'&&advanced&&rev?{owner,revision:rev}:undefined} comparisonDays={generic?prepared?.daily:undefined} choices={quick||generic?prepared?.choices:undefined} facts={facts} ready={detailReady&&!factResult.error} loading={!!from&&(waiting&&expanded||needDetails&&details.key!==detailKey)} error={(route.page!=='dashboard'&&error)||factResult.error||(details.key===detailKey?details.error:undefined)} progress={detailProgress}
    filters={filters} onFilters={setFilters} route={route} onRoute={setRoute} profiles={analyticsProfiles} hierarchies={hierarchies} storageKey={'rxm-analysis:'+mode+':'+owner}
    periodLabel={from?reportingPeriod(from,to,'all',metadata.dates):'No active sources'} from={from} to={to} periodControls={periodControls} dashboard={dashboard} dates={metadata.dates}
    onRetry={()=>{clearAnalyticsCache();setRetry(n=>n+1);}} onPresetPeriod={(from,to)=>periodChange(from,to,from!==to)}/>;
}

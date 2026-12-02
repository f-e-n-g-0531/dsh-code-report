import {randomUUID,createHash} from 'node:crypto';
import {snapshotJsonBytes} from './snapshot-json.mjs';
import {modelCapacity} from './model-capacity.mjs';
import {readFileSync} from 'node:fs';
import {open,readFile,unlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PACKAGE_NAME,PROTOCOL_VERSION} from './protocol.mjs';
import {loadWorkspaceConfiguration,saveWorkspaceConfiguration} from './workspace-configuration.mjs';
import {collect,discover,listRefs} from './collect.mjs';
import {createAnalysisPlan,analyzeReport,markdown} from './report.mjs';
import {saveWorkspaceReport,listWorkspaceReports,openWorkspaceReport} from './workspace-report.mjs';

// Capture at module load so replacing files does not relabel the running host.
const RUNNING_VERSION=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const PREVIEW_TTL=45*60*1000,RESUME_TTL=30*60*1000,PROGRESS_TTL=10*60*1000;
const LARGE_SNAPSHOT_BYTES=8*1024*1024;
const MODEL_SLOT_LIMIT=4,PROVIDER_SLOT_LIMIT=4,SAVE_SLOT_LIMIT=2;
let activeSaves=0;
const failedSave=()=>({status:'failed',message:'报告已生成，但保存到工作区失败；请检查目录权限或磁盘空间并下载报告，不要重新生成。'});
const isGenerate=endpoint=>endpoint==='generate'||endpoint==='generate-start';
const previewDeadline=p=>p.resumeUntil??(p.time+PREVIEW_TTL);
const operationFingerprint=(endpoint,payload,concurrency)=>createHash('sha256').update(JSON.stringify([endpoint,payload.previewId,payload.planId,payload.route?.mode??'explicit',payload.route?.provider,payload.route?.model,payload.sendToModel,concurrency])).digest('hex');
function requestedConcurrency(payload,endpoint){
  const width=payload.concurrency===undefined?(endpoint==='generate-start'?2:1):payload.concurrency;
  if(![1,2,3,4].includes(width))throw problem('input','模型并发数必须为 1、2、3 或 4');
  return width;
}

// Shared across handlers in this backend module, not just within one operation.
function createModelSlots(){
  let active=0;
  const providers=new Map(),waiting=new Set();
  const drain=()=>{
    for(const waiter of waiting){
      if(active>=MODEL_SLOT_LIMIT)break;
      const {provider,signal}=waiter,count=providers.get(provider)||0;
      if(count>=PROVIDER_SLOT_LIMIT)continue;
      waiting.delete(waiter);signal.removeEventListener('abort',waiter.abort);
      active++;providers.set(provider,count+1);
      waiter.resolve(()=>{
        active--;
        const current=providers.get(provider);
        if(current===1)providers.delete(provider);else providers.set(provider,current-1);
        drain();
      });
    }
  };
  return (provider,signal)=>new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const waiter={provider,signal,resolve,abort(){waiting.delete(waiter);reject(signal.reason);}};
    waiting.add(waiter);signal.addEventListener('abort',waiter.abort,{once:true});drain();
  });
}
const acquireModelSlot=createModelSlots();
// A stalled metadata lookup must not indefinitely occupy a slot that has not dispatched.
async function waitForAdmission(signal,read){
  signal.throwIfAborted();let abort;
  try{
    const cancelled=new Promise((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});});
    return await Promise.race([cancelled,read()]);
  }finally{signal.removeEventListener('abort',abort);}
}
const PREVIEW_LIMIT=16,PROGRESS_LIMIT=64,ACTIVE_LIMIT=2;
const TERMINAL_PHASES=['completed','stopped'];
const PAID_ID_LIMIT=1024;
const endpointNames=['discover','preview','generate','analysis-plan','refs'];

function problem(code,message,details={}){
  return Object.assign(new Error(message),{code:'code-report/'+code,details});
}
function failure(error){
  return {ok:false,error:{code:typeof error?.code==='string'&&error.code.startsWith('code-report/')?error.code:'code-report/request-failed',message:error?.message||'报告请求失败',details:error?.details&&typeof error.details==='object'?error.details:{}}};
}
const respond=async body=>{try{return {ok:true,value:await body()};}catch(error){return failure(error);}};
export async function sessionCwd(ctx,id,signal){
  if(typeof id!=='string'||!id||id.length>256||id.includes('/')||id.includes(String.fromCharCode(92))||id.includes(String.fromCharCode(0)))throw problem('input','需要有效 Session');
  signal?.throwIfAborted();
  const header=ctx.sessions.get(id)?.header??(await ctx.sessionPersistence?.stat(id,{signal}))?.header;
  if(!header?.cwd)throw problem('session-unavailable','当前会话工作区不可用');
  signal?.throwIfAborted();
  return header.cwd;
}
function createPreviewStore(ctx,now,{directory=os.tmpdir(),writeSnapshot=(file,json)=>file.writeFile(json,'utf8')}={}){
  const items=new Map(),pendingDeletes=new Map();
  const removeFile=file=>{
    if(!file)return;
    const inFlight=pendingDeletes.get(file);
    if(inFlight)return inFlight;
    // Reattempt transient failures on later pruning without making the entry claimable again.
    const removal=unlink(file).then(()=>pendingDeletes.delete(file),error=>{
      if(error.code==='ENOENT')pendingDeletes.delete(file);
      else pendingDeletes.set(file,null);
    });
    pendingDeletes.set(file,removal);
    return removal;
  };
  const discard=id=>{
    const p=items.get(id);items.delete(id);
    return removeFile(p?.snapshotFile);
  };
  const prune=()=>{
    for(const file of pendingDeletes.keys())void removeFile(file);
    for(const [id,p]of items)if(!p.used&&now()>=previewDeadline(p))void discard(id);
  };
  const claim=(payload,cwd)=>{
    const p=items.get(payload.previewId);
    if(!p||p.cwd!==cwd||p.sessionId!==payload.sessionId)throw problem('preview-expired','预览已过期、已使用或会话变更，请重新采集');
    if(p.used)throw problem('busy','预览正在分析，请等待完成或取消');
    if(now()>=previewDeadline(p)){void discard(payload.previewId);throw problem('preview-expired','预览已过期，请重新采集');}
    return p;
  };
  const load=async(payload,cwd)=>{
    const p=claim(payload,cwd);
    if(!p.snapshot&&p.snapshotFile){
      let json;
      try{json=await readFile(p.snapshotFile,'utf8');}
      catch(error){claim(payload,cwd);throw error;}
      claim(payload,cwd);
      p.snapshot??=JSON.parse(json);
    }
    return p;
  };
  const release=async(payload,signal)=>{
    const cwd=await sessionCwd(ctx,payload?.sessionId,signal),p=items.get(payload?.previewId);
    if(p&&(p.sessionId!==payload.sessionId||p.cwd!==cwd||p.used))throw problem('busy','预览不属于当前会话或正在分析');
    if(p)await discard(payload.previewId);
    return {released:!!p};
  };
  const add=async(id,entry,assertCurrent)=>{
    let snapshotFile;
    try{
      if(entry.bytes>=LARGE_SNAPSHOT_BYTES){
        const file=path.join(directory,'dsh-code-report-snapshot-'+randomUUID()+'.json');
        const handle=await open(file,'wx',0o600);
        snapshotFile=file;
        try{await writeSnapshot(handle,JSON.stringify(entry.snapshot));}
        finally{await handle.close();}
        await assertCurrent();
      }
      // Bound the count; protect active entries and prefer evicting ordinary previews.
      while(items.size>=PREVIEW_LIMIT){
        const idle=[...items].filter(([,p])=>!p.used);
        const oldest=idle.find(([,p])=>!p.resumeUntil)??idle[0];
        if(!oldest)throw problem('busy','预览缓存已满，请稍后重试');
        const removal=discard(oldest[0]);
        if(removal){await removal;await assertCurrent();}
      }
      items.set(id,{...entry,snapshot:snapshotFile?null:entry.snapshot,snapshotFile});
    }catch(error){
      await removeFile(snapshotFile);
      throw error;
    }
  };
  return {prune,claim,load,release,add,discard};
}
function createProgressStore(ctx,now,backendInstanceId){
  // Process-local receipts and checkpoints only. A restart loses these records;
  // missing records never prove that remote processing or billing did not happen.
  const items=new Map(),paidIds=new Map();
  const terminal=item=>TERMINAL_PHASES.includes(item.value.phase);
  const evictable=item=>terminal(item)&&item.result?.savedReport?.status!=='pending';
  const expired=item=>evictable(item)&&now()-item.updatedAt>PROGRESS_TTL;
  const execution=item=>({backendInstanceId,dispatch:item.dispatchCount?'dispatched':'not-dispatched',dispatchCount:item.dispatchCount,completedBatches:item.completedBatches,totalBatches:item.totalBatches,resultAvailability:item.result?'available':'unavailable',phase:terminal(item)?item.value.phase:'pending'});
  const begin=(id,sessionId,cwd,endpoint,fingerprint)=>{
    if(typeof id!=='string'||!/^[a-zA-Z0-9-]{1,100}$/.test(id))throw problem('input','无效任务标识');
    for(const [key,item]of items)if(expired(item))items.delete(key);
    const prior=items.get(id),known=paidIds.get(id);
    if(prior||known){
      const owner=prior||known;
      if(owner.sessionId!==sessionId||owner.cwd!==cwd||owner.endpoint!==endpoint||owner.fingerprint!==fingerprint)throw problem('operation-conflict','任务标识已绑定其他请求，禁止重复发送');
      if(prior&&(endpoint==='preview-start'||endpoint==='generate-start'))return {operation:prior,existing:true};
      if(prior?.result)return {operation:prior,replay:prior.result};
      throw problem('operation-exists','此任务标识已使用，请只读核对结果；禁止重新派发',{...(prior?{execution:execution(prior)}:{backendInstanceId})});
    }
    for(const [key,item]of items){if(items.size<PROGRESS_LIMIT)break;if(evictable(item))items.delete(key);}
    if(items.size>=PROGRESS_LIMIT)throw problem('busy','活动任务进度缓存已满');
    const operation={id,sessionId,cwd,endpoint,fingerprint,dispatchCount:0,completedBatches:0,totalBatches:0,updatedAt:now(),value:{phase:'starting',label:'准备执行'}};
    items.set(id,operation);
    return {operation};
  };
  const authorize=item=>{
    if(!item)return;
    if(paidIds.size>=PAID_ID_LIMIT)throw problem('busy','本后台实例的付费任务身份容量已满，下载不会释放身份名额。请先恢复并下载全部所需报告，再有计划地重载后台；重载将丢失内存报告，不会自动继续任务');
    paidIds.set(item.id,{sessionId:item.sessionId,cwd:item.cwd,endpoint:item.endpoint,fingerprint:item.fingerprint});
  };
  const update=(item,value)=>{if(item&&!terminal(item)){item.value=value;item.updatedAt=now();if(Number.isInteger(value.completed))item.completedBatches=value.completed;if(Number.isInteger(value.total))item.totalBatches=value.total;}};
  const finish=(item,result)=>{
    if(!item)return;
    // Result lifetime follows terminal metadata TTL/count. Large reports must remain
    // recoverable too; do not silently drop a paid result at a fixed byte threshold.
    item.result=result;
    item.value={phase:'completed',completed:item.completedBatches,total:item.totalBatches,label:'报告完成，可只读恢复'};item.updatedAt=now();
  };
  const stop=(item,error)=>{
    if(!item||terminal(item))return;
    item.error={code:error.code||'code-report/request-failed',message:String(error.message||'任务已停止').slice(0,1200),...(isGenerate(item.endpoint)&&error.details?{details:{...error.details}}:{})};
    item.value={phase:'stopped',label:item.error.message};item.updatedAt=now();
  };
  const owned=async(payload,signal,code)=>{
    const cwd=await sessionCwd(ctx,payload?.sessionId,signal),item=items.get(payload?.operationId);
    if(!item||item.sessionId!==payload.sessionId||item.cwd!==cwd||expired(item))throw problem(code,'任务记录已过期、不可用或归属变化；不能据此假定未执行或可免费重试',{backendInstanceId});
    return item;
  };
  const result=async(payload,signal)=>{
    const item=await owned(payload,signal,'result-unavailable'),facts=execution(item);
    if(item.result)return {status:'completed',result:item.result,execution:facts};
    if(item.value.phase==='completed')return {status:'unavailable',phase:'completed',execution:facts};
    if(item.value.phase==='stopped')return {status:'stopped',phase:'stopped',error:item.error,execution:facts};
    return {status:'pending',phase:item.value.phase,execution:facts,...(item.endpoint==='preview-start'?{progress:item.value}:{})};
  };
  const read=async(payload,signal)=>{const item=await owned(payload,signal,'progress-unavailable');return {...item.value,execution:execution(item),...(item.result?.savedReport?{savedReport:item.result.savedReport}:{})};};
  const saveFinished=(item,savedReport)=>{
    item.result={...item.result,savedReport};item.updatedAt=now();
  };
  const cancel=async(payload,signal,discardPreview)=>{
    const item=await owned(payload,signal,'progress-unavailable');
    if(item.endpoint!=='preview-start')throw problem('input','任务不是异步采集');
    if(item.value.phase==='completed'){
      if(item.result?.previewId)await discardPreview(item.result.previewId,item.sessionId);
      delete item.result;item.error={code:'code-report/cancelled',message:'采集已取消'};
      item.value={phase:'stopped',label:item.error.message};item.updatedAt=now();
    }else if(!terminal(item))item.controller.abort();
    return {operationId:item.id,cancelled:true,status:terminal(item)?item.value.phase:'pending'};
  };
  const cancelGenerate=async(payload,signal)=>{
    const item=await owned(payload,signal,'result-unavailable');signal?.throwIfAborted();
    if(!isGenerate(item.endpoint))throw problem('input','任务不是模型分析');
    const cancelRequested=!terminal(item)&&!!item.controller&&!item.controller.signal.aborted;
    if(cancelRequested)item.controller.abort();
    return {operationId:item.id,cancelRequested,status:terminal(item)?item.value.phase:'pending',execution:execution(item)};
  };
  return {begin,authorize,update,read,finish,saveFinished,stop,result,execution,cancel,cancelGenerate};
}
function publicPlan(plan){
  if(!plan)return null;
  return {id:plan.id,strategy:plan.strategy,mode:plan.mode,formatVersion:plan.formatVersion,evidenceVersion:plan.evidenceVersion,inputBudget:plan.inputBudget,estimated:plan.estimated,packing:plan.packing??null,capacity:plan.capacity??null,modelRoute:plan.modelRoute??null,batches:plan.batches.map(({id,evidenceIds,inputBytes})=>({id,evidenceIds,inputBytes})),coverage:plan.coverage};
}
// ctx.get is an optional Cordis lookup: unlike required injection it keeps old hosts usable.
function defaultModelRoute(ctx){
  try{
    const service=typeof ctx.get==='function'?ctx.get('agentDefaultModel'):ctx.agentDefaultModel;
    if(typeof service?.currentSelection!=='function')throw new Error('unavailable');
    const selection=service.currentSelection();
    routeKey(selection);
    return {defaultRoute:{provider:selection.provider,model:selection.model},defaultRouteError:null};
  }catch{
    return {defaultRoute:null,defaultRouteError:{code:'code-report/default-unavailable',message:'DSH 默认模型不可用：宿主未提供默认模型服务或提供方/模型配置无效；请手动填写已配置的提供方与模型 ID。'}};
  }
}
function generationRoute(route,preview){
  if(route?.mode!==undefined&&route.mode!=='default'&&route.mode!=='explicit')throw problem('input','无效模型路由模式');
  if(route?.mode==='default'){
    if(!preview.defaultRoute)throw problem('default-unavailable',preview.defaultRouteError.message);
    if(route.provider!==preview.defaultRoute.provider||route.model!==preview.defaultRoute.model)throw problem('default-route-mismatch','默认模型与预览不一致，请重新预览并确认模型');
    return {...preview.defaultRoute};
  }
  routeKey(route);
  return route;
}
function routeKey(route){
  if(!route||typeof route.provider!=='string'||!route.provider.trim()||route.provider.length>200||typeof route.model!=='string'||!route.model.trim()||route.model.length>200)throw problem('input','请填写 DSH 已配置的提供方与模型 ID');
  return JSON.stringify([route.provider,route.model]);
}

// Dependencies are trusted in-process test seams, never fields accepted over RPC.
const defaultAnalysisPlan=(snapshot,options={})=>createAnalysisPlan(snapshot,{inputBudget:64000,strategy:'full',...options});
function localManifest(snapshot){
 const files=snapshot.repositories.flatMap(r=>r.files.map(path=>({repository:r.path,path,status:'unknown',sentMetadata:false,sentText:false})));
 return {strategy:'single-request',originalSourceBytes:snapshot.repositories.reduce((n,r)=>n+Buffer.byteLength(r.diff),0)+snapshot.context.reduce((n,c)=>n+Buffer.byteLength(c.text),0),fullManifestFiles:files.length,files};
}
export function createHandler(ctx,{capture=collect,scan=discover,refs=listRefs,plan=defaultAnalysisPlan,analyze=analyzeReport,saveReport=saveWorkspaceReport,now=()=>Date.now(),previewFiles}={}){
  const backendInstanceId=randomUUID();
  const reusePreparedPlan=plan===defaultAnalysisPlan&&analyze===analyzeReport;
  const prepareOptions=reusePreparedPlan?{retainForGeneration:true}:{};
  const previews=createPreviewStore(ctx,now,previewFiles),progress=createProgressStore(ctx,now,backendInstanceId),activeCaptures=new Set();let active=0;
  const assertSession=async(payload,cwd,signal)=>{if(await sessionCwd(ctx,payload.sessionId,signal)!==cwd)throw problem('session-changed','会话目录已变更');};
  const startPreview=async(payload,transportSignal)=>{
    transportSignal?.throwIfAborted();
    if(!payload||typeof payload!=='object')throw problem('input','无效请求');
    const cwd=await sessionCwd(ctx,payload.sessionId,transportSignal);
    transportSignal?.throwIfAborted();previews.prune();
    // Freeze all capture inputs before acknowledgement; request content, not just paid IDs, binds identity.
    const capturedPayload=structuredClone(payload);
    const fingerprint=createHash('sha256').update(JSON.stringify(capturedPayload)).digest('hex');
    // Existing identical IDs replay an acknowledgement, never recapture; conflicts are checked by begin.
    const started=progress.begin(payload.operationId,payload.sessionId,cwd,'preview-start',fingerprint);
    const operation=started.operation;
    if(started.existing)return {operationId:operation.id,status:TERMINAL_PHASES.includes(operation.value.phase)?operation.value.phase:'pending'};
    if(active>=ACTIVE_LIMIT||activeCaptures.has(payload.sessionId+'\0'+cwd)){
      const error=problem('busy','报告采集任务繁忙，请先恢复或取消已有采集');progress.stop(operation,error);throw error;
    }
    const controller=new AbortController(),key=payload.sessionId+'\0'+cwd;
    operation.controller=controller;active++;activeCaptures.add(key);
    // Yield so even a capture's synchronous startup cannot hold the acknowledgement open.
    void new Promise(resolve=>setImmediate(resolve)).then(async()=>{
      let value;
      try{
        await assertSession(capturedPayload,cwd,controller.signal);controller.signal.throwIfAborted();
        value=await endpoints.preview({payload:capturedPayload,cwd,signal:controller.signal,update:value=>progress.update(operation,value)});
        await assertSession(capturedPayload,cwd,controller.signal);controller.signal.throwIfAborted();
        progress.finish(operation,value);
      }catch(error){
        if(value?.previewId)await previews.discard(value.previewId);
        if(controller.signal.aborted)error=problem('cancelled','采集已取消');
        progress.stop(operation,error);
      }finally{active--;activeCaptures.delete(key);delete operation.controller;}
    }).catch(error=>{progress.stop(operation,error);});
    return {operationId:operation.id,status:'pending'};
  };
  const endpoints={
    discover:({payload,cwd,signal,update})=>scan(cwd,signal,payload.scan,update),
    refs:async({payload,cwd,signal})=>({refs:await refs(cwd,payload.repositoryPath,signal,{gitMode:payload.gitMode,gitRemote:payload.gitRemote,sshDirectory:payload.sshDirectory})}),
    preview:async({payload,cwd,signal,update})=>{
      const snapshot=await capture(cwd,payload.request,signal,update);
      await assertSession(payload,cwd,signal);signal.throwIfAborted();
      const previewId=randomUUID(),time=now(),bytes=snapshotJsonBytes(snapshot);let analysisPlan=null,planError=null;
      const defaults=defaultModelRoute(ctx);
      try{
        const selected=payload.route?generationRoute(payload.route,defaults):defaults.defaultRoute;
        const capacity=await modelCapacity(ctx.llm,selected);
        analysisPlan=plan(snapshot,{inputBudget:capacity.inputBudget,strategy:payload.request?.analysisStrategy??'full',capacity,...prepareOptions});
        analysisPlan.capacity=capacity;analysisPlan.modelRoute=selected?{provider:selected.provider,model:selected.model}:null;
      }catch(error){planError={code:'code-report/plan-invalid',message:error.message};}
      await assertSession(payload,cwd,signal);signal.throwIfAborted();
      const value={...defaults,previewId,expiresAt:time+PREVIEW_TTL,bytes,repositories:snapshot.repositories.map(({diff,...r})=>r),context:snapshot.context.map(({text,...c})=>c),limitations:snapshot.limitations,markdown:markdown(snapshot,null,null,{evidenceManifest:plan===defaultAnalysisPlan?(analysisPlan?.coverage??localManifest(snapshot)):analysisPlan?.strategy==='single-request'?analysisPlan.coverage:null}),analysisPlan:publicPlan(analysisPlan),planError};
      await previews.add(previewId,{snapshot,cwd,sessionId:payload.sessionId,time,bytes,used:false,plan:analysisPlan,completed:new Map(),routeKey:null,...structuredClone(defaults)},()=>assertSession(payload,cwd,signal));
      return value;
    },
    'analysis-plan':async({payload,cwd,signal})=>{
      const p=await previews.load(payload,cwd);signal.throwIfAborted();
      if(payload.inputBudget!==undefined&&(!Number.isSafeInteger(payload.inputBudget)||payload.inputBudget<4000))throw problem('input','输入预算应为至少 4000 的安全整数（字节，非 token）');
      if(payload.strategy!==undefined&&!['full','single-request'].includes(payload.strategy))throw problem('input','未知分析策略');
      const selected=payload.route?generationRoute(payload.route,p):p.plan?.modelRoute??p.defaultRoute;
      const capacity=await modelCapacity(ctx.llm,selected);
      const inputBudget=payload.inputBudget??capacity.inputBudget;
      if(inputBudget>capacity.inputBudget)throw problem('model-capacity','输入预算超过当前模型容量估算，请使用自动预算或降低预算');
      const next=plan(p.snapshot,{inputBudget,strategy:payload.strategy??p.plan?.strategy??'full',capacity,...prepareOptions});
      next.capacity=capacity;next.modelRoute=selected?{provider:selected.provider,model:selected.model}:null;
      await assertSession(payload,cwd,signal);signal.throwIfAborted();previews.claim(payload,cwd);
      p.plan=next;p.completed=new Map();p.routeKey=null;
      return {analysisPlan:publicPlan(next),expiresAt:previewDeadline(p),defaultRoute:p.defaultRoute?{...p.defaultRoute}:null,defaultRouteError:p.defaultRouteError?{...p.defaultRouteError}:null};
    },
    generate:async({payload,cwd,signal,update,operation,width,background=false})=>{
      const p=await previews.load(payload,cwd);
      if(payload.sendToModel!==true)throw problem('consent-required','需要明确确认向所选模型发送源码');
      if(!p.plan||payload.planId!==p.plan.id)throw problem('plan-mismatch','分析计划已变化或不可用，请重新确认发送范围');
      const approvedPlan=p.plan;
      const route=generationRoute(payload.route,p),key=routeKey(route);
      if(background||approvedPlan.capacity?.source==='host-model'){
        if(!approvedPlan.modelRoute||routeKey(approvedPlan.modelRoute)!==key)throw problem('plan-mismatch','所选模型已变化，请更新分析计划并重新确认');
        const capacity=await waitForAdmission(AbortSignal.any([signal,AbortSignal.timeout(15000)]),()=>modelCapacity(ctx.llm,route));
        if(JSON.stringify(capacity)!==JSON.stringify(approvedPlan.capacity))throw problem('plan-mismatch','模型容量配置已变化，请更新分析计划并重新确认');
      }
      await assertSession(payload,cwd,signal);signal.throwIfAborted();previews.claim(payload,cwd);
      if(p.plan!==approvedPlan)throw problem('plan-mismatch','分析计划已变化，请重新确认');
      if(p.routeKey!==key){p.completed=new Map();p.routeKey=key;}
      signal.throwIfAborted();progress.authorize(operation);p.used=true;
      const concurrency=approvedPlan.strategy==='single-request'?1:width;
      let dispatched=false,admitting=0,latestProgress;
      const publish=()=>{
        if(!latestProgress)return;
        const waiting=Math.min(admitting,latestProgress.inFlight??0);
        update({...latestProgress,completed:p.completed.size,queued:(latestProgress.queued??0)+waiting,inFlight:(latestProgress.inFlight??0)-waiting,etaMs:waiting?null:(latestProgress.etaMs??null),concurrency});
      };
      const onProgress=value=>{latestProgress=value;publish();};
      // Keep the slot until the adapter iterator (including its cleanup) actually settles.
      // The analyzer may stop awaiting an uncooperative iterator well before that point.
      const llm={async *stream(input,{admissionSignal}={}){
        const admission=admissionSignal?AbortSignal.any([signal,admissionSignal]):signal;
        let release;
        admitting++;publish();
        try{
          release=await acquireModelSlot(route.provider,admission);
          const validate=AbortSignal.any([admission,AbortSignal.timeout(15000)]);
          if(background||approvedPlan.capacity?.source==='host-model'){
            const current=await waitForAdmission(validate,()=>modelCapacity(ctx.llm,route));
            if(JSON.stringify(current)!==JSON.stringify(approvedPlan.capacity))throw problem('plan-mismatch','模型容量配置已变化，请更新分析计划并重新确认');
          }
          await waitForAdmission(validate,()=>assertSession(payload,cwd,validate));validate.throwIfAborted();
          // Confirmed generation owns the frozen snapshot; ordinary preview TTL no longer applies.
          if(approvedPlan.strategy==='single-request'&&dispatched)throw problem('analysis-plan','单次摘要禁止隐式第二次模型请求；失败后须重新明确确认');
          dispatched=true;operation.dispatchCount++;
          admitting--;publish();
          try{yield* ctx.llm.stream({...input,maxTokens:approvedPlan.capacity?.outputTokens??input.maxTokens});}
          finally{admitting++;}
        }finally{release?.();admitting--;publish();}
      }};
      onProgress({phase:'analyzing',label:'正在分析固定快照；分片内部进度不可量化',completed:p.completed.size,total:approvedPlan.batches.length,queued:approvedPlan.batches.length-p.completed.size,inFlight:0,etaMs:null});
      try{
        const result=await analyze(llm,route,p.snapshot,{signal,plan:approvedPlan,completed:new Map(p.completed),concurrency,onProgress,...(reusePreparedPlan?{reusePreparedPlan}:{}),onBatchComplete(id,entry){
          p.completed.set(id,entry);publish();
        }});
        if(result.completed instanceof Map)for(const [id,entry]of result.completed)p.completed.set(id,entry);
        // Completed validated analysis is a server fact, separate from cancelled delivery.
        // Still recheck authoritative ownership without borrowing the delivery signal.
        await assertSession(payload,cwd,AbortSignal.timeout(15000));
        if(operation){operation.completedBatches=p.completed.size;operation.totalBatches=p.plan.batches.length;}
        const value={markdown:markdown(p.snapshot,result.markdown,route,{structured:true,evidenceManifest:plan===defaultAnalysisPlan||p.plan.strategy==='single-request'?p.plan.coverage:null}),coverage:result.coverage};
        // Publication and persistence are separate for background clients. Legacy callers
        // still receive the final save status in the original generate response.
        if(activeSaves>=SAVE_SLOT_LIMIT){
          value.savedReport={status:'failed',message:'报告已生成，但工作区保存通道繁忙，未发起保存。请下载报告，不要重新生成。'};
          progress.finish(operation,value);previews.discard(payload.previewId);return value;
        }
        activeSaves++;
        const persist=async()=>{
          try{return (await saveReport(cwd,value.markdown,{assertCurrent:()=>assertSession(payload,cwd,AbortSignal.timeout(15000))}))??failedSave();}
          catch{return failedSave();}
          finally{activeSaves--;}
        };
        if(background){
          value.savedReport={status:'pending'};
          progress.finish(operation,value);previews.discard(payload.previewId);
          void new Promise(resolve=>setImmediate(resolve)).then(persist).then(saved=>progress.saveFinished(operation,saved));
        }else{
          value.savedReport=await persist();progress.finish(operation,value);previews.discard(payload.previewId);
        }
        return value;
      }catch(error){
        if(error.completed instanceof Map)for(const [id,entry]of error.completed)p.completed.set(id,entry);
        operation.completedBatches=p.completed.size;operation.totalBatches=approvedPlan.batches.length;
        if(dispatched)p.resumeUntil=now()+RESUME_TTL;
        if(!error.code)error.code='code-report/analysis-incomplete';
        error.details={...error.details,coverage:error.coverage,completedBatches:p.completed.size,remainingBatches:approvedPlan.batches.length-p.completed.size,requiresConfirmation:true,...(p.resumeUntil?{previewId:payload.previewId,previewExpiresAt:previewDeadline(p)}:{})};
        throw error;
      }finally{p.used=false;}
    }
  };
  const startGenerate=async(payload,transportSignal)=>{
    transportSignal?.throwIfAborted();
    if(!payload||typeof payload!=='object')throw problem('input','无效请求');
    const request=structuredClone(payload);
    const cwd=await sessionCwd(ctx,request.sessionId,transportSignal);
    transportSignal?.throwIfAborted();
    if(request.backendInstanceId!==undefined&&request.backendInstanceId!==backendInstanceId)throw problem('backend-changed','后台实例已变化，旧预览和未完成分片不可复用；不会自动重新发送');
    const width=requestedConcurrency(request,'generate-start');
    const {operation,existing}=progress.begin(request.operationId,request.sessionId,cwd,'generate-start',operationFingerprint('generate-start',request,width));
    const acknowledgement=()=>({operationId:operation.id,status:TERMINAL_PHASES.includes(operation.value.phase)?operation.value.phase:'pending',execution:progress.execution(operation)});
    if(existing)return acknowledgement();
    if(active>=ACTIVE_LIMIT){
      progress.stop(operation,problem('busy','报告任务繁忙，请稍后重试'));
      return acknowledgement();
    }
    const controller=new AbortController();
    operation.controller=controller;active++;
    // The transport signal controls only admission, never the admitted job.
    void new Promise(resolve=>setImmediate(resolve)).then(async()=>{
      const signal=controller.signal;
      try{
        signal.throwIfAborted();previews.prune();
        await endpoints.generate({payload:request,cwd,signal,operation,width,background:true,update:value=>progress.update(operation,value)});
      }catch(error){
        progress.stop(operation,signal.aborted?problem('cancelled','已停止本地分析；远端处理与计费仍需核对',error.details??{}):error);
      }finally{active--;delete operation.controller;}
    });
    return acknowledgement();
  };
  return async(endpoint,payload,signal)=>{
    if(endpoint==='runtime-info')return respond(()=>({packageName:PACKAGE_NAME,runningVersion:RUNNING_VERSION,protocol:PROTOCOL_VERSION,backendInstanceId,capabilities:{asyncPreview:true,asyncGenerate:true,reportHistory:true}}));
    if(endpoint==='report-history-list'||endpoint==='report-history-open')return respond(async()=>{
      const cwd=await sessionCwd(ctx,payload?.sessionId,signal);
      const options={assertCurrent:()=>assertSession(payload,cwd,signal)};
      return endpoint==='report-history-list'?listWorkspaceReports(cwd,options):openWorkspaceReport(cwd,payload?.id,options);
    });
    if(endpoint==='configuration-load'||endpoint==='configuration-save')return respond(async()=>{
      const cwd=await sessionCwd(ctx,payload?.sessionId,signal);
      const options={signal,assertCurrent:()=>assertSession(payload,cwd,signal)};
      return endpoint==='configuration-load'?loadWorkspaceConfiguration(cwd,options):saveWorkspaceConfiguration(cwd,payload?.configuration,options);
    });
    if(endpoint==='preview-start')return respond(()=>startPreview(payload,signal));
    if(endpoint==='generate-start')return respond(()=>startGenerate(payload,signal));
    if(endpoint==='generate-cancel')return respond(()=>progress.cancelGenerate(payload,signal));
    if(endpoint==='preview-cancel')return respond(()=>progress.cancel(payload,signal,(previewId,sessionId)=>previews.release({previewId,sessionId},signal)));
    if(endpoint==='release-preview')return respond(()=>previews.release(payload,signal));
    if(endpoint==='progress')return respond(()=>progress.read(payload,signal));
    if(endpoint==='result')return respond(()=>progress.result(payload,signal));
    active++;let operation,width,value;
    try{
      // Large collections and many model batches have no arbitrary request deadline.
      // Caller cancellation remains authoritative (except validated delivery completion).
      signal=signal||new AbortController().signal;signal.throwIfAborted();previews.prune();
      if(!endpointNames.includes(endpoint)||!payload||typeof payload!=='object')throw problem('input','无效请求');
      const cwd=await sessionCwd(ctx,payload.sessionId,signal);signal.throwIfAborted();
      if(payload.operationId!==undefined||endpoint==='generate'){
        if(endpoint==='generate')width=requestedConcurrency(payload,endpoint);
        const fingerprint=operationFingerprint(endpoint,payload,width);
        const started=progress.begin(payload.operationId,payload.sessionId,cwd,endpoint,fingerprint);
        if(started.replay)return {ok:true,value:started.replay};
        operation=started.operation;
        if(endpoint==='generate'){
          operation.controller=new AbortController();
          signal=AbortSignal.any([signal,operation.controller.signal]);
        }
      }
      if(active>ACTIVE_LIMIT)throw problem('busy','报告任务繁忙，请稍后重试');
      const update=value=>progress.update(operation,value);
      value=await endpoints[endpoint]({payload,cwd,signal,update,operation,width});
      if(operation?.value.phase!=='completed')signal.throwIfAborted();
      update({phase:'completed',completed:1,total:1,label:'执行完成'});return {ok:true,value};
    }catch(error){
      if(endpoint==='preview'&&value?.previewId)await previews.discard(value.previewId);
      if(signal?.aborted){error=problem(signal.reason?.name==='TimeoutError'?'timeout':'cancelled','执行已取消或超时',error.details||{});}
      progress.stop(operation,error);
      if(operation)error.details={...error.details,execution:progress.execution(operation)};
      return failure(error);
    }finally{active--;if(operation)delete operation.controller;}
  };
}

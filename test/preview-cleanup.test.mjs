import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHandler} from '../src/host.mjs';

const route={provider:'fixture',model:'mock'};
const sessionId='preview-cleanup';
const largeDiff='x'.repeat(8*1024*1024);
const request=(title,large=true)=>({sessionId,request:{title,large}});
const plan=()=>({id:'fixture-plan',strategy:'single-request',batches:[{id:'one',evidenceIds:[],inputBytes:1}],coverage:{originalSourceBytes:largeDiff.length,fullManifestFiles:1,files:[]}});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function fixture(t,{writeSnapshot,...overrides}={}){
  const directory=await mkdtemp(path.join(os.tmpdir(),'dsh-preview-cleanup-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const sessions=new Map([[sessionId,{header:{cwd:directory}}]]);
  let clock=1000;
  const handler=createHandler({sessions,llm:{async *stream(){yield {type:'finish',reason:{kind:'stop'}};}}},{
    now:()=>clock,previewFiles:{directory,writeSnapshot},plan,saveReport:async()=>({status:'saved'}),
    capture:async(cwd,{title,large})=>({title,createdAt:'fixed',repositories:[{path:'.',type:'git',a:'a',b:'b',files:['api.js'],diff:large?largeDiff:'small',summary:'changed',diffHash:'fixture'}],context:[],limitations:[]}),
    ...overrides,
  });
  const files=()=>readdir(directory);
  const preview=async(title,large)=>{
    const reply=await handler('preview',request(title,large));
    assert.equal(reply.ok,true,JSON.stringify(reply.error));
    return reply.value;
  };
  const status=operationId=>handler('result',{sessionId,operationId});
  const generate=(value,operationId)=>handler('generate',{sessionId,operationId,previewId:value.previewId,planId:value.analysisPlan.id,sendToModel:true,route});
  const release=value=>handler('release-preview',{sessionId,previewId:value.previewId});
  const replan=value=>handler('analysis-plan',{sessionId,previewId:value.previewId});
  return {handler,files,preview,status,generate,release,replan,sessions,directory,setClock:value=>{clock=value;}};
}
async function eventually(check){
  for(let i=0;i<150;i++){const result=await check();if(result)return result;await delay(10);}
  throw new Error('fixture did not settle');
}

test('the 17th large snapshot removes both the oldest idle entry and its file',async t=>{
  const f=await fixture(t),oldest=await f.preview('oldest');
  const [oldFile]=await f.files();
  for(let i=2;i<=16;i++)await f.preview('preview-'+i);
  assert.equal((await f.files()).length,16);
  const newest=await f.preview('preview-17'),remaining=await f.files();
  assert.equal(remaining.length,16);assert.ok(!remaining.includes(oldFile));
  assert.equal((await f.replan(oldest)).error.code,'code-report/preview-expired');
  assert.equal((await f.replan(newest)).ok,true);
  assert.equal((await f.release(newest)).value.released,true);
  assert.equal((await f.files()).length,15);
});

test('capacity evicts ordinary previews before active and resumable snapshots',async t=>{
  const entered=deferred(),releaseActive=deferred();
  const f=await fixture(t,{analyze:async(llm,route,snapshot)=>{
    if(snapshot.title==='resumable'){for await(const chunk of llm.stream({})){}throw new Error('fixture interrupted');}
    entered.resolve();await releaseActive.promise;return {markdown:'待确认',coverage:{}};
  }});
  const resumable=await f.preview('resumable'),[resumeFile]=await f.files();
  assert.equal((await f.generate(resumable,'interrupted')).error.details.previewId,resumable.previewId);
  const active=await f.preview('active');
  const activeFile=(await f.files()).find(file=>file!==resumeFile);
  const ordinary=await f.preview('ordinary');
  const ordinaryFile=(await f.files()).find(file=>file!==resumeFile&&file!==activeFile);
  for(let i=0;i<13;i++)await f.preview('small-'+i,false);
  const running=f.generate(active,'active');
  try{
    await entered.promise;await f.preview('incoming',false);
    assert.deepEqual((await f.files()).sort(),[resumeFile,activeFile].sort());
    assert.equal((await f.replan(ordinary)).error.code,'code-report/preview-expired');
    assert.equal((await f.release(active)).error.code,'code-report/busy');
  }finally{releaseActive.resolve();await running;}
  assert.equal((await running).ok,true);
  assert.equal((await f.replan(resumable)).ok,true);
  assert.deepEqual(await eventually(async()=>{const files=await f.files();return files.length===1&&files;}),[resumeFile]);
  assert.equal((await f.release(resumable)).value.released,true);
  assert.deepEqual(await f.files(),[]);
});

test('expiry removes a disk snapshot and makes it unclaimable',async t=>{
  const f=await fixture(t),value=await f.preview('expires');
  assert.equal((await f.files()).length,1);f.setClock(value.expiresAt);
  assert.equal((await f.replan(value)).error.code,'code-report/preview-expired');
  await eventually(async()=>(await f.files()).length===0);
});

test('a partial write failure removes the created file before responding',async t=>{
  let wrote=false;
  const f=await fixture(t,{writeSnapshot:async file=>{await file.writeFile('partial snapshot');wrote=true;throw new Error('fixture write failed');}});
  const reply=await f.handler('preview',request('write-fails'));
  assert.equal(wrote,true);assert.equal(reply.error.message,'fixture write failed');
  assert.deepEqual(await f.files(),[]);
});

test('public rendering failure leaves no disk file and does not evict a valid preview',async t=>{
  let writes=0;
  const f=await fixture(t,{plan:s=>s.title==='render-fails'?{...plan(),batches:null}:plan(),writeSnapshot:async(file,json)=>{writes++;await file.writeFile(json,'utf8');}});
  const oldest=await f.preview('oldest'),[file]=await f.files();
  for(let i=0;i<15;i++)await f.preview('small-'+i,false);
  const reply=await f.handler('preview',request('render-fails'));
  assert.equal(reply.ok,false);assert.equal(writes,1);
  assert.deepEqual(await f.files(),[file]);
  assert.equal((await f.replan(oldest)).ok,true);
});

test('cancelled background capture removes staged bytes before recording its result',async t=>{
  const staged=deferred(),continueWrite=deferred();
  const f=await fixture(t,{writeSnapshot:async(file,json)=>{await file.writeFile(json,'utf8');staged.resolve();await continueWrite.promise;}});
  const operationId='cancel-during-write';
  assert.equal((await f.handler('preview-start',{...request('cancelled'),operationId})).ok,true);
  await staged.promise;
  try{
    const [file]=await f.files();assert.equal(JSON.parse(await readFile(path.join(f.directory,file),'utf8')).title,'cancelled');
    assert.equal((await f.handler('preview-cancel',{sessionId,operationId})).value.cancelled,true);
  }finally{continueWrite.resolve();}
  const status=await eventually(async()=>{const reply=await f.status(operationId);return reply.value?.status==='stopped'&&reply.value;});
  assert.equal(status.error.code,'code-report/cancelled');assert.deepEqual(await f.files(),[]);
});

test('legacy preview cannot publish a file after the owning session moves during its write',async t=>{
  const f=await fixture(t,{writeSnapshot:async(file,json)=>{await file.writeFile(json,'utf8');f.sessions.set(sessionId,{header:{cwd:path.join(f.directory,'changed')}});}});
  const reply=await f.handler('preview',request('session-moved'));
  assert.equal(reply.error.code,'code-report/session-changed');assert.deepEqual(await f.files(),[]);
});

test('background publication failure after registration discards the transferred file',async t=>{
  let wrote=false,checksAfterWrite=0;
  const f=await fixture(t,{writeSnapshot:async(file,json)=>{await file.writeFile(json,'utf8');wrote=true;}});
  const get=f.sessions.get.bind(f.sessions);
  f.sessions.get=id=>wrote&&++checksAfterWrite===2?{header:{cwd:path.join(f.directory,'changed')}}:get(id);
  const operationId='publication-fails';
  assert.equal((await f.handler('preview-start',{...request('publication-fails'),operationId})).ok,true);
  const status=await eventually(async()=>{const reply=await f.status(operationId);return reply.value?.status==='stopped'&&reply.value;});
  assert.equal(status.error.code,'code-report/session-changed');assert.deepEqual(await f.files(),[]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {apply,inject} from '../index.mjs';
import {createClientRpc} from '../src/client-rpc.mjs';
import {createHandler} from '../src/host.mjs';
import {readFileSync} from 'node:fs';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {saveWorkspaceReport} from '../src/workspace-report.mjs';
import {PACKAGE_NAME,PROTOCOL_VERSION} from '../src/protocol.mjs';
test('refs RPC forwards per-repository SSH directory unchanged',async()=>{
 let observed;
 const handler=createHandler({sessions:{get:()=>({header:{cwd:process.cwd()}})}},{refs:async(...args)=>{observed=args;return ['refs/heads/main'];}});
 const result=await handler('refs',{sessionId:'ssh-session',repositoryPath:'.',gitMode:'remote',gitRemote:'upstream',sshDirectory:'G:/SSH keys/.ssh'},new AbortController().signal);
 assert.equal(result.ok,true);assert.deepEqual(observed[3],{gitMode:'remote',gitRemote:'upstream',sshDirectory:'G:/SSH keys/.ssh'});
});
test('host registration declares webServer and registers route through plugin owner',async()=>{
 let handler,route;const allowed=new Set(inject);assert.ok(allowed.has('webServer'));
 const values={effect:fn=>fn(),webServer:{register(value){route=value;}},connection:{register(owner,channel,fn){handler=fn;return owner.effect(()=>owner.webServer.register({kind:'prefix',path:channel}));}}};
 const ctx=new Proxy(values,{get(target,key){if(key!=='effect'&&!allowed.has(key))throw new Error('cannot get property without inject: '+String(key));return target[key];}});apply(ctx);assert.equal(route.path,'/code-report-rpc');const result=await handler('runtime-info',{});assert.equal(result.ok,true);assert.equal(typeof result.value.runningVersion,'string');
});
test('split authentication binds the scoped RPC handler and rejects missing or guest identities',async()=>{
 let handler;
 apply({connection:{rpc:{handle(channel,fn){assert.equal(channel,'/code-report-rpc');handler=fn;}}}});
 for(const peer of [undefined,{}, {principal:{kind:'guest'}}]){
  const denied=await handler('runtime-info',{},undefined,peer);
  assert.equal(denied.error.code,'code-report/forbidden');
 }
 assert.equal((await handler('runtime-info',{},undefined,{principal:{kind:'owner'}})).ok,true);
});
test('all failed host endpoints satisfy strict Connection failure envelope',async()=>{
 const handler=createHandler({sessions:{get(){return undefined;}},sessionPersistence:{async stat(){return undefined;}}});
 const rpc=createClientRpc({rpc:{async call(channel,endpoint,payload){
  const wire=JSON.parse(JSON.stringify({type:'server-response',rpcId:'test',result:await handler(endpoint,payload)}));
  const failure=wire.result.error;
  assert.equal(wire.result.ok,false);assert.equal(typeof failure.code,'string');assert.equal(typeof failure.message,'string');assert.ok(failure.details&&typeof failure.details==='object'&&!Array.isArray(failure.details));
  return wire.result;
 }}});
 for(const endpoint of ['discover','preview','generate','progress','release-preview','report-history-list','report-history-open','invalid'])await assert.rejects(rpc(endpoint,{sessionId:'missing'}),/当前会话工作区不可用|无效请求/);
});
test('runtime identity is available without a workspace, but update checks are not an RPC',async()=>{
 const handler=createHandler({});
 const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
 const {ok,value}=await handler('runtime-info',{});
 assert.equal(ok,true);
 assert.equal(value.packageName,PACKAGE_NAME);assert.equal(value.runningVersion,version);assert.equal(value.protocol,PROTOCOL_VERSION);
 assert.deepEqual(value.capabilities,{asyncPreview:true,asyncGenerate:true,reportHistory:true});
 const removed=await handler('check-update',{});
 assert.equal(removed.ok,false);assert.match(removed.error.message,/无效请求/);
});
test('history endpoints bind the saved report to the session workspace',async t=>{
 const root=await mkdtemp(path.join(await realpath(os.tmpdir()),'report-history-rpc-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const a=path.join(root,'a'),b=path.join(root,'b');await mkdir(a);await mkdir(b);
 const saved=await saveWorkspaceReport(a,'# 工作区 A\n\n## 本次比较范围\n\n- 只在 A 中存在');
 let dispatches=0;const sessions=new Map([['a',{header:{cwd:a}}],['b',{header:{cwd:b}}]]);
 const handler=createHandler({sessions,llm:{stream(){dispatches++;throw Error('must not call model');}}});
 const listing=await handler('report-history-list',{sessionId:'a',cwd:b});
 assert.equal(listing.ok,true);assert.equal(listing.value.reports.length,1);
 const id=listing.value.reports[0].id;assert.equal(id,path.basename(saved.path));
 assert.deepEqual(Object.keys(listing.value.reports[0]).sort(),['id','savedAt','sizeBytes']);
 assert.match((await handler('report-history-open',{sessionId:'a',id})).value.markdown,/只在 A 中存在/);
 assert.deepEqual((await handler('report-history-list',{sessionId:'b',cwd:a})).value.reports,[]);
 assert.equal((await handler('report-history-open',{sessionId:'b',id,cwd:a})).ok,false);
 assert.equal((await handler('report-history-open',{sessionId:'a',id:'../'+id})).ok,false);
 assert.equal(dispatches,0);
});
test('client explains HTTP 405 and does not retry',async()=>{let calls=0;const rpc=createClientRpc({rpc:{async call(){calls++;throw new Error('transport failure for /code-report-rpc/runtime-info: HTTP 405');}}});await assert.rejects(rpc('runtime-info',{}),e=>/插件后台连接失败/.test(e.message)&&/HTTP 405/.test(e.message)&&/只刷新页面不会重载后台/.test(e.message));assert.equal(calls,1);});
test('client reports fetch interruption phase without retry or unsafe restart advice',async()=>{let calls=0;const rpc=createClientRpc({rpc:{async call(){calls++;throw new TypeError('Failed to fetch');}}});await assert.rejects(rpc('preview-start',{}),error=>/preview-start/.test(error.message)&&/尚未确认/.test(error.message)&&/不要直接重启/.test(error.message)&&error.cause?.message==='Failed to fetch');assert.equal(calls,1);});
test('client preserves application errors and cancellation',async()=>{const rpc=createClientRpc({rpc:{async call(){return {ok:false,error:{message:'SVN 版本无效'}};}}});await assert.rejects(rpc('preview',{}),/SVN 版本无效/);const ac=new AbortController();ac.abort();const error=new Error('cancelled');const cancelled=createClientRpc({rpc:{async call(){throw error;}}});await assert.rejects(cancelled('preview',{},ac.signal),e=>e===error);});

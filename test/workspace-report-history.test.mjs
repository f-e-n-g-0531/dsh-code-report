import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,realpath,symlink,link,rename,truncate,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {listWorkspaceReports as list,openWorkspaceReport as open,saveWorkspaceReport as save} from '../src/workspace-report.mjs';

const dirname='dsh-code-report-reports';
const idAt=(second='00',day='02')=>`release-report-2026-12-${day}T09-00-${second}.000Z-28bcad89-fd35-4c3e-85cf-253483078510.md`;
const folder=cwd=>path.join(cwd,dirname);
const safeError={code:'code-report/report-history',message:'无法读取当前会话的正式报告，请检查报告是否仍在原工作目录后重试'};

async function workspace(t,{createFolder=true}={}){
  const cwd=await realpath(await mkdtemp(path.join(tmpdir(),'workspace-report-history-')));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  if(createFolder)await mkdir(folder(cwd));
  return cwd;
}
async function makeLink(t,target,destination,type){
  try{await symlink(target,destination,type);return true;}
  catch(error){if(!['EPERM','EACCES','ENOTSUP'].includes(error.code))throw error;t.skip('links unavailable: '+error.code);return false;}
}
async function rejectSafely(promise){
  await assert.rejects(promise,error=>{
    assert.equal(error.code,safeError.code);assert.equal(error.message,safeError.message);
    assert.equal(error.cause,undefined);assert.doesNotMatch(JSON.stringify(error),/private-data|ENOENT|outside/);return true;
  });
}

test('lists newest formal reports with only metadata; opening is byte-exact and read-only',async t=>{
  const cwd=await workspace(t),reportDir=folder(cwd);
  const {path:saved}=await save(cwd,'# 标题\n\n## 改动内容\n\n熟悉的正式稿');
  const currentId=path.basename(saved);
  const before=await readFile(saved,'utf8');
  // Metadata for invalid UTF-8 can be listed without parsing any document.
  await writeFile(path.join(reportDir,idAt('35')),Buffer.from([255]));
  await writeFile(path.join(reportDir,idAt('01')),'older');
  await writeFile(path.join(reportDir,idAt('00','99')),'invalid date');
  await writeFile(path.join(reportDir,'arbitrary.md'),'private-data');
  await writeFile(path.join(reportDir,`.${currentId}.staging.tmp`),'partial');
  await mkdir(path.join(reportDir,idAt('36')));
  await writeFile(path.join(reportDir,idAt('36'),idAt('37')),'nested report');
  const filenames=await readdir(reportDir);
  const {reports}=await list(cwd);
  assert.deepEqual(reports.map(report=>report.id),[currentId,idAt('35'),idAt('01')].sort().reverse());
  assert.deepEqual(reports.find(report=>report.id===idAt('35')),{id:idAt('35'),savedAt:'2026-12-02T09:00:35.000Z',sizeBytes:1});
  assert.deepEqual((await list(cwd,{limit:2})).reports,reports.slice(0,2));
  assert.deepEqual(await open(cwd,currentId),{...reports.find(report=>report.id===currentId),markdown:before});
  await rejectSafely(open(cwd,idAt('35')));
  assert.equal(await readFile(saved,'utf8'),before);
  assert.deepEqual(await readdir(reportDir),filenames);
});

test('missing history is empty and no operation creates the report directory',async t=>{
  const cwd=await workspace(t,{createFolder:false});
  assert.deepEqual(await list(cwd),{reports:[]});
  await rejectSafely(open(cwd,idAt()));
  assert.deepEqual(await readdir(cwd),[]);
  await writeFile(folder(cwd),'private-data');
  await rejectSafely(list(cwd));
  await rejectSafely(open(cwd,idAt()));
});

test('rejects invalid roots, raw paths, and malformed or nonlocal identifiers',async t=>{
  const cwd=await workspace(t),outside=await workspace(t);
  await writeFile(path.join(folder(outside),idAt()),'private-data');
  for(const id of [null,{},'arbitrary.md','../'+idAt(),'..\\'+idAt(),path.join(folder(outside),idAt()),idAt()+'\n',idAt()+':stream',idAt().toUpperCase(),idAt()]){
    await rejectSafely(open(cwd,id));
  }
  for(const root of [null,'relative','bad\0path',path.join(cwd,'outside')]){
    await rejectSafely(list(root));
    await rejectSafely(open(root,idAt()));
  }
  for(const limit of [0,51,1.5,'3',Infinity])await rejectSafely(list(cwd,{limit}));
});

test('rejects linked workspace ancestors, report directories and dangling report directories',async t=>{
  const cwd=await workspace(t,{createFolder:false}),outside=await workspace(t);
  const alias=path.join(cwd,'alias'),type=process.platform==='win32'?'junction':'dir';
  if(!await makeLink(t,outside,alias,type))return;
  await rejectSafely(list(alias));
  await rejectSafely(open(alias,idAt()));
  await rejectSafely(list(path.join(alias,dirname)));
  await makeLink(t,folder(outside),folder(cwd),type);
  await rejectSafely(list(cwd));
  await rejectSafely(open(cwd,idAt()));
  await unlink(folder(cwd));
  await makeLink(t,path.join(outside,'missing'),folder(cwd),type);
  await rejectSafely(list(cwd));
});

test('neither lists nor opens hard links and symbolic links with valid report names',async t=>{
  const cwd=await workspace(t),outside=await workspace(t,{createFolder:false});
  const target=path.join(outside,'secret.md');
  await writeFile(target,'private-data');
  await link(target,path.join(folder(cwd),idAt('01')));
  await writeFile(path.join(folder(cwd),idAt('02')),'formal');
  assert.deepEqual((await list(cwd)).reports.map(report=>report.id),[idAt('02')]);
  await rejectSafely(open(cwd,idAt('01')));
  if(!await makeLink(t,target,path.join(folder(cwd),idAt('03')),'file'))return;
  assert.deepEqual((await list(cwd)).reports.map(report=>report.id),[idAt('02')]);
  await rejectSafely(open(cwd,idAt('03')));
});

test('open rechecks the session and refuses replacement or a changed/deleted file',async t=>{
  const cwd=await workspace(t),file=path.join(folder(cwd),idAt());
  for(const replace of [async()=>{await rename(file,file+'.old');await writeFile(file,'outside');},async()=>{await writeFile(file,'outside content');},async()=>unlink(file)]){
    await writeFile(file,'initial');
    let checked=0;
    await rejectSafely(open(cwd,idAt(),{assertCurrent:async()=>{if(++checked===2)await replace();}}));
    assert.equal(checked,2);
  }
  await writeFile(file,'formal');
  let checked=0;
  await rejectSafely(open(cwd,idAt(),{assertCurrent:async()=>{if(++checked===3)throw new Error('private-data '+cwd);}}));
  assert.equal(checked,3);
});

test('list rechecks the session and directory identity after scanning',async t=>{
  const cwd=await workspace(t);
  let checked=0;
  await rejectSafely(list(cwd,{assertCurrent:async()=>{if(++checked===2)throw new Error('private-data '+cwd);}}));
  assert.equal(checked,2);checked=0;
  await rejectSafely(list(cwd,{assertCurrent:async()=>{if(++checked===2){await rename(folder(cwd),folder(cwd)+'.old');await mkdir(folder(cwd));}}}));
  assert.equal(checked,2);
});

test('stays byte-bounded and returns a generic error for oversized reports',async t=>{
  const cwd=await workspace(t),file=path.join(folder(cwd),idAt());
  await writeFile(file,'private-data');
  await truncate(file,16*1024*1024+1);
  assert.deepEqual((await list(cwd)).reports.map(({id,sizeBytes})=>[id,sizeBytes]),[[idAt(),16*1024*1024+1]]);
  await rejectSafely(open(cwd,idAt()));
});

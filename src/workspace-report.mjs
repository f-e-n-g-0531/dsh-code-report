import path from 'node:path';
import {constants} from 'node:fs';
import {open,lstat,realpath,mkdir,link,unlink,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {reportDownloadText} from './report-export.mjs';

const directoryName='dsh-code-report-reports';
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const failure=()=>Object.assign(new Error('报告保存失败，请检查当前会话工作目录后重试'),{code:'code-report/report-save'});

// Check each component as well as the canonical result: resolving first alone
// would silently accept a symlink/junction supplied as the workspace root.
async function directory(target,options){
  const parsed=path.parse(target);let current=parsed.root;
  for(const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)){
    current=path.join(current,part);
    const stat=await lstat(current);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw failure();
  }
  const stat=await lstat(target,options),canonical=await realpath(target);
  if(!stat.isDirectory()||stat.isSymbolicLink()||path.relative(target,canonical)!=='')throw failure();
  return stat;
}

export async function saveWorkspaceReport(cwd,markdown,{assertCurrent=async()=>{}}={}){
  let handle,temp,published,owned,base,folder,baseStat,folderStat;
  async function checkDirectories(){
    if(!sameFile(baseStat,await directory(base))||!sameFile(folderStat,await directory(folder)))throw failure();
  }
  async function removeOwn(file){
    if(!file||!owned)return;
    await checkDirectories();
    const stat=await lstat(file);
    if(stat.isFile()&&!stat.isSymbolicLink()&&sameFile(stat,owned))await unlink(file);
  }
  try{
    if(typeof cwd!=='string'||!path.isAbsolute(cwd)||cwd.includes('\0')||typeof markdown!=='string')throw failure();
    await assertCurrent();
    base=path.resolve(cwd);baseStat=await directory(base);base=await realpath(base);
    folder=path.join(base,directoryName);
    if(path.relative(base,folder)!==directoryName)throw failure();
    try{await mkdir(folder,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    folderStat=await directory(folder);await checkDirectories();
    const filename='release-report-'+new Date().toISOString().replace(/:/g,'-')+'-'+randomUUID()+'.md';
    const target=path.join(folder,filename),candidate=path.join(folder,'.'+filename+'.'+randomUUID()+'.tmp');
    handle=await open(candidate,'wx',0o600);temp=candidate;owned=await handle.stat();
    if(!owned.isFile()||owned.nlink!==1)throw failure();
    await handle.writeFile(reportDownloadText(markdown,'analysis',{source:'internal'}),'utf8');
    await handle.sync();await handle.close();handle=null;
    await assertCurrent();await checkDirectories();
    const staged=await lstat(temp);
    if(!staged.isFile()||staged.isSymbolicLink()||staged.nlink!==1||!sameFile(staged,owned))throw failure();
    // A hard link publishes only complete, synced bytes and refuses ALL existing
    // destinations (including symlinks); unlike rename it cannot overwrite.
    await link(temp,target);published=target;
    await removeOwn(temp);temp=null;
    return {status:'saved',path:target};
  }catch{
    await handle?.close().catch(()=>{});handle=null;
    await removeOwn(published).catch(()=>{});
    await removeOwn(temp).catch(()=>{});
    // Never forward filesystem paths, report contents or callback exceptions.
    throw failure();
  }
}

const historyName=/^release-report-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md$/;
const maxHistoryItems=50;
const maxHistoryBytes=16*1024*1024;
const statIdentity={bigint:true};
const historyFailure=()=>Object.assign(new Error('无法读取当前会话的正式报告，请检查报告是否仍在原工作目录后重试'),{code:'code-report/report-history'});

function savedAt(id){
  if(typeof id!=='string')return null;
  const match=historyName.exec(id);
  if(!match||match[0]!==id)return null;
  const iso=match[1].replace(/T(\d{2})-(\d{2})-/,'T$1:$2:');
  const date=new Date(iso);
  return Number.isFinite(date.getTime())&&date.toISOString()===iso?iso:null;
}

async function historyDirectory(cwd){
  if(typeof cwd!=='string'||!path.isAbsolute(cwd)||cwd.includes('\0'))throw historyFailure();
  const base=path.resolve(cwd),baseStat=await directory(base,statIdentity);
  const folder=path.join(base,directoryName);
  let folderStat;
  try{folderStat=await directory(folder,statIdentity);}catch(error){if(error.code!=='ENOENT')throw error;}
  async function check(){
    if(!sameFile(baseStat,await directory(base,statIdentity)))throw historyFailure();
    if(folderStat&&!sameFile(folderStat,await directory(folder,statIdentity)))throw historyFailure();
  }
  await check();
  return {folder:folderStat?folder:null,check};
}

async function historyFile(file,id){
  const stat=await lstat(file,statIdentity);
  // Published reports have exactly one name after the writer unlinks its staging name.
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1n)return null;
  const canonical=await realpath(file);
  if(path.relative(file,canonical)!==''||path.basename(canonical)!==id)return null;
  return stat;
}

export async function listWorkspaceReports(cwd,options={}){
  try{
    const {limit=10,assertCurrent=async()=>{}}=options;
    if(!Number.isInteger(limit)||limit<1||limit>maxHistoryItems)throw historyFailure();
    await assertCurrent();
    const {folder,check}=await historyDirectory(cwd);
    const reports=[];
    if(folder){
      const names=(await readdir(folder,{withFileTypes:true}))
        .filter(entry=>entry.isFile()&&savedAt(entry.name))
        .map(entry=>entry.name).sort().reverse();
      for(const id of names){
        let stat;
        try{stat=await historyFile(path.join(folder,id),id);}catch(error){if(error.code!=='ENOENT')throw error;}
        if(!stat||stat.size>BigInt(Number.MAX_SAFE_INTEGER))continue;
        reports.push({id,savedAt:savedAt(id),sizeBytes:Number(stat.size)});
        if(reports.length===limit)break;
      }
    }
    await assertCurrent();await check();
    return {reports};
  }catch{throw historyFailure();}
}

function sameHistoryFile(expected,current){
  return current?.isFile()&&current.nlink===1n&&sameFile(expected,current)&&
    expected.size===current.size&&expected.mtimeNs===current.mtimeNs&&expected.ctimeNs===current.ctimeNs;
}

export async function openWorkspaceReport(cwd,id,options={}){
  let handle;
  try{
    const {assertCurrent=async()=>{}}=options;
    const timestamp=savedAt(id);
    if(!timestamp)throw historyFailure();
    await assertCurrent();
    const {folder,check}=await historyDirectory(cwd);
    if(!folder)throw historyFailure();
    const file=path.join(folder,id);
    const expected=await historyFile(file,id);
    if(!expected||expected.size>BigInt(maxHistoryBytes))throw historyFailure();
    await assertCurrent();await check();
    if(!sameHistoryFile(expected,await historyFile(file,id)))throw historyFailure();
    // Windows does not expose O_NOFOLLOW through Node. Verify path and opened
    // identity before reading on every platform; O_NONBLOCK avoids waiting on
    // a non-regular file swapped into the path on POSIX.
    handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    async function checkOpened(){
      await check();
      if(!sameHistoryFile(expected,await historyFile(file,id))||
        !sameHistoryFile(expected,await handle.stat(statIdentity)))throw historyFailure();
    }
    await checkOpened();
    const data=Buffer.alloc(Number(expected.size));
    for(let offset=0;offset<data.length;){
      const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
      if(!bytesRead)throw historyFailure();
      offset+=bytesRead;
    }
    await assertCurrent();await checkOpened();
    return {id,savedAt:timestamp,sizeBytes:data.length,markdown:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data)};
  }catch{throw historyFailure();}
  finally{await handle?.close().catch(()=>{});}
}

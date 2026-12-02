import React,{useEffect,useRef,useState} from 'react';
import LazyDetails from './LazyDetails.jsx';
import ReportDocument from './ReportDocument.jsx';

export default function ReportHistory({rpc,sessionId}){
 return <LazyDetails className="cr-report-history" summary="已保存的报告">{()=> <HistoryContents rpc={rpc} sessionId={sessionId}/>}</LazyDetails>;
}

function HistoryContents({rpc,sessionId}){
 const [reports,setReports]=useState(null),[selected,setSelected]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const request=useRef(null);
 async function load(id){
  request.current?.abort();
  const controller=new AbortController();request.current=controller;
  setBusy(true);setError('');setSelected(null);
  try{
   const value=await rpc(id?'report-history-open':'report-history-list',id?{sessionId,id}:{sessionId},controller.signal);
   if(controller.signal.aborted)return;
   if(id){
    if(value?.id!==id||typeof value.markdown!=='string')throw new Error('历史报告响应无效。');
    setSelected(value);
   }else{
    if(!Array.isArray(value?.reports))throw new Error('历史报告列表响应无效。');
    setReports(value.reports);
   }
  }catch(error){if(!controller.signal.aborted)setError(error.message);}
  finally{if(!controller.signal.aborted)setBusy(false);}
 }
 useEffect(()=>{void load();return()=>request.current?.abort();},[sessionId]);
 return <section aria-label="已保存的报告">
  <p className="cr-tip">仅打开当前工作区的正式稿，不改变当前草稿或任务，不调用模型。</p>
  <button type="button" disabled={busy} onClick={()=>void load()}>刷新报告列表</button>
  {busy&&<p role="status">正在读取已保存的报告…</p>}
  {error&&<p className="cr-error" role="alert">{error}</p>}
  {reports?.length===0&&<p>此工作区没有已保存的正式报告。</p>}
  {reports?.length>0&&<ul>{reports.map(item=><li key={item.id}><button type="button" disabled={busy} aria-label={'打开历史报告 '+item.savedAt+' '+item.id} onClick={()=>void load(item.id)}>打开报告 · {item.savedAt}</button> <small>{item.sizeBytes} 字节</small></li>)}</ul>}
  {selected&&<section aria-label="历史报告正文"><h3>历史报告 · {selected.savedAt}</h3><p className="cr-tip">这是已保存的正式稿，不是当前草稿的结果。</p><ReportDocument markdown={selected.markdown}/></section>}
 </section>;
}

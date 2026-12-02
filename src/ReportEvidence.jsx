import React, {useMemo, useState} from 'react';
import {readReportEvidence} from './report-evidence.mjs';

export default function ReportEvidence({markdown}) {
  const records = useMemo(() => readReportEvidence(markdown), [markdown]);
  const [selectedNumber, setSelectedNumber] = useState('');
  const selected = records.find(item => item.number === selectedNumber) ?? records[0];
  const location = selected?.location;
  const metadata = location && [
    ['仓库', location.repository], ['文件', location.file], ['证据类型', location.source],
    ['固定版本 A', location.a], ['固定版本 B', location.b], ['固定版本（上下文）', location.revision],
    ['UTF-16 字符偏移（非源码行号或字节）', location.start + '–' + location.end], ['差异块坐标', location.hunk],
  ];
  return <section className="cr-guide" aria-label="内部证据回查">
    <p className="cr-tip">按报告结论查找对应证据位置。此处不提供证据正文，也不会重新采集或发送证据。</p>
    {selected ? <>
      <label>正文引用 <select style={{maxWidth: '100%'}} value={selected.number} onChange={event => setSelectedNumber(event.target.value)}>
        {records.map(item => <option key={item.number} value={item.number}>
          [{item.number}] {item.relatedClaims[0] ?? '无可显示的结论摘录'}
        </option>)}
      </select></label>
      {selected.relatedClaims.length > 0 && <>
        <p>相关结论摘录（最多三条）</p>
        <ul>{selected.relatedClaims.map(text => <li key={text}><bdi style={{overflowWrap: 'anywhere'}}>{text}</bdi></li>)}</ul>
      </>}
      <p role="status">引用 [{selected.number}]：{metadata ? '已显示定位信息。' : '当前内部稿中未找到可靠定位信息。'}</p>
      {metadata && <ul aria-label="证据定位">
        {metadata.filter(([, value]) => value !== null).map(([label, value]) =>
          <li key={label}>{label}：<bdi style={{overflowWrap: 'anywhere'}}>{value}</bdi></li>)}
      </ul>}
    </> : <p role="status">当前报告没有可回查的正文引用。</p>}
  </section>;
}

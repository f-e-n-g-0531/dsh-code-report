import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeReport, createAnalysisPlan, markdown} from '../src/report.mjs';
import {reportDownloadText} from '../src/report-export.mjs';
import {markdownFence, markdownText} from '../src/markdown-text.mjs';
import {readReportEvidence} from '../src/report-evidence.mjs';
import {withDispositions} from './analysis-fixture.mjs';

const privateText = 'EVIDENCE_BODY_MUST_NOT_APPEAR';
const privateSignature = 'HUNK_CONTEXT_MUST_NOT_APPEAR';
const path = 'src/<svg onload=alert(1)>-&#60;😀.js';
const repo = 'G:\\repo / 带空格；项目';
const identity = {private: 'IDENTITY_MUST_NOT_APPEAR'};
const source = {title: '报告', createdAt: 'fixed', limitations: [], context: [
  {path: 'include/api.hpp', provenance: 'version-A', repository: repo, revision: 'aaaa', text: privateText},
], repositories: [{path: repo, type: 'git', a: 'aaaa', b: 'bbbb', files: [path], identity,
  diff: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@ ${privateSignature}\n-old\n+${privateText}\n`,
  summary: privateText, diffHash: 'hash',
}]};

async function produce(strategy) {
  const route = {provider: 'fixture', model: 'fixture'};
  const plan = createAnalysisPlan(source, {strategy});
  const fakeModel = {async *stream(input) {
    const {evidence} = JSON.parse(input.messages[0].content[0].text);
    const locators = evidence.filter(e => ['version-diff', 'version-A'].includes(e.provenance));
    if (strategy === 'single-request') locators.push(evidence.find(e => e.provenance === 'version-summary'));
    assert.ok(locators.length);
    const evidenceIds = locators.map(e => e.id);
    const output = {changes: [{text: '甲', evidenceIds}, {text: '乙', evidenceIds}], interfaces: [], impacts: [], qa: [], unknowns: []};
    const response = strategy === 'single-request' ? output : withDispositions(output, evidence);
    yield {type: 'text-delta', text: JSON.stringify(response)};
    yield {type: 'finish', reason: {kind: 'stop'}};
  }};
  const report = await analyzeReport(fakeModel, route, source, {plan});
  return markdown(source, report.markdown, route, {structured: true, evidenceManifest: plan.coverage});
}

for (const strategy of ['full', 'single-request']) test(`reads exact producer format (${strategy}) without exposing body or identity`, async () => {
  const internal = await produce(strategy);
  const refs = readReportEvidence(internal);
  assert.equal(refs.length, strategy === 'full' ? 2 : 3);
  assert.ok(refs.every(item => item.location));
  const diff = refs.find(item => item.location.source === '原始差异片段')?.location;
  assert.deepEqual(diff && {repo: diff.repository, path: diff.file, a: diff.a, b: diff.b, hunk: diff.hunk},
    {repo, path, a: 'aaaa', b: 'bbbb', hunk: strategy === 'full' ? null : '@@ -1 +1 @@'});
  // Full merges adjacent same-file header and hunk and does not report a hunk label.
  assert.ok(diff.start >= 0 && diff.end > diff.start);
  for (const {relatedClaims} of refs) assert.deepEqual(relatedClaims, ['甲', '乙']);
  const context = refs.find(item => item.location.source === 'A 端版本上下文')?.location;
  assert.equal(context?.revision, 'aaaa');
  assert.equal(context?.a, null);
  assert.equal(context?.file, 'include/api.hpp');
  assert.ok(internal.includes(privateText) || strategy === 'full');
  for (const token of [privateText, privateSignature, identity.private]) assert.ok(!JSON.stringify(refs).includes(token));
  assert.deepEqual(readReportEvidence(reportDownloadText(internal, 'analysis', {source: 'reader'})), []);
});

test('missing, malformed, duplicate and unmatched anchors fail closed', async () => {
  const internal = await produce('single-request');
  const target = '<a id="evidence-1"></a>';
  for (const variant of [internal.replace(target, ''), internal.replace(target, target + '\n' + target),
    internal.replace(/UTF-16 字符偏移（非源码行号\/字节）：\d+–\d+。/, 'UTF-16 字符偏移（非源码行号/字节）：99–1。'),
  ]) assert.equal(readReportEvidence(variant).find(item => item.number === '1').location, null);
  assert.deepEqual(readReportEvidence(''), []);
  assert.deepEqual(readReportEvidence('## 无引用\n- [1](#evidence-2)'), []);
  assert.deepEqual(readReportEvidence('## 改动内容\n- 仅有结论 [1](#evidence-1)'), [
    {number: '1', relatedClaims: ['仅有结论'], location: null},
  ]);
});

test('claim excerpts decode once as text, keep emoji intact and ignore fake source citations', () => {
  const safe = markdownText('<svg>&#60; [9](#evidence-9)');
  const long = '甲'.repeat(99) + '😀' + '乙';
  const internal = `## 改动内容\n- ${safe} [1](#evidence-1)\n- ${long} [1](#evidence-1)`;
  assert.deepEqual(readReportEvidence(internal), [{number: '1', relatedClaims: [
    '<svg>&#60; [9](#evidence-9)', '甲'.repeat(99) + '…',
  ], location: null}]);
});

test('fenced source, other appendix and uncited anchors do not become references', async () => {
  const internal = await produce('single-request');
  const fake = ['- [789](#evidence-789)', '<details>', '<summary>技术附录：证据与覆盖记录</summary>', '<a id="evidence-1"></a>', '</details>', '```', 'RAW_CODE'].join('\n');
  const text = markdownFence(fake, 'text') + '\n' + internal + '\n<details>\n<summary>其他</summary>\n- [9](#evidence-9)\n</details>';
  assert.deepEqual(readReportEvidence(text), readReportEvidence(internal));
  const nonAnalysis = '## 本次比较范围\n- PRIVATE_INVENTORY [712](#evidence-712)\n';
  assert.deepEqual(readReportEvidence(nonAnalysis + text), readReportEvidence(internal));
  assert.ok(internal.includes('<a id="evidence-4"></a>'));
  assert.ok(!readReportEvidence(internal).some(item => item.number === '4'));
});

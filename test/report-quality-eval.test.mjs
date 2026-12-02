import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createAnalysisPlan} from '../src/analysis.mjs';
import {createBlindPacket, loadSnapshot, scoreReview} from '../scripts/report-quality-eval.mjs';

const {expectedInterfaces} = JSON.parse(await readFile(new URL('./fixtures/report-quality-gold.json', import.meta.url), 'utf8'));
const fixtureHash = '0'.repeat(64);
const reports = {
  A: ['对外：repo-atlas ListTiles 修改并已保证兼容。', '对外：repo-desk ListTiles 修改。', 'QA：清理内部缓存。'].join('\n'),
  B: ['对外：repo-atlas ListTiles 签名修改，兼容性待确认。', '对外：repo-atlas 新增 RefreshTiles。',
    '候选：repo-desk 移除 ClearView，发布身份待确认。', 'QA：打开目录页并刷新，观察空列表状态提示。', '待补充：需要研发提供失败样例。'].join('\n')
};
const seed = 'example-only-01';
const assumption = {seed, reports, fixtureHash};

function annotated(packet) {
  const [old, falseClaim, vague] = reports.A.split('\n');
  const [changed, added, removed, executable, extra] = reports.B.split('\n');
  const claims = (index, anchor) => {
    const {repository, symbol, change, audience} = expectedInterfaces[index];
    return {repository, symbol, change, audience, anchor, reason: '复核所见陈述，暂不判真伪'};
  };
  const a = {reviewedAll: true, reviewSeconds: 120, interfaces: [claims(0, old),
    {...claims(0, falseClaim), repository: 'repo-desk'}], evidence: [
    {anchor: old, rating: 'insufficient', locator: 'repo-atlas/docs/sdk-contract.md', reason: '未承诺兼容性'},
    {anchor: falseClaim, rating: 'contradicted', locator: 'repo-desk/src/internal.h:8', reason: '内部符号不是公开 SDK'}
  ], qa: [{anchor: vague, rating: 'not-actionable', reason: '清理内部缓存应交研发'}]};
  const b = {reviewedAll: true, reviewSeconds: 90, interfaces: [claims(0, changed), claims(1, added), claims(2, removed)],
    evidence: [{anchor: changed, rating: 'supported', locator: 'repo-atlas/sdk/catalog.h:8', reason: '签名变化与 A/B 差异吻合'}],
    qa: [{anchor: executable, rating: 'actionable', reason: '有现有入口和可观察结果'},
      {anchor: extra, rating: 'needs-input', reason: '失败数据需研发提供'}]};
  return {schema: 1, packetId: packet.packetId, reviewer: 'reviewer-demo',
    candidates: Object.fromEntries(packet.candidates.map(({label, report}) => [label, report === reports.A ? a : b]))};
}

test('fixed synthetic repositories retain A/B declarations and publication evidence across real analysis batches', async () => {
  const {snapshot, inputBudget} = await loadSnapshot();
  const plan = createAnalysisPlan(snapshot, {inputBudget});
  assert.equal(snapshot.repositories.length, 2);
  assert.ok(plan.batches.length > 1);
  const match = (repository, part) => plan.batches.flatMap((batch, index) => batch.snapshot.evidence
    .filter(item => item.repository === repository && item.text?.includes(part)).map(() => index));
  const decl = new Set(match('repo-atlas', '+TileList ListTiles(CatalogId id, PageOptions options);'));
  const contract = match('repo-atlas', '对接方通过 ListTiles 查询图块目录');
  assert.ok(decl.size && contract.length && contract.every(index => !decl.has(index)), 'declaration and contract must be in separate batches');
  assert.ok(match('repo-desk', '+EXPORT_LOCAL TileList ListTiles').length);
  assert.ok(match('repo-desk', '-void ClearView').length);
  assert.ok(match('repo-atlas', '+RefreshStatus RefreshTiles').length);
});

test('opaque labels rerun deterministically, can swap, and disclose no coordinator metadata', () => {
  const packet = createBlindPacket(assumption);
  assert.deepEqual(packet, createBlindPacket(assumption));
  assert.deepEqual(Object.keys(packet), ['schema', 'fixtureHash', 'packetId', 'candidates']);
  assert.deepEqual(packet.candidates.map(({label}) => label), ['X', 'Y']);
  assert.ok(Array.from({length: 20}, (_, n) => createBlindPacket({...assumption, seed: 'blind-' + n}))
    .some(other => other.candidates[0].report !== packet.candidates[0].report && other.packetId !== packet.packetId));
});

test('human ratings count misses, false alarms, truth, QA executability and paired time separately', () => {
  const packet = createBlindPacket(assumption);
  const review = annotated(packet);
  const score = scoreReview({...assumption, expectedInterfaces, review});
  const {A, B} = score.results;
  assert.deepEqual(A.interfaces.missed.map(row => row.symbol), ['RefreshTiles', 'ClearView']);
  assert.equal(A.interfaces.falseAlarms[0].repository, 'repo-desk');
  assert.equal(A.interfaces.missRate, 2 / 3);
  assert.equal(A.interfaces.falseDiscoveryRate, 1 / 2);
  assert.equal(A.evidence.counts.contradicted, 1);
  assert.equal(A.evidence.counts.insufficient, 1);
  assert.equal(A.qa.rate, 0);
  assert.match(score.answerKeyHash, /^[0-9a-f]{64}$/u);
  assert.equal(B.interfaces.matched, 3);
  assert.equal(B.interfaces.missRate, 0);
  assert.equal(B.evidence.rate, 1);
  assert.equal(B.qa.rate, 1 / 2);
  assert.equal(score.reviewSecondsDeltaBMinusA, -30);
});

test('rejects stale packets, incomplete annotations, invented anchors and duplicates; empty ratings are not perfect', () => {
  const packet = createBlindPacket(assumption);
  const review = annotated(packet);
  const score = current => scoreReview({...assumption, expectedInterfaces, review: current});
  assert.throws(() => score({...review, packetId: 'other'}), /does not match/);
  assert.throws(() => scoreReview({...assumption, reports: {...reports, A: reports.A + 'edited'}, expectedInterfaces, review}), /does not match/);
  const candidate = review.candidates.X;
  candidate.reviewedAll = false;
  assert.throws(() => score(review), /complete the report/);
  candidate.reviewedAll = true;
  candidate.reviewSeconds = 0;
  assert.throws(() => score(review), /reviewSeconds/);
  candidate.reviewSeconds = 1;
  candidate.interfaces.push(candidate.interfaces[0]);
  assert.throws(() => score(review), /duplicate interface claim/);
  candidate.interfaces = [];
  candidate.evidence = [{anchor: 'invented', reason: 'reason', rating: 'supported', locator: 'file'}];
  assert.throws(() => score(review), /quote the report verbatim/);
  candidate.evidence = [];
  candidate.qa = [];
  const [result] = Object.values(score(review).results).filter(row => row.label === 'X');
  assert.equal(result.interfaces.missRate, 1);
  assert.equal(result.interfaces.falseDiscoveryRate, null);
  assert.equal(result.evidence.rate, null);
  assert.equal(result.qa.rate, null);
});

test('CLI creates a packet and scores it offline using UTF-8 files', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-quality-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const [a, b, review] = ['A.md', 'B.md', 'review.json'].map(name => join(temp, name));
  await Promise.all([writeFile(a, reports.A), writeFile(b, reports.B)]);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../scripts/report-quality-eval.mjs', import.meta.url)), ...args
  ], {encoding: 'utf8'}));
  assert.deepEqual(cli('snapshot'), await loadSnapshot());
  const packet = cli('blind', seed, a, b);
  await writeFile(review, '\uFEFF' + JSON.stringify(annotated(packet)));
  assert.equal(cli('score', seed, a, b, review).results.B.interfaces.matched, 3);
});

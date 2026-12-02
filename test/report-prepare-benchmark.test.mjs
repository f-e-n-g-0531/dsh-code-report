import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHandler} from '../src/host.mjs';
import {analyzeReport, createAnalysisPlan} from '../src/analysis.mjs';
import {evidenceHash} from '../src/evidence.mjs';
import {benchmarkReportPrepare, syntheticReportSnapshot} from '../scripts/benchmark-report-prepare.mjs';
import {withDispositions} from './analysis-fixture.mjs';

const route = {provider: 'offline', model: 'synthetic'};
const settings = {inputBudget: 64000, capacity: {inputBudget: 64000, outputTokens: 8192}};
const sections = {changes: [], interfaces: [], impacts: [], qa: [], unknowns: []};
const fixture = () => syntheticReportSnapshot({files: 8, linesPerFile: 40});
const diskRoundTrip = snapshot => JSON.parse(JSON.stringify(snapshot));

function recordingAdapter(requests) {
  return {async *stream(input) {
    requests.push(JSON.stringify(input));
    const payload = JSON.parse(input.messages[0].content[0].text);
    yield {type: 'text-delta', text: JSON.stringify(withDispositions(sections, payload.evidence))};
    yield {type: 'finish', reason: {kind: 'stop'}};
  }};
}

test('preparation benchmark records stage medians and never dispatches', async () => {
  const result = await benchmarkReportPrepare({cases: [{name: 'tiny', files: 2, linesPerFile: 12}], warmups: 1, samples: 2});
  assert.equal(result.modelRequests, 0);
  assert.equal(result.capturedSource, false);
  assert.equal(result.samples, 2);
  assert.equal(result.results.length, 1);
  const [fixtureResult] = result.results;
  assert.ok(fixtureResult.snapshotBytes > 0);
  assert.ok(fixtureResult.batches > 0);
  assert.deepEqual(Object.keys(fixtureResult.medianMs), ['readMs', 'parseMs', 'identityHashMs', 'replanMs', 'diskBaselineMs', 'memoryBaselineMs', 'diskReuseMs', 'memoryReuseMs']);
  assert.ok(Object.values(fixtureResult.medianMs).every(value => Number.isFinite(value) && value >= 0));
});

for (const strategy of ['full', 'single-request']) {
  test(`${strategy}: prepared generation preserves request bytes, checkpoints and report`, async () => {
    const source = fixture();
    source.publicApiPaths.push('synthetic/src/');
    const plan = createAnalysisPlan(source, {...settings, strategy, retainForGeneration: true});
    plan.capacity = {...settings.capacity}; // The host sets its own equivalent capacity and route.
    plan.modelRoute = route;
    const baselineRequests = [], reusedRequests = [];
    const reloaded = diskRoundTrip(source);
    const baseline = await analyzeReport(recordingAdapter(baselineRequests), route, reloaded, {plan});
    const reused = await analyzeReport(recordingAdapter(reusedRequests), route, reloaded, {plan, reusePreparedPlan: true});
    assert.ok(reusedRequests.length > 0);
    assert.deepEqual(reusedRequests, baselineRequests);
    reusedRequests.forEach((request, index) => assert.equal(evidenceHash(JSON.parse(request).messages[0].content[0].text), plan.batches[index].payloadHash));
    assert.deepEqual(reused, baseline);
    const resumed = await analyzeReport({stream() { assert.fail('completed plan must not dispatch'); }}, route, reloaded,
      {plan, reusePreparedPlan: true, completed: new Map(reused.completed)});
    assert.deepEqual(resumed, baseline);
  });
}

test('tampered snapshot or registered approval fails before progress and model dispatch', async () => {
  const source = fixture();
  const plan = createAnalysisPlan(source, {...settings, retainForGeneration: true});
  let progress = 0, dispatches = 0;
  const adapter = {stream() { dispatches++; throw new Error('Unexpected model dispatch'); }};
  const reuse = (snapshot, approval = plan) => analyzeReport(adapter, route, snapshot, {plan: approval, reusePreparedPlan: true, onProgress() { progress++; }});
  const altered = diskRoundTrip(source);
  altered.repositories[0].diff = altered.repositories[0].diff.replace('revised', 'changed');
  await assert.rejects(reuse(altered), {code: 'code-report/analysis-plan'});
  const changedMetadata = diskRoundTrip(source);
  changedMetadata.createdAt = 'tampered metadata';
  await assert.rejects(reuse(changedMetadata), {code: 'code-report/analysis-plan'});
  assert.throws(() => { plan.batches[0].snapshot.evidence[0].text = 'modified model evidence'; }, TypeError);
  plan.capacity = {...settings.capacity, outputTokens: 4096};
  await assert.rejects(reuse(source), {code: 'code-report/analysis-plan'});
  plan.capacity = settings.capacity;
  plan.batches = [...plan.batches];
  await assert.rejects(reuse(source), {code: 'code-report/analysis-plan'});
  assert.equal(progress, 0);
  assert.equal(dispatches, 0);
});

test('default host verifies a reloaded disk snapshot before dispatch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-prepare-test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const sessionId = 'offline-prepare';
  const source = {...fixture(), syntheticPadding: 'x'.repeat(8 * 1024 * 1024)};
  const requests = [];
  const sessions = new Map([[sessionId, {header: {cwd: directory}}]]);
  const handler = createHandler({sessions, llm: recordingAdapter(requests)}, {capture: async () => source, previewFiles: {directory},
    saveReport: async () => ({status: 'saved'})});
  const preview = () => handler('preview', {sessionId, request: {}});
  const generate = ({previewId, analysisPlan}, operationId) => handler('generate',
    {sessionId, previewId, operationId, planId: analysisPlan.id, sendToModel: true, route});
  const first = await preview();
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal((await readdir(directory)).length, 1);
  const success = await generate(first.value, 'matching-file');
  assert.equal(success.ok, true, JSON.stringify(success.error));
  assert.ok(requests.length > 0);
  const sent = requests.length;
  const second = await preview();
  assert.equal(second.ok, true, JSON.stringify(second.error));
  const [name, unexpected] = await readdir(directory);
  assert.ok(name && !unexpected);
  const path = join(directory, name);
  const altered = JSON.parse(await readFile(path, 'utf8'));
  altered.repositories[0].diff = altered.repositories[0].diff.replace('revised', 'changed');
  await writeFile(path, JSON.stringify(altered), 'utf8');
  const failure = await generate(second.value, 'changed-file');
  assert.equal(failure.error?.code, 'code-report/analysis-plan');
  assert.equal(requests.length, sent);
});

test('custom analyzer keeps the ordinary host plan and options', async () => {
  const sessionId = 'injected-analyzer';
  const sessions = new Map([[sessionId, {header: {cwd: tmpdir()}}]]);
  const handler = createHandler({sessions, llm: {}}, {capture: async () => fixture(), saveReport: async () => ({status: 'saved'}),
    async analyze(llm, selected, source, options) {
      assert.ok(!Object.hasOwn(options, 'reusePreparedPlan'));
      assert.ok(!Object.isFrozen(options.plan.batches));
      return {markdown: 'Synthetic hook output', coverage: {}};
    }});
  const preview = await handler('preview', {sessionId, request: {}});
  assert.equal(preview.ok, true, JSON.stringify(preview.error));
  const result = await handler('generate', {sessionId, operationId: 'ordinary-hook', previewId: preview.value.previewId,
    planId: preview.value.analysisPlan.id, sendToModel: true, route});
  assert.equal(result.ok, true, JSON.stringify(result.error));
});

test('unregistered plans and ordinary calls still reconstruct the model requests', async () => {
  const source = fixture();
  const plan = createAnalysisPlan(source, {...settings, retainForGeneration: true});
  const plain = {...plan, batches: []};
  const expected = [], ordinary = [], fallback = [];
  await analyzeReport(recordingAdapter(expected), route, source, {plan});
  await analyzeReport(recordingAdapter(fallback), route, source, {plan: plain, reusePreparedPlan: true});
  plan.batches = [];
  await analyzeReport(recordingAdapter(ordinary), route, source, {plan});
  assert.ok(expected.length > 0);
  assert.deepEqual(fallback, expected);
  assert.deepEqual(ordinary, expected);
});

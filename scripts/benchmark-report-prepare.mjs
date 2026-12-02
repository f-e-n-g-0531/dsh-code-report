import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {analyzeReport, createAnalysisPlan} from '../src/analysis.mjs';
import {evidenceHash, snapshotHash} from '../src/evidence.mjs';

export const REPORT_PREPARE_CASES = Object.freeze([
  Object.freeze({name: 'small', files: 8, linesPerFile: 40}),
  Object.freeze({name: 'medium', files: 64, linesPerFile: 128}),
  Object.freeze({name: 'spill-sized', files: 256, linesPerFile: 512}),
]);
const capacity = Object.freeze({inputBudget: 64000, outputTokens: 8192});
const options = Object.freeze({inputBudget: capacity.inputBudget, capacity});

export function syntheticReportSnapshot({files, linesPerFile}) {
  const paths = Array.from({length: files}, (_, index) => 'src/fixture-' + index + '.txt');
  const diff = paths.map((path, file) => {
    const rows = Array.from({length: linesPerFile}, (_, line) => {
      const label = 'synthetic-file-' + file + '-line-' + line + ' 内容🙂 \\t \"value\" ';
      return '-' + label + 'previous placeholder\r\n+' + label + 'revised placeholder\r\n';
    }).join('');
    return 'diff --git a/' + path + ' b/' + path + '\r\n--- a/' + path + '\r\n+++ b/' + path + '\r\n@@ -1,' + linesPerFile + ' +1,' + linesPerFile + ' @@\r\n' + rows;
  }).join('');
  const text = 'Synthetic integration note, no real source or credentials.\r\n';
  return {title: 'Synthetic preparation benchmark', createdAt: '2026-01-01T00:00:00Z', limitations: [], publicApiPaths: [],
    context: [{path: 'docs/fixture.txt', repository: 'synthetic', text, hash: evidenceHash(text)}],
    repositories: [{path: 'synthetic', type: 'git', a: 'a'.repeat(40), b: 'b'.repeat(40), requestedA: 'a', requestedB: 'b',
      files: paths, diff, diffHash: evidenceHash(diff), summary: 'Synthetic comparison'}]};
}

function median(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
}

export async function benchmarkReportPrepare({cases = REPORT_PREPARE_CASES, warmups = 2, samples = 7} = {}) {
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(warmups) || warmups < 0) throw new RangeError('Invalid sample count');
  const directory = await mkdtemp(join(tmpdir(), 'dsh-report-prepare-bench-'));
  const results = [];
  const stopBeforeDispatch = new Error('Benchmark stops before model dispatch');
  const route = {provider: 'offline', model: 'synthetic'};
  const outgoing = {stream() { throw new Error('Unexpected model dispatch'); }};
  try {
    for (const fixture of cases) {
      const snapshot = syntheticReportSnapshot(fixture);
      const json = JSON.stringify(snapshot);
      const file = join(directory, 'synthetic-snapshot.json');
      await writeFile(file, json, 'utf8');
      const approved = createAnalysisPlan(snapshot, {...options, retainForGeneration: true});
      const durations = {readMs: [], parseMs: [], identityHashMs: [], replanMs: [], diskBaselineMs: [], memoryBaselineMs: [],
        diskReuseMs: [], memoryReuseMs: []};
      for (let run = 0; run < warmups + samples; run++) {
        const start = performance.now();
        const raw = await readFile(file, 'utf8');
        const readEnd = performance.now();
        const loaded = JSON.parse(raw);
        const parseEnd = performance.now();
        const hash = snapshotHash(loaded);
        const hashEnd = performance.now();
        if (hash !== approved.snapshotHash) throw new Error('Synthetic fixture changed');
        const prepare = async reusePreparedPlan => {
          const started = performance.now();
          let elapsed;
          try {
            await analyzeReport(outgoing, route, loaded, {plan: approved, reusePreparedPlan, onProgress() {
              elapsed = performance.now() - started;
              throw stopBeforeDispatch;
            }});
            throw new Error('Analysis preparation did not stop before dispatch');
          } catch (error) {
            if (error !== stopBeforeDispatch) throw error;
          }
          return elapsed;
        };
        // Alternate order to reduce systematic warm-cache and JIT effects.
        const replan = !(run % 2) ? await prepare(false) : null;
        const reused = await prepare(true);
        const baseline = replan ?? await prepare(false);
        if (run < warmups) continue;
        durations.readMs.push(readEnd - start);
        durations.parseMs.push(parseEnd - readEnd);
        durations.identityHashMs.push(hashEnd - parseEnd);
        durations.replanMs.push(baseline);
        durations.diskBaselineMs.push(parseEnd - start + baseline);
        durations.memoryBaselineMs.push(baseline);
        durations.diskReuseMs.push(parseEnd - start + reused);
        durations.memoryReuseMs.push(reused);
      }
      results.push({...fixture, snapshotBytes: Buffer.byteLength(json), batches: approved.batches.length,
        medianMs: Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, median(value)]))});
    }
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
  return {node: process.version, warmups, samples, capturedSource: false, modelRequests: 0,
    notes: 'Synthetic UTF-8 snapshots only; read includes decode, repeated reads may hit OS cache. Baseline replanning and verified reuse both end at the initial analyzing progress callback (before dispatch). Replanning already hashes; the isolated identity hash is not added to either total. Totals are medians of per-run sums.', results};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(await benchmarkReportPrepare(), null, 2) + '\n');
}

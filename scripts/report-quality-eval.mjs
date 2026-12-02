import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const labels = ['X', 'Y'];
const versions = ['A', 'B'];
const changes = ['added', 'removed', 'modified', 'other'];
const audiences = ['public-sdk', 'sdk-candidate', 'unspecified'];
const evidenceRatings = ['supported', 'contradicted', 'insufficient', 'missing'];
const qaRatings = ['actionable', 'needs-input', 'not-actionable'];
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const digest = value => sha256(JSON.stringify(value));
const fixtureUrl = name => new URL('../test/fixtures/report-quality-' + name + '.json', import.meta.url);
const json = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const canonical = value => typeof value === 'string' && value === value.trim() && value.length > 0;
const identity = row => JSON.stringify([row.repository, row.symbol, row.change, row.audience]);

export async function loadSnapshot() {
  const {schema, inputBudget, snapshot} = await json(fixtureUrl('snapshot'));
  check(schema === 1, 'Unsupported snapshot schema');
  return {inputBudget, snapshot: {...snapshot, repositories: snapshot.repositories.map(({diffLines, ...repo}) => ({
    ...repo, diff: diffLines.join('\n')
  }))}};
}

// The seed is kept by the coordinator; report text is never rewritten or executed.
function pairing(seed) {
  check(text(seed), 'A private pairing seed is required');
  return parseInt(sha256(seed).slice(0, 2), 16) % 2 ? ['B', 'A'] : versions;
}

export function createBlindPacket({seed, reports, fixtureHash}) {
  check(object(reports) && versions.every(version => text(reports[version])), 'Both reports must be nonempty text');
  check(typeof fixtureHash === 'string' && /^[0-9a-f]{64}$/u.test(fixtureHash), 'Invalid fixture hash');
  const order = pairing(seed);
  const candidates = labels.map((label, index) => ({label, report: reports[order[index]]}));
  return {schema: 1, fixtureHash, packetId: digest([1, fixtureHash, candidates]), candidates};
}

function validateInterface(row, label) {
  check(object(row) && canonical(row.repository) && canonical(row.symbol) && changes.includes(row.change)
    && audiences.includes(row.audience), label + ': invalid interface identity');
}

function validateAnchor(row, label, report) {
  check(object(row) && text(row.anchor) && report.includes(row.anchor), label + ': anchor must quote the report verbatim');
  check(text(row.reason), label + ': give a review reason');
}

function scoreRatings(rows, ratings, label, report, sources = false) {
  check(Array.isArray(rows), label + ': expected a ratings array');
  const seen = new Set();
  const counts = Object.fromEntries(ratings.map(rating => [rating, 0]));
  for (const [index, row] of rows.entries()) {
    const item = label + ' #' + (index + 1);
    validateAnchor(row, item, report);
    check(ratings.includes(row.rating), item + ': invalid rating');
    if (sources) {
      check(row.rating === 'missing' ? row.locator === null : text(row.locator), item + ': provide a source locator, or use null for missing');
    }
    check(!seen.has(row.anchor), item + ': duplicate rating anchor');
    seen.add(row.anchor);
    counts[row.rating]++;
  }
  return {total: rows.length, counts, rate: rows.length ? counts[ratings[0]] / rows.length : null};
}

function scoreCandidate(review, candidate, gold) {
  const {label, report} = candidate;
  check(object(review) && review.reviewedAll === true, label + ': complete the report review before scoring');
  check(Number.isSafeInteger(review.reviewSeconds) && review.reviewSeconds > 0, label + ': positive human reviewSeconds required');
  check(Array.isArray(review.interfaces), label + ': expected an interface inventory');
  const claims = new Map();
  for (const [index, row] of review.interfaces.entries()) {
    const item = label + ' interface #' + (index + 1);
    validateAnchor(row, item, report);
    validateInterface(row, item);
    const key = identity(row);
    check(!claims.has(key), item + ': duplicate interface claim; merge repeats before scoring');
    claims.set(key, row);
  }
  const missed = [...gold].filter(([key]) => !claims.has(key)).map(([, row]) => row);
  const falseAlarms = [...claims].filter(([key]) => !gold.has(key)).map(([, row]) => row);
  const matched = claims.size - falseAlarms.length;
  return {label, interfaces: {matched, expected: gold.size, reported: claims.size, missed, falseAlarms,
    missRate: missed.length / gold.size, falseDiscoveryRate: claims.size ? falseAlarms.length / claims.size : null},
  evidence: scoreRatings(review.evidence, evidenceRatings, label + ' evidence', report, true),
  qa: scoreRatings(review.qa, qaRatings, label + ' QA', report), reviewSeconds: review.reviewSeconds};
}

export function scoreReview({seed, reports, fixtureHash, expectedInterfaces, review}) {
  const packet = createBlindPacket({seed, reports, fixtureHash});
  check(object(review) && review.schema === 1 && review.packetId === packet.packetId, 'Review does not match this blind packet');
  check(canonical(review.reviewer), 'An anonymous reviewer identifier is required');
  check(object(review.candidates) && Object.keys(review.candidates).length === labels.length, 'Review must include X and Y only');
  check(Array.isArray(expectedInterfaces) && expectedInterfaces.length > 0, 'Nonempty interface answer key required');
  const gold = new Map();
  for (const row of expectedInterfaces) {
    validateInterface(row, 'Answer key');
    check(!gold.has(identity(row)), 'Duplicate answer key row');
    gold.set(identity(row), row);
  }
  const candidates = packet.candidates.map(candidate => scoreCandidate(review.candidates[candidate.label], candidate, gold));
  const order = pairing(seed);
  const results = Object.fromEntries(versions.map(version => [version, candidates[order.indexOf(version)]]));
  return {schema: 1, fixtureHash, answerKeyHash: digest(expectedInterfaces), packetId: packet.packetId, reviewer: review.reviewer, results,
    reviewSecondsDeltaBMinusA: results.B.reviewSeconds - results.A.reviewSeconds};
}

const usage = [
  'node scripts/report-quality-eval.mjs snapshot',
  'node scripts/report-quality-eval.mjs blind <private-seed> <A.md> <B.md>',
  'node scripts/report-quality-eval.mjs score <private-seed> <A.md> <B.md> <review.json>'
].join('\n');

async function main([command, ...args]) {
  if (command === '--help' && args.length === 0) return process.stdout.write(usage + '\n');
  check((command === 'snapshot' && args.length === 0) || (command === 'blind' && args.length === 3)
    || (command === 'score' && args.length === 4), usage);
  const bundle = await loadSnapshot();
  const fixtureHash = digest(bundle);
  let result = bundle;
  if (command !== 'snapshot') {
    const [seed, pathA, pathB, reviewPath] = args;
    const [A, B] = await Promise.all([readFile(pathA, 'utf8'), readFile(pathB, 'utf8')]);
    const input = {seed, reports: {A, B}, fixtureHash};
    if (command === 'blind') result = createBlindPacket(input);
    else {
      const [gold, review] = await Promise.all([json(fixtureUrl('gold')), json(reviewPath)]);
      check(gold.schema === 1, 'Unsupported answer key schema');
      result = scoreReview({...input, expectedInterfaces: gold.expectedInterfaces, review});
    }
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}

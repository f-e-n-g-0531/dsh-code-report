// Only the two program-generated analysis appendices carry locator records.
const fullSummary = '<summary>技术附录：分片覆盖与证据索引</summary>';
const singleSummary = '<summary>技术附录：证据与覆盖记录</summary>';
const anchor = /^<a id="evidence-([1-9][0-9]*)"><\/a>$/;
const citation = /(?<![!\\])\[([1-9][0-9]*)\]\(#evidence-\1\)/g;
const fields = new Set(['repository', 'file', 'a', 'b', 'revision', 'provenance', 'hunk']);
const analysisHeadings = new Set(['## 改动内容', '## 对外接口变更', '## 影响范围', '## QA 测试范围', '## 未知和待确认']);
const offsetLabel = 'UTF-16 字符偏移（非源码行号/字节）';
const fullLine = /^- e-[a-f0-9]{32}：(.+?) \/ (.*?)；(version-diff|version-summary|current-workspace|version-A|version-B|context)；(.*)$/;
const fullOffsets = new RegExp('；(?:原始 diff|合成范围摘要（独立 source）|原始上下文) ' + offsetLabel + ' ([0-9]+)–([0-9]+)(?:；(.*))?$');
const singleOffsets = new RegExp('^' + offsetLabel + '：([0-9]+)–([0-9]+)。$');

// Decode only a single layer of the producer's numeric escaping, after parsing.
// React receives text only; controls/bidi escapes remain visible as literal text.
function plain(value) {
  if (!value || value === '未知') return null;
  return value.replace(/&#([0-9]+);/g, (entity, digits) => {
    const code = Number(digits);
    return code >= 32 && code <= 126 ? String.fromCharCode(code) : entity;
  });
}

function offsets(start, end) {
  const from = Number(start), to = Number(end);
  return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from <= to ? {start: from, end: to} : null;
}

function locator(record, range) {
  if (!range) return null;
  // A hunk heading can contain a source-derived function signature. Keep only coordinates.
  const hunk = /^(?:@@ -[0-9]+(?:,[0-9]+)? \+[0-9]+(?:,[0-9]+)? @@|## -[0-9]+(?:,[0-9]+)? \+[0-9]+(?:,[0-9]+)? ##)/.exec(plain(record.hunk) ?? '')?.[0] ?? null;
  const source = {
    'version-diff': '原始差异片段', 'version-summary': '合成范围摘要（不是原始差异或上下文）',
    'current-workspace': '当前工作区上下文（不是历史版本）', context: '上下文',
    'version-A': 'A 端版本上下文', 'version-B': 'B 端版本上下文',
  };
  return {repository: plain(record.repository), file: plain(record.file), a: plain(record.a), b: plain(record.b),
    revision: plain(record.revision), source: Object.hasOwn(source, record.provenance) ? source[record.provenance] : null, hunk, ...range};
}

function fullLocator(line) {
  // Match offsets from the right: source metadata is allowed to contain punctuation.
  const position = fullOffsets.exec(line);
  if (!position) return null;
  const prefix = line.slice(0, position.index);
  // The full format is delimiter-separated and these Unicode delimiters are not escaped.
  // A source label that duplicates protocol markers makes the location ambiguous.
  if ([...prefix.matchAll(/；(?:version-diff|version-summary|current-workspace|version-A|version-B|context)(?=；|$)/g)].length !== 1 ||
      /；(?:原始 diff|合成范围摘要（独立 source）|原始上下文) UTF-16 /.test(position[3] ?? '')) return null;
  const match = fullLine.exec(prefix + '；');
  if (!match) return null;
  const [, repository, file, provenance, rest] = match;
  const fixed = rest.replace(/；?仓库身份 .*$/u, '').replace(/；$/, '');
  const endpoint = /^固定端点 (.+) → (.+)$/u.exec(fixed);
  const revision = /^固定版本 (.+)$/u.exec(fixed)?.[1];
  // The producer's separators are not escaped inside source names. Do not guess if an endpoint pair is ambiguous.
  const unambiguous = endpoint && !endpoint[1].includes(' → ');
  return locator({repository, file, provenance, a: unambiguous ? endpoint[1] : null, b: unambiguous ? endpoint[2] : null, revision, hunk: position[3]}, offsets(position[1], position[2]));
}

/** Project current internal Markdown to cited numbers, brief claim excerpts and optional locators. */
export function readReportEvidence(markdown) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const claims = new Map(), records = new Map();
  let appendix = null, formatSeen = false, inAnalysis = false, pending = null, fence = null, depth = 0, previous = '';
  const finish = () => {
    if (!pending) return;
    const {number, data} = pending;
    const location = appendix === 'full' ? pending.location : pending.heading && pending.bodyStarted && !pending.invalid ? locator(data, pending.range) : null;
    // Conflicting anchors must not silently select one source over another.
    records.set(number, records.has(number) ? null : (location ?? null));
    pending = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = open[1];
      if (pending && appendix === 'single') pending.bodyStarted = true;
      previous = '';
      continue;
    }
    if (line === '<details>') {
      depth++;
    } else if (line === '</details>') {
      if (depth === 1 && appendix) { finish(); appendix = null; }
      depth = Math.max(0, depth - 1);
    } else if (depth === 1 && previous === '<details>' && (line === fullSummary || line === singleSummary)) {
      appendix = line === fullSummary ? 'full' : 'single';
      formatSeen = true;
    } else if (appendix && depth === 1) {
      const target = anchor.exec(line);
      if (target) {
        finish();
        const number = target[1];
        if (claims.has(number)) pending = {number, data: Object.create(null)};
      } else if (pending && line) {
        if (appendix === 'full' && !pending.read) {
          pending.location = fullLocator(line);
          pending.read = true;
        } else if (appendix === 'single' && !pending.bodyStarted) {
          if (!pending.heading) {
            pending.heading = line.startsWith('#### [' + pending.number + '] ');
            if (!pending.heading) pending.invalid = true;
          } else if (!pending.range) {
            const match = singleOffsets.exec(line);
            pending.range = match && offsets(match[1], match[2]);
            if (!pending.range) pending.invalid = true;
          } else {
            const field = /^- (\w+)：(.*)$/.exec(line);
            if (field && fields.has(field[1])) {
              if (Object.hasOwn(pending.data, field[1])) pending.invalid = true;
              pending.data[field[1]] = field[2];
            }
          }
        }
      }
    } else if (!formatSeen && depth === 0 && /^#{1,2} /.test(line)) {
      inAnalysis = analysisHeadings.has(line);
    } else if (!formatSeen && depth === 0 && inAnalysis && /^ {0,3}- /.test(line)) {
      // Raw claim text is escaped by both renderers; fixed links appear as a list-line suffix.
      const suffix = /(?: \[[1-9][0-9]*\]\(#evidence-[1-9][0-9]*\))+$/.exec(line);
      if (suffix) {
        const claim = plain(line.slice(0, suffix.index).replace(/^ {0,3}- /, '').trim());
        const excerpt = claim && claim.length > 100 ? claim.slice(0, 100).replace(/[\ud800-\udbff]$/, '') + '…' : claim;
        for (const match of suffix[0].matchAll(citation)) {
          const number = match[1];
          if (!claims.has(number)) claims.set(number, []);
          const related = claims.get(number);
          if (excerpt && related.length < 3 && !related.includes(excerpt)) related.push(excerpt);
        }
      }
    }
    previous = line;
  }
  return [...claims].map(([number, relatedClaims]) => ({number, relatedClaims, location: records.get(number) ?? null}));
}

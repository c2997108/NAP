import { mapParallel } from './parallel.mjs';
import { fastq } from './sequence.mjs';

// Each job starts a fresh WASM instance and indexes the same references.
// Avoid paying that cost for tiny inputs; never split an individual read.
const targetReads = 1400;
export function mappingRanges(readCount, limit) {
  const count = Math.min(limit, Math.ceil(readCount / targetReads));
  return Array.from({ length: count }, (_, i) => ({
    start: Math.floor(i * readCount / count),
    end: Math.floor((i + 1) * readCount / count),
  }));
}

function samHeader(text) {
  let offset = 0;
  while (text[offset] === '@' && /^@(HD|SQ|RG|PG|CO)\t/.test(text.slice(offset, offset + 4))) {
    const end = text.indexOf('\n', offset);
    if (end < 0) throw Error('minimap2 の SAM ヘッダーが不完全です。');
    offset = end + 1;
  }
  return text.slice(0, offset);
}

// All jobs use identical command lines and references. Keep one header and
// original read order before the single sort, including supplementary rows.
export function joinSam(parts) {
  if (parts.length === 1) return parts[0];
  const header = samHeader(parts[0]);
  return parts.map((text, i) => {
    if (!header || samHeader(text) !== header || text.length === header.length) {
      throw Error('minimap2 の分割結果が空か、SAM ヘッダーが一致しません。');
    }
    const body = i ? text.slice(header.length) : text;
    return i < parts.length - 1 && !body.endsWith('\n') ? body + '\n' : body;
  }).join('');
}

export async function mapReads(reads, reference, run, {
  schedule, limit = 1, signal, onProgress = () => {}, warn = () => {},
} = {}) {
  const ranges = mappingRanges(reads.length, schedule ? limit : 1);
  const budget = { limit: ranges.length };
  let completed = 0, processed = 0;
  const report = () => onProgress(processed / reads.length, completed, ranges.length);
  report();
  const parts = await mapParallel(ranges, ranges.length, async ({ start, end }, index, taskSignal) => {
    // Serialize the input only after the coordinator grants a shared slot.
    const work = async () => {
      const batch = ranges.length === 1 ? reads : reads.slice(start, end);
      const { stdout } = await run('minimap2', ['-ax', 'map-ont', '-t', '1', 'ref.fa', 'reads.fq'], {
        files: { 'ref.fa': reference, 'reads.fq': fastq(batch) }, signal: taskSignal,
      });
      return stdout;
    };
    const result = schedule ? await schedule(work, taskSignal, 'minimap2') : await work();
    taskSignal.throwIfAborted();
    completed++;
    processed += end - start;
    report();
    return result;
  }, {
    signal, budget,
    onMemoryPressure: ({ index, limit }) => warn('メモリー不足のため minimap2 の分割 ' + (index + 1) + ' を並列上限 ' + limit + ' で再試行します。'),
  });
  return { sam: joinSam(parts), batches: parts.length, retries: budget.memoryRetries };
}

import { outputBlob } from '../../shared/output-blob.mjs';
import { encodeSequence, globalIdentity } from './global-identity.mjs';
import { fisherPattern } from './fisher-pattern.mjs';

export const RAW_COUNT_TABLE = 'all.cnt.seq.qual.txt';
export const CLUSTERED_COUNT_TABLE = 'all.cnt.seq.qual.clust.txt';
export const CLUSTERED_WORKBOOK = 'all.cnt.seq.qual.clust.xlsx';
export const CLUSTER_DECISIONS = 'all.cnt.seq.qual.decisions.tsv';

const decisionColumns = [
  'representative_id', 'candidate_id', 'representative_total', 'candidate_total',
  'representative_test_total', 'candidate_test_total', 'aligned_matches', 'alignment_length', 'gap_columns',
  'sequence_identity_pct', 'min_identity_pct', 'p_value', 'p_value_method', 'simulation_replicates', 'alpha', 'decision',
];
const sum = counts => counts.reduce((total, count) => total + count, 0);

function apportionCounts(rows, samples) {
  const counts = rows.map(row => row.counts.map(Math.floor));
  for (let sample = 0; sample < samples; sample++) {
    let total = 0, assigned = 0;
    const remainders = [];
    for (const [i, row] of rows.entries()) {
      const raw = row.counts[sample], integer = counts[i][sample];
      total += raw;
      assigned += integer;
      if (raw > integer) remainders.push({ i, fraction: raw - integer });
    }
    const floor = Math.floor(total);
    const rounded = total - floor === .5 ? floor + floor % 2 : Math.round(total);
    remainders.sort((a, b) => b.fraction - a.fraction);
    for (let i = 0; i < rounded - assigned; i++) counts[remainders[i].i][sample]++;
  }
  return counts;
}

export async function clusterAbundance(rows, samples, { minIdentity, alpha, signal, onProgress = () => {} }) {
  const summary = { applied: samples >= 2, inputRows: rows.length, clusters: rows.length, mergedRows: 0, exactTests: 0, simulatedTests: 0 };
  if (!summary.applied) return { rows, summary };
  const testCounts = apportionCounts(rows, samples);
  const testTotals = testCounts.map(sum);
  const sequences = rows.map(row => encodeSequence(row.seq, row.id));
  const totals = rows.map(row => sum(row.counts));
  let remaining = rows.map((_, i) => i).sort((a, b) => totals[b] - totals[a]);
  let seed = 1;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  let processed = 0, timestamp = performance.now();
  const checkpoint = async () => {
    signal?.throwIfAborted();
    if (performance.now() - timestamp >= 100) {
      onProgress(processed, rows.length);
      await new Promise(resolve => setTimeout(resolve, 0));
      timestamp = performance.now();
      signal?.throwIfAborted();
    }
  };
  const clustered = [], blocks = [];
  let lines = [decisionColumns.join('\t') + '\n'];
  const record = (representative, candidate, { matches, length, gaps }, test, decision) => {
    lines.push([
      rows[representative].id, rows[candidate].id, totals[representative], totals[candidate],
      testTotals[representative], testTotals[candidate], matches, length, gaps, 100 * matches / length,
      minIdentity, test?.pValue ?? 'NA', test?.method ?? 'NA', test?.replicates ?? 'NA', alpha, decision,
    ].join('\t') + '\n');
    if (lines.length >= 1024) {
      blocks.push(outputBlob([lines.join('')]));
      lines = [];
    }
  };
  while (remaining.length) {
    await checkpoint();
    const representative = remaining[0], row = rows[representative];
    const counts = [...row.counts], pending = [];
    const length = sequences[representative].length;
    record(representative, representative, { matches: length, length, gaps: 0 }, null, 'representative');
    for (let i = 1; i < remaining.length; i++) {
      const candidate = remaining[i];
      const alignment = await globalIdentity(sequences[representative], sequences[candidate], checkpoint);
      let test, decision = 'low_identity';
      if (100 * alignment.matches >= minIdentity * alignment.length) {
        try {
          test = await fisherPattern(testCounts[representative], testCounts[candidate], { alpha, random, checkpoint });
        } catch (error) {
          signal?.throwIfAborted();
          throw Error(`${row.id} / ${rows[candidate].id}: ${error.message}`, { cause: error });
        }
        if (test?.method === 'exact') summary.exactTests++;
        if (test?.method === 'monte_carlo') summary.simulatedTests++;
        decision = !test ? 'no_test' : test.pValue >= alpha ? 'merge' : 'keep';
      }
      record(representative, candidate, alignment, test, decision);
      if (decision === 'merge') {
        for (let sample = 0; sample < samples; sample++) counts[sample] += rows[candidate].counts[sample];
      } else pending.push(candidate);
    }
    clustered.push({ ...row, counts, total: sum(counts) });
    processed = rows.length - pending.length;
    remaining = pending;
  }
  summary.clusters = clustered.length;
  summary.mergedRows = rows.length - clustered.length;
  return { rows: clustered, summary, decisions: outputBlob([...blocks, lines.join('')]) };
}

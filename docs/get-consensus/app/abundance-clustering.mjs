import { outputBlob } from '../../shared/output-blob.mjs';
import { encodeSequence } from './global-identity.mjs';
import { finishFisherPattern } from './fisher-pattern.mjs';
import { prepareAbundanceComparison } from './abundance-comparison.mjs';
import { AbundancePool } from './abundance-pool.mjs';
import { mapParallel } from './parallel.mjs';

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

export async function clusterAbundance(rows, samples, {
  minIdentity, alpha, signal, parallelLimit = 1, onProgress = () => {}, onWorkerFallback = () => {}, onMemoryPressure = () => {},
}) {
  const summary = { applied: samples >= 2, inputRows: rows.length, clusters: rows.length, mergedRows: 0, exactTests: 0, simulatedTests: 0 };
  const limit = typeof Worker === 'function' && summary.applied ? Math.max(1, Math.min(parallelLimit, rows.length - 1)) : 1;
  const execution = { limit, peak: 0, effectiveLimit: limit, memoryRetries: 0, fallback: false };
  if (!summary.applied) return { rows, summary, execution };
  const testCounts = apportionCounts(rows, samples);
  const testTotals = testCounts.map(sum);
  const sequences = rows.map(row => encodeSequence(row.seq, row.id));
  const totals = rows.map(row => sum(row.counts));
  let remaining = rows.map((_, i) => i).sort((a, b) => totals[b] - totals[a]);
  let pool = limit > 1 ? new AbundancePool() : null;
  const budget = { limit, memoryRetries: 0 };
  const preparation = new AbortController();
  const preparing = new Set();
  const abortPreparation = () => preparation.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abortPreparation, { once: true });
  let seed = 1;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  let processed = 0, preparedCandidates = 0, decidedCandidates = 0, totalCandidates = 0, activeWorkers = 0;
  let monteCarlo = false, localComparison = false;
  let lastYield = performance.now(), lastReport = -Infinity;
  const reportProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    onProgress(processed, rows.length, {
      preparedCandidates, decidedCandidates, totalCandidates, activeWorkers,
      workerLimit: Math.min(budget.limit, totalCandidates), monteCarlo, localComparison,
    });
  };
  const checkpoint = async () => {
    signal?.throwIfAborted();
    if (performance.now() - lastYield >= 100) {
      reportProgress();
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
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
  const comparison = (representative, candidate) => ({
    representative: sequences[representative], candidate: sequences[candidate],
    countsA: testCounts[representative], countsB: testCounts[candidate], minIdentity,
  });
  const prepareWindow = (representative, candidates) => {
    if (!pool || budget.limit < 2 || candidates.length < 2) return { candidates, finished: Promise.resolve() };
    const workerPool = pool, readers = [];
    const results = candidates.map(() => new Promise(resolve => readers.push(resolve)));
    const finished = mapParallel(candidates, budget.limit, async (candidate, index, taskSignal) => {
      const compared = await workerPool.run(comparison(representative, candidate), taskSignal);
      preparedCandidates++;
      readers[index](compared);
    }, {
      signal: preparation.signal, budget, onMemoryPressure,
      onState: state => {
        workerPool.trim(budget.limit);
        activeWorkers = state.active.length;
        reportProgress(state.completed === 0 && activeWorkers === state.limit);
      },
    }).catch(error => {
      if (preparation.signal.aborted) return;
      // Completed comparisons can still be committed in order. Prepare the
      // unresolved comparisons locally without changing the RNG or outputs.
      execution.peak = workerPool.peak;
      execution.fallback = true;
      workerPool.dispose();
      pool = null;
      budget.limit = 1;
      onWorkerFallback(error);
    }).finally(() => {
      activeWorkers = 0;
      for (const resolve of readers) resolve(undefined);
      preparing.delete(finished);
      reportProgress();
    });
    preparing.add(finished);
    return { candidates, results, finished };
  };
  try {
    while (remaining.length) {
      await checkpoint();
      const representative = remaining[0], row = rows[representative];
      const counts = [...row.counts], pending = [];
      const length = sequences[representative].length;
      record(representative, representative, { matches: length, length, gaps: 0 }, null, 'representative');
      totalCandidates = remaining.length - 1;
      preparedCandidates = decidedCandidates = 0;
      if (totalCandidates) reportProgress();
      const startWindow = from => prepareWindow(representative, remaining.slice(from, from + budget.limit * 4));
      let from = 1, window = totalCandidates ? startWindow(from) : null;
      while (window) {
        const { candidates, results, finished } = window;
        const nextFrom = from + candidates.length;
        // One prefetched window can prepare while we commit the current one.
        // A window only gets the slots released by its predecessor.
        const nextWindow = finished.then(() => nextFrom < remaining.length && !preparation.signal.aborted ? startWindow(nextFrom) : null);
        for (const [index, candidate] of candidates.entries()) {
          let alignment, test, decision = 'low_identity';
          try {
            let compared = await results?.[index];
            signal?.throwIfAborted();
            if (!compared) {
              localComparison = true;
              compared = await prepareAbundanceComparison(comparison(representative, candidate), checkpoint);
              localComparison = false;
              preparedCandidates++;
            }
            alignment = compared.alignment;
            if (compared.passesIdentity) {
              // One shared random stream advances only in the historical order.
              monteCarlo = compared.test?.method === 'monte_carlo';
              if (monteCarlo) reportProgress(true);
              test = await finishFisherPattern(compared.test, { alpha, random, checkpoint });
              monteCarlo = false;
              if (test?.method === 'exact') summary.exactTests++;
              if (test?.method === 'monte_carlo') summary.simulatedTests++;
              decision = !test ? 'no_test' : test.pValue >= alpha ? 'merge' : 'keep';
            }
          } catch (error) {
            signal?.throwIfAborted();
            throw Error(`${row.id} / ${rows[candidate].id}: ${error.message}`, { cause: error });
          }
          record(representative, candidate, alignment, test, decision);
          if (decision === 'merge') {
            for (let sample = 0; sample < samples; sample++) counts[sample] += rows[candidate].counts[sample];
          } else pending.push(candidate);
          decidedCandidates++;
          await checkpoint();
        }
        from = nextFrom;
        window = await nextWindow;
      }
      clustered.push({ ...row, counts, total: sum(counts) });
      processed = rows.length - pending.length;
      remaining = pending;
    }
    summary.clusters = clustered.length;
    summary.mergedRows = rows.length - clustered.length;
    execution.effectiveLimit = budget.limit;
    execution.memoryRetries = budget.memoryRetries;
    if (pool) execution.peak = pool.peak;
    return { rows: clustered, summary, decisions: outputBlob([...blocks, lines.join('')]), execution };
  } finally {
    preparation.abort();
    await Promise.allSettled(preparing);
    pool?.dispose();
    signal?.removeEventListener('abort', abortPreparation);
  }
}

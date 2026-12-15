import { outputBlob } from '../../shared/output-blob.mjs';
import { encodeSequence } from './global-identity.mjs';
import { compareAbundance } from './abundance-comparison.mjs';
import { AbundancePool } from './abundance-pool.mjs';
import { mapParallel } from './parallel.mjs';
import { isMemoryAllocationError } from './memory.mjs';

export const RAW_COUNT_TABLE = 'all.cnt.seq.qual.txt';
export const CLUSTERED_COUNT_TABLE = 'all.cnt.seq.qual.clust.txt';
export const CLUSTERED_WORKBOOK = 'all.cnt.seq.qual.clust.xlsx';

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
  minIdentity, alpha, signal, parallelLimit = 1, recordDecisions = true, onProgress = () => {}, onWorkerFallback = () => {}, onMemoryPressure = () => {},
}) {
  const summary = { applied: samples >= 2, inputRows: rows.length, clusters: rows.length, mergedRows: 0, exactTests: 0, simulatedTests: 0 };
  const limit = typeof Worker === 'function' && summary.applied ? Math.max(1, Math.min(parallelLimit, rows.length - 1)) : 1;
  const execution = { limit, peak: 0, effectiveLimit: limit, memoryRetries: 0, fallback: false };
  if (!summary.applied) return { rows, summary, execution };
  const testCounts = apportionCounts(rows, samples);
  const testTotals = recordDecisions ? testCounts.map(sum) : null;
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
  let processed = 0, preparedCandidates = 0, decidedCandidates = 0, totalCandidates = 0, activeWorkers = 0;
  let monteCarlo = false, monteCarloWorkers = 0, localComparison = false;
  let lastYield = performance.now(), lastReport = -Infinity;
  const reportProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    onProgress(processed, rows.length, {
      preparedCandidates, decidedCandidates, totalCandidates, activeWorkers,
      workerLimit: totalCandidates ? budget.limit : 0, monteCarlo, monteCarloWorkers, localComparison,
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
  let lines = recordDecisions ? [decisionColumns.join('\t') + '\n'] : null;
  const record = recordDecisions ? (representative, candidate, { matches, length, gaps }, test, decision) => {
    lines.push([
      rows[representative].id, rows[candidate].id, totals[representative], totals[candidate],
      testTotals[representative], testTotals[candidate], matches, length, gaps, 100 * matches / length,
      minIdentity, test?.pValue ?? 'NA', test?.method ?? 'NA', test?.replicates ?? 'NA', alpha, decision,
    ].join('\t') + '\n');
    if (lines.length >= 1024) {
      blocks.push(outputBlob([lines.join('')]));
      lines = [];
    }
  } : null;
  const comparison = (representative, candidate) => ({
    representative: sequences[representative], candidate: sequences[candidate],
    countsA: testCounts[representative], countsB: testCounts[candidate], minIdentity, alpha,
    representativeIndex: representative, candidateIndex: candidate,
  });
  const runOnWorker = async (workerPool, representative, candidate, taskSignal) => {
    activeWorkers++;
    reportProgress(activeWorkers === budget.limit);
    let simulating = false;
    try {
      return await workerPool.run(comparison(representative, candidate), taskSignal, () => {
        simulating = true;
        monteCarloWorkers++;
        reportProgress(true);
      });
    } finally {
      if (simulating) monteCarloWorkers--;
      activeWorkers--;
    }
  };
  let lookahead = null;
  try {
    while (remaining.length) {
      await checkpoint();
      const representative = remaining[0], row = rows[representative];
      const counts = [...row.counts], pending = [], absorbed = new Set();
      const cached = lookahead?.representative === representative ? lookahead.entries : null;
      let nextLookahead = null;
      const length = sequences[representative].length;
      record?.(representative, representative, { matches: length, length, gaps: 0 }, null, 'representative');
      totalCandidates = remaining.length - 1;
      preparedCandidates = decidedCandidates = 0;
      if (totalCandidates) reportProgress();
      const candidates = remaining.slice(1);
      const workerPool = candidates.length && budget.limit > 1 ? pool : null;
      const required = [];
      const results = workerPool ? candidates.map(candidate => {
        const result = cached?.get(candidate)?.result;
        if (result) preparedCandidates++;
        if (result) return Promise.resolve(result);
        return new Promise(resolve => required.push({ candidate, resolve }));
      }) : null;
      // Give the current representative all its jobs first. Once the queue
      // holds only running jobs, spare slots can compare the next candidates.
      const speculativeCount = workerPool ? Math.min(budget.limit - 1, Math.max(0, totalCandidates - 1)) : 0;
      const jobs = [...required, ...Array.from({ length: speculativeCount }, (_, index) => ({ speculativeIndex: index }))];
      const finished = workerPool && mapParallel(jobs, budget.limit, async (job, _, taskSignal) => {
        if (job.resolve) {
          const compared = await runOnWorker(workerPool, representative, job.candidate, taskSignal);
          preparedCandidates++;
          job.resolve(compared);
          return;
        }
        if (!nextLookahead) {
          const first = pending.length ? remaining.indexOf(pending[0]) : 1 + decidedCandidates;
          const next = [];
          for (let index = first + 1; index < remaining.length && next.length < speculativeCount; index++) {
            if (!absorbed.has(remaining[index])) next.push(remaining[index]);
          }
          nextLookahead = { representative: remaining[first], candidates: next, entries: new Map() };
        }
        const next = nextLookahead.representative, candidate = nextLookahead.candidates[job.speculativeIndex];
        if (candidate === undefined || absorbed.has(next) || absorbed.has(candidate)) return;
        const controller = new AbortController();
        const cancel = () => controller.abort(taskSignal.reason);
        const entry = { controller, result: undefined };
        nextLookahead.entries.set(candidate, entry);
        taskSignal.addEventListener('abort', cancel, { once: true });
        if (taskSignal.aborted) cancel();
        try {
          entry.result = await runOnWorker(workerPool, next, candidate, controller.signal);
        } catch (error) {
          nextLookahead.entries.delete(candidate);
          // A speculative job can exhaust the same worker pool as a required
          // one. Recheck membership above on retry, since it may be absorbed.
          if (!controller.signal.aborted && isMemoryAllocationError(error)) throw error;
          // Other speculative failures can wait until this pair is required.
        } finally {
          taskSignal.removeEventListener('abort', cancel);
        }
      }, {
        signal: preparation.signal, budget, onMemoryPressure,
        onState: () => { workerPool.trim(budget.limit); reportProgress(); },
      }).catch(error => {
        if (preparation.signal.aborted) return;
        execution.peak = workerPool.peak;
        execution.fallback = true;
        workerPool.dispose();
        pool = null;
        budget.limit = 1;
        onWorkerFallback(error);
      }).finally(() => {
        for (const job of required) job.resolve(undefined);
        preparing.delete(finished);
        reportProgress();
      });
      if (finished) preparing.add(finished);
      for (const [index, candidate] of candidates.entries()) {
        let alignment, test, decision = 'low_identity';
        try {
          let compared = results ? await results[index] : cached?.get(candidate)?.result;
          if (compared && !results) preparedCandidates++;
          signal?.throwIfAborted();
          if (!compared) {
            localComparison = true;
            compared = await compareAbundance(comparison(representative, candidate), checkpoint, () => {
              monteCarlo = true;
              reportProgress(true);
            });
            localComparison = monteCarlo = false;
            preparedCandidates++;
          }
          alignment = compared.alignment;
          if (compared.passesIdentity) {
            test = compared.test;
            if (test?.method === 'exact') summary.exactTests++;
            if (test?.method === 'monte_carlo') summary.simulatedTests++;
            decision = !test ? 'no_test' : test.pValue >= alpha ? 'merge' : 'keep';
          }
        } catch (error) {
          signal?.throwIfAborted();
          throw Error(`${row.id} / ${rows[candidate].id}: ${error.message}`, { cause: error });
        }
        record?.(representative, candidate, alignment, test, decision);
        if (decision === 'merge') {
          for (let sample = 0; sample < samples; sample++) counts[sample] += rows[candidate].counts[sample];
          absorbed.add(candidate);
          if (nextLookahead?.representative === candidate) {
            for (const entry of nextLookahead.entries.values()) entry.controller.abort();
            nextLookahead.entries.clear();
          } else if (nextLookahead?.entries.has(candidate)) {
            nextLookahead.entries.get(candidate).controller.abort();
            nextLookahead.entries.delete(candidate);
          }
        } else pending.push(candidate);
        decidedCandidates++;
        await checkpoint();
      }
      await finished;
      lookahead = nextLookahead;
      clustered.push({ ...row, counts, total: sum(counts) });
      processed = rows.length - pending.length;
      remaining = pending;
    }
    summary.clusters = clustered.length;
    summary.mergedRows = rows.length - clustered.length;
    execution.effectiveLimit = budget.limit;
    execution.memoryRetries = budget.memoryRetries;
    if (pool) execution.peak = pool.peak;
    return { rows: clustered, summary, decisions: recordDecisions ? outputBlob([...blocks, lines.join('')]) : undefined, execution };
  } finally {
    preparation.abort();
    await Promise.allSettled(preparing);
    pool?.dispose();
    signal?.removeEventListener('abort', abortPreparation);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { clusterAbundance } from '../public/get-consensus/app/abundance-clustering.mjs';
import { prepareAbundanceComparison } from '../public/get-consensus/app/abundance-comparison.mjs';

test('abundance progress reports active workers and completed comparisons during the first representative', async t => {
  const sequence = 'ACGT'.repeat(30);
  const rows = Array.from({ length: 12 }, (_, index) => {
    const count = 20 - index;
    return { id: `reference_${index + 1}`, seq: sequence, qual: 'I'.repeat(sequence.length), counts: [count, count], total: count * 2 };
  });
  const options = { minIdentity: 90, alpha: .01 };
  const baseline = await clusterAbundance(rows, 2, options);
  const previousWorker = globalThis.Worker;
  const finished = [];
  const progress = [];
  let openWorkers = 0;

  globalThis.Worker = class {
    constructor() { openWorkers++; }
    postMessage(payload) {
      const candidate = payload.countsB[0];
      const work = async () => {
        const result = await prepareAbundanceComparison(payload);
        finished.push(candidate);
        this.onmessage?.({ data: { result } });
      };
      if (candidate === 19) this.timer = setTimeout(work, 30);
      else queueMicrotask(work);
    }
    terminate() {
      clearTimeout(this.timer);
      openWorkers--;
    }
  };
  t.after(() => {
    if (previousWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = previousWorker;
  });

  const result = await clusterAbundance(rows, 2, {
    ...options,
    parallelLimit: 2,
    onProgress: (processed, total, details) => progress.push({ processed, total, ...details }),
  });

  assert.equal(result.execution.peak, 2);
  assert.equal(openWorkers, 0);
  assert.notEqual(finished[0], 19, 'The first candidate completes after a later candidate');
  assert.ok(progress.some(record => record.processed === 0 && record.totalCandidates === 11 && record.activeWorkers === 2));
  assert.ok(progress.some(record => record.processed === 0 && record.totalCandidates === 11 && record.preparedCandidates > 0));
  assert.ok(progress.every(record => record.decidedCandidates <= record.preparedCandidates && record.preparedCandidates <= record.totalCandidates));
  assert.deepEqual(result.rows, baseline.rows);
  assert.equal(await result.decisions.text(), await baseline.decisions.text());
});

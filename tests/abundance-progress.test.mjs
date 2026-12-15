import test from 'node:test';
import assert from 'node:assert/strict';
import { clusterAbundance } from '../public/get-consensus/app/abundance-clustering.mjs';
import { compareAbundance } from '../public/get-consensus/app/abundance-comparison.mjs';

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
        const result = await compareAbundance(payload);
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

for (const [name, counts, reused, failAhead] of [
  ['discards speculative results for absorbed rows', [[20, 20], [12, 12], [10, 10]], false],
  ['reuses speculative results for surviving rows', [[20, 0], [0, 12], [0, 10]], true],
  ['backs off on speculative allocation failure and skips absorbed rows on retry', [[20, 20], [12, 12], [10, 10]], false, true],
]) {
  test(`abundance clustering ${name}`, async t => {
    const rows = counts.map((rowCounts, index) => ({ id: String(index), seq: 'ACGT'.repeat(20), counts: rowCounts }));
    const options = { minIdentity: 90, alpha: .01 };
    const baseline = await clusterAbundance(rows, 2, options);
    const previousWorker = globalThis.Worker;
    const started = [], completed = [];
    let releaseFirst, liveWorkers = 0;

    globalThis.Worker = class {
      constructor() { liveWorkers++; }
      postMessage(payload) {
        const pair = `${payload.representativeIndex}:${payload.candidateIndex}`;
        started.push(pair);
        const compare = async () => {
          if (failAhead && pair === '1:2') {
            this.onmessage?.({ data: { error: {message:'Array buffer allocation failed'} } });
            queueMicrotask(releaseFirst);
            return;
          }
          const result = await compareAbundance(payload);
          completed.push(pair);
          this.onmessage?.({ data: { result } });
          if (pair === '1:2') queueMicrotask(releaseFirst);
        };
        if (pair === '0:1') releaseFirst = compare;
        else queueMicrotask(compare);
      }
      terminate() { liveWorkers--; }
    };
    t.after(() => {
      if (previousWorker === undefined) delete globalThis.Worker;
      else globalThis.Worker = previousWorker;
    });

    const result = await clusterAbundance(rows, 2, { ...options, parallelLimit: 2 });
    const decisions = await result.decisions.text();
    assert.deepEqual(started, ['0:1', '0:2', '1:2']);
    if (failAhead) {
      assert.equal(result.execution.memoryRetries,1);
      assert.equal(result.execution.effectiveLimit,1);
      assert.equal(completed.includes('1:2'),false);
    } else assert.ok(completed.indexOf('1:2') < completed.indexOf('0:1'));
    assert.equal(decisions.includes('\n1\t2\t'), reused);
    assert.equal(decisions, await baseline.decisions.text());
    assert.deepEqual(result.summary, baseline.summary);
    assert.deepEqual(result.rows, baseline.rows);
    assert.equal(liveWorkers, 0);
  });
}

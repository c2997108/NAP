import assert from 'node:assert/strict';
import test from 'node:test';
import { validateOptions } from '../public/get-consensus/app/pipeline.mjs';
import { bins, qualityClusters, qIdentity } from '../public/get-consensus/app/qcluster.mjs';
import { qscore } from '../public/get-consensus/app/sequence.mjs';

test('the initial clustering uses Q10 by default and accepts integer cutoffs starting at Q5', () => {
  assert.equal(validateOptions().minReadQuality, 10);
  for (const minReadQuality of [5, 12, 21]) assert.equal(validateOptions({ minReadQuality }).minReadQuality, minReadQuality);
  for (const minReadQuality of [4, 12.5, Infinity, NaN, null]) {
    assert.throws(() => validateOptions({ minReadQuality }), /最小品質は 5 以上の整数/);
  }
  assert.deepEqual(bins(3, 12).map(({ low, high }) => [low, high]), [[20, Infinity], [17, 20], [14, 17], [12, 14]]);
  assert.deepEqual(bins(3, 22).map(({ low, high }) => [low, high]), [[20, Infinity]]);
  assert.deepEqual(bins('all', 22).map(({ low, high }) => [low, high]), [[22, Infinity]]);
});

test('the quality floor is inclusive and controls both skipped reads and VSEARCH pass identities', async () => {
  const qualities = [
    ['high', 'qs:f:22'], ['boundary', 'qs:f:12'], ['below', 'qs:f:11.99'], ['missing', ''], ['invalid', 'qs:f:1e999'],
  ];
  const reads = qualities.map(([id, tag]) => {
    const header = `${id} ${tag}`.trim();
    return { id, header, seq: 'ACTG', qual: 'IIII', q: qscore(header) };
  });
  const calls = [], outputs = new Map();
  const run = async (tool, args, { files }) => {
    assert.equal(tool, 'vsearch');
    calls.push({ identity: args[args.indexOf('--id') + 1], fasta: files['input.fa'] });
    return { files: { 'cons.fa': '', 'clusters.uc': '' } };
  };
  const report = await qualityClusters(reads, 'sample', validateOptions({ minReadQuality: 12 }), run, () => {}, (name, output) => outputs.set(name, output));
  assert.equal(report.skipped, 3);
  assert.equal(report.leftover, 2);
  assert.equal(outputs.get('skipped_reads.tsv'), 'id\treason\tqscore\nbelow\tq_floor_below_12\t11.99\nmissing\tmissing_qscore\t\ninvalid\tmissing_qscore\t\n');
  assert.equal(calls[0].identity, qIdentity(20).toFixed(6));
  assert.equal(calls[1].identity, qIdentity(12).toFixed(6));
  assert.equal(calls.at(-1).identity, qIdentity(12).toFixed(6));
  assert.match(calls.at(-1).fasta, /high.*\nACTG\n.*boundary/s);
  for (const { fasta } of calls) assert.doesNotMatch(fasta, /below|missing|invalid/);
});

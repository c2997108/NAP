import test from 'node:test';
import assert from 'node:assert/strict';
import { clusterAbundance } from '../public/get-consensus/app/abundance-clustering.mjs';
import { finishFisherPattern, fisherPattern } from '../public/get-consensus/app/fisher-pattern.mjs';
import { encodeSequence, globalIdentity } from '../public/get-consensus/app/global-identity.mjs';
import { validateOptions } from '../public/get-consensus/app/pipeline.mjs';

const defaults = { minIdentity: 90, alpha: .01 };
const reference = 'ACGT'.repeat(10);
const row = (id, seq, counts) => ({ id, seq, qual: 'Q'.repeat(seq.length), counts, total: counts.reduce((sum, n) => sum + n, 0) });

function seededRandom() {
  let state = 1, draws = 0;
  return {
    random() {
      draws++;
      state = Math.imul(1664525, state) + 1013904223 | 0;
      return ((state >>> 0) + .5) / 4294967296;
    },
    snapshot: () => ({ state, draws }),
  };
}

test('abundance clustering matches the upstream decisions and retains fractional counts', async () => {
  const rows = [
    row('a', reference, [40.5, 20, 10]),
    row('b', 'TGCA' + reference.slice(4), [12.5, 6, 3]),
    row('c', 'T' + reference.slice(1), [0, 0, 20]),
    row('d', 'T'.repeat(40), [5, 2, 1]),
    row('e', reference, [.1, 0, 0]),
  ];
  const result = await clusterAbundance(rows, 3, defaults);
  assert.deepEqual(result.rows, [row('a', reference, [53, 26, 13]), ...rows.slice(2)]);
  assert.deepEqual(rows[0].counts, [40.5, 20, 10]);
  const [, ...lines] = (await result.decisions.text()).trimEnd().split('\n');
  const [, merged, differentPattern, lowIdentity, roundedToZero] = lines.map(line => line.split('\t'));
  assert.deepEqual(merged.slice(4, 10), ['71', '21', '36', '40', '0', '90']);
  assert.deepEqual(merged.slice(11), ['1', 'exact', 'NA', '0.01', 'merge']);
  assert.ok(Math.abs(Number(differentPattern[11]) / 1.46423434043467e-12 - 1) < 1e-12);
  assert.equal(differentPattern.at(-1), 'keep');
  assert.deepEqual(lowIdentity.slice(11), ['NA', 'NA', 'NA', '0.01', 'low_identity']);
  assert.equal(roundedToZero[5], '0');
  assert.equal(roundedToZero.at(-1), 'no_test');
  const withoutReport = await clusterAbundance(rows, 3, { ...defaults, recordDecisions: false });
  assert.deepEqual(withoutReport.rows, result.rows);
  assert.deepEqual(withoutReport.summary, result.summary);
  assert.equal(withoutReport.decisions, undefined);
});

test('single samples pass through, and an empty multi-sample table has a decision header', async () => {
  const rows = [row('a', reference, [3]), row('b', reference, [2])];
  const single = await clusterAbundance(rows, 1, defaults);
  assert.equal(single.rows, rows);
  assert.equal(single.summary.applied, false);
  assert.equal(single.decisions, undefined);
  const empty = await clusterAbundance([], 2, defaults);
  assert.deepEqual(empty.rows, []);
  assert.match(await empty.decisions.text(), /^representative_id\t.*\tdecision\n$/);
});

test('global identity uses Needle end-gap penalties and includes gap columns in the denominator', async () => {
  const align = (a, b) => globalIdentity(encodeSequence(a, 'a'), encodeSequence(b, 'b'));
  assert.deepEqual(await align('ACGTACGTACGT', 'CGTACGTACGT'), { matches: 11, length: 12, gaps: 1 });
  assert.deepEqual(await align(reference, 'T'.repeat(40)), { matches: 1, length: 79, gaps: 78 });
  assert.deepEqual(await align('A', 'TAC'), { matches: 0, length: 3, gaps: 2 });
  assert.deepEqual(await align('ACGTNNNYRRVHDN', 'TCNGTNNNYYRVBHDN'), { matches: 10, length: 16, gaps: 2 });
  // Needle's preference on a tie can make the reported path direction-dependent.
  assert.deepEqual(await align('AGCCATGATGGAAGC', 'CTACCTGGCAT'), { matches: 5, length: 17, gaps: 8 });
  assert.deepEqual(await align('CTACCTGGCAT', 'AGCCATGATGGAAGC'), { matches: 4, length: 20, gaps: 14 });
});

test('exact and simulated Fisher–Freeman–Halton p-values agree with R', async () => {
  const { random, snapshot } = seededRandom();
  const options = { alpha: .01, random, checkpoint: async () => {} };
  const fisher = await fisherPattern([1, 9], [11, 3], options);
  assert.equal(fisher.method, 'exact');
  assert.ok(Math.abs(fisher.pValue - .00275945618522008) < 1e-12);
  const exact = await fisherPattern([1, 4, 3], [5, 1, 2], options);
  assert.equal(exact.method, 'exact');
  assert.ok(Math.abs(exact.pValue - .14529914529914539) < 1e-12);
  const simulated = await fisherPattern([27, 21, 19, 16, 21, 22], [13, 19, 21, 24, 19, 18], options);
  assert.equal(simulated.method, 'monte_carlo');
  assert.equal(simulated.replicates, 10_000);
  assert.ok(Math.abs(simulated.pValue - .24822120494662209) < .002);
  assert.equal(simulated.pValue, 2471 / 10001);
  assert.deepEqual(snapshot(), { state: 454422933, draws: 190292 });
});

test('Monte Carlo continues the random stream only near the configured threshold', async () => {
  const cases = [
    // p after 10,000 trials is 89/10,001, inside the default refinement interval.
    { shift: 3, alpha: .01, pValue: 879 / 100001, replicates: 100_000 },
    { shift: 4, alpha: .01, pValue: 15 / 10001, replicates: 10_000 },
    // The pilot p of 1058/10,001 is inside the wider interval around alpha 0.1.
    { shift: 1, alpha: .1, pValue: 10552 / 100001, replicates: 100_000 },
  ];
  for (const { shift, alpha, pValue, replicates } of cases) {
    const { random, snapshot } = seededRandom();
    const result = await fisherPattern([27 + shift, 21, 19, 16 - shift, 21, 22], [13 - shift, 19, 21, 24 + shift, 19, 18], {
      alpha, random, checkpoint: () => {},
    });
    assert.deepEqual(result, { pValue, method: 'monte_carlo', replicates });
    assert.deepEqual(snapshot(), replicates === 100_000
      ? { state: 868994059, draws: 1910066 }
      : { state: 454422933, draws: 190292 });
  }
});

test('Monte Carlo retains smaller attainable p-values for very low thresholds', async () => {
  const prepared = { method: 'monte_carlo', columns: [1, 1, 2], suffix: [4, 3, 2, 0], rowTotal: 1, observed: 0 };
  const options = { random: () => 0, checkpoint: () => {} };
  for (const [alpha, replicates] of [[1 / 10001, 100_000], [1 / 100001, 1_000_000]]) {
    const result = await finishFisherPattern(prepared, { ...options, alpha });
    assert.deepEqual(result, { pValue: 1 / (replicates + 1), method: 'monte_carlo', replicates });
  }
  await assert.rejects(finishFisherPattern(prepared, { ...options, alpha: 1 / 1000001 }), /分解能/);
});

test('Monte Carlo accepts a draw on the cutoff and rejects one just above it between grid points', async () => {
  const prepared = { method: 'monte_carlo', columns: [1, 1, 1], suffix: [3, 2, 1, 0], rowTotal: 1, observed: 0 };
  // In the first column, choosing one success has an acceptance probability of 1/2.
  const draws = [.75, .5, .75, .5 + 2 ** -34, 0, 0, 0, 0];
  let position = 0;
  const result = await finishFisherPattern(prepared, { alpha: .01, random: () => draws[position++ % draws.length], checkpoint: () => {} });
  assert.equal(position, 40_000);
  assert.deepEqual(result, { pValue: 1, method: 'monte_carlo', replicates: 10_000 });
});

test('abundance settings use the upstream defaults and validate bounds', () => {
  assert.equal(validateOptions().abundanceMinIdentity, 90);
  assert.equal(validateOptions().abundanceMinPValue, .01);
  assert.equal(validateOptions({ abundanceMinIdentity: 0 }).abundanceMinIdentity, 0);
  assert.equal(validateOptions({ abundanceMinIdentity: 100 }).abundanceMinIdentity, 100);
  assert.throws(() => validateOptions({ abundanceMinIdentity: 101 }), /同一率/);
  for (const value of [0, 1, NaN]) assert.throws(() => validateOptions({ abundanceMinPValue: value }), /p 値/);
});

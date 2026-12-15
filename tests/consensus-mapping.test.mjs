import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { mappingRanges, joinSam, mapReads } from '../public/get-consensus/app/mapping.mjs';
import { SampleSlots } from '../public/get-consensus/app/sample-slots.mjs';

const schedule = (work, signal, kind) => {
  assert.equal(kind, 'minimap2');
  return work(signal);
};
const header = '@SQ\tSN:ref\tLN:4\n@PG\tID:minimap2\n';
const reads = Array.from({ length: 4001 }, (_, i) => ({ id: 'r' + i, seq: 'ACGT', qual: 'IIII' }));

test('minimap2 balances whole reads according to the input size and the shared limit', () => {
  for (const [n, limit, expected] of [
    [1, 8, 1], [1400, 8, 1], [1401, 8, 2], [4001, 8, 3], [11285, 4, 4], [11285, 8, 8],
    [50000, 1, 1], [50000, 12, 12],
  ]) {
    const ranges = mappingRanges(n, limit);
    assert.equal(ranges.length, expected);
    let offset = 0;
    for (const { start, end } of ranges) {
      assert.equal(start, offset);
      assert.ok(end > start && Math.abs(end - start - n / expected) < 1);
      offset = end;
    }
    assert.equal(offset, n);
  }
});

test('minimap2 recombines out-of-order batches exactly once and retries only the failed batch', async () => {
  const attempts = [], warnings = [], progress = [];
  let failed = false;
  const run = async (tool, args, { files, signal }) => {
    assert.equal(tool, 'minimap2');
    assert.equal(files['ref.fa'], '>ref\nACGT\n');
    const ids = [...files['reads.fq'].matchAll(/^@(r\d+)\nACGT\n\+\nIIII\n/gm)].map(m => m[1]);
    attempts.push(ids[0]);
    if (ids[0] === 'r1333' && !failed) {
      failed = true;
      throw Error('Array buffer allocation failed');
    }
    if (ids[0] === 'r0') await sleep(20, undefined, { signal });
    return { stdout: header + ids.join('\n') + '\n' };
  };
  const result = await mapReads(reads, '>ref\nACGT\n', run, {
    schedule, limit: 8, onProgress: (fraction, done) => progress.push([fraction, done]), warn: m => warnings.push(m),
  });
  assert.equal(result.sam, header + reads.map(r => r.id + '\n').join(''));
  assert.equal(result.batches, 3);
  assert.equal(result.retries, 1);
  assert.deepEqual(attempts, ['r0', 'r1333', 'r2667', 'r1333']);
  assert.equal(warnings.length, 1);
  assert.deepEqual(progress.map(p => p[1]), [0, 1, 2, 3]);
  assert.equal(progress.at(-1)[0], 1);
});

test('minimap2 checks SAM headers, preserves all body rows and handles a missing final newline', () => {
  assert.equal(joinSam([header + 'one\nextra', header + 'two\n']), header + 'one\nextra\ntwo\n');
  assert.throws(() => joinSam([header + 'one\n', header.replace('ref', 'other') + 'two\n']), /SAM/);
  assert.throws(() => joinSam([header + 'one\n', header]), /SAM/);
});

test('cancelling minimap2 drains every running batch without retrying', async () => {
  const controller = new AbortController();
  let active = 0, started = 0;
  const run = async (tool, args, { signal }) => {
    active++;
    if (++started === 3) controller.abort();
    try { await sleep(1000, undefined, { signal }); }
    finally { active--; }
  };
  await assert.rejects(mapReads(reads, '', run, { schedule, limit: 8, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(started, 3);
  assert.equal(active, 0);
});

test('minimap2 and MAFFT share spare slots and report activity separately', () => {
  const slots = new SampleSlots(), a = slots.forSample(), b = slots.forSample();
  slots.setCapacity(3, 2);
  for (let i = 0; i < 3; i++) a.request(i, () => {}, 'minimap2');
  b.request(0, () => {}, 'mafft');
  assert.equal(slots.active, 3);
  assert.equal(slots.activeFor('minimap2'), 2);
  assert.equal(slots.activeFor('mafft'), 1);
  b.close();
  slots.setCapacity(3, 1);
  assert.equal(slots.activeFor('minimap2'), 3);
  assert.equal(slots.activeFor('mafft'), 0);
  a.close();
  assert.equal(slots.active, 0);
});
test('simultaneous MAFFT failures halve only MAFFT, including jobs from other samples', async () => {
  const reductions=[],slots=new SampleSlots(()=>{},p=>reductions.push(p));
  slots.setCapacity(4,2);
  const a=slots.forSample(),b=slots.forSample(),granted=[];
  a.request(0,()=>{},'mafft'); b.request(0,()=>{},'mafft');
  a.release(0,true); b.release(0,true);
  assert.deepEqual(reductions,[{kind:'mafft',previous:4,limit:2,delay:1000}]);
  a.request(1,()=>granted.push(1),'mafft');
  assert.deepEqual(granted,[]);
  for(let i=2;i<=4;i++) b.request(i,()=>granted.push(i),'minimap2');
  assert.deepEqual(granted,[2,3,4]);
  assert.equal(slots.limitFor('minimap2'),4);
  b.close();
  slots.setCapacity(4,1);
  a.request(5,()=>granted.push(5),'mafft'); a.request(6,()=>granted.push(6),'mafft');
  await sleep(1050);
  assert.deepEqual(granted,[2,3,4,1,5]);
  a.release(1,true);
  assert.deepEqual(reductions.at(-1),{kind:'mafft',previous:2,limit:1,delay:2000});
  a.close();
  assert.equal(slots.active,0);
});

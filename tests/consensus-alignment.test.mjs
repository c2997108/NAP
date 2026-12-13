import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConsensusPipeline, validateOptions } from '../public/get-consensus/app/pipeline.mjs';
import { parseFasta } from '../public/get-consensus/app/sequence.mjs';
import { toolScope } from '../public/get-consensus/app/tool-scope.mjs';
import { SampleSlots } from '../public/get-consensus/app/sample-slots.mjs';

const seq = 'ACGT'.repeat(10);
const groups = Array.from({ length: 4 }, (_, group) => Array.from({ length: 3 }, (_, index) => `group${group}_read${index}`));
const file = new File(groups.flat().map(id => `@${id}\n${seq}\n+\n${'I'.repeat(seq.length)}\n`), 'sample.fq');
const job = { file, name: 'sample' };
const options = validateOptions({ haplotypes: false });
const uc = (type, group, name) => [type, group, '*', '*', '*', '*', '*', '*', name, '*'].join('\t');

function makeTools({ fail = false, mergePairs = false } = {}) {
  let active = 0, peak = 0;
  const completed = [];
  return {
    get active() { return active; },
    get peak() { return peak; },
    completed,
    async run(tool, args, { files }) {
      assert.equal(tool, 'vsearch');
      const clusters = files['reads.fq']
        ? groups.flatMap((reads, group) => reads.map((name, index) => uc(index ? 'H' : 'S', group, name)))
        : parseFasta(files['first.fa']).map(({ id }, group) => mergePairs
          ? uc(group % 2 ? 'H' : 'S', Math.floor(group / 2), id) : uc('S', group, id));
      return { exitCode: 0, stdout: '', stderr: '', files: { 'clusters.uc': clusters.join('\n'), 'centers.fa': '' } };
    },
    async align(input, { signal, onProgress }) {
      const { id } = parseFasta(input)[0], group = Number(/(?:group|cluster)(\d+)/.exec(id)[1]);
      active++; peak = Math.max(active, peak);
      try {
        await sleep(fail ? group ? 1000 : 2 : 10 + (3 - group) * 3, undefined, { signal });
        if (fail) throw Error('MAFFT test failure');
        onProgress({ command: 'tbfast', fraction: .5, completedSteps: 2, totalSteps: 4 });
        completed.push(group);
        return { exitCode: 0, stdout: input, stderr: id };
      } finally { active--; }
    },
  };
}

const runAlignment = (work, signal) => work(signal);

test('MAFFT borrows idle slots, preserves each sample reservation and drains after a limit reduction', () => {
  const slots = new SampleSlots(), a = slots.forSample(), b = slots.forSample(), started = [];
  const request = (owner, id) => owner.request(id, () => started.push(id));
  slots.setCapacity(3, 2);
  request(a, 'a1'); request(a, 'a2'); request(a, 'a3'); request(b, 'b1');
  assert.deepEqual(started, ['a1', 'a2', 'b1']);
  assert.equal(slots.active, 3);
  b.close();
  assert.equal(slots.active, 2);
  slots.setCapacity(3, 1);
  assert.deepEqual(started, ['a1', 'a2', 'b1', 'a3']);
  slots.setCapacity(2, 1);
  request(a, 'cancelled'); a.release('cancelled'); request(a, 'a4');
  a.release('a1');
  assert.equal(slots.active, 2);
  assert.equal(started.at(-1), 'a3');
  a.release('a2');
  assert.equal(started.at(-1), 'a4');
  a.close();
  a.release('a3');
  assert.equal(slots.active, 0);
  assert.ok(!started.includes('cancelled'));

  const c = slots.forSample(), d = slots.forSample();
  slots.setCapacity(2, 2);
  request(c, 'c1'); request(d, 'd1');
  slots.setCapacity(1, 2);
  request(c, 'c2');
  c.release('c1');
  assert.equal(slots.active, 1, 'A reserved lane must wait while the reduced global limit is full');
  assert.equal(started.at(-1), 'd1');
  d.close();
  assert.equal(started.at(-1), 'c2');
  c.close();
});

test('parallel MAFFT records are committed in FASTQ cluster order', async () => {
  const serialTools = makeTools(), parallelTools = makeTools(), progress = [];
  const serial = await new ConsensusPipeline({ tools: serialTools }).analyseSample(job, options);
  const parallel = await new ConsensusPipeline({ tools: parallelTools }).analyseSample(job, options, undefined,
    value => { if (value.step?.stage === 'aligning') progress.push(value.step); }, { runAlignment, alignmentConcurrency: 3 });
  assert.equal(serialTools.peak, 1);
  assert.equal(parallelTools.peak, 3);
  assert.notDeepEqual(parallelTools.completed, serialTools.completed);
  assert.deepEqual(parallel.entries, serial.entries);
  assert.deepEqual(parallel.sample, serial.sample);
  assert.equal(parallel.ties, serial.ties);
  const outputText = async result => Promise.all([...result.local.files].map(async ([name, blob]) => [name, await blob.text()]));
  assert.deepEqual(await outputText(parallel), await outputText(serial));
  assert.ok(serial.local.files.size > 0);
  assert.ok([...serial.local.files.keys()].every(name => name.startsWith('output-consensus-')));
  assert.equal(serial.local.logs, undefined);
  assert.ok(progress.every(({ fraction }, index) => !index || fraction >= progress[index - 1].fraction));
  assert.deepEqual(progress.flatMap(({ extra }) => extra.completedClusters ?? []), [1, 2, 3, 4]);
  assert.equal(progress.at(-1).fraction, 1);
});

test('only selected representatives get a second MAFFT using their original read subset', async () => {
  const tools = makeTools({ mergePairs: true });
  const result = await new ConsensusPipeline({ tools }).analyseSample(job, { ...options, maxReads: 2 });
  assert.deepEqual(tools.completed, [0, 1, 2, 3, 0, 2]);
  assert.equal(result.sample.round1, 4);
  assert.equal(result.sample.round2, 2);
  for (const [index, entry] of result.entries.entries()) {
    assert.equal(entry.count, 6);
    assert.equal('source' in entry, false);
    assert.deepEqual(parseFasta(entry.alignment).map(r => r.id), ['consensus', ...groups[index * 2].slice(0, 2)]);
    assert.equal(await result.local.files.get('output-consensus-alignments/' + entry.id + '.fasta.mafft').text(), entry.alignment);
  }
});

test('a failed MAFFT alignment cancels other alignments in its sample', async () => {
  const tools = makeTools({ fail: true });
  await assert.rejects(new ConsensusPipeline({ tools }).analyseSample(job, options, undefined, undefined,
    { runAlignment, alignmentConcurrency: 3 }), /MAFFT test failure/);
  assert.equal(tools.peak, 3);
  assert.equal(tools.active, 0);
});

test('concurrent fast-path MAFFT allocation failures each retry with isolated stages', async () => {
  const attempts = [];
  const tools = { async align(input, { isolatedStages }) {
    attempts.push(isolatedStages);
    if (!isolatedStages) {
      await sleep(1);
      throw Error('Array buffer allocation failed');
    }
    return { exitCode: 0, stdout: input, stderr: '' };
  } };
  const scope = toolScope(tools, { options });
  const records = [{ id: 'read', seq }];
  await Promise.all([scope.align(records), scope.align(records)]);
  assert.deepEqual(attempts, [false, false, true, true]);
  assert.equal(scope.warnings.length, 1);
});

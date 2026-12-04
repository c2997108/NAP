import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { runAnnotation } from '../public/annotation/app/pipeline.mjs';

const environment = { hardwareConcurrency: 4, deviceMemory: 8 };
const sequence = 'ACGT'.repeat(50);
const file = (data, name) => Object.assign(new Blob([data]), { name });
const digest = data => createHash('sha256').update(data).digest('hex');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture({ options = {}, gzipStream, corruptShard } = {}) {
  const dbFiles = [];
  function entry(name, data, compression, shard) {
    const stored = compression ? gzipSync(data) : data;
    const url = compression ? `${name}.gz` : name;
    const blob = file(stored, url);
    if (compression && gzipStream) {
      const original = blob.stream.bind(blob);
      blob.stream = () => gzipStream(shard, original);
    }
    dbFiles.push(blob);
    return { name, url, bytes: Buffer.byteLength(data), packedBytes: stored.byteLength,
      sha256: shard === corruptShard && compression ? '0'.repeat(64) : digest(stored), compression };
  }
  const shards = ['a', 'b', 'c'].map(name => ({ name, files: ['nhr', 'nin', 'nsq'].map(extension =>
    entry(`${name}.${extension}`, Buffer.from(name), extension === 'nsq' ? 'gzip' : undefined, name)) }));
  const taxonomy = entry('taxonomy.path', Buffer.from('a\tRoot;One\nb\tRoot;Two\nc\tRoot;Three\n'));
  const manifest = { format: 'nap-blast-v4-shards-1', database: 'prefetch-test', totalBases: 600, sequences: 3, taxonomy, shards };
  dbFiles.push(file(JSON.stringify(manifest), 'manifest.json'));
  return { mode: 'folder', dbFiles, options: { internalControl: '', ...options },
    tableFile: file(`id\tseq\tqual\tS\nread\t${sequence}\t${'I'.repeat(200)}\t5\n`, 'input.txt') };
}

function tools(afterStart = () => {}) {
  return { async run(tool, args, { files, signal }) {
    assert.equal(tool, 'blastn');
    const name = args[args.indexOf('-db') + 1];
    assert.deepEqual(files[`${name}.nsq`], Uint8Array.of(name.charCodeAt(0)));
    await afterStart(name, signal);
    return { exitCode: 0, stdout: '', stderr: '', files: { 'hits.tsv': new TextEncoder().encode(
      `q0\t${name}\t100\t200\t0\t0\t1\t200\t1\t200\t1e-90\t400\n`) } };
  } };
}

test('prepared DB overlaps one gzip volume with current BLAST and keeps ordered output', { timeout: 5000 }, async () => {
  const events = [], releaseSearch = deferred(), secondDecode = deferred();
  const gzipStream = (name, original) => {
    events.push(`decode:${name}`);
    const stream = original();
    if (name !== 'b') return stream;
    return stream.pipeThrough(new TransformStream({ flush() { secondDecode.resolve(); } }));
  };
  const parallel = runAnnotation(fixture({ gzipStream }), { environment, tools: tools(name => {
    events.push(`search:${name}`);
    if (name === 'a') return releaseSearch.promise;
  }) });
  const beforeRelease = await Promise.race([secondDecode.promise.then(() => [...events]), parallel]);
  releaseSearch.resolve();
  const result = await parallel;
  assert.deepEqual(beforeRelease, ['decode:a', 'search:a', 'decode:b']);
  assert.deepEqual(events, ['decode:a', 'search:a', 'decode:b', 'search:b', 'decode:c', 'search:c']);

  const memoryLimitedEvents = [];
  const limited = await runAnnotation(fixture({ options: { memoryMode: 'manual', memoryBudgetMB: 256 },
    gzipStream: (name, original) => { memoryLimitedEvents.push(`decode:${name}`); return original(); },
  }), { environment, tools: tools(name => { memoryLimitedEvents.push(`search:${name}`); }) });
  assert.deepEqual(memoryLimitedEvents, ['decode:a', 'search:a', 'decode:b', 'search:b', 'decode:c', 'search:c']);
  assert.equal(result.manifest.execution.referenceVolumes, 3);
  assert.equal(result.manifest.execution.prefetchedVolumes, 2);
  assert.equal(limited.manifest.execution.prefetchedVolumes, 0);
  assert.equal(result.rows[0].annotation.lca, 'Root');
  assert.equal(result.rows[0].annotation.topTaxpath, 'Root;Three');
  for (const name of ['blast.tsv', 'blast.filtered.tsv', 'all.cnt.seq.qual.tax.txt', 'all.cnt.seq.qual.tax.sp.txt']) {
    assert.equal(await result.files.get(name).text(), await limited.files.get(name).text(), name);
  }
});

test('a corrupt prefetched DB still reports the expected verification failure', async () => {
  const searched = [];
  await assert.rejects(runAnnotation(fixture({ corruptShard: 'b' }), { environment, tools: tools(async name => {
    searched.push(name);
    await new Promise(resolve => setTimeout(resolve, 30));
  }) }), /SHA-256.*b\.nsq\.gz/);
  assert.deepEqual(searched, ['a']);
});

test('an allocation failure while staging a volume retries without duplicate searches', async () => {
  let attempts = 0;
  const searched = [];
  const gzipStream = (name, original) => {
    if (name === 'b' && ++attempts === 1) {
      return new ReadableStream({ start(stream) { stream.error(new RangeError('Array buffer allocation failed')); } });
    }
    return original();
  };
  const result = await runAnnotation(fixture({ gzipStream }), { environment, tools: tools(async name => {
    searched.push(name);
    if (name === 'a') await new Promise(resolve => setTimeout(resolve, 30));
  }) });
  assert.equal(attempts, 2);
  assert.deepEqual(searched, ['a', 'b', 'c']);
  assert.equal(result.manifest.execution.referenceVolumes, 3);
});

for (const reason of ['cancel', 'search failure']) {
  test(`${reason} drains the in-flight gzip prefetch`, { timeout: 5000 }, async () => {
    const reading = deferred(), controller = new AbortController(), searched = [];
    let streamCancelled = false;
    const gzipStream = (name, original) => {
      if (name !== 'b') return original();
      return new ReadableStream({
        pull() { reading.resolve(); },
        cancel() { streamCancelled = true; },
      });
    };
    const failure = Error('BLAST failed while preparing the next volume');
    const job = runAnnotation(fixture({ gzipStream }), { environment, signal: controller.signal, tools: tools(async name => {
      searched.push(name);
      await reading.promise;
      if (reason === 'cancel') {
        controller.abort();
        controller.signal.throwIfAborted();
      }
      throw failure;
    }) });
    await assert.rejects(job, reason === 'cancel' ? { name: 'AbortError' } : failure);
    assert.equal(streamCancelled, true);
    assert.deepEqual(searched, ['a']);
  });
}

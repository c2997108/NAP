import { gzipTransform } from '../../get-consensus/app/gzip-stream.mjs';
import { isMemoryAllocationError } from '../../get-consensus/app/memory.mjs';

const sizeError = spec => Error(`参照DBのサイズが一致しません: ${spec.url}`);

// The DB builder writes one gzip member per file. ISIZE covers only the
// last member, so keep the multi-member reader for other gzip inputs.
async function preparedStream(file, spec, signal) {
  const expected = spec.bytes;
  let inflater;
  if (typeof DecompressionStream === 'function' && file.size >= 18 && expected >= 0 && expected <= 0xffffffff) {
    const trailer = new DataView(await file.slice(-4).arrayBuffer());
    signal?.throwIfAborted();
    if (trailer.getUint32(0, true) === expected) {
      try { inflater = new DecompressionStream('gzip'); }
      catch (error) {
        if (isMemoryAllocationError(error) || !['TypeError', 'NotSupportedError'].includes(error.name)) throw error;
      }
    }
  }
  signal?.throwIfAborted();
  const stream = file.stream().pipeThrough(inflater ?? gzipTransform(file), { signal });
  if (expected === undefined) return stream;
  let length = 0;
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      length += chunk.byteLength;
      if (length > expected) throw sizeError(spec);
      controller.enqueue(chunk);
    },
    flush() { if (length !== expected) throw sizeError(spec); }
  }));
}

export async function* lines(file, signal, spec) {
  let stream, pending = '';
  if (spec?.compression === 'gzip') stream = await preparedStream(file, spec, signal);
  else {
    const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    stream = file.stream();
    if (magic[0] === 31 && magic[1] === 139) stream = stream.pipeThrough(gzipTransform(file), { signal });
  }
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let start = 0, end;
      while ((end = pending.indexOf('\n', start)) >= 0) { yield pending.slice(start, end).replace(/\r$/, ''); start = end + 1; }
      pending = pending.slice(start);
    }
    if (pending) yield pending.replace(/\r$/, '');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export async function* fastaRecords(file, signal) {
  let id, fragments = [];
  for await (const line of lines(file, signal)) {
    if (!line.trim()) continue;
    if (line.startsWith('>')) {
      if (id) yield record(id, fragments);
      id = line.slice(1).trim().split(/\s/)[0]; fragments = [];
      if (!id) throw Error('参照FASTAの配列名が空欄です。');
    } else {
      if (!id) throw Error('参照FASTAの先頭には >配列名 が必要です。');
      fragments.push(line.replace(/\s/g, ''));
    }
  }
  if (id) yield record(id, fragments);
}
function record(id, fragments) {
  const seq = fragments.join('').toUpperCase();
  if (!seq || !/^[ACGTRYSWKMBDHVNUX]+$/.test(seq)) throw Error(`${id}: 参照FASTAの塩基配列が不正です。`);
  return { id, seq };
}
export async function inspectFasta(file, signal, maxBases) {
  let totalBases = 0, sequences = 0, volumes = 0, bases = 0;
  for await (const record of fastaRecords(file, signal)) {
    if (bases && bases + record.seq.length > maxBases) { volumes++; bases = 0; }
    totalBases += record.seq.length; sequences++; bases += record.seq.length;
  }
  if (!sequences) throw Error('参照FASTAに配列がありません。');
  return { totalBases, sequences, volumes: volumes + (bases ? 1 : 0) };
}
export async function* fastaShards(file, maxBases, signal) {
  let parts = [], subjects = new Map(), bases = 0, index = 0;
  for await (const record of fastaRecords(file, signal)) {
    if (bases && bases + record.seq.length > maxBases) { yield { fasta: parts.join(''), subjects }; parts = []; subjects = new Map(); bases = 0; }
    const id = `r${index++}`;
    parts.push(`>${id}\n${record.seq}\n`); subjects.set(id, record.id); bases += record.seq.length;
  }
  if (bases) yield { fasta: parts.join(''), subjects };
}
export async function readTaxonomy(file, needed, signal, spec) {
  const map = new Map();
  for await (const line of lines(file, signal, spec)) {
    const separator = line.indexOf('\t');
    if (separator < 0) { if (line.trim()) throw Error('分類対応表は参照ID・分類パスのタブ区切り2列です。'); continue; }
    const id = line.slice(0, separator);
    if (needed.has(id)) map.set(id, line.slice(separator + 1).split('\t')[0]);
  }
  return map;
}
export function validateManifest(manifest) {
  if (manifest.format !== 'nap-blast-v4-shards-1' || !manifest.shards?.length || !Number.isSafeInteger(manifest.totalBases) || manifest.totalBases < 1) throw Error('NAP用のBLAST DB v4分割マニフェストが不正です。');
  const specs = [manifest.taxonomy, ...manifest.shards.flatMap(shard => shard.files || [])];
  for (const spec of specs) {
    if (!spec || !/^[\w.-]+$/.test(spec.name) || !/^[\w.-]+$/.test(spec.url) || spec.name.includes('..') || spec.url.includes('..') || !['gzip', undefined].includes(spec.compression) || !/^[a-f0-9]{64}$/.test(spec.sha256)) throw Error('参照DBのファイル定義が不正です。');
  }
  for (const shard of manifest.shards) if (!/^[\w.-]+$/.test(shard.name) || shard.name.includes('..') || !['.nhr', '.nin', '.nsq'].every(suffix => shard.files.some(file => file.name === shard.name + suffix))) throw Error('参照DBの分割ファイルが不足しています。');
  return manifest;
}
export async function referenceFile(spec, source, signal) {
  signal?.throwIfAborted();
  let file;
  if (source.files) file = source.files.find(file => file.name === spec.url);
  else {
    const response = await fetch(new URL(spec.url, source.baseUrl), { signal });
    if (!response.ok) throw Error(`参照DBを読み込めません: ${spec.url} (HTTP ${response.status})`);
    file = new File([await response.blob()], spec.url);
  }
  if (!file) throw Error(`参照DBのファイルが見つかりません: ${spec.url}`);
  signal?.throwIfAborted();
  const bytes = await file.arrayBuffer();
  signal?.throwIfAborted();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
  signal?.throwIfAborted();
  if (digest !== spec.sha256) throw Error(`参照DBのSHA-256が一致しません: ${spec.url}`);
  return file;
}
export async function referenceBytes(spec, source, signal) {
  const file = await referenceFile(spec, source, signal);
  if (!Number.isSafeInteger(spec.bytes) || spec.bytes < 0) throw sizeError(spec);
  let bytes;
  if (spec.compression === 'gzip') {
    // Fill one final buffer for normal shards. Never eagerly reserve a huge
    // buffer based only on a size declared in a user-supplied manifest.
    if (spec.bytes <= 64 * 1024 * 1024) {
      bytes = new Uint8Array(spec.bytes);
      const reader = (await preparedStream(file, spec, signal)).getReader();
      try {
        let offset = 0;
        while (true) {
          signal?.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          bytes.set(value, offset);
          offset += value.byteLength;
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } else bytes = new Uint8Array(await new Response(await preparedStream(file, spec, signal)).arrayBuffer());
  } else bytes = new Uint8Array(await file.arrayBuffer());
  signal?.throwIfAborted();
  if (bytes.length !== spec.bytes) throw sizeError(spec);
  return bytes;
}

export function referenceWorkingBytes(shard) {
  let retained = 0, extra = 0;
  for (const { bytes, packedBytes = bytes } of shard.files) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(packedBytes) || packedBytes < 0) return Infinity;
    // One file at a time, with room for packed data, hashing, and the
    // temporary buffers used to assemble the decoded stream.
    extra = Math.max(extra, packedBytes * 2 + bytes * 2);
    retained += bytes;
  }
  return retained + extra;
}

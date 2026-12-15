// The cache belongs to one sample, with a single database and set of filters.
// Entries are shared while a search is in flight. Eviction only prevents a
// future lookup; readers already holding a reference still get their result.
export const BLAST_CACHE_BYTES = 8 * 1024 * 1024;
const maxKeys = 16384;
const empty = Object.freeze([]);
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const copy = text => decoder.decode(encoder.encode(text));

export class BlastCache {
  #entries = new Map();
  #limit;
  #bytes = 0;
  reused = 0;
  constructor(limit = BLAST_CACHE_BYTES) { this.#limit = limit; }
  get bytes() { return this.#bytes; }
  get size() { return this.#entries.size; }
  clear() { this.#entries.clear(); this.#bytes = 0; }
  disable() { this.clear(); this.#limit = 0; }

  claim({ id, seq }, queries) {
    const cached = this.#entries.get(seq);
    if (cached) { this.reused++; return cached; }
    const entry = { targets: null };
    queries.push({ id, seq, entry });
    // Allow for map/array overhead as well as worst-case UTF-16 strings.
    const bytes = 256 + 2 * seq.length;
    if (bytes <= this.#limit) {
      if (this.#entries.size >= maxKeys || this.#bytes + bytes > this.#limit) this.clear();
      this.#entries.set(copy(seq), entry);
      this.#bytes += bytes;
    }
    return entry;
  }

  complete(queries, matches, compactIds = false) {
    let matched = 0;
    for (const [index, { id, seq, entry }] of queries.entries()) {
      const targets = matches.get(compactIds ? 'q' + index : id);
      if (targets) matched++;
      entry.targets = targets ?? empty;
      if (this.#entries.get(seq) !== entry) continue;
      for (const target of entry.targets) {
        this.#bytes += 64 + 2 * target.length;
        if (this.#bytes > this.#limit) { this.clear(); break; }
      }
    }
    if (compactIds && matched !== matches.size) throw Error('BLASTのリードIDを復元できません。');
  }
}

// Query indices belong to a single call (including a retry after splitting).
// Subject indices belong to the ordered DB and can stay compact until aggregation.
export function compactBlastFasta(records, prefix) {
  return records.map(({ seq }, index) => `>${prefix}${index}\n${seq}\n`).join('');
}

export function blastRepresentative(key, representatives) {
  const index = Number(key.slice(1));
  if (key !== 's' + index || !Number.isSafeInteger(index) || !representatives[index]) {
    throw Error(`BLASTの代表配列IDを復元できません: ${key}`);
  }
  return representatives[index];
}

// Only the assignment step uses this format. Keep the best bit score before
// filtering; ties use full subject length, in the original BLAST row order.
export const countOutfmt = '6 qseqid sseqid slen pident bitscore';
export function blastMatches(text, { blastIdentity = .9, minBitscore = 200 } = {}) {
  const queries = new Map(), matches = new Map(), subjects = new Map();
  // Scan rows individually so a large output never needs a second array of all lines.
  for (let at = 0; at < text.length;) {
    const end = text.indexOf('\n', at);
    const line = text.slice(at, end < 0 ? text.length : end);
    at = end < 0 ? text.length : end + 1;
    if (!line) continue;
    const f = line.split('\t');
    if (f.length !== 5) throw Error('BLAST の集計用出力は5列必要です。');
    const [id, subject] = f, length = Number(f[2]), bit = Number(f[4]);
    let best = queries.get(id);
    if (!best || bit > best.bit) {
      best = { bit, length: Infinity, targets: [] };
      queries.set(id, best);
    }
    if (bit !== best.bit || bit < minBitscore || Number(f[3]) < blastIdentity * 100 || length > best.length) continue;
    if (length < best.length) { best.length = length; best.targets.length = 0; }
    best.targets.push(subject);
  }
  for (const [id, { targets }] of queries) {
    if (!targets.length) continue;
    // A substring would pin the full stdout buffer. Intern only the winning
    // subject IDs within this call, and detach the query IDs too.
    matches.set(copy(id), targets.map(subject => {
      if (!subjects.has(subject)) subjects.set(subject, copy(subject));
      return subjects.get(subject);
    }));
  }
  return matches;
}

// Replay original reads, including misses, at the original batch boundaries.
// Multiplying a fractional tie by its frequency changes floating point sums.
export class BlastTotals {
  counts = new Map();
  assigned = 0;
  processed = 0;
  #batch = new Map();
  #size;
  constructor(size) { this.#size = size; }
  add(targets) {
    if (targets.length) this.assigned++;
    for (const subject of targets) this.#batch.set(subject, (this.#batch.get(subject) ?? 0) + 1 / targets.length);
    if (++this.processed % this.#size === 0) this.flush();
  }
  flush() {
    for (const [id, count] of this.#batch) this.counts.set(id, (this.counts.get(id) ?? 0) + count);
    this.#batch.clear();
  }
}

export function blastCounts(text, options) {
  const totals = new BlastTotals(Infinity);
  for (const targets of blastMatches(text, options).values()) totals.add(targets);
  totals.flush();
  return { assigned: totals.assigned, counts: totals.counts };
}

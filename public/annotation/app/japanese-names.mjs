import { taxonomicGroup } from './taxonomic-group.mjs';

const ranks = ['species', 'genus', 'family', 'order'];
const prefixes = { d: 'domain', k: 'kingdom', p: 'phylum', c: 'class', o: 'order', f: 'family', g: 'genus', s: 'species' };
const aliases = { eukarya: 'eukaryota', metazoa: 'animalia', viridiplantae: 'plantae' };
const domainNames = new Set(['eukaryota', 'bacteria', 'archaea']);
const eukaryoteKingdoms = new Set(['animalia', 'plantae', 'fungi', 'chromista', 'protozoa', 'protista']);
const noClassification = /^(?:no[ _-]?hit|unknown|internal[ _-]?control|unassigned|unclassified)$/i;
const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const silvaOrganelle = /^Bacteria\s*;\s*(?:Cyanobacteria\s*;\s*Cyanobacteriia\s*;\s*Chloroplast|Proteobacteria\s*;\s*Alphaproteobacteria\s*;\s*Rickettsiales\s*;\s*Mitochondria)\s*;\s*([A-Z][a-z-]+[ _]+[a-z][a-z-]+)(?: \([A-Za-z][A-Za-z .,'’/-]*\))?$/;
const clean = value => value.normalize('NFKC').replace(/_+/g, ' ').trim().replace(/\s+/g, ' ');
const emptyMatch = status => ({ japaneseName: '', rank: '', scientificName: '', source: '', status });

function pathTokens(path) {
  return path.split(';').map(value => {
    const raw = value.normalize('NFKC').trim();
    const prefix = /^([dkpcofgs])__/i.exec(raw);
    const name = clean(raw.slice(prefix?.[0].length ?? 0)).toLowerCase();
    return { name: Object.hasOwn(aliases, name) ? aliases[name] : name, rank: prefix && prefixes[prefix[1].toLowerCase()] };
  }).filter(token => token.name);
}

function validScientificName(rank, value = '') {
  const name = clean(value);
  if (rank === 'species') {
    return /^\p{Lu}[\p{L}-]+ \p{Ll}[\p{Ll}-]+$/u.test(name) && !/ (?:sp|spp|cf|aff|nr|indet|senso)$/.test(name);
  }
  return /^\p{Lu}[\p{L}-]+$/u.test(name);
}

function supplementalSource(file, text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const headers = lines.shift().split('\t').map(value => value.trim().toLowerCase());
  const required = ['rank', 'scientific_name', 'japanese_name', 'lineage', 'source'];
  if (new Set(headers).size !== headers.length || required.some(header => !headers.includes(header))) {
    throw Error(`${file}: 辞書の見出しに ${required.join(', ')} が必要です。`);
  }
  const acceptedIndex = headers.indexOf('accepted_name');
  const indexes = required.map(header => headers.indexOf(header));
  const records = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const fields = line.split('\t').map(value => value.trim());
    const [rankField, scientificName, japaneseName, lineage, source] = indexes.map(column => fields[column]);
    const rank = rankField?.toLowerCase();
    const acceptedName = fields[acceptedIndex] || '';
    if (fields.length !== headers.length || !ranks.includes(rank) || !validScientificName(rank, scientificName) || (acceptedName && !validScientificName(rank, acceptedName))
      || !japanese.test(japaneseName || '') || !source || /[\x00-\x1f]/.test(fields.join(''))) {
      throw Error(`${file} の ${index + 2} 行目を確認してください。階級に対応する学名（命名者を除く）、和名、出典が必要です。`);
    }
    records.push({ source, fields: [rank, scientificName, japaneseName, lineage, acceptedName] });
  }
  if (!records.length) throw Error(`${file}: 辞書のデータ行がありません。`);
  return records;
}

const rankSuffixes = { genus: '属', family: '科', order: '目' };
// "ベタ属 (トウギョ属)" and "キクチカニダマシ属." end with a note after the name.
const trailingNote = /^(.*?)\s*(?:\(([^()]*)\)|\.)$/;
// A few source names have a kanji that looks like a katakana letter, as in
// 二ホンヒラムシ (kanji 二 for ニ). Between katakana letters, at the start before
// one, or after one at the end of the name, these are read as katakana.
const katakanaLookalikes = { 二: 'ニ', 卜: 'ト', 力: 'カ', 工: 'エ', 口: 'ロ', 夕: 'タ' };
const lookalike = /(?<=[ァ-ヺー])[二卜力工口夕](?=[ァ-ヺー]|[科属目]?$)|^[二卜力工口夕](?=[ァ-ヺー])/gu;
const withKatakana = fields => {
  const japaneseName = fields[2].replace(lookalike, letter => katakanaLookalikes[letter]);
  return japaneseName === fields[2] ? fields : [fields[0], fields[1], japaneseName, ...fields.slice(3)];
};

// Some bundled genus and family names lack the rank suffix. They may be the
// stem of the name, the name of a member species or a name at another rank.
// A name takes the suffix only when a bundled dictionary gives that suffixed
// form for the same scientific name. Other names without the suffix are not
// used. Look-alike kanji are read first. Names from the user's own
// dictionaries are kept as written.
function normalizedBundledNames(groups) {
  groups = groups.map(sources => sources.map(source => ({ ...source, records: source.records.map(withKatakana) })));
  const keys = ([rank, scientificName, , , accepted = '']) => [scientificName, accepted]
    .filter(Boolean).map(name => `${rank}\t${clean(name).toLowerCase()}`);
  const attested = new Set();
  for (const { records } of groups.flat()) {
    for (const fields of records) {
      const suffix = rankSuffixes[fields[0]];
      const name = suffix && clean(fields[2]);
      if (name?.endsWith(suffix)) for (const key of keys(fields)) attested.add(`${key}\t${name}`);
    }
  }
  const withSuffix = fields => {
    const suffix = rankSuffixes[fields[0]];
    const name = suffix && clean(fields[2]);
    if (!suffix || name.endsWith(suffix)) return [fields];
    const [, stem = name, note] = trailingNote.exec(name) || [];
    const renamed = japaneseName => [[fields[0], fields[1], japaneseName, ...fields.slice(3)]];
    // A note that gives another name at the same rank leaves the first name.
    if (stem.endsWith(suffix) && (note === undefined || note.endsWith(suffix))) return renamed(stem);
    const suffixed = stem.endsWith(suffix) ? stem : stem + suffix;
    return keys(fields).some(key => attested.has(`${key}\t${suffixed}`)) ? renamed(suffixed) : [];
  };
  return groups.map(sources => sources.map(source => ({ ...source, records: source.records.flatMap(withSuffix) })));
}

function nameIndex(sources, supplemental = []) {
  const byName = new Map();
  const rankByName = new Map();
  const byLineage = new Map();
  const addRank = (name, rank) => {
    if (!rankByName.has(name)) rankByName.set(name, rank);
    else if (rankByName.get(name) !== rank) rankByName.set(name, null);
  };
  const add = ([rank, scientificName, japaneseName, path, accepted = ''], source, requiredAncestor) => {
    const name = clean(scientificName).toLowerCase();
    if (!byLineage.has(path)) {
      const ancestors = pathTokens(path);
      for (const token of ancestors) if (token.rank) addRank(token.name, token.rank);
      byLineage.set(path, ancestors);
    }
    let ancestors = byLineage.get(path);
    if (rank === 'species' && !ancestors.some(token => token.rank === 'genus')) {
      const genus = clean(scientificName).split(' ')[0].toLowerCase();
      if (genus !== name) {
        ancestors = [...ancestors, { name: genus, rank: 'genus' }];
        addRank(genus, 'genus');
      }
    }
    const domain = ancestors.find(token => domainNames.has(token.name))?.name
      || (ancestors.some(token => eukaryoteKingdoms.has(token.name)) || eukaryoteKingdoms.has(requiredAncestor) ? 'eukaryota' : '');
    addRank(name, rank);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ rank, scientificName: accepted || scientificName, japaneseName, source, ancestors, requiredAncestor, domain });
  };
  for (const { name, url, records, requiredAncestor, pageUrl } of sources) {
    const citation = url ? `${name} (${url})` : name;
    // A sixth field names the page that supports the record, such as a
    // Wikipedia article, so each name can be traced to its source.
    const pageCitation = page => `${name}「${page}」 (${pageUrl}${page.replace(/ /g, '_').replace(/[%?#"<>]/g, encodeURIComponent)})`;
    for (const fields of records) add(fields, pageUrl && fields[5] ? pageCitation(fields[5]) : citation, requiredAncestor?.toLowerCase());
  }
  for (const { fields, source } of supplemental) add(fields, source);

  const rankOf = ({ name, rank }) => {
    if (domainNames.has(name)) return 'domain';
    if (eukaryoteKingdoms.has(name)) return 'kingdom';
    return rank || rankByName.get(name);
  };
  return { byName, rankOf };
}

function addToRank(map, rank, name) {
  if (!map.has(rank)) map.set(rank, new Set());
  map.get(rank).add(name);
}

// Long NAP paths contain unranked clades which some checklists place at
// phylum, class or order. Exact names at those ranks can coexist with them.
const strictRank = rank => rank !== 'phylum' && rank !== 'class' && rank !== 'order';
const variableSpeciesRanks = new Set(['order', 'family', 'genus']);

function compatible(record, context, explicitContext, rankOf, requireLineage, allowSpeciesLineageDifferences = false) {
  const domains = context.get('domain');
  if (record.domain && domains && (domains.size !== 1 || !domains.has(record.domain))) return false;
  if (record.rank === 'species') {
    if ((context.get('kingdom')?.size ?? 0) > 1) return false;
    if (!record.domain && domains && (domains.size !== 1 || !domains.has('eukaryota'))) return false;
  }
  let corroborated = !requireLineage;
  for (const ancestor of record.ancestors) {
    const rank = rankOf(ancestor);
    const explicit = requireLineage && explicitContext.get(rank);
    const names = explicit || context.get(rank);
    const checkAncestry = !allowSpeciesLineageDifferences || !variableSpeciesRanks.has(rank);
    if (checkAncestry && names && (!names.has(ancestor.name) || (names.size > 1 && (explicit || !requireLineage || strictRank(rank))))) return false;
    // A species' genus is already in its binomial, so check an additional rank
    // for XR records. Domain alone gives too little evidence of identity.
    if (names?.has(ancestor.name) && rank && rank !== 'domain'
      && (record.rank !== 'species' || (rank !== 'genus' && rank !== 'kingdom'))) corroborated = true;
  }
  return corroborated;
}

function rankedMatches(tokens, { byName, rankOf }, requireLineage = false) {
  const candidates = new Map();
  if (!tokens.some(token => byName.has(token.name))) return candidates;
  const pathRanks = new Map();
  const explicitRanks = new Map();
  const rankedTokens = tokens.map(token => {
    const knownRank = rankOf(token);
    if (knownRank) addToRank(pathRanks, knownRank, token.name);
    if (token.rank) addToRank(explicitRanks, knownRank, token.name);
    return { ...token, knownRank };
  });
  const context = new Map(), explicitContext = new Map(), seen = new Set();
  for (const [position, token] of rankedTokens.entries()) {
    const candidatesForName = (byName.get(token.name) || []).filter(record => (!token.rank || token.rank === record.rank)
      && (record.rank !== 'species' || position === tokens.length - 1)
      && (!record.requiredAncestor || seen.has(record.requiredAncestor)));
    const matches = candidatesForName.filter(record => compatible(record, context, explicitContext, rankOf, requireLineage));
    if (position === tokens.length - 1 && !matches.some(record => record.rank === 'species')) {
      // When the terminal name is exact, retry species with alternate
      // intermediate classifications. Higher ranks still disambiguate names.
      matches.push(...candidatesForName.filter(record => record.rank === 'species'
        && compatible(record, context, explicitContext, rankOf, requireLineage, true)));
    }
    const ambiguousRank = new Set(matches.map(record => record.rank)).size > 1;
    for (const record of matches) {
      if (!candidates.has(record.rank)) candidates.set(record.rank, []);
      const explicit = requireLineage && explicitRanks.get(record.rank);
      const conflictingRank = explicit ? explicit.size !== 1 || !explicit.has(token.name)
        : (!requireLineage || strictRank(record.rank)) && (pathRanks.get(record.rank)?.size ?? 0) > 1;
      candidates.get(record.rank).push({ record, position, ambiguousRank: ambiguousRank || conflictingRank });
    }
    seen.add(token.name);
    if (token.knownRank) addToRank(context, token.knownRank, token.name);
    if (token.rank) addToRank(explicitContext, token.knownRank, token.name);
  }
  return candidates;
}

export function makeJapaneseNames(sources, supplemental = [], catalogue = [], wikipedia = []) {
  [sources, catalogue, wikipedia] = normalizedBundledNames([sources, catalogue, wikipedia]);
  const primaryIndex = nameIndex(sources, supplemental);
  const catalogueIndex = nameIndex(catalogue);
  const wikipediaIndex = nameIndex(wikipedia);
  const group = path => {
    const fromPath = taxonomicGroup(path);
    if (fromPath) return fromPath;
    const raw = String(path ?? '').trim();
    if (!raw || noClassification.test(raw)) return '';
    const tokens = pathTokens(raw);
    if (tokens.length !== 1) return '';
    const [token] = tokens;
    const candidates = [...(primaryIndex.byName.get(token.name) || []), ...(catalogueIndex.byName.get(token.name) || [])];
    const ancestors = new Set();
    const ranksFound = new Set();
    for (const record of candidates) {
      if (token.rank && record.rank !== token.rank) continue;
      ranksFound.add(record.rank);
      if (ranksFound.size > 1) return '';
      for (const { name, rank } of record.ancestors) {
        ancestors.add(rank ? `${rank[0]}__${name}` : name);
      }
    }
    return taxonomicGroup([...ancestors].join(';'));
  };
  const lookup = path => {
    const raw = String(path ?? '').trim();
    if (!raw || noClassification.test(raw)) return emptyMatch('not_applicable');
    const host = silvaOrganelle.exec(raw)?.[1];
    // SILVA lists organelles under their bacterial ancestry, then names the
    // eukaryotic host in the terminal field.
    const hostLineage = raw.includes('Chloroplast') ? 'd__Eukaryota;k__Plantae' : 'd__Eukaryota';
    const tokens = pathTokens(host ? `${hostLineage};s__${host}` : raw);
    if (!tokens.length) return emptyMatch('not_applicable');
    const primary = rankedMatches(tokens, primaryIndex);
    let xr, wp;
    let ambiguous = false;
    for (const rank of ranks) {
      // Wikipedia is the last source at each rank. Like XR, its records need
      // a corroborating ancestor in the path.
      const matches = primary.get(rank) || (xr ??= rankedMatches(tokens, catalogueIndex, true)).get(rank)
        || (wp ??= rankedMatches(tokens, wikipediaIndex, true)).get(rank);
      if (!matches) continue;
      const { position, record } = matches[0];
      const name = record.japaneseName.normalize('NFC'), scientific = clean(record.scientificName).toLowerCase();
      if (matches.some(candidate => candidate.ambiguousRank || candidate.position !== position
        || candidate.record.japaneseName.normalize('NFC') !== name
        || clean(candidate.record.scientificName).toLowerCase() !== scientific)) {
        ambiguous = true;
        continue;
      }
      return {
        japaneseName: record.japaneseName,
        rank,
        scientificName: record.scientificName,
        source: [...new Set(matches.map(candidate => candidate.record.source))].join(' | '),
        status: ambiguous || position < tokens.length - 1 ? 'fallback' : 'matched',
      };
    }
    return emptyMatch(ambiguous ? 'ambiguous' : 'unmatched');
  };
  return { lookup, group, sources: [...sources, ...catalogue, ...wikipedia].map(({ name, url, license, records }) => ({ name, url, license, records: records.length })) };
}

async function readDictionary(url, signal) {
  let response;
  if (url.protocol === 'file:' && globalThis.process?.versions?.node) {
    const { readFile } = await import('node:fs/promises');
    response = new Response(await readFile(url, { signal }));
  } else {
    response = await fetch(url, { signal });
    if (!response.ok) throw Error(`同梱の和名辞書を読み込めません (HTTP ${response.status})。`);
  }
  const decoded = url.pathname.endsWith('.gz')
    ? new Response(response.body.pipeThrough(new DecompressionStream('gzip')))
    : response;
  const { sources } = await decoded.json();
  if (!Array.isArray(sources)) throw Error('和名辞書の形式が正しくありません。');
  return sources;
}

export async function loadJapaneseNames({ supplementalFiles = [], signal } = {}) {
  const notes = [];
  const optional = (file, label) => readDictionary(new URL(`../names/${file}`, import.meta.url), signal).catch(() => {
    signal?.throwIfAborted();
    notes.push(`${label} の補足辞書を読み込めなかったため、利用可能な辞書で照合しました。`);
    return [];
  });
  const [sources, supplements, catalogue, wikipedia] = await Promise.all([
    readDictionary(new URL('../names/dictionary.json', import.meta.url), signal),
    Promise.all(supplementalFiles.map(async file => supplementalSource(file.name, await file.text()))),
    optional('catalogue-of-life.json.gz', 'Catalogue of Life XR'),
    optional('wikipedia.json.gz', '日本語版ウィキペディア'),
  ]);
  signal?.throwIfAborted();
  return { ...makeJapaneseNames(sources, supplements.flat(), catalogue, wikipedia), warnings: notes };
}

export const japaneseNameColumns = prefix => ['ja.name', 'ja.rank', 'ja.scientific_name', 'ja.source', 'ja.status'].map(field => `${prefix}.${field}`);
export const japaneseNameValues = ({ japaneseName, rank, scientificName, source, status }) => [japaneseName, rank, scientificName, source, status];

export const annotationJapaneseHeaders = [...japaneseNameColumns('lca'), ...japaneseNameColumns('top.taxpath')];
export const annotationGroupHeaders = ['lca.group', 'top.taxpath.group'];
export const annotationGroupValues = ({ lca = '', topTaxpath = '' } = {}) => [lca, topTaxpath];

export function annotationJapaneseValues({ lca, topTaxpath }) {
  return [...japaneseNameValues(lca), ...japaneseNameValues(topTaxpath)];
}

export function addAnnotationJapaneseNames(rows, dictionary) {
  const byPath = new Map();
  const lookup = path => {
    if (!byPath.has(path)) byPath.set(path, dictionary.lookup(path));
    return byPath.get(path);
  };
  const counts = { lca: {}, topTaxpath: {} };
  for (const { annotation } of rows) {
    annotation.japaneseNames = { lca: lookup(annotation.lca), topTaxpath: lookup(annotation.topTaxpath) };
    for (const [key, { rank, status }] of Object.entries(annotation.japaneseNames)) {
      const category = rank || status;
      counts[key][category] = (counts[key][category] || 0) + 1;
    }
  }
  return { sources: dictionary.sources, counts };
}

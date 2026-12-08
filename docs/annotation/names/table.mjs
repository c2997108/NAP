import { japaneseNameColumns, japaneseNameValues } from '../app/japanese-names.mjs';
import { taxonomicGroup } from '../app/taxonomic-group.mjs';
import { outputBlob } from '../../shared/output-blob.mjs';
import { readDbclsCandidates, terminalSpeciesName } from './dbcls.mjs';

const taxonomyHeaders = new Map([
  ['lca', 'lca'],
  ['toptaxpath', 'top.taxpath'],
  ['toptaxonomypath', 'top.taxpath'],
  ['taxonomypath', 'taxonomy_path'],
  ['taxpath', 'taxonomy_path'],
  ['taxonomy', 'taxonomy_path'],
]);
const normalizeHeader = header => header.normalize('NFKC').trim().toLowerCase().replace(/[.\s_-]+/g, '');
export const taxonomyColumnPrefix = header => taxonomyHeaders.get(normalizeHeader(header));
export const NAP_COUNT_HEADERS = ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity'];
const METRIC_HEADERS = [NAP_COUNT_HEADERS.slice(-2), ['nt.identity', 'nt.coverage']];

const dbclsColumns = prefix => [`${prefix}.dbcls.review_candidates`, `${prefix}.dbcls.sources`];
const annotationColumns = prefix => [...japaneseNameColumns(prefix), `${prefix}.group`];

function afterAnnotationColumns(headers, index, prefix) {
  const derived = new Set([...annotationColumns(prefix), ...dbclsColumns(prefix)].map(normalizeHeader));
  while (index < headers.length && derived.has(normalizeHeader(headers[index].trim().replace(/\.\d+$/, '')))) index++;
  return index;
}

export function napCountLayout(headers, firstRow) {
  if (firstRow?.length !== headers.length || !NAP_COUNT_HEADERS.slice(0, 4).every((header, index) => headers[index] === header)) return null;
  const top = afterAnnotationColumns(headers, 4, 'lca');
  if (headers[top] !== 'top.taxpath') return null;
  const metrics = afterAnnotationColumns(headers, top + 1, 'top.taxpath');
  if (!METRIC_HEADERS.some(columns => columns.every((header, index) => headers[metrics + index] === header))) return null;

  // Samples follow the metrics. A previously saved TSV can have annotation
  // columns after the samples, whose numeric values must remain separate.
  const countStart = metrics + 2;
  let countEnd = countStart;
  while (countEnd < headers.length && firstRow[countEnd].trim() && Number.isFinite(Number(firstRow[countEnd]))) countEnd++;
  return countEnd > countStart ? { taxonomy: [3, top], metrics, countStart, countEnd } : null;
}

export function pastedPathsToTable(text) {
  if (text.includes('\t')) throw Error('タブ区切りの表はTSVファイルとして選択してください。');
  const paths = text.split(/\r\n|[\r\n]/).map(line => line.trim()).filter(Boolean);
  if (!paths.length) throw Error('分類パスを貼り付けてください。');
  return ['taxonomy_path', ...paths].join('\n');
}

export function enrichTable(text, dictionary, { previewLimit = 50, dbclsText = null, rowNumbers } = {}) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|[\r\n]/);
  const headers = lines[0].split('\t');
  const layout = napCountLayout(headers, lines.find((line, index) => index > 0 && line)?.split('\t'));
  const scopes = (layout?.taxonomy ?? headers.map((_, index) => index)).flatMap(index => {
    const header = headers[index];
    const prefix = taxonomyColumnPrefix(header);
    return prefix ? [{ header, index, prefix }] : [];
  });
  if (!scopes.length) throw Error('ヘッダーに lca、top.taxpath、taxonomy_path のいずれかが必要です。');
  if (new Set(scopes.map(scope => scope.prefix)).size !== scopes.length) {
    throw Error('同じ種類の分類列が複数あります。分類列の名前を確認してください。');
  }
  const dbcls = dbclsText !== null ? { count: 0, preview: [] } : null;
  const resultHeaders = [...headers];
  const existing = new Map();
  for (const [index, header] of headers.entries()) {
    const key = normalizeHeader(header);
    if (!existing.has(key)) existing.set(key, []);
    if (!layout || index < layout.countStart || index >= layout.countEnd) existing.get(key).push(index);
  }

  function upsertColumn(column) {
    let name = column;
    let suffix = 2;
    while (existing.has(normalizeHeader(name))) {
      const indexes = existing.get(normalizeHeader(name));
      if (indexes.length) return indexes;
      name = `${column}.${suffix++}`;
    }
    const indexes = [resultHeaders.length];
    resultHeaders.push(name);
    existing.set(normalizeHeader(name), indexes);
    return indexes;
  }

  const adjacent = new Map();
  const trailing = [];
  const populated = new Set();
  for (const scope of scopes) {
    const { index, prefix } = scope;
    const columns = [...annotationColumns(prefix), ...(dbcls ? dbclsColumns(prefix) : [])];
    scope.destinations = columns.map(upsertColumn);
    const indexes = scope.destinations.flat();
    for (const destination of indexes) populated.add(destination);
    if (prefix === 'taxonomy_path') trailing.push(...indexes);
    else adjacent.set(index, indexes);
  }
  const baseOrder = headers.flatMap((_, index) => populated.has(index) ? [] : [index, ...(adjacent.get(index) ?? [])]);
  const excelColumnOrder = [...baseOrder, ...trailing];

  function* tableRows() {
    for (let index = 1; index < lines.length; index++) {
      const line = lines[index];
      if (line === '' && (headers.length > 1 || index === lines.length - 1)) continue;
      const cells = line.split('\t');
      const lineNumber = rowNumbers?.[index - 1] ?? index + 1;
      if (cells.length !== headers.length) throw Error(`${lineNumber}行目の列数がヘッダーと一致しません。`);
      yield { cells, lineNumber };
    }
  }

  const searchedPaths = new Map();
  let dbclsIndex;
  if (dbcls) {
    const scientificNames = new Set();
    for (const { cells } of tableRows()) {
      for (const scope of scopes) {
        const path = cells[scope.index];
        if (searchedPaths.has(path)) continue;
        const match = dictionary.lookup(path);
        const scientificName = match.rank === 'species' ? '' : terminalSpeciesName(path);
        searchedPaths.set(path, { match, scientificName });
        if (scientificName) scientificNames.add(scientificName);
      }
    }
    dbclsIndex = readDbclsCandidates(dbclsText, scientificNames);
  }

  const parts = [];
  let chunk = '\uFEFF' + resultHeaders.join('\t') + '\n';
  const preview = [];
  const counts = { matched: 0, fallback: 0, ambiguous: 0, unmatched: 0, not_applicable: 0 };
  let rowCount = 0;
  for (const { cells, lineNumber } of tableRows()) {
    for (const scope of scopes) {
      const path = cells[scope.index];
      const searched = searchedPaths.get(path);
      const match = searched?.match ?? dictionary.lookup(path);
      const group = dictionary.group?.(path) ?? taxonomicGroup(path);
      counts[match.status]++;
      const values = [...japaneseNameValues(match), group];
      if (rowCount < previewLimit) preview.push({ line: lineNumber, column: scope.header, path, group, ...match });
      if (dbcls) {
        const candidates = dbclsIndex.get(searched.scientificName) || [];
        values.push(
          candidates.map(({ name }) => name).join(' | '),
          candidates.flatMap(({ name, citations }) => citations.map(citation => `${name}（${citation}）`)).join(' | '),
        );
        if (candidates.length) {
          dbcls.count++;
          if (dbcls.preview.length < previewLimit) {
            dbcls.preview.push({ line: lineNumber, column: scope.header, scientificName: searched.scientificName, candidates });
          }
        }
      }
      for (const [index, destinations] of scope.destinations.entries()) {
        for (const destination of destinations) cells[destination] = values[index];
      }
    }
    chunk += cells.join('\t') + '\n';
    if (chunk.length >= 1024 * 1024) {
      parts.push(chunk);
      chunk = '';
    }
    rowCount++;
  }
  if (!rowCount) throw Error('表に照合するデータ行がありません。');
  if (chunk) parts.push(chunk);
  return { rowCount, excelColumnOrder, preview, counts, dbcls, warnings: dictionary.warnings || [], blob: outputBlob(parts, { type: 'text/tab-separated-values;charset=utf-8' }) };
}

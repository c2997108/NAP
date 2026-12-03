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
export const NAP_COUNT_HEADERS = ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity'];
const NT_COUNT_HEADERS = [...NAP_COUNT_HEADERS.slice(0, -2), 'nt.identity', 'nt.coverage'];

function napCountTable(headers, lines) {
  const matchesHeader = [NAP_COUNT_HEADERS, NT_COUNT_HEADERS].some(prefix => prefix.every((header, index) => headers[index] === header));
  if (headers.length <= NAP_COUNT_HEADERS.length || !matchesHeader) return false;
  const cells = lines.find((line, index) => index > 0 && line)?.split('\t');
  return cells?.length === headers.length && cells.slice(NAP_COUNT_HEADERS.length).every(value => value.trim() && Number.isFinite(Number(value)));
}

function unusedColumn(column, existing) {
  let name = column;
  let suffix = 2;
  while (existing.has(normalizeHeader(name))) name = `${column}.${suffix++}`;
  existing.add(normalizeHeader(name));
  return name;
}

export function pastedPathsToTable(text) {
  if (text.includes('\t')) throw Error('タブ区切りの表はTSVファイルとして選択してください。');
  const paths = text.split(/\r\n|[\r\n]/).map(line => line.trim()).filter(Boolean);
  if (!paths.length) throw Error('分類パスを貼り付けてください。');
  return ['taxonomy_path', ...paths].join('\n');
}

export function enrichTable(text, dictionary, { previewLimit = 50, dbclsText = null } = {}) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|[\r\n]/);
  const headers = lines[0].split('\t');
  const isNapCounts = napCountTable(headers, lines);
  const scopeHeaders = isNapCounts ? headers.slice(0, NAP_COUNT_HEADERS.length) : headers;
  const scopes = scopeHeaders.flatMap((header, index) => {
    const prefix = taxonomyHeaders.get(normalizeHeader(header));
    return prefix ? [{ header, index, prefix }] : [];
  });
  if (!scopes.length) throw Error('ヘッダーに lca、top.taxpath、taxonomy_path のいずれかが必要です。');
  if (new Set(scopes.map(scope => scope.prefix)).size !== scopes.length) {
    throw Error('同じ種類の分類列が複数あります。分類列の名前を確認してください。');
  }
  const dbcls = dbclsText !== null ? { count: 0, preview: [] } : null;
  const adjacent = new Map();
  const trailing = [];
  let nextColumn = headers.length;
  const added = scopes.flatMap(({ index, prefix }) => {
    const columns = [
      ...japaneseNameColumns(prefix),
      `${prefix}.group`,
      ...(dbcls ? [`${prefix}.dbcls.review_candidates`, `${prefix}.dbcls.sources`] : []),
    ];
    const indexes = columns.map(() => nextColumn++);
    if (prefix === 'taxonomy_path') trailing.push(...indexes);
    else adjacent.set(index, indexes);
    return columns;
  });
  const existing = new Set(headers.map(normalizeHeader));
  const duplicate = !isNapCounts && added.find(column => existing.has(normalizeHeader(column)));
  if (duplicate) throw Error(`すでに ${duplicate} 列があります。和名付与前の表を選択してください。`);
  const resultHeaders = isNapCounts ? added.map(column => unusedColumn(column, existing)) : added;
  const excelColumnOrder = [...headers.flatMap((_, index) => [index, ...(adjacent.get(index) ?? [])]), ...trailing];

  function* tableRows() {
    for (let index = 1; index < lines.length; index++) {
      const line = lines[index];
      if (line === '' && (headers.length > 1 || index === lines.length - 1)) continue;
      const cells = line.split('\t');
      if (cells.length !== headers.length) throw Error(`${index + 1}行目の列数がヘッダーと一致しません。`);
      yield { line, cells, lineNumber: index + 1 };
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
  let chunk = '\uFEFF' + [...headers, ...resultHeaders].join('\t') + '\n';
  const preview = [];
  const counts = { matched: 0, fallback: 0, ambiguous: 0, unmatched: 0, not_applicable: 0 };
  let rowCount = 0;
  for (const { line, cells, lineNumber } of tableRows()) {
    const values = [];
    for (const scope of scopes) {
      const path = cells[scope.index];
      const searched = searchedPaths.get(path);
      const match = searched?.match ?? dictionary.lookup(path);
      const group = dictionary.group?.(path) ?? taxonomicGroup(path);
      counts[match.status]++;
      values.push(...japaneseNameValues(match), group);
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
    }
    chunk += line + '\t' + values.join('\t') + '\n';
    if (chunk.length >= 1024 * 1024) {
      parts.push(chunk);
      chunk = '';
    }
    rowCount++;
  }
  if (!rowCount) throw Error('表に照合するデータ行がありません。');
  if (chunk) parts.push(chunk);
  return { rowCount, napCountWidth: isNapCounts ? headers.length : 0, excelColumnOrder, preview, counts, dbcls, warnings: dictionary.warnings || [], blob: outputBlob(parts, { type: 'text/tab-separated-values;charset=utf-8' }) };
}

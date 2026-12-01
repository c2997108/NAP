const columns = ['col1', 'col2', 'col3', 'col4', 'col5', 'id'];
const binomial = /^([A-Z][a-z]+) ([a-z][a-z-]+)$/;
const rankPrefix = /^([dkpcofgs])__/i;
const placeholders = new Set(['sp', 'spp', 'cf', 'aff', 'nr', 'indet', 'unidentified', 'uncultured', 'unknown', 'bacterium', 'species']);
const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const clean = value => value.trim().replace(/\s+/g, ' ');
const normalizeName = value => clean(value.normalize('NFKC').replace(/_+/g, ' '));

function speciesName(value) {
  const match = binomial.exec(normalizeName(value));
  return match && !placeholders.has(match[2]) ? match : null;
}

export function terminalSpeciesName(path) {
  const tokens = path.normalize('NFKC').split(';').map(token => token.trim()).filter(Boolean);
  const terminal = tokens.pop() || '';
  const terminalRank = rankPrefix.exec(terminal)?.[1].toLowerCase();
  if (terminalRank && terminalRank !== 's') return '';
  const match = speciesName(terminal.replace(rankPrefix, ''));
  if (!match) return '';
  for (const token of tokens) {
    const rank = rankPrefix.exec(token)?.[1].toLowerCase();
    const name = normalizeName(token.replace(rankPrefix, ''));
    if (rank === 's' || speciesName(name) || (rank === 'g' && name !== match[1])) return '';
  }
  return match[0];
}

function* csvRows(text) {
  const field = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|[\r\n]|$)/gy;
  if (text.startsWith('\uFEFF')) field.lastIndex = 1;
  let row = [];
  let record = 1;
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match) throw Error(`DBCLSのCSVの${record}件目に無効な引用符または区切りがあります。`);
    const [, value, separator] = match;
    row.push(value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value);
    if (separator === ',') continue;
    yield row;
    row = [];
    record++;
  }
  if (row.length) yield [...row, ''];
}

export function readDbclsCandidates(text, scientificNames) {
  const rows = csvRows(text);
  const header = rows.next().value;
  if (header?.length !== columns.length || columns.some((column, index) => header[index] !== column)) {
    throw Error('DBCLSのCSVのヘッダーを確認してください。TogoDBの学名・和名CSV（col1,col2,col3,col4,col5,id）が必要です。');
  }
  const bySpecies = new Map();
  let record = 1;
  for (const row of rows) {
    record++;
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== columns.length) throw Error(`DBCLSのCSVの${record}件目の列数がヘッダーと一致しません。`);
    const [scientific, vernacular, publisher, title, edition] = row;
    const scientificName = speciesName(scientific)?.[0];
    if (!scientificNames.has(scientificName)) continue;
    const name = clean(vernacular.normalize('NFC'));
    if (!japanese.test(name) || /^[=+\-@]/.test(name.normalize('NFKC'))) continue;
    const citation = [title, publisher, edition].map(clean).filter(Boolean).join(' / ') || 'DBCLS / TogoDB';
    if (!bySpecies.has(scientificName)) bySpecies.set(scientificName, new Map());
    const byName = bySpecies.get(scientificName);
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name).add(citation);
  }
  return new Map([...bySpecies].map(([scientificName, names]) => [
    scientificName,
    [...names].map(([name, citations]) => ({ name, citations: [...citations] })),
  ]));
}

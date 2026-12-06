import { parseTable, parseTableRows } from './core.mjs';

const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const shortenedCell = '[全文は all.cnt.seq.qual.clust.txt を参照]';

async function readXlsx(file) {
  const { read, utils } = await import('../vendor/xlsx.mjs');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let workbook;
  try {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) throw Error('Missing ZIP signature');
    workbook = read(bytes, { type: 'array', cellDates: true, cellFormula: false, cellHTML: false, cellText: false });
  } catch (error) {
    throw Error('XLSXファイルを読み込めません。Excelで開ける .xlsx ファイルを指定してください。', { cause: error });
  }
  const sheetName = workbook.SheetNames.find(name => {
    const sheet = workbook.Sheets?.[name];
    return sheet?.A1?.v === 'id' && sheet?.B1?.v === 'seq' && sheet?.C1?.v === 'qual';
  });
  if (sheetName === undefined) throw Error('XLSXの1行目に id・seq・qual・サンプル別カウントがあるシートを指定してください。');

  // Use populated cell addresses so an unused or formatted range does not
  // allocate a rectangular grid, and a missing value stays empty.
  const rows = new Map();
  const sheet = workbook.Sheets[sheetName];
  for (const address of Object.keys(sheet)) {
    if (address.startsWith('!')) continue;
    const { t, v } = sheet[address];
    if (t === 'z' || v === '') continue;
    if (!(t === 's' && typeof v === 'string') && !(t === 'n' && Number.isFinite(v))) throw Error(`XLSXの「${sheetName}」${address}: 文字列または数値のセルを指定してください。`);
    const value = String(v);
    if (/[\t\r\n]/.test(value)) throw Error(`XLSXの「${sheetName}」${address}: セル内のタブや改行を除いてください。`);
    const { r, c } = utils.decode_cell(address);
    if (r > 0 && (c === 1 || c === 2) && value === shortenedCell) {
      throw Error(`XLSXの「${sheetName}」${address}: Excelのセル長上限により配列または品質が省略されています。元の all.cnt.seq.qual.clust.txt を指定してください。`);
    }
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r)[c] = value;
  }
  const header = Array.from(rows.get(0), value => value ?? '');
  function* fields() {
    for (const rowNumber of [...rows.keys()].sort((a, b) => a - b)) {
      if (rowNumber === 0) continue;
      const row = rows.get(rowNumber);
      if (row.length > header.length) throw Error(`${rowNumber + 1}行目: 列数が一致しません。`);
      yield [rowNumber + 1, Array.from({ length: header.length }, (_, index) => row[index] ?? '')];
    }
  }
  const table = parseTableRows(header, fields());
  const sourceText = header.join('\t') + '\n' + table.rows.map(row => [row.id, row.seq, row.qual, ...row.counts].join('\t')).join('\n') + '\n';
  return { sourceText, table, sheetName };
}

export async function readAnnotationTable(file) {
  if (/\.xlsx$/i.test(file.name) || file.type === xlsxType) return readXlsx(file);
  const sourceText = await file.text();
  return { sourceText, table: parseTable(sourceText) };
}

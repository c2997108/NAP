import { parseTable, parseTableRows } from './core.mjs';
import { isXlsx, readXlsxWorkbook, xlsxCellText } from './xlsx-input.mjs';

const shortenedCell = '[全文は all.cnt.seq.qual.clust.txt を参照]';

async function readXlsx(file) {
  const { workbook, decodeCell } = await readXlsxWorkbook(file);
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
    const value = xlsxCellText(sheet[address], sheetName, address);
    if (value === '') continue;
    const { r, c } = decodeCell(address);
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
  if (isXlsx(file)) return readXlsx(file);
  const sourceText = await file.text();
  return { sourceText, table: parseTable(sourceText) };
}

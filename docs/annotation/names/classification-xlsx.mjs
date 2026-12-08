import { japaneseNameColumns } from '../app/japanese-names.mjs';
import { readXlsxWorkbook, xlsxCellText } from '../app/xlsx-input.mjs';
import { NAP_COUNT_HEADERS, taxonomyColumnPrefix } from './table.mjs';

const [id, seq, qual, lca, topTaxpath, ...metrics] = NAP_COUNT_HEADERS;
const annotationWorkbookPrefixes = [true, false].map(named => {
  const generated = prefix => [...(named ? japaneseNameColumns(prefix) : []), `${prefix}.group`];
  return [id, seq, qual, lca, ...generated(lca), topTaxpath, ...generated(topTaxpath), ...metrics];
});

function originalColumns(headers) {
  const prefix = annotationWorkbookPrefixes.find(columns => columns.every((header, index) => headers[index] === header));
  // The grouped rRNA workbook includes computed columns. Re-annotate its
  // original taxonomy paths and preserve every sample column after the metrics.
  const columns = headers.map((_, index) => index);
  return prefix ? columns.filter(index => index >= prefix.length || NAP_COUNT_HEADERS.includes(prefix[index])) : columns;
}

export async function readClassificationXlsx(file) {
  const { workbook, decodeCell } = await readXlsxWorkbook(file);
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const headers = [];
    for (const address of Object.keys(sheet)) {
      const cell = sheet[address];
      if (/^[A-Z]+1$/.test(address) && cell.t !== 'z' && cell.v !== '') {
        headers[decodeCell(address).c] = { cell, address };
      }
    }
    if (!headers.some(({ cell }) => typeof cell.v === 'string' && taxonomyColumnPrefix(cell.v))) continue;

    const values = Array.from(headers, header => header ? xlsxCellText(header.cell, sheetName, header.address) : '');
    const columns = originalColumns(values);
    const projection = new Map(columns.map((source, target) => [source, target]));
    const rows = new Map();
    for (const address of Object.keys(sheet)) {
      if (address.startsWith('!')) continue;
      const { r, c } = decodeCell(address);
      if (!r || (c < headers.length && !projection.has(c))) continue;
      const value = xlsxCellText(sheet[address], sheetName, address);
      if (value === '') continue;
      if (c >= headers.length) throw Error(`XLSXの「${sheetName}」${r + 1}行目の列数がヘッダーと一致しません。`);
      if (value === '[全文はall.cnt.seq.qual.tax.sp.txtを参照]' && taxonomyColumnPrefix(values[c])) {
        throw Error(`XLSXの「${sheetName}」${address}: 分類パスの全文を含む all.cnt.seq.qual.tax.sp.txt を指定してください。`);
      }
      if (!rows.has(r)) rows.set(r, []);
      rows.get(r)[projection.get(c)] = value;
    }

    const indices = [...rows.keys()].sort((a, b) => a - b);
    const lines = [columns.map(index => values[index]).join('\t')];
    for (const index of indices) {
      const row = rows.get(index);
      lines.push(Array.from({ length: columns.length }, (_, column) => row[column] ?? '').join('\t'));
    }
    return { text: lines.join('\n'), rowNumbers: indices.map(index => index + 1) };
  }
  throw Error('XLSXの1行目に lca、top.taxpath、taxonomy_path のいずれかがあるシートを指定してください。');
}

import { outputChunks } from '../../shared/output-blob.mjs';
import { tableWorkbook } from '../../shared/table-workbook.mjs';
import { napCountLayout } from './table.mjs';

const ANNOTATION_COLUMNS = ['id', 'lca', 'top.taxpath', 'align.len', 'identity'];
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function isPrefix(columns, headers) {
  return columns.every((header, index) => headers[index] === header);
}

function numberColumns(headers, firstRow) {
  const layout = napCountLayout(headers, firstRow);
  if (layout) {
    return headers.map((_, index) => index >= layout.metrics && index < layout.countEnd);
  }
  if (isPrefix(ANNOTATION_COLUMNS, headers)) {
    return headers.map((_, index) => index === ANNOTATION_COLUMNS.length - 2 || index === ANNOTATION_COLUMNS.length - 1);
  }
  return [];
}

async function* lines(file) {
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  for await (const bytes of outputChunks(file)) {
    const text = carry + decoder.decode(bytes, { stream: true });
    let start = 0;
    let end;
    while ((end = text.indexOf('\n', start)) !== -1) {
      yield text.slice(start, end).replace(/\r$/, '');
      start = end + 1;
    }
    carry = text.slice(start);
  }
  carry += decoder.decode();
  if (carry) yield carry.replace(/\r$/, '');
}

export async function namesWorkbook(file, { inputFileName, rowCount, excelColumnOrder } = {}) {
  const input = lines(file);
  try {
    const first = await input.next();
    if (first.done || !first.value) throw Error('Excelに保存する表の見出しがありません。');
    const headers = first.value.split('\t');

    async function* rows() {
      let numeric;
      for await (const line of input) {
        const cells = line.split('\t');
        numeric ??= numberColumns(headers, cells);
        const values = cells.map((text, index) => {
          if (!numeric[index] || !DECIMAL.test(text)) return text;
          const number = Number(text);
          return Number.isFinite(number) ? number : text;
        });
        yield excelColumnOrder && values.length === headers.length ? excelColumnOrder.map(index => values[index]) : values;
      }
    }

    const excelHeaders = excelColumnOrder ? excelColumnOrder.map(index => headers[index]) : headers;
    const { blob, shortenedCells } = await tableWorkbook(excelHeaders, rows(), {
      sheetName: '和名付き分類結果',
      rowCount,
      overflowLocation: inputFileName ? `${inputFileName}の和名付きTSV` : '和名付きTSV',
    });
    const warnings = shortenedCells
      ? [`${shortenedCells}セルがExcelの1セル上限（32,767文字）を超えたため、先頭部分を保存しました。全文は和名付きTSVで確認できます。`]
      : [];
    return { blob, warnings };
  } finally {
    await input.return();
  }
}

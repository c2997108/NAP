import { makeZip } from '../get-consensus/app/zip.mjs';
import { outputBlob } from './output-blob.mjs';

const OOXML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_COLUMNS = 16_384;
const MAX_ROWS = 1_048_576;
const MAX_CELL_LENGTH = 32_767;
const XML_CHUNK_LENGTH = 1024 * 1024;

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = text => text.replace(/[&<>"']/g, char => XML_ENTITIES[char])
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');

function column(index) {
  let label = '';
  for (index++; index; index = Math.floor((index - 1) / 26)) {
    label = String.fromCharCode(65 + (index - 1) % 26) + label;
  }
  return label;
}

function tableLimit(message, overflowLocation) {
  return RangeError(`${message}。全文は${overflowLocation}を保存して確認してください。`);
}

const shortenCell = text => text.slice(0, MAX_CELL_LENGTH - 1).replace(/[\ud800-\udbff]$/, '') + '…';

export async function tableWorkbook(headers, rows, {
  sheetName,
  rowCount,
  overflowLocation,
  overlongCell = shortenCell,
}) {
  if (!headers.length) throw Error('Excelに保存する表の列がありません。');
  if (headers.length > MAX_COLUMNS) throw tableLimit('Excelの列数上限（16,384列）を超えています', overflowLocation);
  if (rowCount >= MAX_ROWS) throw tableLimit('Excelの行数上限（見出しを含めて1,048,576行）を超えています', overflowLocation);

  const columns = headers.map((_, index) => column(index));
  const sheetParts = [];
  let xml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${OOXML}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><sheetData>`;
  let rowIndex = 0;
  let shortenedCells = 0;

  function append(fragment) {
    xml += fragment;
    if (xml.length >= XML_CHUNK_LENGTH) {
      sheetParts.push(outputBlob([xml]));
      xml = '';
    }
  }

  function appendRow(row) {
    rowIndex++;
    if (rowIndex > MAX_ROWS) throw tableLimit('Excelの行数上限（見出しを含めて1,048,576行）を超えています', overflowLocation);
    if (row.length !== headers.length) throw Error(`${rowIndex}行目の列数が見出しと一致しません。`);
    append(`<row r="${rowIndex}">`);
    for (const [index, value] of row.entries()) {
      const reference = columns[index] + rowIndex;
      if (typeof value === 'number' && Number.isFinite(value)) {
        append(`<c r="${reference}"><v>${value}</v></c>`);
        continue;
      }
      let text = String(value ?? '');
      if (text.length > MAX_CELL_LENGTH) {
        text = overlongCell(text);
        shortenedCells++;
      }
      append(`<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`);
    }
    append('</row>');
  }

  appendRow(headers);
  for await (const row of rows) appendRow(row);
  append(`</sheetData><autoFilter ref="A1:${columns.at(-1)}${rowIndex}"/></worksheet>`);
  if (xml) sheetParts.push(outputBlob([xml]));

  const files = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': `<workbook xmlns="${OOXML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  };
  const entries = Object.entries(files).map(([name, text]) => ({ name, blob: outputBlob([text]) }));
  entries.push({ name: 'xl/worksheets/sheet1.xml', blob: outputBlob(sheetParts) });
  const archive = await makeZip(entries, outputBlob);
  return { blob: outputBlob([archive], { type: XLSX_TYPE }), shortenedCells };
}

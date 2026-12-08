import assert from 'node:assert/strict';
import test from 'node:test';
import { annotationWorkbook } from '../public/annotation/app/workbook.mjs';
import { readClassificationXlsx } from '../public/annotation/names/classification-xlsx.mjs';
import { namesWorkbook } from '../public/annotation/names/workbook.mjs';
import { enrichTable } from '../public/annotation/names/table.mjs';
import { utils, write } from '../public/annotation/vendor/xlsx.mjs';
import { strFromU8, unzipSync } from '../public/get-consensus/vendor/fflate.mjs';

async function packageFiles(blob) {
  return unzipSync(new Uint8Array(await blob.arrayBuffer()));
}

const sheetXml = files => strFromU8(files['xl/worksheets/sheet1.xml']);
const tsv = rows => new Blob(['\uFEFF' + rows.map(row => row.join('\t')).join('\r\n') + '\r\n']);
const sheetHeaders = sheet => Array.from(sheet.match(/<row r="1">(.*?)<\/row>/)[1].matchAll(/<t xml:space="preserve">(.*?)<\/t>/g), match => match[1]);

test('the enriched Excel table retains NAP column order, numeric measurements and literal sequence data', async () => {
  const input = tsv([
    ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity', 'sample01', 'sample02', 'lca.ja.name', 'lca.group'],
    ['00123', 'ACGT', ' <&! ', 'Animalia;Apis', 'Animalia;Apis mellifera', '250', '98.6', '324', '4e-2', 'セイヨウミツバチ', '昆虫'],
  ]);
  const bytes = new Uint8Array(await input.arrayBuffer());
  // Split inside the BOM and repeatedly inside Japanese UTF-8 characters.
  const parts = Array.from({ length: Math.ceil(bytes.length / 5) }, (_, index) => bytes.subarray(index * 5, (index + 1) * 5));
  const { blob, warnings } = await namesWorkbook({ napOutput: 'byte-parts', parts });
  assert.deepEqual(warnings, []);
  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const files = await packageFiles(blob);
  assert.match(strFromU8(files['xl/workbook.xml']), /name="和名付き分類結果"/);
  const sheet = sheetXml(files);
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" state="frozen"\/>/);
  assert.match(sheet, /<autoFilter ref="A1:K2"\/>/);
  assert.match(sheet, /r="A2" t="inlineStr"><is><t xml:space="preserve">00123</);
  assert.match(sheet, /r="C2" t="inlineStr"><is><t xml:space="preserve"> &lt;&amp;! </);
  assert.match(sheet, /<c r="F2"><v>250<\/v><\/c><c r="G2"><v>98\.6<\/v><\/c><c r="H2"><v>324<\/v><\/c><c r="I2"><v>0\.04<\/v><\/c>/);
  assert.match(sheet, /r="J2" t="inlineStr"><is><t xml:space="preserve">セイヨウミツバチ</);
  assert.match(sheet, /r="K2" t="inlineStr"><is><t xml:space="preserve">昆虫</);
});

test('NAP sample headings that resemble taxonomy columns stay numeric and separate from enrichment', async () => {
  const headers = ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity', 'lca', 'taxonomy_path', 'lca.group'];
  const row = ['a', 'ACGT', 'IIII', 'Animalia;Chordata;Mammalia', 'Animalia;Arthropoda;Insecta', '4', '100', '20', '30', '40'];
  const input = [headers, row].map(cells => cells.join('\t')).join('\n');
  const names = enrichTable(input, { lookup: () => ({ status: 'unmatched' }) });
  assert.deepEqual(names.preview.map(({ group }) => group), ['哺乳類', '昆虫']);
  const [outputHeaders, outputRow] = (await names.blob.text()).split('\n').map(line => line.split('\t'));
  assert.deepEqual(outputHeaders.slice(0, headers.length), headers);
  assert.deepEqual(outputRow.slice(0, row.length), row);
  assert.equal(outputRow[outputHeaders.indexOf('lca.group.2')], '哺乳類');
  assert.equal(outputRow[outputHeaders.indexOf('top.taxpath.group')], '昆虫');
  const { blob } = await namesWorkbook(names.blob, names);
  const sheet = sheetXml(await packageFiles(blob));
  const excelHeaders = sheetHeaders(sheet);
  assert.deepEqual(excelHeaders.slice(3, 5), ['lca', 'lca.ja.name']);
  assert.deepEqual(excelHeaders.slice(9, 12), ['lca.group.2', 'top.taxpath', 'top.taxpath.ja.name']);
  assert.deepEqual(excelHeaders.slice(-3), ['lca', 'taxonomy_path', 'lca.group']);
  assert.match(sheet, /<c r="T2"><v>20<\/v><\/c><c r="U2"><v>30<\/v><\/c><c r="V2"><v>40<\/v><\/c>/);

  const annotation = { lca: row[3], topTaxpath: row[4], length: 4, identity: 100 };
  const grouped = await annotationWorkbook({
    names: headers.slice(7),
    species: [{ id: row[0], seq: row[1], qual: row[2], annotation, counts: [20, 30, 40] }],
  }, []);
  const parsed = await readClassificationXlsx(new File([grouped], 'all.cnt.seq.qual.tax.sp.xlsx'));
  assert.equal(parsed.text, input, 'The workbook group columns do not eclipse similarly named samples');
});

test('a multi-sheet XLSX selects the classification sheet and preserves its source row numbers', async () => {
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([['Readme'], ['taxonomy_path']]), 'Guide');
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ['id', 'Taxonomy path', 'note'],
    ['0012', 'Animalia;Chordata;Mammalia', '=1+2'],
    [],
    ['0013', 'Animalia;Arthropoda;Insecta'],
  ]), 'Taxonomy');
  const bytes = write(workbook, { type: 'array', bookType: 'xlsx' });
  const { text, rowNumbers } = await readClassificationXlsx(new File([bytes], 'classification.xlsx'));
  assert.equal(text, 'id\tTaxonomy path\tnote\n0012\tAnimalia;Chordata;Mammalia\t=1+2\n0013\tAnimalia;Arthropoda;Insecta\t');
  const result = enrichTable(text, { lookup: () => ({ status: 'unmatched' }) }, { rowNumbers });
  assert.deepEqual(result.preview.map(({ line, group }) => [line, group]), [[2, '哺乳類'], [4, '昆虫']]);
});

test('re-annotation updates saved TSV and Excel columns while preserving same-named NAP samples', async () => {
  const inputHeaders = ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity', 'lca', 'taxonomy_path', 'lca.group', 'lca.group.2'];
  const inputRow = ['001', 'ACGT', 'IIII', 'Test;Old alpha', 'Test;Old beta', 4, 99.5, 20, 30, 40, 50.25];
  const input = await tsv([inputHeaders, inputRow]).text();
  const old = enrichTable(input, {
    lookup: () => ({ japaneseName: '古い和名', rank: 'species', status: 'matched' }),
    group: () => '古い大分類',
  });
  const previousTsv = await old.blob.text();
  const { blob: previousExcel } = await namesWorkbook(old.blob, old);
  const { text: parsedExcel } = await readClassificationXlsx(new File([previousExcel], 'previous.xlsx'));
  const revised = {
    lookup: path => path === inputRow[3]
      ? { japaneseName: '新しい和名', rank: 'species', status: 'matched' }
      : { status: 'unmatched' },
    group: path => path === inputRow[3] ? '新しい大分類' : '',
  };

  for (const savedInput of [previousTsv, parsedExcel]) {
    const refreshed = enrichTable(savedInput, revised);
    assert.equal(refreshed.rowCount, 1);
    const { blob } = await namesWorkbook(refreshed.blob, refreshed);
    const sheet = sheetXml(await packageFiles(blob));
    const headers = sheetHeaders(sheet);
    assert.equal(headers.filter(header => header === 'lca.group.3').length, 1);
    assert.equal(headers.filter(header => header === 'lca.ja.name').length, 1);
    assert.deepEqual(headers.slice(-4), inputHeaders.slice(-4));
    assert.match(sheet, /新しい和名/);
    assert.match(sheet, /新しい大分類/);
    assert.doesNotMatch(sheet, /古い和名|古い大分類|lca\.group\.4/);
    const [refreshedHeaders, cells] = (await refreshed.blob.text()).split('\n').map(row => row.split('\t'));
    assert.equal(cells[refreshedHeaders.indexOf('top.taxpath.ja.name')], '');
    assert.equal(cells[refreshedHeaders.indexOf('top.taxpath')], inputRow[4]);
    assert.match(sheet, /<c r="T2"><v>20<\/v><\/c><c r="U2"><v>30<\/v><\/c><c r="V2"><v>40<\/v><\/c><c r="W2"><v>50\.25<\/v><\/c>/);
  }
});

test('related DBCLS result columns are updated when a candidate file is used', async () => {
  const input = 'taxonomy_path\ttaxonomy_path.dbcls.review_candidates\ttaxonomy_path.dbcls.sources\nGenus alpha\t古い候補\t古い出典';
  const dictionary = { lookup: () => ({ status: 'unmatched' }) };
  const dbclsText = 'col1,col2,col3,col4,col5,id\nGenus alpha,アルファ,出版社,資料,2020,';
  const result = enrichTable(input, dictionary, { dbclsText });
  const [headers, values] = (await result.blob.text()).split('\n').map(row => row.split('\t'));
  assert.equal(headers.filter(header => header === 'taxonomy_path.dbcls.review_candidates').length, 1);
  assert.equal(values[headers.indexOf('taxonomy_path.dbcls.review_candidates')], 'アルファ');
  assert.match(values[headers.indexOf('taxonomy_path.dbcls.sources')], /資料/);
  assert.match(await enrichTable(input, dictionary).blob.text(), /古い候補\t古い出典/);
});

test('the Excel blocks follow the source headers and include their DBCLS review fields', async () => {
  const names = enrichTable('id\ttop_taxpath\tnote\tlca\nq1\tGenus alpha\t001\tGenus beta', {
    lookup: () => ({ status: 'unmatched' }),
  }, { dbclsText: 'col1,col2,col3,col4,col5,id\nGenus alpha,アルファ,出版社,資料,2020,\nGenus beta,ベータ,出版社,資料,2021,' });
  const { blob } = await namesWorkbook(names.blob, names);
  const sheet = sheetXml(await packageFiles(blob));
  const fields = ['ja.name', 'ja.rank', 'ja.scientific_name', 'ja.source', 'ja.status', 'group', 'dbcls.review_candidates', 'dbcls.sources'];
  assert.deepEqual(sheetHeaders(sheet), [
    'id', 'top_taxpath', ...fields.map(field => `top.taxpath.${field}`), 'note', 'lca', ...fields.map(field => `lca.${field}`),
  ]);
  assert.match(sheet, /r="I2" t="inlineStr"><is><t xml:space="preserve">アルファ</);
  assert.match(sheet, /r="S2" t="inlineStr"><is><t xml:space="preserve">ベータ</);
});

test('a generic TSV preserves arbitrary numeric-looking and formula-like text', async () => {
  const { blob } = await namesWorkbook(tsv([
    ['id', 'taxonomy_path', 'value', 'note'],
    ['0001', '123', '00034', '=1+2'],
  ]));
  const sheet = sheetXml(await packageFiles(blob));
  for (const [column, value] of [['A', '0001'], ['B', '123'], ['C', '00034'], ['D', '=1+2']]) {
    assert.ok(sheet.includes(`r="${column}2" t="inlineStr"><is><t xml:space="preserve">${value}</t>`));
  }
  assert.doesNotMatch(sheet, /<f(?:\s|>)/);
});

test('long Excel cells retain a valid prefix and report the full-form TSV', async () => {
  const full = '一'.repeat(32_765) + '🐝' + '分類';
  const { blob, warnings } = await namesWorkbook(tsv([
    ['taxonomy_path', 'lca.ja.name'], ['Animalia;Apis', full],
  ]));
  const sheet = sheetXml(await packageFiles(blob));
  assert.ok(sheet.includes('一'.repeat(32_765) + '…</t>'));
  assert.doesNotMatch(sheet, /\ufffd/);
  assert.match(warnings.join('\n'), /1セル.*32,767.*和名付きTSV/);
});

test('worksheet dimension errors direct the user to the complete TSV', async () => {
  await assert.rejects(namesWorkbook(tsv([
    Array.from({ length: 16_385 }, (_, index) => 'column' + index),
  ])), /16,384列.*和名付きTSV/);
  await assert.rejects(namesWorkbook(tsv([
    ['taxonomy_path'], ['Animalia;Apis'],
  ]), { rowCount: 1_048_576 }), /1,048,576行.*和名付きTSV/);
});

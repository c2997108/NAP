import { tableWorkbook } from '../../shared/table-workbook.mjs';
import { annotationGroupHeaders, annotationGroupValues, annotationJapaneseHeaders, annotationJapaneseValues } from './japanese-names.mjs';

export async function annotationWorkbook(result, warnings) {
  const named = result.manifest?.japaneseNames;
  const headers = ['id', 'seq', 'qual', 'lca', 'top.taxpath', 'align.len', 'identity', ...result.names, ...annotationGroupHeaders];
  if (named) headers.push(...annotationJapaneseHeaders);

  function* rows() {
    for (const row of result.species) {
      const { lca, topTaxpath, length, identity, groups, japaneseNames } = row.annotation;
      const values = [row.id, row.seq, row.qual, lca, topTaxpath, length, identity, ...row.counts, ...annotationGroupValues(groups)];
      if (named) values.push(...annotationJapaneseValues(japaneseNames));
      yield values;
    }
  }

  const tsvName = 'all.cnt.seq.qual.tax.sp.txt';
  const { blob, shortenedCells } = await tableWorkbook(headers, rows(), {
    sheetName: 'Taxonomy counts',
    rowCount: result.species.length,
    overflowLocation: tsvName,
    overlongCell: () => `[全文は${tsvName}を参照]`,
  });
  if (shortenedCells) warnings.push(`Excelのセル上限（32767文字）を超えた配列・品質の全文は${tsvName}に保存されています。`);
  return blob;
}

import { tableWorkbook } from '../../shared/table-workbook.mjs';
import { annotationGroupValues, japaneseNameColumns, japaneseNameValues } from './japanese-names.mjs';

export async function annotationWorkbook(result, warnings) {
  const named = result.manifest?.japaneseNames;
  const relatedHeaders = prefix => [...(named ? japaneseNameColumns(prefix) : []), `${prefix}.group`];
  const headers = [
    'id', 'seq', 'qual',
    'lca', ...relatedHeaders('lca'),
    'top.taxpath', ...relatedHeaders('top.taxpath'),
    'align.len', 'identity', ...result.names,
  ];

  function* rows() {
    for (const row of result.species) {
      const { lca, topTaxpath, length, identity, groups, japaneseNames } = row.annotation;
      const [lcaGroup, topGroup] = annotationGroupValues(groups);
      yield [
        row.id, row.seq, row.qual,
        lca, ...(named ? japaneseNameValues(japaneseNames.lca) : []), lcaGroup,
        topTaxpath, ...(named ? japaneseNameValues(japaneseNames.topTaxpath) : []), topGroup,
        length, identity, ...row.counts,
      ];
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

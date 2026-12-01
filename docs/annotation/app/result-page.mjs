import { resultPage, resultTable, settingsSection, filesSection, escapeHtml } from '../../shared/result-page.mjs';
import { annotationGroupValues } from './japanese-names.mjs';
const rankLabels = { species: '種', genus: '属', family: '科', order: '目' };

export function annotationTables(result) {
  const named = result.manifest.japaneseNames;
  const taxonomyHeaders = ['LCA', '最上位ヒットの分類', 'LCAの大分類', '最上位ヒットの大分類'];
  if (named) taxonomyHeaders.push('LCAの和名', '最上位ヒットの和名');
  const taxonomyValues = annotation => {
    const values = [annotation.lca || 'No Hit', annotation.topTaxpath, ...annotationGroupValues(annotation.groups)];
    if (named) {
      for (const { japaneseName, rank } of Object.values(annotation.japaneseNames)) {
        values.push(japaneseName ? `${japaneseName}（${rankLabels[rank]}）` : '');
      }
    }
    return values;
  };
  return [{
    id: 'annotation-results',
    headers: ['ID', '長さ (bp)', ...taxonomyHeaders, 'アラインメント長', '一致率 (%)', ...result.names, '合計'],
    rows: result.rows.map(row => [row.id, row.seq.length, ...taxonomyValues(row.annotation), row.annotation.length, row.annotation.identity, ...row.counts, row.total]),
  }, {
    id: 'species-results',
    headers: ['代表ID', ...taxonomyHeaders, ...result.names, '合計'],
    rows: result.species.map(row => [row.id, ...taxonomyValues(row.annotation), ...row.counts, row.total]),
  }];
}

export function annotationResultPage(result) {
  const [annotations, species] = annotationTables(result).map(({ headers, rows, id }) => resultTable(headers, rows, id));
  const names = result.manifest.japaneseNames;
  const citation = names ? `<section><h2>和名辞書</h2><ul>${names.sources.map(({ name, url, license }) =>
    `<li><a href="${escapeHtml(url)}">${escapeHtml(name)}</a> · ${escapeHtml(license)}</li>`).join('')}</ul><p class="hint">採用した学名・階級・出典は annotations.ja.tsv に保存しています。</p></section>` : '';
  const { representatives, annotated, groups } = result.manifest.summary;
  return resultPage({ title: 'NAP · rRNA / metabarcoding 分類結果', body: `<section><h2>配列別の分類</h2><p>${representatives} 代表配列 · ${annotated} 配列に分類情報 · ${groups} 分類グループ</p>${annotations}</section><section><h2>分類グループ別の集計</h2><p class="hint">LCAと最上位ヒットの分類パスの組み合わせでカウントを合算します。No Hitは分類なしです。</p>${species}</section>${citation}${settingsSection(result.manifest.options)}<section><h2>検索の実行記録</h2><pre>${escapeHtml(JSON.stringify(result.manifest.execution || {},null,2))}</pre></section><section><h2>参照データベース</h2><pre>${escapeHtml(JSON.stringify(result.manifest.reference,null,2))}</pre>${result.manifest.warnings.length ? `<p class="warning">${escapeHtml(result.manifest.warnings.join('\n'))}</p>` : ''}</section>${filesSection([...result.files].map(([name,blob])=>({name,blob})))}` });
}

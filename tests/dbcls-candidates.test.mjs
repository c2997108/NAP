import assert from 'node:assert/strict';
import test from 'node:test';
import { makeJapaneseNames } from '../public/annotation/app/japanese-names.mjs';
import { readDbclsCandidates, terminalSpeciesName } from '../public/annotation/names/dbcls.mjs';
import { enrichTable } from '../public/annotation/names/table.mjs';

const header = 'col1,col2,col3,col4,col5,id';
const sampleCsv = [
  '\uFEFF' + header,
  'Genus gamma,ガンマ,出版社,"資料, 第 ""二"" 巻\r\n改訂",2020,',
  'Genus gamma,ガンマ,出版社,"資料, 第 ""二"" 巻\r\n改訂",2020,',
  'Genus gamma,ガンマ,別の出版社,別の資料,2021,',
  'Genus gamma,別和名,刊行元,関連資料,2022,',
  'Genus beta,別資料の和名,刊行元,関連資料,2022,',
  'Genus sp,未確定の候補,刊行元,関連資料,2022,',
].join('\r\n');

test('DBCLS lookup accepts exact terminal binomials without extracting species from qualifiers', () => {
  assert.equal(terminalSpeciesName('Animalia;g__Genus;s__Genus_gamma;'), 'Genus gamma');
  assert.equal(terminalSpeciesName('Genus　gamma'), 'Genus gamma');
  for (const path of [
    'Genus sp',
    'Genus cf. gamma',
    'Genus gamma subsp. example',
    'Genus gamma (sample)',
    'Genus gamma;strain',
    'g__Other;s__Genus gamma',
    's__Genus alpha;s__Genus gamma',
    'g__Genus gamma',
  ]) assert.equal(terminalSpeciesName(path), '', path);
});

test('DBCLS CSV parses quotes and multiline fields while retaining distinct names and citations', () => {
  const names = new Set(['Genus gamma']);
  const result = readDbclsCandidates(sampleCsv, names);
  assert.deepEqual([...result], [['Genus gamma', [
    { name: 'ガンマ', citations: ['資料, 第 "二" 巻 改訂 / 出版社 / 2020', '別の資料 / 別の出版社 / 2021'] },
    { name: '別和名', citations: ['関連資料 / 刊行元 / 2022'] },
  ]]]);
  assert.throws(() => readDbclsCandidates('name,vernacular\n', names), /ヘッダー/);
  assert.throws(() => readDbclsCandidates(header + '\nGenus gamma,"broken', names), /引用符/);
  assert.throws(() => readDbclsCandidates(header + '\nGenus gamma,ガンマ', names), /列数/);
});

test('DBCLS review export leaves assigned species and higher-rank fallback unchanged', async () => {
  const dictionary = makeJapaneseNames([{
    name: '検証用チェックリスト',
    records: [
      ['species', 'Genus beta', '採用した和名', 'g__Genus'],
      ['genus', 'Genus', 'ガンマ属', ''],
    ],
  }]);
  dictionary.warnings = ['辞書読み込みの検証用メッセージ'];
  const original = [
    'id\tlca\ttop.taxpath',
    'q1\tAnimalia;Genus;Genus gamma\tAnimalia;Genus;Genus beta',
    'q2\tAnimalia;Genus;Genus cf. gamma\tAnimalia;Genus;Genus gamma;strain',
  ].join('\n');
  const result = enrichTable(original, dictionary, { dbclsText: sampleCsv });
  assert.equal(result.dbcls.count, 1);
  assert.deepEqual(result.warnings, dictionary.warnings);
  assert.equal(result.preview[0].japaneseName, 'ガンマ属');
  assert.equal(result.preview[1].japaneseName, '採用した和名');
  assert.deepEqual(result.dbcls.preview.map(({ line, column, scientificName }) => [line, column, scientificName]), [
    [2, 'lca', 'Genus gamma'],
  ]);
  const [head, fields] = (await result.blob.text()).split('\n').slice(0, 2).map(row => row.split('\t'));
  assert.equal(fields[head.indexOf('lca.dbcls.review_candidates')], 'ガンマ | 別和名');
  assert.match(fields[head.indexOf('lca.dbcls.sources')], /資料, 第 "二" 巻 改訂/);
  assert.equal(fields[head.indexOf('top.taxpath.dbcls.review_candidates')], '');
  const vanilla = enrichTable(original, dictionary);
  assert.equal(vanilla.dbcls, null);
  assert.doesNotMatch(await vanilla.blob.text(), /\.dbcls\./);
});

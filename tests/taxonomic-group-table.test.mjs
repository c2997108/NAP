import assert from 'node:assert/strict';
import test from 'node:test';
import { enrichTable } from '../public/annotation/names/table.mjs';

test('standalone TSV adds separate groups for LCA and top hits even without assigned Japanese names', async () => {
  const unmatched = { japaneseName: '', rank: '', scientificName: '', source: '', status: 'unmatched' };
  const dictionary = { lookup: () => unmatched };
  const header = 'id\tlca\ttop.taxpath\treads';
  const different = 'a\tAnimalia;Chordata;Mammalia\tAnimalia;Arthropoda;Insecta\t42';
  const none = 'b\tinternal_control\tNo Hit\t17';
  const result = enrichTable([header, different, none].join('\r\n'), dictionary);
  assert.deepEqual(result.preview.map(({ group }) => group), ['哺乳類', '昆虫', '', '']);

  const [columns, first, second] = (await result.blob.text()).split('\n').map(line => line.split('\t'));
  assert.deepEqual(columns.slice(0, 4), header.split('\t'));
  assert.deepEqual(first.slice(0, 4), different.split('\t'));
  assert.deepEqual(second.slice(0, 4), none.split('\t'));
  assert.equal(first[columns.indexOf('lca.group')], '哺乳類');
  assert.equal(first[columns.indexOf('top.taxpath.group')], '昆虫');
  assert.equal(second[columns.indexOf('lca.group')], '');
  assert.equal(second[columns.indexOf('top.taxpath.group')], '');
});

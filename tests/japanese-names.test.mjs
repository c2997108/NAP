import assert from 'node:assert/strict';
import test from 'node:test';
import { File } from 'node:buffer';
import { loadJapaneseNames, makeJapaneseNames } from '../public/annotation/app/japanese-names.mjs';
import { enrichTable } from '../public/annotation/names/table.mjs';

const dictionary = await loadJapaneseNames();
const fish = 'Eukaryota;Opisthokonta;Metazoa;Chordata;Teleostei;Beloniformes;Adrianichthyidae;Oryziinae;Oryzias;Oryzias_latipes';
const amphibian = 'Eukaryota;Metazoa;Chordata;Amphibia;Caudata;Hynobiidae;Hynobius';
const honeybee = 'Eukaryota;Metazoa;Arthropoda;Insecta;Hymenoptera;Apidae;Apis;Apis mellifera';
const match = ({ japaneseName, rank, status }) => [japaneseName, rank, status];

test('published checklists match species and fall back to genus, family and order from the input path', () => {
  assert.deepEqual(match(dictionary.lookup(fish)), ['ミナミメダカ', 'species', 'matched']);
  assert.deepEqual(match(dictionary.lookup(amphibian + ';Hynobius sp.')), ['サンショウウオ属', 'genus', 'fallback']);
  assert.deepEqual(match(dictionary.lookup('Animalia;Chordata;Myxiniformes;Myxinidae;Unlistedfish;Unlistedfish sp.')), ['ヌタウナギ科', 'family', 'fallback']);
  assert.deepEqual(match(dictionary.lookup('Animalia;Chordata;Myxiniformes;Unlistedfish;Unlistedfish sp.')), ['ヌタウナギ目', 'order', 'fallback']);
  assert.deepEqual(match(dictionary.lookup('Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;Cocos nucifera (coconut palm)')), ['ココヤシ', 'species', 'matched']);
  assert.deepEqual(match(dictionary.lookup('Fungi;Basidiomycota;Agaricales;Amanitaceae;Amanita;Amanita muscaria')), ['ベニテングタケ', 'species', 'matched']);
});

test('the bundled XR archive supplies Japanese names at species and genus rank', () => {
  assert.deepEqual(dictionary.warnings, []);
  const insect = dictionary.lookup(honeybee);
  assert.deepEqual(match(insect), ['セイヨウミツバチ', 'species', 'matched']);
  assert.match(insect.source, /Catalogue of Life XR.*iNaturalist Taxonomy/);
  assert.deepEqual(match(dictionary.lookup('Animalia;Chordata;Myxiniformes;Myxinidae;Eptatretus;Eptatretus moki')), ['ヌタウナギ属', 'genus', 'fallback']);
});

test('standard Japanese names cover both full reference paths and pasted scientific names', () => {
  const fishPath = 'Eukaryota;Opisthokonta;Metazoa;Eumetazoa;Bilateria;Deuterostomia;Chordata;Craniata;Vertebrata;Gnathostomata;Teleostomi;Euteleostomi;Actinopterygii;Actinopteri;Neopterygii;Teleostei;Osteoglossocephalai;Clupeocephala;Euteleosteomorpha;Neoteleostei;Eurypterygia;Ctenosquamata;Acanthomorphata;Euacanthomorphacea;Percomorphaceae;Gobiaria;Gobiiformes;Gobioidei;Gobiidae;Gobionellinae;Tridentiger;Tridentiger obscurus';
  const humanPath = 'Eukaryota;Metazoa;Chordata;Mammalia;Primates;Hominidae;Homo;Homo_sapiens';
  const cases = [
    [fishPath, 'チチブ'],
    [fishPath.replace(';Gobiiformes;', ';Perciformes;'), 'チチブ'],
    [fishPath.replace(';Gobiidae;', ';Oxudercidae;'), 'チチブ'],
    ['Tridentiger obscurus', 'チチブ'],
    [humanPath, 'ヒト'],
    ['Homo sapiens', 'ヒト'],
  ];
  for (const [path, expected] of cases) assert.deepEqual(match(dictionary.lookup(path)), [expected, 'species', 'matched']);
  assert.equal(dictionary.group('Tridentiger obscurus'), '魚類');
  assert.equal(dictionary.group('Homo sapiens'), '哺乳類');
  assert.notEqual(dictionary.lookup(fishPath.replace(';Gobiiformes;', ';o__Primates;')).rank, 'species');
  assert.notEqual(dictionary.lookup(humanPath + ';Homo sapiens neanderthalensis').rank, 'species');
});

test('タカベ matches both spellings across the MitoFish, BISMaL, and checklist lineages', () => {
  const accepted = 'Labracoglossa argenteiventris';
  const alternate = 'Labracoglossa argentiventris';
  const mitoFish = 'Eukaryota;Opisthokonta;Metazoa;Eumetazoa;Bilateria;Deuterostomia;Chordata;Craniata;Vertebrata;Gnathostomata;Teleostomi;Euteleostomi;Actinopterygii;Actinopteri;Neopterygii;Teleostei;Osteoglossocephalai;Clupeocephala;Euteleosteomorpha;Neoteleostei;Eurypterygia;Ctenosquamata;Acanthomorphata;Euacanthomorphacea;Percomorphaceae;Eupercaria;Centrarchiformes;Terapontoidei;Kyphosidae;Scorpidinae;Labracoglossa';
  const bismal = 'Eukarya;Opisthokonta;Animalia;Chordata;Vertebrata;Gnathostomata;Pisciformes;Actinopterygii;Perciformes;Percoidei;Kyphosidae;Scorpidinae;Labracoglossa';
  const checklist = 'k__Animalia;p__Chordata;c__Teleostei;o__Centrarchiformes;f__Scorpididae;g__Labracoglossa';
  for (const scientific of [accepted, alternate]) {
    for (const path of [scientific, `${mitoFish};${scientific}`, `${bismal};${scientific}`, `${checklist};s__${scientific}`]) {
      const result = dictionary.lookup(path);
      assert.deepEqual(match(result), ['タカベ', 'species', 'matched'], path);
      assert.equal(result.scientificName, accepted, path);
      assert.equal(dictionary.group(path), '魚類', path);
    }
    const otherFamily = mitoFish.replace(';Kyphosidae;', ';f__Gobiidae;');
    assert.notEqual(dictionary.lookup(`${otherFamily};${scientific}`).rank, 'species');
  }
});

test('XR accepts corroborated ranks in long NAP paths and rejects explicitly contradictory ranks', () => {
  const falcon = 'Eukaryota;Opisthokonta;Metazoa;Eumetazoa;Bilateria;Deuterostomia;Chordata;Craniata;Vertebrata;Gnathostomata;Teleostomi;Euteleostomi;Sarcopterygii;Dipnotetrapodomorpha;Tetrapoda;Amniota;Sauropsida;Sauria;Archelosauria;Archosauria;Dinosauria;Saurischia;Theropoda;Coelurosauria;Aves;Neognathae;Falconiformes;Falconidae;Falco;Falco peregrinus';
  assert.deepEqual(match(dictionary.lookup(falcon)), ['ハヤブサ', 'species', 'matched']);
  assert.notEqual(dictionary.lookup(falcon.replace(';Aves;', ';c__Mammalia;Aves;')).rank, 'species');
  const oyster = 'Eukaryota;Metazoa;Mollusca;Bivalvia;Ostreida;Ostreidae;Crassostrea;Crassostrea gigas';
  assert.notEqual(dictionary.lookup(oyster).japaneseName, '宮城県以北のナガガキ');
});

test('homonyms, unresolved subspecies and pseudo-taxa do not inherit misleading species names', () => {
  const seaFish = 'Eukaryota;Opisthokonta;Metazoa;Chordata;Scombriformes;Lactariidae;Lactarius;Lactarius lactarius';
  assert.notEqual(dictionary.lookup(seaFish).japaneseName, 'チチタケ属');
  assert.notEqual(dictionary.lookup('Eukaryota;Metazoa;Porifera;Corticium;Corticium candelabrum').japaneseName, 'コウヤクタケ属');
  assert.notEqual(dictionary.lookup(fish + ';Oryzias latipes subsp. Unresolved').rank, 'species');
  assert.notEqual(dictionary.lookup(fish.replace('Adrianichthyidae', 'f__Lactariidae')).japaneseName, 'ミナミメダカ');
  for (const path of ['', 'No Hit', 'unknown', 'internal_control']) {
    assert.equal(dictionary.lookup(path).status, 'not_applicable');
  }
});

test('competing names require matching lineage context or fall back to a verified higher rank', () => {
  const names = makeJapaneseNames([{ name: 'Test checklist', records: [
    ['genus', 'Oenanthe', 'セリ属', 'k__Plantae;f__Apiaceae'],
    ['genus', 'Oenanthe', 'サバクヒタキ属', 'k__Animalia;f__Muscicapidae'],
    ['family', 'Apiaceae', 'セリ科', 'k__Plantae'],
    ['species', 'Oenanthe javanica', 'セリ', 'k__Plantae;f__Apiaceae;g__Oenanthe'],
    ['species', 'Oenanthe javanica', '異なる和名', 'k__Plantae;f__Apiaceae;g__Oenanthe'],
  ] }]);
  assert.equal(names.lookup('Oenanthe').status, 'ambiguous');
  assert.deepEqual(match(names.lookup('k__Animalia;f__Muscicapidae;g__Oenanthe')), ['サバクヒタキ属', 'genus', 'matched']);
  assert.deepEqual(match(names.lookup('k__Plantae;f__Apiaceae;g__Oenanthe;s__Oenanthe javanica')), ['セリ属', 'genus', 'fallback']);
  assert.deepEqual(match(names.lookup('k__Plantae;f__Apiaceae;g__Oenanthe;g__Unregistered')), ['セリ科', 'family', 'fallback']);
});

test('XR fills a missing rank with corroborating ancestry and respects checklist precedence', () => {
  const familyPath = 'k__Animalia;p__Chordata;o__Exempliformes;f__Examplidae';
  const genusPath = familyPath + ';g__Exemplaria';
  const primary = [{ name: 'Curated checklist', records: [
    ['family', 'Examplidae', 'レイカ', 'k__Animalia;p__Chordata;o__Exempliformes'],
    ['species', 'Exemplaria alba', 'キジュンシュ', genusPath],
    ['species', 'Exemplaria minor', 'コシュ', genusPath],
    ['species', 'Exemplaria minor', 'ショウシュ', genusPath],
  ] }];
  const catalogue = [{ name: 'XR test source', records: [
    ['species', 'Exemplaria alba', 'ベツメイ', genusPath],
    ['species', 'Exemplaria beta', 'ニシュ', genusPath],
    ['species', 'Exemplaria beta', 'ニシュ', genusPath],
    ['species', 'Exemplaria minor', 'コシュ', genusPath],
    ['species', 'Exemplaria varia', 'ダイニシュ', genusPath],
    ['species', 'Exemplaria varia', 'ダイサンシュ', genusPath],
    ['genus', 'Exemplaria', 'レイゾク', familyPath],
  ] }];
  const names = makeJapaneseNames(primary, [], catalogue);
  const path = scientific => `${genusPath};s__${scientific}`;
  assert.equal(names.lookup(path('Exemplaria alba')).source, 'Curated checklist');
  assert.deepEqual(match(names.lookup(path('Exemplaria beta'))), ['ニシュ', 'species', 'matched']);
  assert.equal(names.lookup(path('Exemplaria beta')).source, 'XR test source');
  assert.deepEqual(match(names.lookup(path('Exemplaria minor'))), ['レイゾク', 'genus', 'fallback']);
  assert.deepEqual(match(names.lookup(path('Exemplaria varia'))), ['レイゾク', 'genus', 'fallback']);
  assert.deepEqual(match(names.lookup('Animalia;Exemplaria;Exemplaria beta')), ['レイゾク', 'genus', 'fallback']);
  assert.equal(names.lookup('Animalia;f__Otheridae;Exemplaria;Exemplaria beta').rank, '');
});

test('eukaryotic names are excluded on bacterial paths except for recognized SILVA host names', () => {
  const wrongDomain = 'Bacteria;Proteobacteria;Gammaproteobacteria;Enterobacterales;Enterobacteriaceae;Klebsiella;Platanthera japonica';
  const organelle = 'Bacteria;Proteobacteria;Alphaproteobacteria;Rickettsiales;Mitochondria;Solanum melongena (eggplant)';
  assert.notEqual(dictionary.lookup(wrongDomain).japaneseName, 'ツレサギソウ');
  assert.deepEqual(match(dictionary.lookup(organelle)), ['ナス', 'species', 'matched']);
});

test('legacy TSV retains input columns, and LCA and top hit get independent evidence', async () => {
  const original = ['id\tlca\ttop.taxpath\treads', `a\t${amphibian}\t${fish}\t42`, 'b\tinternal_control\t\t17'];
  const result = enrichTable(original.join('\r\n'), dictionary);
  assert.equal(result.rowCount, 2);
  assert.deepEqual(result.preview.map(match), [
    ['サンショウウオ属', 'genus', 'matched'], ['ミナミメダカ', 'species', 'matched'],
    ['', '', 'not_applicable'], ['', '', 'not_applicable'],
  ]);
  const output = await result.blob.text();
  output.trimEnd().split('\n').forEach((line, index) => assert.ok(line.startsWith(original[index] + '\t')));
  assert.ok(output.includes('lca.ja.rank'));
  assert.ok(output.includes('top.taxpath.ja.source'));
  assert.deepEqual(new Uint8Array(await result.blob.slice(0, 3).arrayBuffer()), new Uint8Array([0xef, 0xbb, 0xbf]));
});

test('supplemental TSV accepts documented same-rank synonyms and rejects unresolved species', async () => {
  const headers = 'rank\tscientific_name\tjapanese_name\tlineage\tsource\taccepted_name\n';
  const row = 'species\tExample alba\tカクニンシュ\tk__Animalia;g__Example\tTest source\tAccepted alba';
  const supplements = [new File([headers, row], 'supplement.tsv')];
  const names = await loadJapaneseNames({ supplementalFiles: supplements });
  assert.deepEqual(names.lookup('Animalia;Example;Example alba'), {
    japaneseName: 'カクニンシュ', rank: 'species', scientificName: 'Accepted alba', source: 'Test source', status: 'matched',
  });
  const invalid = new File([headers, row.replace('Example alba', 'Example sp.')], 'invalid.tsv');
  await assert.rejects(loadJapaneseNames({ supplementalFiles: [invalid] }), /invalid.tsv の 2 行目/);
});

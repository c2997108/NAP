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
  assert.notEqual(dictionary.lookup(fishPath.replace(';Chordata;', ';p__Mollusca;')).rank, 'species');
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
    assert.deepEqual(match(dictionary.lookup(`${otherFamily};${scientific}`)), ['タカベ', 'species', 'matched']);
  }
});

test('the fish species in NAP reference paths receive their standard Japanese names', () => {
  const prefix = 'Eukaryota;Opisthokonta;Metazoa;Chordata;Actinopterygii;Teleostei';
  const cases = [
    ['Kurtiformes;Apogonoidei;Apogonidae;Apogoninae;Apogon;Apogon incertae sedis;Apogon notatus', 'クロホシイシモチ'],
    ['Mugiliformes;Mugilidae;Mugil;Mugil cephalus', 'ボラ'],
    ['Gobiiformes;Gobioidei;Gobiidae;Gobionellinae;Rhinogobius;Rhinogobius nagoyae', 'シマヨシノボリ'],
    ['Osmeriformes;Plecoglossidae;Plecoglossus;Plecoglossus altivelis', 'アユ'],
  ];
  for (const [tail, expected] of cases) {
    const path = `${prefix};${tail}`;
    assert.deepEqual(match(dictionary.lookup(path)), [expected, 'species', 'matched'], path);
    assert.equal(dictionary.group(path), '魚類', path);
  }
});

test('exact terminal species match through lower-rank changes with compatible broad lineages', () => {
  const lineage = 'd__Eukaryota;k__Animalia;p__Chordata;c__Actinopterygii';
  const accepted = `${lineage};o__Exempliformes;f__Examplidae;g__Exemplaria`;
  const former = `${lineage};o__Oldiformes;f__Oldidae;g__Earliergenus`;
  const names = makeJapaneseNames([{ name: 'Test checklist', records: [
    ['species', 'Exemplaria alba', 'レイシュ', accepted],
    ['species', 'Isolata alba', 'ベツレイシュ', 'g__Isolata'],
  ] }], [], [{ name: 'XR test source', records: [
    ['species', 'Exemplaria beta', 'ニシュ', accepted],
  ] }]);
  for (const [species, expected] of [['Exemplaria alba', 'レイシュ'], ['Exemplaria beta', 'ニシュ']]) {
    const complete = `${former};s__${species}`;
    assert.deepEqual(match(names.lookup(complete)), [expected, 'species', 'matched']);
    for (const [from, to] of [
      ['d__Eukaryota', 'd__Bacteria'],
      ['k__Animalia', 'k__Fungi'],
      ['p__Chordata', 'p__Mollusca'],
      ['c__Actinopterygii', 'c__Mammalia'],
    ]) assert.deepEqual(match(names.lookup(complete.replace(from, to))), ['', '', 'unmatched']);
  }
  assert.deepEqual(match(names.lookup('d__Eukaryota;k__Animalia;g__Exemplaria;s__Exemplaria beta')), ['', '', 'unmatched']);
  assert.notEqual(names.lookup(`${former};g__Exemplaria alba`).rank, 'species');
  assert.notEqual(names.lookup(`${former};s__Exemplaria beta;s__Exemplaria alba`).rank, 'species');
  assert.deepEqual(match(names.lookup('d__Eukaryota;g__Isolata;s__Isolata alba')), ['ベツレイシュ', 'species', 'matched']);
  assert.deepEqual(match(names.lookup('d__Bacteria;g__Isolata;s__Isolata alba')), ['', '', 'unmatched']);
});

test('unresolved conflicting exact species names do not become matches through relaxed lower ranks', () => {
  const lineage = 'd__Eukaryota;k__Animalia;p__Chordata;c__Actinopterygii';
  const first = `${lineage};o__Exempliformes;f__Examplidae;g__Exemplaria`;
  const second = `${lineage};o__Otheriformes;f__Otheridae;g__Othergenus`;
  const names = makeJapaneseNames([{ name: 'Test checklist', records: [
    ['species', 'Exemplaria alba', 'レイシュ', first],
    ['species', 'Exemplaria alba', 'ベツシュ', second],
  ] }]);
  assert.deepEqual(match(names.lookup(`${first};s__Exemplaria alba`)), ['レイシュ', 'species', 'matched']);
  assert.deepEqual(match(names.lookup(`${lineage};o__Oldiformes;f__Oldidae;g__Oldgenus;s__Exemplaria alba`)), ['', '', 'ambiguous']);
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
  assert.notEqual(dictionary.lookup(fish.replace(';Chordata;', ';p__Porifera;')).japaneseName, 'ミナミメダカ');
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
    ['family', 'Examplidae', 'レイ科', 'k__Animalia;p__Chordata;o__Exempliformes'],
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
    ['genus', 'Exemplaria', 'レイ属', familyPath],
  ] }];
  const names = makeJapaneseNames(primary, [], catalogue);
  const path = scientific => `${genusPath};s__${scientific}`;
  assert.equal(names.lookup(path('Exemplaria alba')).source, 'Curated checklist');
  assert.deepEqual(match(names.lookup(path('Exemplaria beta'))), ['ニシュ', 'species', 'matched']);
  assert.equal(names.lookup(path('Exemplaria beta')).source, 'XR test source');
  assert.deepEqual(match(names.lookup(path('Exemplaria minor'))), ['レイ属', 'genus', 'fallback']);
  assert.deepEqual(match(names.lookup(path('Exemplaria varia'))), ['レイ属', 'genus', 'fallback']);
  assert.deepEqual(match(names.lookup('Animalia;Exemplaria;Exemplaria beta')), ['レイ属', 'genus', 'fallback']);
  assert.equal(names.lookup('Animalia;f__Otheridae;Exemplaria;Exemplaria beta').rank, '');
});

test('genus and family names take the rank suffix only when a bundled dictionary gives that form', () => {
  const lineage = 'k__Animalia;p__Chordata;c__Actinopterygii;o__Exempliformes;f__Examplidae';
  const path = genus => `${lineage};g__${genus}`;
  const primary = [{ name: 'Curated checklist', records: [
    // An unnamed species filed as a genus record names one species only.
    ['genus', 'Exemplaria', 'ミメイシュ', lineage],
    ['family', 'Examplidae', 'レイ科 (ベツ科)', 'k__Animalia;p__Chordata;o__Exempliformes'],
  ] }];
  const catalogue = [{ name: 'XR test source', records: [
    ['genus', 'Exemplaria', 'レイ', lineage],
    ['genus', 'Synonymia', 'レイ', lineage, 'Exemplaria'],
    ['genus', 'Otheria', 'ベツシュ', lineage],
    ['genus', 'Rankia', 'レイ亜科', lineage],
  ] }];
  const wikipedia = [{ name: 'Wiki test', url: 'https://example.org/', pageUrl: 'https://example.org/wiki/', records: [
    ['genus', 'Exemplaria', 'レイ属', lineage, '', 'レイ属'],
  ] }];
  const names = makeJapaneseNames(primary, [], catalogue, wikipedia);
  const genus = names.lookup(path('Exemplaria'));
  assert.deepEqual(match(genus), ['レイ属', 'genus', 'matched']);
  assert.equal(genus.source, 'XR test source');
  assert.deepEqual(match(names.lookup(path('Synonymia'))), ['レイ属', 'genus', 'matched']);
  assert.equal(names.lookup(path('Synonymia')).scientificName, 'Exemplaria');
  assert.deepEqual(match(names.lookup(path('Otheria'))), ['レイ科', 'family', 'fallback']);
  assert.deepEqual(match(names.lookup(path('Rankia'))), ['レイ科', 'family', 'fallback']);
  assert.deepEqual(names.sources.map(source => source.records), [1, 2, 1]);
  // Names from the user's own dictionaries are kept as written.
  const own = makeJapaneseNames(primary, [{ source: 'My list', fields: ['genus', 'Otheria', 'ジブンノナ', lineage, ''] }], catalogue);
  assert.deepEqual(match(own.lookup(path('Otheria'))), ['ジブンノナ', 'genus', 'matched']);
});

test('a kanji that looks like a katakana letter is read as katakana in bundled names', () => {
  const lineage = 'k__Animalia;p__Chordata;c__Actinopterygii;o__Exempliformes;f__Examplidae';
  const genusPath = `${lineage};g__Exemplaria`;
  const catalogue = [{ name: 'XR test source', records: [
    ['species', 'Exemplaria alba', '二ホンレイ', genusPath],
    ['species', 'Exemplaria beta', 'レイガ二', genusPath],
    ['species', 'Exemplaria gamma', '大口レイ', genusPath],
    ['genus', 'Exemplaria', 'ア力レイ属', lineage],
  ] }];
  const names = makeJapaneseNames([], [{ source: 'My list', fields: ['species', 'Exemplaria delta', '二ホンジブン', genusPath, ''] }], catalogue);
  const path = scientific => `${genusPath};s__${scientific}`;
  assert.equal(names.lookup(path('Exemplaria alba')).japaneseName, 'ニホンレイ');
  assert.equal(names.lookup(path('Exemplaria beta')).japaneseName, 'レイガニ');
  assert.equal(names.lookup(path('Exemplaria gamma')).japaneseName, '大口レイ');
  assert.equal(names.lookup(path('Exemplaria epsilon')).japaneseName, 'アカレイ属');
  assert.equal(names.lookup(path('Exemplaria delta')).japaneseName, '二ホンジブン');
  const flatworm = dictionary.lookup('k__Animalia;p__Platyhelminthes;o__Polycladida;f__Discocelidae;g__Discocelis;s__Discocelis japonica');
  assert.deepEqual(match(flatworm), ['ニホンヒラムシ', 'species', 'matched']);
});

test('bundled genus names that name a species or carry a note are corrected', () => {
  const ray = 'Eukaryota;Obazoa;Opisthokonta;Metazoa;Craniata;Craniata_X;Chondrichthyes;Squalus;Squalus_acanthias';
  const teleostei = 'Eukaryota;Opisthokonta;Metazoa;Eumetazoa;Bilateria;Deuterostomia;Chordata;Craniata;Vertebrata;Gnathostomata;Teleostomi;Euteleostomi;Actinopterygii;Actinopteri;Neopterygii;Teleostei;Osteoglossocephalai;Clupeocephala;Euteleosteomorpha;Neoteleostei;Eurypterygia;Ctenosquamata;Acanthomorphata;Euacanthomorphacea;Percomorphaceae';
  assert.deepEqual(match(dictionary.lookup(ray)), ['ツノザメ属', 'genus', 'fallback']);
  assert.deepEqual(match(dictionary.lookup(`${teleostei};Ovalentaria;Ovalentaria incertae sedis;Pomacentridae;Chromis;Chromis alta`)), ['スズメダイ属', 'genus', 'fallback']);
  assert.deepEqual(match(dictionary.lookup(`${teleostei};Anabantaria;Anabantiformes;Anabantoidei;Osphronemidae;Macropodinae;Betta;Betta pi`)), ['ベタ属', 'genus', 'fallback']);
});

test('Japanese Wikipedia is the last source at each rank and needs corroborating ancestry', () => {
  const lineage = 'd__Eukaryota;k__Animalia;p__Chordata;c__Actinopterygii;o__Exempliformes;f__Examplidae';
  const genusPath = lineage + ';g__Exemplaria';
  const primary = [{ name: 'Curated checklist', records: [
    ['species', 'Exemplaria alba', 'キジュンシュ', genusPath],
    ['genus', 'Exemplaria', 'レイ属', lineage],
    ['genus', 'Exemplaria', 'ベツ属', lineage],
  ] }];
  const catalogue = [{ name: 'XR test source', records: [['species', 'Exemplaria beta', 'ニシュ', genusPath]] }];
  const wikipedia = [{ name: 'Wiki test', url: 'https://example.org/', pageUrl: 'https://example.org/wiki/', records: [
    ['species', 'Exemplaria alba', 'ウィキシュ', genusPath, '', 'ウィキシュ'],
    ['species', 'Exemplaria beta', 'ウィキニシュ', genusPath, '', 'ウィキニシュ'],
    ['species', 'Exemplaria gamma', 'サンシュ', genusPath, '', 'サンシュ (魚)'],
    ['genus', 'Exemplaria', 'ウィキ属', lineage, '', 'ウィキ属'],
    ['family', 'Examplidae', 'ウィキ科', lineage.replace(';f__Examplidae', ''), '', 'ウィキ科'],
  ] }];
  const names = makeJapaneseNames(primary, [], catalogue, wikipedia);
  const path = scientific => `${genusPath};s__${scientific}`;
  assert.equal(names.lookup(path('Exemplaria alba')).japaneseName, 'キジュンシュ');
  assert.equal(names.lookup(path('Exemplaria beta')).japaneseName, 'ニシュ');
  const gamma = names.lookup(path('Exemplaria gamma'));
  assert.deepEqual(match(gamma), ['サンシュ', 'species', 'matched']);
  assert.equal(gamma.source, 'Wiki test「サンシュ (魚)」 (https://example.org/wiki/サンシュ_(魚))');
  // Competing checklist names skip the genus; Wikipedia does not decide them.
  assert.deepEqual(match(names.lookup(path('Exemplaria delta'))), ['ウィキ科', 'family', 'fallback']);
  assert.deepEqual(match(names.lookup('Exemplaria gamma')), ['', '', 'unmatched']);
  assert.notEqual(names.lookup(path('Exemplaria gamma').replace('c__Actinopterygii', 'c__Mammalia')).japaneseName, 'サンシュ');
  assert.equal(names.sources.at(-1).records, 5);
});

test('the bundled Wikipedia supplement names common bacteria and cites the article', () => {
  const bacterium = 'Bacteria;Proteobacteria;Gammaproteobacteria;Enterobacterales;Enterobacteriaceae;Escherichia-Shigella;Escherichia coli';
  const result = dictionary.lookup(bacterium);
  assert.deepEqual(match(result), ['大腸菌', 'species', 'matched']);
  assert.equal(result.source, '日本語版ウィキペディア（2026-12-01版）「大腸菌」 (https://ja.wikipedia.org/wiki/大腸菌)');
  assert.deepEqual(match(dictionary.lookup(bacterium.split(';').slice(0, -2).join(';'))), ['腸内細菌科', 'family', 'matched']);
  assert.notEqual(dictionary.lookup(bacterium.replace('Bacteria;', 'Eukaryota;')).rank, 'species');
  assert.equal(dictionary.lookup('Escherichia coli').japaneseName, '');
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { taxonomicGroup } from '../public/annotation/app/taxonomic-group.mjs';

test('long NAP vertebrate paths prefer specific clades, including fish without a fish class', () => {
  const vertebrate = 'Eukaryota;Opisthokonta;Metazoa;Chordata;Craniata;Vertebrata;Gnathostomata';
  const examples = [
    [`${vertebrate};Sarcopterygii;Dipnotetrapodomorpha;Tetrapoda;Amniota;Mammalia;Primates;Homo;Homo sapiens`, '哺乳類'],
    [`${vertebrate};Sarcopterygii;Tetrapoda;Amniota;Sauropsida;Archosauria;Dinosauria;Aves;Falco peregrinus`, '鳥類'],
    [`${vertebrate};Sarcopterygii;Tetrapoda;Amniota;Sauropsida;Testudines;Trachemys scripta`, '爬虫類'],
    [`${vertebrate};Sarcopterygii;Tetrapoda;Amphibia;Caudata;Hynobius`, '両生類'],
    [`${vertebrate};Sarcopterygii;Coelacanthimorpha;Coelacanthiformes;Latimeria chalumnae`, '魚類'],
    [`${vertebrate};Sarcopterygii;Dipnotetrapodomorpha;Dipnomorpha;Ceratodontiformes`, '魚類'],
    [`${vertebrate};Actinopterygii;Teleostei;Gobiiformes;Gobiidae;Tridentiger obscurus`, '魚類'],
    ['k__Animalia;p__Chordata;o__Gobiiformes;f__Gobiidae;g__Tridentiger;s__Tridentiger_obscurus', '魚類'],
    ['k__Animalia;p__Chordata;o__Perciformes;f__Gobiidae;g__Tridentiger;s__Tridentiger_obscurus', '魚類'],
    ['k__Animalia;p__Chordata;o__Beloniformes;f__Adrianichthyidae;g__Oryzias;s__Oryzias_latipes', '魚類'],
    ['Eukaryota;Obazoa;Opisthokonta;Metazoa;Craniata;Craniata_X;Mammalia;Homo;Homo_sapiens', '哺乳類'],
    ['Animalia;Chordata;Reptilia;Aves', '鳥類'],
    ['Animalia;Chordata;Sarcopterygii', '脊椎動物'],
    ['Animalia;Chordata;Sauropsida', '爬虫類・鳥類'],
    ['Animalia;Chordata', '脊索動物'],
  ];
  for (const [input, expected] of examples) assert.equal(taxonomicGroup(input), expected, input);
});

test('invertebrate, fungal and photosynthetic clades are grouped using explicit taxonomy tokens', () => {
  const examples = [
    [' d__Eukaryota ; k__Metazoa ; p__ARTHROPODA ; c__Insecta ; o__Diptera ', '昆虫'],
    ['Eukaryota;Metazoa;Arthropoda;Pancrustacea;Hexapoda;Collembola', '六脚類'],
    ['Eukaryota;Metazoa;Arthropoda;Pancrustacea;Malacostraca;Decapoda', '甲殻類'],
    ['Eukaryota;Metazoa;Arthropoda;Pancrustacea', '節足動物'],
    ['Animalia;Arthropoda;Chelicerata;Arachnida;Araneae', 'クモ形類'],
    ['Animalia;Arthropoda;Myriapoda;Chilopoda', '多足類'],
    ['Eukaryota;Animalia;Mollusca;Cephalopoda;Octopoda;Octopus vulgaris', '頭足類'],
    ['Animalia;Mollusca;Bivalvia', '二枚貝類'],
    ['Animalia;Mollusca;Gastropoda', '腹足類'],
    ['Animalia;Cnidaria;Scyphozoa', '刺胞動物'],
    ['Eukaryota;Metazoa;Echinodermata;Asteroidea', '棘皮動物'],
    ['Eukaryota;Metazoa;Echinodermata;Echinoidea;Euechinoidea;Gnathostomata;Clypeasteroida;Astriclypeus mannii', '棘皮動物'],
    ['Eukaryota;Metazoa;Porifera', '海綿動物'],
    ['Eukaryota;Opisthokonta;Fungi;Ascomycota', '菌類'],
    ['Eukaryota;Obazoa;Opisthokonta;Choanoflagellata', '原生生物'],
    ['Eukaryota;Obazoa;Opisthokonta;Ichthyosporea;Dermocystida;Sphaerothecum_destruens', '原生生物'],
    ['Eukaryota:nucl;Cryptista:nucl;Cryptophyta:nucl;Hemiselmis_sp.:nucl', '原生生物'],
    ['Eukaryota;TSAR;Stramenopiles;Oomycota', '原生生物'],
    ['Eukaryota;Archaeplastida;Streptophyta;Streptophyta_X;Embryophyceae;Uromyrtus_metrosideros', '陸上植物'],
    ['Eukaryota;Viridiplantae;Streptophyta;Zygnemophyceae', '緑藻類'],
    ['Eukaryota;Archaeplastida;Rhodophyta;Florideophyceae', '紅藻類'],
    ['Eukaryota;Rhodophyta;Florideophyceae;Rhodomelaceae;Vertebrata;Vertebrata lanosa', '紅藻類'],
    ['Eukaryota;TSAR;Stramenopiles;Ochrophyta;Phaeophyceae', '褐藻類'],
    ['Eukaryota;TSAR;Stramenopiles;Ochrophyta;Bacillariophyta', '珪藻類'],
  ];
  for (const [input, expected] of examples) assert.equal(taxonomicGroup(input), expected, input);
});

test('recognized SILVA organelle branches take precedence and keep the host separate', () => {
  const examples = [
    ['Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;Cocos nucifera (coconut palm)', '葉緑体'],
    ['Bacteria;Proteobacteria;Alphaproteobacteria;Rickettsiales;Mitochondria;Lens culinaris', 'ミトコンドリア'],
    ['D_0__Bacteria;D_1__Cyanobacteria;D_2__Cyanobacteriia;D_3__Chloroplast;D_4__', '葉緑体'],
    ['d__Bacteria;p__Cyanobacteria;c__Cyanobacteriia;o__Cyanobacteriales;Aphanothece sacrum', '細菌'],
    ['Bacteria;Proteobacteria;Enterobacteriaceae;Platanthera japonica', '細菌'],
    ['Bacteria;Proteobacteria;Chloroplast', '細菌'],
    ['Archaea;Crenarchaeota;Nitrososphaeria', '古細菌'],
    ['root;Viruses;Riboviria', 'ウイルス'],
  ];
  for (const [input, expected] of examples) assert.equal(taxonomicGroup(input), expected, input);
});

test('unclassified results, bare species and contradictory group paths stay empty', () => {
  const paths = [
    '', 'No Hit', 'internal_control', 'unknown', 'unclassified', 'Eukaryota', 'Eukaryota;Opisthokonta',
    'Homo sapiens', 'Tridentiger obscurus', 's__Mammalia', 'c__Unidentified Insecta', 'unknown;Viruses',
    'Bacteria;Eukaryota;Metazoa', 'Animalia;Fungi', 'Animalia;Chordata;Mammalia;Aves',
    'Animalia;Chordata;Actinopterygii;Tetrapoda;Amphibia', 'Animalia;Chordata;Sauropsida;Squamata;Aves',
    'Animalia;Arthropoda;Crustacea;Insecta',
  ];
  for (const input of paths) assert.equal(taxonomicGroup(input), '', input);
});

const groups = [
  ['eukaryote', '', null, 'eukaryota eukarya'],
  ['bacteria', '細菌', null, 'bacteria eubacteria'],
  ['archaea', '古細菌', null, 'archaea archaebacteria'],
  ['virus', 'ウイルス', null, 'viruses'],

  ['animal', '動物', 'eukaryote', 'animalia metazoa eumetazoa bilateria'],
  ['chordate', '脊索動物', 'animal', 'chordata'],
  ['vertebrate', '脊椎動物', 'chordate', 'vertebrata craniata sarcopterygii tetrapoda amniota'],
  ['mammal', '哺乳類', 'vertebrate', 'mammalia'],
  ['amphibian', '両生類', 'vertebrate', 'amphibia lissamphibia anura caudata gymnophiona'],
  // Reptilia in some classifications includes Aves. More specific nodes
  // distinguish a bird from an exclusively non-avian reptile.
  ['sauropsid', '爬虫類・鳥類', 'vertebrate', 'sauropsida sauria diapsida archelosauria archosauria dinosauria'],
  ['reptilia', '爬虫類', 'sauropsid', 'reptilia'],
  ['reptile', '爬虫類', 'reptilia', 'testudines lepidosauria squamata serpentes crocodylia crocodilia rhynchocephalia sphenodontia'],
  ['bird', '鳥類', 'reptilia', 'aves palaeognathae neognathae'],
  // Sarcopterygii includes tetrapods. Use exclusive fish lineages, including
  // orders from the Japanese fish checklist whose species rows can omit class.
  ['fish', '魚類', 'vertebrate', `
    pisces pisciformes actinopterygii actinopteri teleostei chondrichthyes elasmobranchii holocephali
    myxini hyperotreti hyperoartia petromyzontida actinistia coelacanthimorpha dipnoi
    acanthuriformes acipenseriformes acropomatiformes albuliformes alepocephaliformes anabantiformes
    anguilliformes argentiniformes ateleopodiformes atheriniformes aulopiformes beloniformes beryciformes
    blenniiformes carangiformes carcharhiniformes centrarchiformes ceratodontiformes chimaeriformes
    cichliformes clupeiformes coelacanthiformes cypriniformes cyprinodontiformes echinorhiniformes
    elopiformes gadiformes gobiiformes gonorynchiformes heterodontiformes hexanchiformes labriformes
    lamniformes lampriformes lepidosireniformes lepisosteiformes lophiiformes mugiliformes myctophiformes
    myliobatiformes myxiniformes notacanthiformes ophidiiformes orectolobiformes osmeriformes perciformes
    petromyzontiformes polymixiiformes polypteriformes pristiophoriformes rajiformes rhinopristiformes
    salmoniformes scombriformes siluriformes squaliformes squatiniformes stomiiformes synbranchiformes
    syngnathiformes tetraodontiformes torpediniformes trachichthyiformes zeiformes
  `],

  ['arthropod', '節足動物', 'animal', 'arthropoda mandibulata pancrustacea'],
  ['hexapod', '六脚類', 'arthropod', 'hexapoda collembola protura diplura'],
  ['insect', '昆虫', 'hexapod', 'insecta ectognatha'],
  ['crustacean', '甲殻類', 'arthropod', 'crustacea branchiopoda copepoda malacostraca ostracoda hexanauplia thecostraca maxillopoda remipedia cephalocarida multicrustacea oligostraca'],
  ['chelicerate', '鋏角類', 'arthropod', 'chelicerata'],
  ['arachnid', 'クモ形類', 'chelicerate', 'arachnida araneae scorpiones'],
  ['myriapod', '多足類', 'arthropod', 'myriapoda chilopoda diplopoda pauropoda symphyla'],

  ['mollusc', '軟体動物', 'animal', 'mollusca'],
  ['cephalopod', '頭足類', 'mollusc', 'cephalopoda coleoidea nautiloidea'],
  ['bivalve', '二枚貝類', 'mollusc', 'bivalvia pelecypoda'],
  ['gastropod', '腹足類', 'mollusc', 'gastropoda'],
  ['cnidarian', '刺胞動物', 'animal', 'cnidaria anthozoa medusozoa hydrozoa scyphozoa cubozoa staurozoa myxozoa'],
  ['ctenophore', '有櫛動物', 'animal', 'ctenophora'],
  ['echinoderm', '棘皮動物', 'animal', 'echinodermata asteroidea echinoidea holothuroidea ophiuroidea crinoidea'],
  ['annelid', '環形動物', 'animal', 'annelida clitellata polychaeta'],
  ['nematode', '線形動物', 'animal', 'nematoda'],
  ['flatworm', '扁形動物', 'animal', 'platyhelminthes'],
  ['sponge', '海綿動物', 'animal', 'porifera'],
  ['bryozoan', '外肛動物', 'animal', 'bryozoa ectoprocta'],
  ['rotifer', '輪形動物', 'animal', 'rotifera'],
  ['tardigrade', '緩歩動物', 'animal', 'tardigrada'],

  ['plant', '植物', 'eukaryote', 'plantae viridiplantae streptophyta archaeplastida glaucophyta glaucocystophyceae'],
  ['landPlant', '陸上植物', 'plant', 'embryophyta embryophyceae tracheophyta bryophyta marchantiophyta anthocerotophyta spermatophyta magnoliophyta magnoliopsida liliopsida pinopsida angiospermae'],
  ['greenAlga', '緑藻類', 'plant', 'chlorophyta chlorophyceae trebouxiophyceae ulvophyceae mamiellophyceae chlorodendrophyceae prasinophyceae charophyceae zygnemophyceae zygnematophyceae klebsormidiophyceae coleochaetophyceae chlorokybophyceae mesostigmatophyceae'],
  ['redAlga', '紅藻類', 'plant', 'rhodophyta rhodophyceae bangiophyceae florideophyceae'],
  ['fungus', '菌類', 'eukaryote', 'fungi dikarya ascomycota basidiomycota chytridiomycota mucoromycota zoopagomycota glomeromycota mortierellomycota'],
  ['protist', '原生生物', 'eukaryote', `
    protista protozoa chromista sar tsar stramenopiles heterokonta alveolata rhizaria amoebozoa excavata
    discoba cryptista cryptophyta cryptophyceae haptista ochrophyta oomycota ciliophora dinoflagellata
    apicomplexa foraminifera cercozoa choanoflagellata ichthyosporea ancyromonadida apusomonada
    rotosphaerida breviatea filasterea pluriformea provora crums hemimastigophora malawimonadida
  `],
  ['brownAlga', '褐藻類', 'protist', 'phaeophyta phaeophyceae'],
  ['diatom', '珪藻類', 'protist', 'bacillariophyta bacillariophyceae mediophyceae coscinodiscophyceae diatomeae'],
];

const byKey = new Map();
const byTaxon = new Map();
for (const [key, label, parentKey, taxa] of groups) {
  const group = { key, label, parent: byKey.get(parentKey) };
  byKey.set(key, group);
  for (const taxon of taxa.trim().split(/\s+/)) byTaxon.set(taxon, group);
}

const ignoredRoot = new Set(['root', 'cellular organisms']);
const unnamed = /^(?:no[ _-]?hit|unknown|internal[ _-]?control|unassigned|unclassified)$/i;
const prefix = /^(?:([dkpcofgs])|(d_[0-6]))__/;
const lowerRanks = new Set(['f', 'g', 's', 'd_4', 'd_5', 'd_6']);
const organelles = [
  { lineage: ['bacteria', 'cyanobacteria', 'cyanobacteriia', 'chloroplast'], label: '葉緑体' },
  { lineage: ['bacteria', 'proteobacteria', 'alphaproteobacteria', 'rickettsiales', 'mitochondria'], label: 'ミトコンドリア' },
];

function contains(ancestor, group) {
  for (let node = group; node; node = node.parent) if (node === ancestor) return true;
  return false;
}

export function taxonomicGroup(path) {
  const text = String(path ?? '').normalize('NFKC').trim().toLowerCase();
  if (!text || unnamed.test(text)) return '';

  const tokens = text.split(';').map(part => {
    const raw = part.trim();
    const explicit = prefix.exec(raw);
    const name = raw.slice(explicit?.[0].length ?? 0).replace(/:nucl$/, '').replace(/[_\s]+/g, ' ').trim();
    return { name, rank: explicit?.[1] || explicit?.[2] };
  }).filter(({ name }) => name && !ignoredRoot.has(name));

  for (const { lineage, label } of organelles) {
    if (!lowerRanks.has(tokens[0]?.rank) && lineage.every((node, index) => tokens[index]?.name === node)) return label;
  }

  // In an unranked path, a token immediately before its binomial can be a
  // homonymous genus (e.g. Vertebrata in a red-algal lineage).
  const terminalGenus = /^([a-z][a-z-]+) [a-z][a-z-]+$/.exec(tokens.at(-1)?.name)?.[1];
  let result;
  for (const [index, { name, rank }] of tokens.entries()) {
    if (lowerRanks.has(rank) || (!rank && index === tokens.length - 2 && name === terminalGenus)) continue;
    const candidate = byTaxon.get(name);
    if (!candidate || (candidate.key === 'virus' && index !== 0)) continue;
    if (!result || contains(result, candidate)) result = candidate;
    else if (!contains(candidate, result)) return '';
  }
  return result?.label || '';
}

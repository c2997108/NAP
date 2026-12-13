# NAP third-party notices

NAP combines the existing webBLASTN split-barcode browser port and get-consensus browser port. Upstream copyright and license texts are retained. The root [LICENSE](LICENSE) describes application code under MIT; it does not replace licenses of bundled tools or their JavaScript ports.

| Component | Version | Retained notices / source |
| --- | --- | --- |
| OpenPortablePipeline | commit `53c159aeedff6038f0fe5ab032bdd4f064067483` | MIT, copyright 2023 c2997108; [LICENSE](LICENSE), [upstream/](upstream/) |
| NCBI BLAST+ | 2.16.0+ | [Complete retained notices](public/shared/wasm/THIRD_PARTY_NOTICES.txt), [checksums](public/shared/wasm/manifest.json); source archive includes NCBI source and portability scripts |
| MAFFT | 7.525 | BSD core license; [complete notices](public/get-consensus/wasm/THIRD_PARTY_NOTICES.txt) |
| VSEARCH | 2.29.3 | GPL v3 / BSD 2-Clause dual license; complete notices and corresponding source retained |
| CD-HIT / CD-HIT-EST | 4.8.1 | GPL text retained in complete notices and corresponding source |
| minimap2 | 2.28 | MIT; complete notices and corresponding source retained |
| samtools / HTSlib | 1.17 | MIT/BSD and embedded-library notices retained in complete notices and corresponding source |
| VarScan JavaScript port | 2.4.6 | [Original license](licenses/VARSCAN-LICENSE.txt), original source JAR in corresponding-source archive |
| fflate | 0.8.2 | MIT, [split copy](public/split-reads/vendor/fflate-LICENSE.txt), [consensus copy](public/get-consensus/vendor/fflate-LICENSE.txt) |
| SheetJS Community Edition | 0.20.3 | [Apache-2.0 license](public/annotation/vendor/xlsx-LICENSE.txt), [release source and checksums](public/annotation/vendor/manifest.json) |
| coi-serviceworker | 0.1.7, commit `7b1d2a092d0d2dd2b7270b6f12f13605de26f214` | MIT, copyright 2021 Guido Zuidhof; [license](public/coi-serviceworker-LICENSE.txt), [source and SHA-256 provenance](public/coi-serviceworker.manifest.json), [upstream](https://github.com/gzuidhof/coi-serviceworker) |
| Emscripten and embedded runtime libraries | 3.1.64 | Emscripten, musl, libc++, libc++abi, compiler-rt and other retained notices in both tool notice files |
| SQLite | 3.46.0 | Public-domain notice in BLAST notice file; downloaded source retained in corresponding-source archive |

VarScan's upstream terms permit non-commercial use by academic, government, and nonprofit institutions and describe a separate commercial license. The terms continue to apply to the ported variant-calling code. See the complete original text rather than inferring permission from the root MIT license.

The [corresponding-source archive](public/get-consensus/sources/get-consensus-wasm-source.tar.gz) contains tool source archives, build scripts, patches, upstream helper scripts, provenance records, license texts, and original tests. Its SHA-256 and size are recorded in [the consensus manifest](public/get-consensus/wasm/manifest.json). The BLAST binaries shared by split-reads, get-consensus and rRNA annotation were rebuilt from that archive with the [SIMD and LTO build patch](public/get-consensus/sources/blast-simd.patch). See [sources/README.md](sources/README.md) for extraction and build instructions.

The scientific analysis algorithms were retained from the existing browser ports. NAP modifies UI embedding, shared BLAST resource paths, input/result state protection, direct FASTQ transfer, run provenance, completed-read and native-stage progress reporting, primer/sample definition editing, optional amplicon-length bounds, name validation and automatic sample naming, and cross-origin isolation startup on static hosts. The root Git sources contain the modified browser modules. Synthetic demos and integration tests are provided separately from tool sources.

The bundled coi-serviceworker source is unmodified. NAP uses it as a Service Worker with its default `require-corp` policy; the upstream page-side registration and update/reload script is not executed. The application's `bootstrap.mjs` and `isolation.mjs` register it only when needed and defer inputs and embedded apps until the initial reload is complete.

## Japanese taxon names

NAP extracts selected scientific names, Japanese names and ancestor classifications from the following sources into `annotation/names/dictionary.json`. The extraction normalizes names and retains the source attribution. The respective data terms apply.

| Source | Terms |
| --- | --- |
| Hiroyuki Motomura and the National Museum of Nature and Science, [List of Japan's All Fish Species, IPT v1.5](https://ipt.kahaku.go.jp/resource?r=20260314_jaflist&v=1.5) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Takashi Yamanouchi, Kohtaroh Shutoh, Takeshi Osawa, Koji Yonekura, Sho Kato and Takashi Shiga, [A checklist of Japanese plant names v1.10](https://gbif.jp/activities/checklist/wamei_checklist_110/) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Atsushi Ebihara and the National Museum of Nature and Science, [FernGreenList v2.0, IPT v1.4](https://ipt.kahaku.go.jp/resource?r=fglistv2&v=1.4) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| The Mycological Society of Japan Database Committee, [Checklist of Japanese Fungi, Japanese name list](https://www.mycology-jp.org/html/checklist_wlist.html) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Yoshihito Ohmura et al., Lichenological Society of Japan, [Checklist of Lichens and Allied Fungi of Japan, 2026-11-04](https://lichenjapan.jp/checklist/) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Herpetological Society of Japan, [Standard Japanese Names of Amphibians and Reptiles of Japan, 2026-07-02](https://herpetology.jp/wamei/index_j.php), accessed 2026-11-30 | [Free use of the listed information](https://herpetology.jp/wamei/citation_j.php) |
| Biodiversity Center of Japan, Ministry of the Environment, [4th Red List](https://data.e-gov.go.jp/data/dataset/env_20140904_0456) | CC BY |
| Biodiversity Center of Japan, Ministry of the Environment, [5th Red List](https://data.e-gov.go.jp/data/dataset/env_20260420_1111) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

The Japanese species name ヒト for `Homo sapiens` is from the [National Museum of Nature and Science permanent exhibition database](https://db.kahaku.go.jp/exh/col_z1_01/1753137). The JAF List name チチブ for `Tridentiger obscurus` is also matched to the Gobiidae lineages documented by [OBIS](https://obis.org/taxon/283048) and [JAMSTEC BISMaL](https://www.godac.jamstec.go.jp/bismal/j/view/9015870).

The JAF List name タカベ is matched under both `Labracoglossa argenteiventris` and `Labracoglossa argentiventris`, following [Catalogue of Life on GBIF](https://www.gbif.org/taxon/3RKPB) and [JAMSTEC BISMaL](https://www.godac.jamstec.go.jp/bismal/j/view/9024117). The species records also cover the Kyphosidae lineages documented by [NCBI Taxonomy](https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?command=show&id=603454&mode=tree) and BISMaL.

The JAF List name クロホシイシモチ for `Ostorhinchus notatus` also covers its documented synonym `Apogon notatus`. [JAMSTEC BISMaL](https://www.godac.jamstec.go.jp/bismal/j/view/9005592)

The Japanese species name ボラ for `Mugil cephalus` is from the [National Ainu Museum's Ainu and Nature Digital Illustrated Guide](https://ainugo.nam.go.jp/siror/book/detail_sp.php?book_id=A0007&page=book). アユ for `Plecoglossus altivelis` is from the [National Museum of Nature and Science Japanese freshwater fish specimen database](https://fishcol.kahaku.go.jp/fish/servlet/FishDetail?NO=NSMT-P+SK+0000726).

The supplemental `annotation/names/catalogue-of-life.json.gz` is derived from [Catalogue of Life Extended Release, 2026-11-20](https://doi.org/10.48580/dgzzc). It extracts Japanese names and the ancestry of the relevant taxa. The release is available under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) unless otherwise indicated. The extracted snapshot includes citations and terms for the contributing source datasets. See [Catalogue of Life data access](https://www.catalogueoflife.org/howto/access).

The supplemental `annotation/names/wikipedia.json.gz` is derived from the [Japanese Wikipedia](https://ja.wikipedia.org/) database dump of 2026-12-01. It extracts scientific names, Japanese names and ancestor classifications from articles, and uses [Wikidata](https://www.wikidata.org/) and [Wikispecies](https://species.wikimedia.org/) to check them. Each record names the supporting Wikipedia article. Japanese Wikipedia and Wikispecies text is available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) and Wikidata under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). The file is distributed under CC BY-SA 4.0.

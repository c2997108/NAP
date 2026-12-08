"""Build NAP's offline Japanese taxon-name snapshot from the cited checklists."""

import argparse
from collections import Counter
import csv
import hashlib
from html import unescape
import io
import json
from pathlib import Path
import re
from unicodedata import normalize
from urllib.request import Request, urlopen
from zipfile import ZipFile

from openpyxl import load_workbook

from prepare_japanese_herpetology import herpetology_source


ROOT = Path(__file__).resolve().parents[1]
JAF_PAGE = "https://ipt.kahaku.go.jp/resource?r=20260314_jaflist&v=1.5"
HUMAN_PAGE = "https://db.kahaku.go.jp/exh/col_z1_01/1753137"
MULLET_PAGE = "https://ainugo.nam.go.jp/siror/book/detail_sp.php?book_id=A0007&page=book"
AYU_PAGE = "https://fishcol.kahaku.go.jp/fish/servlet/FishDetail?NO=NSMT-P+SK+0000726"
PLANTS_PAGE = "https://gbif.jp/activities/checklist/wamei_checklist_110/"
FERNS_PAGE = "https://ipt.kahaku.go.jp/resource?r=fglistv2&v=1.4"
FUNGI_PAGE = "https://www.mycology-jp.org/html/checklist_wlist.html"
LICHENS_PAGE = "https://lichenjapan.jp/checklist/"
REDLIST_DATA = "https://ikilog.biodic.go.jp/rdbdata/files/"
REDLIST_EDITION_4 = "https://data.e-gov.go.jp/data/dataset/env_20140904_0456"
REDLIST_EDITION_5 = "https://data.e-gov.go.jp/data/dataset/env_20260420_1111"

RANKS = ("kingdom", "phylum", "class", "order", "family", "genus", "species")
WORD = r"[A-Z][a-zA-Z-]+"
BINOMIAL = re.compile(rf"{WORD} [a-z][a-z-]+")
JAPANESE = re.compile(r"[\u3041-\u30FA\u3400-\u9FFF]")
UNIDENTIFIED_EPITHETS = {"sp", "spp", "cf", "aff", "nr", "indet", "senso"}

REDLIST_4_FILES = (
    (
        "rl2012/redList2012_honyurui.csv",
        "7c4eb8ac685e9f38100cc514344724f6daa1ab883ad6ed943d384739e7e06f45",
        "k__Animalia;p__Chordata;c__Mammalia",
    ),
    (
        "rl2012/redList2012_kontyurui_2.csv",
        "cb597a1fe6f7d24dba2b55998cc3667258214d3278bb8facd0e46df31a7c40f7",
        "k__Animalia;p__Arthropoda;c__Insecta",
    ),
    (
        "rl2012/redList2012_kairui_1.csv",
        "227daac8c0ce27d5523196e8b8ec6b93d3a2177e15b9adfa991c6f4fa37ad48e",
        "k__Animalia;p__Mollusca",
    ),
    (
        "rl2012/redList2012_invertebrate_1.csv",
        "ffaa08a75d3bd9a0e165ed0c296f6dd381f4bfa74853e2420a06331ed6487d94",
        "k__Animalia",
    ),
)

REDLIST_5_FILES = (
    (
        "redlist2026/redlist2026_birds.csv",
        "bda1b9e1f4ce4e17278ca14b356cfa2f480c2446c3cf921d66695ff51721cf72",
        "k__Animalia;p__Chordata;c__Aves",
    ),
    (
        "redlist2025/redlist2025_sentairui.csv",
        "d8a71907205576bc63a70000ec4e6a80f66a93ab474f8b05f40328fa82f9c1ba",
        "k__Plantae",
    ),
    (
        "redlist2025/redlist2025_sorui.csv",
        "a6a7f15d0ef9f592c5dcd3908caba097f29d3b72f96f973480c617eea723ae72",
        "",
    ),
)


def download(url, expected_digest, referer=None):
    headers = {"User-Agent": "Mozilla/5.0 (compatible; NAP-checklist-preparation/1.0)"}
    if referer:
        headers["Referer"] = referer
    with urlopen(Request(url, headers=headers), timeout=60) as response:
        content = response.read()
    digest = hashlib.sha256(content).hexdigest()
    if digest != expected_digest:
        raise ValueError(f"Checklist checksum changed at {url}: {digest}")
    return content


def cleaned(value):
    return " ".join(str(value or "").split())


def scientific_species(value):
    name = cleaned(value)
    if BINOMIAL.fullmatch(name) and name.split()[1] not in UNIDENTIFIED_EPITHETS:
        return name
    return ""


def japanese_name(value):
    name = cleaned(value)
    if JAPANESE.search(name) and not any(marker in name for marker in ("/", "／", "未定", "未命名")):
        return name
    return ""


def ancestor_path(rank, classification):
    return ";".join(
        f"{ancestor[0]}__{value}"
        for ancestor in RANKS[:RANKS.index(rank)]
        if (value := cleaned(classification.get(ancestor)))
    )


def checklist_records(content):
    with ZipFile(io.BytesIO(content)) as archive:
        with archive.open("taxon.txt") as core, archive.open("vernacularname.txt") as extension:
            taxa = csv.DictReader(io.TextIOWrapper(core, encoding="utf-8-sig"), delimiter="\t", quoting=csv.QUOTE_NONE)
            names = csv.DictReader(io.TextIOWrapper(extension, encoding="utf-8-sig"), delimiter="\t", quoting=csv.QUOTE_NONE)
            preferred = {}
            for name in names:
                value = japanese_name(name["vernacularName"])
                if name["language"].lower() in {"ja", "jpn", "japanese"} and name["isPreferredName"].lower() == "true" and value:
                    preferred.setdefault(name["id"], set()).add(value)

            for taxon in taxa:
                rank = taxon["taxonRank"].lower()
                if rank == "species":
                    if cleaned(taxon["infraspecificEpithet"]):
                        continue
                    scientific = scientific_species(f"{taxon['genus']} {taxon['specificEpithet']}")
                elif rank in {"genus", "family", "order"}:
                    scientific = cleaned(taxon[rank])
                    if not re.fullmatch(WORD, scientific):
                        continue
                else:
                    continue

                # Combining an infraspecific or unresolved record into a species name
                # would attach a name to a taxon wider than the source's concept.
                authorship = cleaned(taxon["scientificNameAuthorship"])
                authored = cleaned(taxon["scientificName"])
                if authorship and authored.endswith(f" {authorship}"):
                    authored = authored[:-(len(authorship) + 1)]
                # Two authorship fields can differ in abbreviations. Accept an
                # exact binomial prefix followed by a normal author marker.
                suffix = authored.removeprefix(f"{scientific} ") if rank == "species" else authored
                has_author = suffix != authored and bool(suffix) and (suffix[0] == "(" or suffix[0].isupper())
                if not scientific or (authored != scientific and not has_author):
                    continue
                for name in preferred.get(taxon["id"], ()):
                    yield rank, scientific, name, ancestor_path(rank, taxon)


def fish_records(content):
    for record in checklist_records(content):
        rank, scientific, japanese, lineage = record
        if (rank, scientific, japanese) == ("species", "Labracoglossa argentiventris", "タカベ"):
            accepted = "Labracoglossa argenteiventris"
            # Catalogue of Life and BISMaL document the alternate spelling.
            # NCBI/MitoFish and BISMaL place this species in Kyphosidae.
            for path in (
                lineage,
                "k__Animalia;p__Chordata;o__Centrarchiformes;f__Kyphosidae;g__Labracoglossa",
                "k__Animalia;p__Chordata;o__Perciformes;f__Kyphosidae;g__Labracoglossa",
            ):
                yield rank, accepted, japanese, path
                yield rank, scientific, japanese, path, accepted
            continue
        yield record
        if (rank, scientific, japanese) == ("species", "Ostorhinchus notatus", "クロホシイシモチ"):
            # BISMaL documents Apogon notatus as a synonym and places the
            # accepted genus under Perciformes. MitoFish uses the old genus
            # Apogon under Kurtiformes in its NCBI-derived reference path.
            for order, genus in (
                ("Kurtiformes", "Apogon"),
                ("Perciformes", "Ostorhinchus"),
            ):
                path = f"k__Animalia;p__Chordata;o__{order};f__Apogonidae;g__{genus}"
                yield rank, "Apogon notatus", japanese, path, scientific
        if (rank, scientific) == ("species", "Tridentiger obscurus"):
            # Retain the JAF name for this species under the Gobiidae
            # classifications documented by OBIS and BISMaL.
            for order in ("Gobiiformes", "Perciformes"):
                lineage = f"k__Animalia;p__Chordata;o__{order};f__Gobiidae;g__Tridentiger"
                yield rank, scientific, japanese, lineage


def sheet_records(sheet):
    rows = sheet.values
    headers = next(rows)
    for row in rows:
        yield dict(zip(headers, row))


def plant_records(content):
    book = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    try:
        by_id = {}
        for row in sheet_records(book["JN_dataset"]):
            identifier = row["ID"]
            entry = (cleaned(row["scientific name without author"]), cleaned(row["Family name"]))
            if identifier and all(entry):
                by_id.setdefault(identifier, set()).add(entry)

        for row in sheet_records(book["Hub_data"]):
            family = cleaned(row["Family name"])
            family_name = japanese_name(row["Family name (JP)"])
            if re.fullmatch(WORD, family) and family_name:
                if not family_name.endswith("科"):
                    family_name += "科"
                yield "family", family, family_name, "k__Plantae;p__Tracheophyta"

            # The source marks conflicts, uncertain integrations, and broader or
            # narrower concepts explicitly. Use only an unambiguous Hub name.
            name = japanese_name(row["Hub name"])
            if row["status"] != "確定" or row["lato/stricto"] or not name:
                continue
            for field in ("GL", "SF", "WF", "YL"):
                for scientific, source_family in by_id.get(row[field], ()):
                    if family != source_family or not re.fullmatch(WORD, family):
                        continue
                    lineage = {"kingdom": "Plantae", "phylum": "Tracheophyta", "family": family}
                    if scientific_species(scientific):
                        lineage["genus"] = scientific.split()[0]
                        yield "species", scientific, name, ancestor_path("species", lineage)
    finally:
        book.close()


def fungi_records(content):
    book = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    try:
        for row in sheet_records(book["Sheet1"]):
            scientific = cleaned(row["学名"])
            genus = cleaned(row["属名"])
            epithet = cleaned(row["種小名"])
            name = japanese_name(row["和名"])
            if not name or row["種内ランク1"] or row["種内ランク1種小名"]:
                continue
            # The historical list includes fungus-like organisms. Its columns
            # justify the genus of a species, but do not establish a kingdom.
            if scientific == f"{genus} {epithet}" and scientific_species(scientific):
                yield "species", scientific, name, f"g__{genus}"
            elif scientific == genus and re.fullmatch(WORD, genus) and not epithet and name.endswith("属"):
                yield "genus", scientific, name, ""
    finally:
        book.close()


def lichen_records(content):
    html = content.decode("utf-8")
    for section in re.finditer(r'<section class="genus" id="gen-([^"]+)">(.*?)</section>', html, re.DOTALL):
        genus, entries = section.groups()
        heading = re.search(r"<h2>([^<]+)</h2>", entries)
        if heading and re.fullmatch(WORD, genus):
            label = japanese_name(unescape(heading[1]).removeprefix(genus.upper()).strip())
            if label.endswith("属"):
                yield "genus", genus, label, "k__Fungi"

        for entry in re.finditer(r'<p class="entry" id="JPL:T[0-9]+">(.*?)</p>', entries, re.DOTALL):
            if "[NR]" in entry[1]:
                continue
            scientific_html = re.search(r'<span class="name">(.*?)</span>', entry[1], re.DOTALL)
            label_html = re.search(r'<span class="ja">([^<]+)</span>', entry[1])
            if not scientific_html or not label_html:
                continue
            bold_name = re.findall(r"<b>([^<]+)</b>", scientific_html[1])
            # The checklist boldfaces every canonical part, including the
            # infraspecific epithet when present.
            if len(bold_name) != 2 or bold_name[0] != genus:
                continue
            scientific = scientific_species(" ".join(bold_name))
            name = japanese_name(unescape(label_html[1]))
            if scientific and name:
                yield "species", scientific, name, f"k__Fungi;g__{genus}"


def redlist_records(resources):
    for path, digest, lineage in resources:
        content = download(REDLIST_DATA + path, digest)
        if path == "redlist2026/redlist2026_birds.csv":
            rows = csv.reader(io.StringIO(content.decode("utf-8-sig")))
            next(rows)
            edition = next(rows)
            columns = next(rows)
            header = [(version, name) for version, name in zip(edition, columns)]
            label_index = header.index(("5thRL", "和名"))
            name_index = header.index(("5thRL", "学名"))
            category_index = header.index(("5thRL", "カテゴリーENG"))
            last_index = max(name_index, label_index, category_index)
            entries = (
                (row[name_index], row[label_index], row[category_index])
                for row in rows
                if len(row) > last_index
            )
        else:
            rows = csv.DictReader(io.StringIO(content.decode("cp932")))
            entries = ((row["学名"], row["和名"], row["カテゴリー"]) for row in rows)

        for scientific, label, category in entries:
            # LP evaluates a regional population and can list a local label
            # alongside the scientific name of the entire species.
            category = normalize("NFKC", cleaned(category))
            if category == "LP" or category.endswith("(LP)"):
                continue
            scientific = scientific_species(scientific)
            name = japanese_name(label)
            if scientific and name:
                genus = scientific.split()[0]
                path_parts = (lineage, f"g__{genus}")
                yield "species", scientific, name, ";".join(part for part in path_parts if part)


def source(name, url, license_name, records, required_ancestor=None):
    rows = sorted(set(records))
    if not rows:
        raise ValueError(f"No Japanese names extracted from {url}")
    print(f"{name}: {dict(Counter(row[0] for row in rows))}")
    result = {"name": name, "url": url, "license": license_name, "records": rows}
    if required_ancestor:
        result["requiredAncestor"] = required_ancestor
    return result


def museum_fish_sources():
    return [
        source("国立アイヌ民族博物館 アイヌと自然デジタル図鑑（ボラ）", MULLET_PAGE, "学名・和名を参照", [
            ("species", "Mugil cephalus", "ボラ", "k__Animalia;p__Chordata;o__Mugiliformes;f__Mugilidae;g__Mugil"),
        ]),
        source("国立科学博物館 日本産淡水魚類標本データベース（アユ）", AYU_PAGE, "学名・和名を参照", [
            ("species", "Plecoglossus altivelis", "アユ", "k__Animalia;p__Chordata;o__Osmeriformes;f__Plecoglossidae;g__Plecoglossus"),
        ]),
    ]


def build():
    jaf = download(
        "https://ipt.kahaku.go.jp/archive.do?r=20260314_jaflist&v=1.5",
        "85765258a1c0814431ffbcd9360055da57e277e5782dd35905257a8b3e7624b9",
    )
    plants = download(
        PLANTS_PAGE + "excel/wamei_checklist_ver.1.10.xlsx",
        "1bd32242f77a9267139629d34ab3cc3604ff29ece402dce10aff9200da68be85",
        referer=PLANTS_PAGE,
    )
    ferns = download(
        "https://ipt.kahaku.go.jp/archive.do?r=fglistv2&v=1.4",
        "a34473a65f4a29ac79b59c7f2c6dc7a54bc13547af381bebc0aeaae27216c78d",
    )
    fungi = download(
        "https://www.mycology-jp.org/_userdata/Katumoto-Wamei.xlsx",
        "f77c7eddd470710be772ec7a016d3c5aeb998a5b6130c3934b14b84da2343d5e",
    )
    lichens = download(
        LICHENS_PAGE,
        "1e817e48e16a7a93468efca387cb711172b386bf0e5b4870ccbfa4e980bd5809",
    )
    return [
        source("本村浩之・国立科学博物館 日本産魚類全種リスト（JAF List, IPT v1.5）", JAF_PAGE,
               "CC BY 4.0", fish_records(jaf)),
        source("国立科学博物館 常設展示データベース（ヒト）", HUMAN_PAGE, "学名・和名を参照", [
            ("species", "Homo sapiens", "ヒト", "k__Animalia;p__Chordata;c__Mammalia;o__Primates;f__Hominidae;g__Homo"),
        ]),
        *museum_fish_sources(),
        source("山ノ内崇志ほか・JBIF 維管束植物和名チェックリスト ver. 1.10", PLANTS_PAGE,
               "CC BY 4.0", plant_records(plants)),
        source("海老原淳・国立科学博物館 FernGreenList ver. 2.0（IPT v1.4）", FERNS_PAGE,
               "CC0 1.0", checklist_records(ferns)),
        source("日本菌学会データベース委員会 日本産菌類集覧データベース（和名リスト、～2008年）", FUNGI_PAGE,
               "CC BY 4.0", fungi_records(fungi), required_ancestor="Fungi"),
        source("大村嘉人ほか・地衣類研究会 日本産地衣類および関連菌類チェックリスト（2026-11-04）", LICHENS_PAGE,
               "CC BY 4.0", lichen_records(lichens), required_ancestor="Fungi"),
        herpetology_source(),
        source("環境省 生物多様性センター 第4次レッドリスト（哺乳類・昆虫類・貝類・その他無脊椎動物）",
               REDLIST_EDITION_4, "CC BY", redlist_records(REDLIST_4_FILES)),
        source("環境省 生物多様性センター 第5次レッドリスト（鳥類・蘚苔類・藻類、2026-04-20公開）",
               REDLIST_EDITION_5, "CC BY 4.0", redlist_records(REDLIST_5_FILES)),
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "public/annotation/names/dictionary.json")
    args = parser.parse_args()
    data = json.dumps({"sources": build()}, ensure_ascii=False, separators=(",", ":")) + "\n"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(data.encode("utf-8"))
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()

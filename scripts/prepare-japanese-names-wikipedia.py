"""Build NAP's last-resort Japanese-name supplement from Japanese Wikipedia.

The input is a scientific-name / Japanese-name list extracted from the Japanese
Wikipedia dump of 2026-12-01: its main table (wamei_pairs_all.tsv) and synonym
table (wamei_synonyms.tsv). Give the folder that holds both files.

Only pairs that two independent kinds of evidence support are kept: the
article's own taxobox together with its Wikidata link or another source, or a
Wikipedia list together with a Wikidata or Wikispecies label. A name is left
out when the bundled checklists or the Catalogue of Life XR give the same
scientific name a different Japanese name, when another species or taxon
uses the same Japanese name, or when its ancestry cannot be checked.
"""

import argparse
from collections import Counter, defaultdict
import csv
from difflib import SequenceMatcher
import gzip
import json
from pathlib import Path
import re
from unicodedata import normalize


ROOT = Path(__file__).resolve().parents[1]
NAMES = ROOT / "public/annotation/names"
OUTPUT = NAMES / "wikipedia.json.gz"
DUMP = "2026-12-01"
SOURCE = {
    "name": f"日本語版ウィキペディア（{DUMP}版）",
    "url": "https://ja.wikipedia.org/",
    "license": "CC BY-SA 4.0",
    "pageUrl": "https://ja.wikipedia.org/wiki/",
}
RANKS = {"種": ("species", ""), "属": ("genus", "属"), "科": ("family", "科"), "目": ("order", "目")}
SUFFIXES = {"genus": "属", "family": "科", "order": "目"}
# "ベタ属 (トウギョ属)" and "キクチカニダマシ属." end with a note after the name.
TRAILING_NOTE = re.compile(r"(.*?)\s*(?:\(([^()]*)\)|\.)")
# A kanji that looks like a katakana letter (二ホンヒラムシ) is read as katakana
# between katakana letters, at the start before one or after one at the end.
KATAKANA_LOOKALIKES = {"二": "ニ", "卜": "ト", "力": "カ", "工": "エ", "口": "ロ", "夕": "タ"}
LOOKALIKE = re.compile(r"(?<=[\u30a1-\u30fa\u30fc])[二卜力工口夕](?=[\u30a1-\u30fa\u30fc]|[科属目]?$)|^[二卜力工口夕](?=[\u30a1-\u30fa\u30fc])")
LEVELS = ("phylum", "class", "order", "family", "genus")
COLUMNS = {"class": "綱_学名", "order": "目_学名", "family": "科_学名", "genus": "属_学名"}
DATABASES = {"wd_label", "wd_p1843", "ws_vn"}
LISTS = {"list_line", "tb_subtaxa"}
SPECIES_LEVEL = {"種", "亜種", "変種", "品種", "雑種種", "栽培品種"}
WORD = re.compile(r"[A-Z][a-z]+")
SPECIES = re.compile(r"[A-Z][a-z-]+ [a-z][a-z-]+")
UNRESOLVED = {"sp", "spp", "cf", "aff", "nr", "indet", "senso", "sensu"}
JAPANESE_NAME = re.compile(r"[ぁ-ゖァ-ヺー・々一-鿿]+")
GROUP_SUFFIXES = ("類", "属", "科", "目", "綱", "門", "群", "亜種", "変種", "品種", "節")
# Notes from the list that mark a name shared with another taxon, an
# uncertain reading of the article, or a reading of the name only.
EXCLUDED_NOTES = {
    "略記展開?", "別属に同名", "別の学名と同名", "同名異種", "同名異種(確認済)", "同名異種(同種小名)",
    "学名は英語形", "製品名?", "リンク先不一致", "学名≠自身欄", "自身欄≠学名", "学名欄複数",
    "学名の音写（Wikidataのみ）",
}
EUKARYOTE_KINGDOMS = {"Animalia", "Plantae", "Fungi", "Protozoa", "Protista", "Chromista"}
EUKARYOTE_GROUPS = {"Excavata", "Archaeplastida", "Rhizaria", "Alveolata", "Chromalveolata", "Nucleariae", "Archezoa"}
BACTERIA = {"Bacteria", "Eubacteria", "Pseudomonadati", "Bacillati", "Thermotogati", "Fusobacteriati"}
ARCHAEA = {"Archaea", "Methanobacteriati", "Thermoproteati", "Promethearchaeati", "Nanobdellati",
           "Euryarchaeota", "Crenarchaeota", "Proteoarchaeota"}


def katakana(name):
    return LOOKALIKE.sub(lambda match: KATAKANA_LOOKALIKES[match.group()], name)


def read_table(path):
    with path.open(encoding="utf-8", newline="") as source:
        return list(csv.DictReader(source, delimiter="\t", quoting=csv.QUOTE_NONE))


def folded(name):
    return " ".join(normalize("NFKC", name).replace("_", " ").split()).casefold()


def japanese_key(name):
    return re.sub(r"\s+", "", re.split(r"\s*[(（]", normalize("NFKC", name))[0])


def sources_of(row):
    return set(filter(None, row["出典"].split(",")))


def notes_of(row):
    return {note.split(":")[0].strip() for note in row["和名の注記"].split(";")}


def corroborated(sources):
    """Two independent kinds of evidence support the pair."""
    if "tb_main" in sources:
        return "wd_sitelink" in sources or bool(sources & (DATABASES | LISTS))
    return "list_line" in sources and bool(sources & DATABASES)


def usable_name(rank, name):
    if not JAPANESE_NAME.fullmatch(name):
        return False
    if rank == "species":
        return not name.endswith(GROUP_SUFFIXES)
    return name.endswith(SUFFIXES[rank]) and len(name) > 1


def scientific_name(rank, name):
    if rank == "species":
        return SPECIES.fullmatch(name) is not None and name.split()[1] not in UNRESOLVED
    return WORD.fullmatch(name) is not None


def latin(value):
    match = re.search(r"([A-Z][a-z]+)$", value.strip())
    return match.group(1) if match else ""


def lineage(rank, scientific, row):
    """Ancestry in NAP's prefixed form, or '' when no rank can corroborate it."""
    kingdom = latin(row["界"])
    if kingdom.endswith("virae") or row["界"].strip() and not kingdom:
        return ""
    prokaryote = kingdom in BACTERIA or kingdom in ARCHAEA
    ancestors = {"phylum": "" if prokaryote else latin(row["門"])}
    for level, column in COLUMNS.items():
        value = row[column].strip()
        ancestors[level] = value if WORD.fullmatch(value) else ""
    own = LEVELS.index(rank) if rank in LEVELS else len(LEVELS)
    if rank == "species" and ancestors["genus"] != scientific.split()[0]:
        ancestors["genus"] = ""
    names = [scientific.split()[0], scientific] if rank == "species" else [scientific]
    checked = [level for level in LEVELS[:own] if ancestors[level] and ancestors[level] not in names]
    if not any(level != "genus" for level in checked):
        return ""
    if kingdom in BACTERIA:
        head = ["d__Bacteria"]
    elif kingdom in ARCHAEA:
        head = ["d__Archaea"]
    elif kingdom in EUKARYOTE_KINGDOMS:
        head = [f"k__{kingdom}"]
    elif kingdom in EUKARYOTE_GROUPS:
        head = ["d__Eukaryota"]
    else:
        head = []
    return ";".join(head + [f"{level[0]}__{ancestors[level]}" for level in checked])


def page_of(row):
    return row["jawiki記事"].strip() or row["根拠記事(例)"].split(" | ")[0].strip()


def same_taxon(row, other, synonym_pairs):
    """The two rows name the same taxon under different scientific names."""
    first, second = row["学名"], other["学名"]
    if (first, second) in synonym_pairs:
        return True
    if row["jawiki記事"] and row["jawiki記事"] == other["jawiki記事"]:
        return True
    items = set(filter(None, row["Wikidata"].split("|")))
    if items & set(filter(None, other["Wikidata"].split("|"))):
        return True
    if row["階級"] == "種" and other["階級"] in SPECIES_LEVEL:
        if second.startswith(first + " "):
            return True
        genus, epithet = first.split()[:2]
        other_genus, other_epithet = (second.split() + [""])[:2]
        # A transferred or re-ranked name keeps its epithet, sometimes with
        # another gender ending (Accipiter badius / Tachyspiza badia).
        for candidate in {other_epithet, second.split()[-1]}:
            if epithet[:4] == candidate[:4] and SequenceMatcher(None, epithet, candidate).ratio() >= 0.75:
                return True
        return genus == other_genus and SequenceMatcher(None, first, second).ratio() >= 0.9
    return False


def checklist_names():
    """Japanese names that the bundled dictionaries give per rank and scientific name.

    Genus, family and order names pass through the rank-suffix rule that NAP
    applies when it loads the dictionaries (normalizedBundledNames in
    public/annotation/app/japanese-names.mjs).
    """
    records = []
    for path, opener in ((NAMES / "dictionary.json", open), (NAMES / "catalogue-of-life.json.gz", gzip.open)):
        with opener(path, "rt", encoding="utf-8") as source:
            for entry in json.load(source)["sources"]:
                records += entry["records"]

    def keys(record):
        return [(record[0], folded(name)) for name in (record[1], *record[4:5]) if name]

    attested = set()
    for record in records:
        suffix = SUFFIXES.get(record[0])
        name = " ".join(normalize("NFKC", katakana(record[2])).split())
        if suffix and name.endswith(suffix):
            attested |= {(*key, name) for key in keys(record)}
    names = defaultdict(set)
    for record in records:
        rank, scientific, japanese = record[:3]
        suffix = SUFFIXES.get(rank)
        name = " ".join(normalize("NFKC", katakana(japanese)).split())
        if suffix and not name.endswith(suffix):
            stem, note = name, None
            if match := TRAILING_NOTE.fullmatch(name):
                stem, note = match.groups()
            if stem.endswith(suffix) and (note is None or note.endswith(suffix)):
                name = stem
            else:
                name = stem if stem.endswith(suffix) else stem + suffix
                if not any((*key, name) in attested for key in keys(record)):
                    continue
        names[(rank, folded(scientific))].add(japanese_key(name))
    return names


def choose(rows):
    """The row whose Japanese name this scientific name receives at its rank."""
    primary = [row for row in rows if row["代表和名"] == "○"]
    kai = rows[0]["階級"]
    rank, suffix = RANKS[kai]
    candidates = [row for row in rows if row["出典区分"] == "Wikipedia" and row["信頼度"] == "high"
                  and usable_name(rank, row["和名"]) and not notes_of(row) & EXCLUDED_NOTES]
    if rank == "species":
        return (primary[0], sources_of(primary[0])) if primary and primary[0] in candidates else (None, set())
    if primary and primary[0] in candidates:
        return primary[0], sources_of(primary[0])
    if primary and not notes_of(primary[0]) & EXCLUDED_NOTES:
        suffixed = [row for row in candidates if row["和名"] == primary[0]["和名"] + suffix]
        if suffixed:
            return suffixed[0], sources_of(suffixed[0]) | sources_of(primary[0])
    if len({row["和名"] for row in candidates}) == 1:
        return candidates[0], sources_of(candidates[0])
    return None, set()


def build(source_dir, report=None):
    rows = read_table(source_dir / "wamei_pairs_all.tsv")
    for row in rows:
        row["和名"] = katakana(row["和名"])
    synonym_pairs = set()
    for row in read_table(source_dir / "wamei_synonyms.tsv"):
        synonym_pairs |= {(row["シノニム学名"], row["有効名(記事の学名)"]), (row["有効名(記事の学名)"], row["シノニム学名"])}
    by_name = defaultdict(list)
    by_japanese = defaultdict(list)
    for row in rows:
        by_japanese[row["和名"]].append(row)
        if row["階級"] in RANKS:
            by_name[(row["学名"], row["階級"])].append(row)
    existing = checklist_names()
    decisions = Counter()
    chosen = {}
    for (scientific, kai), group in by_name.items():
        rank = RANKS[kai][0]
        row, sources = choose(group)
        reason = ""
        if row is None:
            reason = "no usable name"
        elif not scientific_name(rank, scientific):
            reason = "scientific name form"
        elif not corroborated(sources):
            reason = "single kind of evidence"
        elif (rank, folded(scientific)) in existing and japanese_key(row["和名"]) not in existing[(rank, folded(scientific))]:
            reason = "differs from bundled dictionaries"
        if reason:
            decisions[(rank, reason)] += 1
            continue
        chosen[(scientific, kai)] = row
    records = []
    for (scientific, kai), row in sorted(chosen.items()):
        rank = RANKS[kai][0]
        others = [other for other in by_japanese[row["和名"]] if other["学名"] != scientific
                  and (other["階級"] == kai or (kai == "種" and other["階級"] in SPECIES_LEVEL))]
        reason = ""
        if any(not same_taxon(row, other, synonym_pairs) for other in others):
            reason = "Japanese name shared with another taxon"
        else:
            path = lineage(rank, scientific, row)
            if not path:
                reason = "ancestry cannot be checked"
        decisions[(rank, reason or "kept")] += 1
        if report is not None:
            report.append((rank, scientific, row["和名"], reason or "kept", row["出典"], page_of(row)))
        if not reason:
            records.append([rank, scientific, row["和名"], path, "", page_of(row)])
    order = {rank: index for index, (rank, _) in enumerate(RANKS.values())}
    records.sort(key=lambda record: (order[record[0]], record[1], record[2]))
    for (rank, reason), count in sorted(decisions.items(), key=lambda item: (order[item[0][0]], item[0][1])):
        print(f"{rank}\t{reason}\t{count:,}")
    if not records:
        raise ValueError("No suitable Japanese-name records were found")
    return {"sources": [{**SOURCE, "records": records}]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_dir", type=Path, help="Folder with wamei_pairs_all.tsv and wamei_synonyms.tsv")
    parser.add_argument("--output", type=Path, default=OUTPUT, help="Output gzip JSON path")
    parser.add_argument("--report", type=Path, help="Optional TSV of each name and why it was kept or left out")
    args = parser.parse_args()
    report = [] if args.report else None
    data = build(args.source_dir, report)
    if args.report:
        with args.report.open("w", encoding="utf-8", newline="") as output:
            writer = csv.writer(output, delimiter="\t", lineterminator="\n")
            writer.writerow(("rank", "scientific_name", "japanese_name", "decision", "evidence", "page"))
            writer.writerows(report)
    json_bytes = (json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("wb") as output, gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as compressed:
        compressed.write(json_bytes)
    print(f"Wrote {args.output} ({len(data['sources'][0]['records']):,} records, {len(json_bytes):,} bytes before gzip)")


if __name__ == "__main__":
    main()

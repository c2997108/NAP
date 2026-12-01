"""Build NAP's Japanese-name supplement from the fixed Catalogue of Life XR release.

Install PyYAML before running. An existing archive can be given with --archive.
"""

import argparse
from collections import Counter, defaultdict
from contextlib import contextmanager
from functools import lru_cache
import gzip
import hashlib
from io import TextIOWrapper
import json
from pathlib import Path
import re
from shutil import copyfileobj
from tempfile import TemporaryDirectory
from unicodedata import normalize
from urllib.request import Request, urlopen
from zipfile import ZipFile

import yaml


RELEASE = "2026-11-20"
ARCHIVE_URL = f"https://download.checklistbank.org/col/monthly/{RELEASE}_xr_coldp.zip"
ARCHIVE_SHA256 = "4a628e87648942fdde850fe541d633ade673c8949928d6c3e8cac3b924ada735"
OUTPUT = Path(__file__).resolve().parents[1] / "public/annotation/names/catalogue-of-life.json.gz"
LICENSES = {
    "cc by": "CC BY", "cc by 4.0": "CC BY 4.0", "cc-by-4.0": "CC BY 4.0",
    "cc0": "CC0 1.0", "cc0 1.0": "CC0 1.0", "cc0-1.0": "CC0 1.0",
}
# The Wikispecies site declares CC BY-SA 4.0 for its text, while the
# imported ChecklistBank dataset has broader CC BY metadata.
EXCLUDED_SOURCES = {"314570"}
RANKS = ("kingdom", "phylum", "class", "order", "family", "genus", "species")
TARGET_RANKS = frozenset(RANKS[3:])
WORD = re.compile(r"[A-Z][a-zA-Z-]+")
EPITHET = re.compile(r"[a-z][a-z-]+")
UNRESOLVED = {"sp", "spp", "cf", "aff", "nr", "indet", "senso", "sensu"}
JAPANESE = re.compile(r"[\u3041-\u30fa\u3400-\u9fff]")
ALTERNATIVES = re.compile(r"[/／|｜;；?？]|未定|未命名|の一種|^[=+@-]")
COMPETING_STATUSES = {"accepted", "provisionally accepted", "synonym", "ambiguous synonym", "misapplied"}


def clean(text):
    return " ".join(text.split())


@contextmanager
def archive_file(path):
    if path:
        yield path
        return
    with TemporaryDirectory(prefix="nap-colxr-") as temporary:
        downloaded = Path(temporary) / "catalogue-of-life.zip"
        request = Request(ARCHIVE_URL, headers={"User-Agent": "NAP Japanese name snapshot preparation"})
        print(f"Downloading {ARCHIVE_URL}", flush=True)
        with urlopen(request, timeout=90) as response, downloaded.open("wb") as output:
            copyfileobj(response, output, length=1024 * 1024)
        yield downloaded


def check_archive(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(8 * 1024 * 1024), b""):
            digest.update(block)
    actual = digest.hexdigest()
    if actual != ARCHIVE_SHA256:
        raise ValueError(f"Catalogue of Life XR {RELEASE} archive SHA-256 mismatch: {actual}")


@contextmanager
def table(archive, filename, columns):
    with archive.open(filename) as raw, TextIOWrapper(raw, encoding="utf-8-sig", newline="") as text:
        # ColDP TSVs contain literal quotes. Only CSV files use quoting.
        headers = next(text).rstrip("\r\n").split("\t")
        positions = tuple(headers.index("col:" + column) for column in columns)

        def complete_rows():
            malformed = 0
            for line in text:
                row = line.rstrip("\r\n").split("\t")
                if len(row) == len(headers):
                    yield row
                else:
                    malformed += 1
            if malformed:
                print(f"{filename}: skipped {malformed:,} rows with invalid column counts", flush=True)

        yield positions, complete_rows()


def read_vernaculars(archive):
    @lru_cache(maxsize=None)
    def source_metadata(identifier):
        if not identifier.isdecimal() or identifier in EXCLUDED_SOURCES:
            return None
        try:
            with archive.open(f"source/{identifier}.yaml") as member:
                source = yaml.safe_load(member)
        except KeyError:
            return None
        name = clean(str(source.get("title") or ""))
        license_name = LICENSES.get(str(source.get("license") or "").lower())
        doi = str(source.get("doi") or "")
        url = f"https://doi.org/{doi}" if doi.startswith("10.") else str(source.get("url") or "")
        if not name or not license_name or not url.startswith(("http://", "https://")):
            return None
        return {
            "name": f"Catalogue of Life XR {RELEASE} / {name}",
            "url": url,
            "license": license_name,
        }

    labels = defaultdict(lambda: defaultdict(dict))
    sources = {}
    columns = ("taxonID", "sourceID", "name", "language", "preferred", "country", "area", "sex")
    with table(archive, "VernacularName.tsv", columns) as (positions, rows):
        language_position = positions[3]
        for row in rows:
            if row[language_position] not in {"jpn", "ja"}:
                continue
            taxon, identifier, name, _, preferred, country, area, sex = (row[index] for index in positions)
            if not taxon or country.lower() not in {"", "jp", "jpn", "japan"} or area not in {"", "Japan", "日本"} or sex:
                continue
            name = normalize("NFC", clean(name))
            if not JAPANESE.search(name) or ALTERNATIVES.search(name):
                continue
            metadata = source_metadata(identifier)
            if metadata is None:
                continue
            sources[identifier] = metadata
            names = labels[taxon][identifier]
            names[name] = names.get(name, False) or preferred.lower() == "true"
    return labels, sources


def canonical(rank, science, generic, epithet):
    if rank == "species":
        if (
            science == f"{generic} {epithet}"
            and WORD.fullmatch(generic)
            and EPITHET.fullmatch(epithet)
            and epithet not in UNRESOLVED
        ):
            return science
        return ""
    return science if WORD.fullmatch(science) else ""


def lineage(rank, ancestry):
    ancestors = dict(zip(RANKS, ancestry))
    ancestor_ranks = RANKS[:RANKS.index(rank)]
    if not ancestors["kingdom"] or not any(ancestors[level] for level in ancestor_ranks[1:]):
        return ()
    if any(
        ";" in ancestors[level] or "\t" in ancestors[level] or "\n" in ancestors[level]
        for level in ancestor_ranks
    ):
        return ()
    return tuple((level, ancestors[level]) for level in ancestor_ranks if ancestors[level])


def read_taxa(archive, labels):
    taxa = {}
    synonyms = defaultdict(set)
    columns = ("ID", "parentID", "status", "rank", "scientificName", "genericName",
               "specificEpithet", "notho", *RANKS[:-1])
    with table(archive, "NameUsage.tsv", columns) as (positions, rows):
        id_pos, parent_pos, status_pos, rank_pos = positions[:4]
        for row in rows:
            rank, status = row[rank_pos], row[status_pos]
            if rank not in TARGET_RANKS:
                continue
            taxon, parent = row[id_pos], row[parent_pos]
            is_target = status == "accepted" and taxon in labels
            is_synonym = status == "synonym" and parent in labels
            if not (is_target or is_synonym):
                continue
            science, generic, epithet, notho, *ancestors = (row[index] for index in positions[4:])
            scientific = canonical(rank, science, generic, epithet)
            ancestors = lineage(rank, ancestors)
            if not scientific or not ancestors or notho:
                continue
            if is_target:
                taxa[taxon] = (rank, scientific, generic, ancestors)
            else:
                synonyms[parent].add((rank, scientific, generic, ancestors))
    return taxa, synonyms


def alias_matches(rank, scientific, generic, ancestors, alternative):
    other_rank, other_name, other_genus, other_ancestors = alternative
    if other_rank != rank or other_name.casefold() == scientific.casefold():
        return False
    if rank == "species" and generic != other_genus:
        return False
    other_context = dict(other_ancestors)
    comparable = [(level, name) for level, name in ancestors if level in other_context]
    return len(comparable) >= 2 and all(other_context[level] == name for level, name in comparable)


def find_candidates(taxa, synonyms):
    usable = {}
    for taxon, (rank, scientific, generic, ancestors) in taxa.items():
        alternatives = [
            alias for alias in synonyms.get(taxon, ())
            if alias_matches(rank, scientific, generic, ancestors, alias)
        ]
        usable[taxon] = sorted({alias[1] for alias in alternatives})
    return usable


def conflicting_names(archive, taxa, synonyms):
    """Detect ambiguity even if the other taxon has no Japanese name."""
    chosen = {}
    ambiguous = set()
    for taxon, (rank, scientific, _, _) in taxa.items():
        for name in (scientific, *synonyms[taxon]):
            key = rank, name.casefold()
            previous = chosen.setdefault(key, taxon)
            if previous != taxon:
                ambiguous.add(key)

    columns = ("ID", "parentID", "status", "rank", "scientificName")
    with table(archive, "NameUsage.tsv", columns) as (positions, rows):
        id_pos, parent_pos, status_pos, rank_pos, name_pos = positions
        for row in rows:
            rank, status = row[rank_pos], row[status_pos]
            if rank not in TARGET_RANKS or status not in COMPETING_STATUSES:
                continue
            key = rank, row[name_pos].casefold()
            if key not in chosen:
                continue
            concept = row[id_pos] if status in {"accepted", "provisionally accepted"} else row[parent_pos]
            if concept != chosen[key] or status in {"ambiguous synonym", "misapplied"}:
                ambiguous.add(key)
    return ambiguous


def build(archive):
    print("Reading Japanese names and source metadata", flush=True)
    labels, sources = read_vernaculars(archive)
    print(f"Joining {len(labels):,} taxon IDs to accepted taxa and explicit synonyms", flush=True)
    taxa, raw_synonyms = read_taxa(archive, labels)
    synonyms = find_candidates(taxa, raw_synonyms)
    print(f"Checking {len(taxa):,} ranked taxa for names shared by different concepts", flush=True)
    ambiguous = conflicting_names(archive, taxa, synonyms)
    records = defaultdict(set)
    for taxon, (rank, scientific, _, ancestors) in taxa.items():
        if (rank, scientific.casefold()) in ambiguous:
            continue
        path = ";".join(f"{level[0]}__{name}" for level, name in ancestors)
        aliases = [name for name in synonyms[taxon] if (rank, name.casefold()) not in ambiguous]
        for source_id, names in labels[taxon].items():
            preferred_names = {name for name, preferred in names.items() if preferred}
            for name in preferred_names or names.keys():
                records[source_id].add((rank, scientific, name, path))
                for alias in aliases:
                    records[source_id].add((rank, alias, name, path, scientific))
    result = []
    for source_id in sorted(records, key=int):
        rows = sorted(records[source_id])
        result.append({**sources[source_id], "records": rows})
        print(f'{sources[source_id]["name"]}: {len(rows):,} records')
    if not result:
        raise ValueError("No suitable Japanese-name records were found")
    counts = Counter(rank for rows in records.values() for rank, *_ in rows)
    print(f"Result by rank: {dict(sorted(counts.items()))}. Conflicting names excluded: {len(ambiguous):,}.")
    return {"sources": result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Previously downloaded release ZIP")
    parser.add_argument("--output", type=Path, default=OUTPUT, help="Output gzip JSON path")
    args = parser.parse_args()
    with archive_file(args.archive) as archive_path:
        check_archive(archive_path)
        with ZipFile(archive_path) as archive:
            data = build(archive)
    json_bytes = (json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("wb") as output, gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as compressed:
        compressed.write(json_bytes)
    print(f"Wrote {args.output} ({len(json_bytes):,} bytes before gzip)")


if __name__ == "__main__":
    main()

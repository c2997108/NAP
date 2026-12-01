"""Read the Herpetological Society of Japan's published taxon tree."""

from html.parser import HTMLParser
import re
from urllib.request import urlopen


URL = "https://herpetology.jp/wamei/index_j.php"
TERMS = "https://herpetology.jp/wamei/citation_j.php"
VERSION = "2026年7月2日版"
NAME = r"[A-Z][a-zA-Z-]+"


class TaxonTree(HTMLParser):
    def __init__(self):
        super().__init__()
        self.lists = []
        self.taxon = None
        self.field = None
        self.records = set()

    def handle_starttag(self, tag, attrs):
        classes = (dict(attrs).get("class") or "").split()
        if tag == "ul":
            rank = next((word.removeprefix("rank_") for word in classes if word.startswith("rank_")), "")
            self.lists.append((rank, ""))
        elif tag == "div" and "taxon" in classes and self.lists:
            self.taxon = {"wamei": "", "sciname": ""}
        elif self.taxon is not None and tag == "span":
            self.field = next((field for field in self.taxon if field in classes), None)

    def handle_data(self, text):
        if self.field:
            self.taxon[self.field] += text

    def handle_endtag(self, tag):
        if tag == "ul" and self.lists:
            self.lists.pop()
        elif tag == "span":
            self.field = None
        elif tag == "div" and self.taxon is not None:
            self.add_taxon()
            self.taxon = None

    def add_taxon(self):
        rank, _ = self.lists[-1]
        scientific_name = " ".join(self.taxon["sciname"].split())
        japanese_name = " ".join(self.taxon["wamei"].split())
        self.lists[-1] = (rank, scientific_name)
        if rank not in ("order", "family", "genus", "species") or not japanese_name:
            return
        pattern = rf"{NAME} [a-z][a-z-]+" if rank == "species" else NAME
        if not re.fullmatch(pattern, scientific_name):
            return
        lineage = ["k__Animalia", "p__Chordata"]
        lineage.extend(f"{ancestor[0]}__{name}" for ancestor, name in self.lists[:-1]
                       if ancestor in ("class", "order", "family", "genus") and name)
        self.records.add((rank, scientific_name, japanese_name, ";".join(lineage)))


def herpetology_source():
    with urlopen(URL, timeout=60) as response:
        html = response.read().decode(response.headers.get_content_charset() or "utf-8")
    if f"日本産爬虫両生類標準和名リスト（{VERSION}）" not in html:
        raise ValueError("The Herpetological Society of Japan checklist version changed")
    parser = TaxonTree()
    parser.feed(html)
    parser.close()
    records = sorted(parser.records)
    if len(records) < 200 or any(len(lineage.split(";")) < 3 for _, _, _, lineage in records):
        raise ValueError("The Herpetological Society of Japan taxon tree could not be read")
    return {
        "name": f"日本爬虫両棲類学会 日本産爬虫両生類標準和名リスト（{VERSION}）",
        "url": URL,
        "license": f"掲載情報の自由利用（{TERMS}）",
        "records": records,
    }

"""The address suggestions' data (scripts/addresses/build.py → addresses/, docs/workers.md → Address suggestions):
the official list of data.gov.il split into the localities and their streets by shard, as src/lib/addresses.ts reads it."""
import importlib.util
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("addr_build", ROOT / "scripts" / "addresses" / "build.py")
build = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build)
DATA = ROOT / "addresses"


def rec(code, city, scode, street):
    return {"סמל_ישוב": code, "שם_ישוב": city, "סמל_רחוב": scode, "שם_רחוב": street}


def test_build_sorts_and_drops_the_locality_row():
    cities, shards = build.build([rec(5000, "תל אביב - יפו", 9000, "תל אביב - יפו"), rec(5000, "תל אביב - יפו", 1, " הרצל "),
                                  rec(5000, "תל אביב - יפו", 2, "אלנבי"), rec(472, "אבו גוש", 9000, "אבו גוש")])
    assert cities == [[472, "אבו גוש", ""], [5000, "תל אביב - יפו", ""]]
    assert shards[5000 % build.SHARDS] == {"5000": ["אלנבי", "הרצל"]}
    assert all("472" not in d for d in shards.values())   # a place with no streets has none


def test_the_shard_count_matches_the_browser():
    ts = (ROOT / "src" / "lib" / "addresses.ts").read_text(encoding="utf-8")
    assert int(re.search(r"export const SHARDS = (\d+)", ts).group(1)) == build.SHARDS


def test_the_kept_files_hold_the_big_cities_and_their_streets():
    cities = json.loads((DATA / "cities.json").read_text(encoding="utf-8"))
    by = {c[1]: c[0] for c in cities}
    # the English names, searched too (owner, 2026-12-09)
    assert {c[1]: c[2] for c in cities}["חיפה"] == "Haifa" and sum(1 for c in cities if c[2]) > 1000
    assert len(cities) > 1000 and {"ירושלים", "חיפה", "תל אביב - יפו"} <= set(by)
    for k in range(build.SHARDS):
        shard = json.loads((DATA / f"streets-{k}.json").read_text(encoding="utf-8"))
        assert all(int(code) % build.SHARDS == k for code in shard)
    tlv = by["תל אביב - יפו"]
    streets = json.loads((DATA / f"streets-{tlv % build.SHARDS}.json").read_text(encoding="utf-8"))[str(tlv)]
    assert "הרצל" in streets and streets == sorted(streets)


def test_english_names_by_the_locality_code():
    en = build.english_names([{"סמל_ישוב": " 4000 ", "שם_ישוב_לועזי": "HAIFA"}, {"סמל_ישוב": "x", "שם_ישוב_לועזי": "NO"},
                              {"סמל_ישוב": "1", "שם_ישוב_לועזי": " "}])
    assert en == {4000: "Haifa"} and build.english("TEL AVIV - YAFO") == "Tel Aviv - Yafo"
    cities, _ = build.build([rec(4000, "חיפה", 1, "הרצל")], en)
    assert cities == [[4000, "חיפה", "Haifa"]]

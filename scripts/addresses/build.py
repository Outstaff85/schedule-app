"""Israel's localities and streets for the address suggestions (docs/workers.md → Address suggestions): the official
list "רחובות בישראל" of the Population and Immigration Authority on data.gov.il (dataset 321, resource
9ad3862c-8391-4b2f-84a4-2d4c68625f4b; open government data, updated by the state), written to the repo's
addresses/ folder, which Hosting serves as it is (scripts/static-files.mjs):

  addresses/cities.json        [[locality code, name], ...] — sorted by name
  addresses/streets-<k>.json   {"<locality code>": [street, ...]} for the codes with code % SHARDS == k — sorted

A locality's row with street code 9000 is the locality's own name (a place with no streets): left out of its streets.
The names are kept as the list writes them (Hebrew; Form 101 prints the address in Hebrew).

  python scripts/addresses/build.py            # download and write (run again to refresh the list)
"""
import json
import pathlib
import urllib.parse
import urllib.request

RESOURCE = "9ad3862c-8391-4b2f-84a4-2d4c68625f4b"
API = "https://data.gov.il/api/3/action/datastore_search"
SHARDS = 32   # src/lib/addresses.ts SHARDS: the same number
OUT = pathlib.Path(__file__).resolve().parents[2] / "addresses"
PAGE = 32000


def clean(s):
    return " ".join(str(s or "").split())


def rows():
    """Every record of the list, page by page."""
    offset = 0
    while True:
        q = urllib.parse.urlencode({"resource_id": RESOURCE, "limit": PAGE, "offset": offset})
        req = urllib.request.Request(f"{API}?{q}", headers={"User-Agent": "Mozilla/5.0 (address list build)"})
        with urllib.request.urlopen(req, timeout=120) as r:
            res = json.load(r)["result"]
        got = res["records"]
        yield from got
        offset += len(got)
        if not got or offset >= res["total"]:
            return


def build(records):
    """(cities, shards) from the list's records: cities [[code, name]] by name, shards {k: {code: [streets]}}."""
    names, streets = {}, {}
    for r in records:
        code, city = int(r["סמל_ישוב"]), clean(r["שם_ישוב"])
        if not city:
            continue
        names[code] = city
        street = clean(r["שם_רחוב"])
        if int(r["סמל_רחוב"] or 0) == 9000 or not street:
            continue
        streets.setdefault(code, set()).add(street)
    cities = sorted(([c, n] for c, n in names.items()), key=lambda x: (x[1], x[0]))
    shards = {k: {} for k in range(SHARDS)}
    for code, s in streets.items():
        shards[code % SHARDS][str(code)] = sorted(s)
    return cities, shards


def write(cities, shards, out=OUT):
    out.mkdir(parents=True, exist_ok=True)
    dump = lambda p, d: (out / p).write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8")
    dump("cities.json", cities)
    for k, d in shards.items():
        dump(f"streets-{k}.json", d)


def main():
    cities, shards = build(rows())
    write(cities, shards)
    print(f"{len(cities)} localities, {sum(len(v) for d in shards.values() for v in d.values())} streets → {OUT}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Regenerate tests/fixtures/mileage.golden.json from backend/mileage.py.

The fixture is the contract between mileage.py's report() and its JS port in
lib/localmileage.js: the same synthetic replica rows go into both, and every key of the
returned report must match. `raw` is the input (hand-written, kept as-is across
regenerations so the drives stay a stable, reviewable set); `reports` is whatever the
Python produces for each window today.

Run after ANY change to mileage.py's report shape, then run `npm test` to confirm the JS
port still agrees:

    python3 tests/gen-mileage-fixture.py && npm test

The synthetic drives ride a clean coordinate grid so `_od_key`'s rounding lands the same
way on both sides, and the DB carries no `places`, so endpoint labels are null on both
sides here — label parity is pinned separately in tests/labels.test.mjs.
"""
import json
import os
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
FIXTURE = HERE / "fixtures" / "mileage.golden.json"

sys.path.insert(0, str(REPO / "backend"))
import mileage  # noqa: E402

WINDOWS = [(None, None), ("2026-05-01", "2026-05-31"),
           ("2026-06-01", "2026-06-30"), ("2026-06-10", "2026-06-20")]


def build_db(raw):
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE detail_trips (id INTEGER PRIMARY KEY, start_ts INTEGER, start_local TEXT,
            date TEXT, distance_km REAL, path TEXT, hidden INTEGER DEFAULT 0);
        CREATE TABLE trip_purpose (start_ts INTEGER PRIMARY KEY, tag_id INTEGER, note TEXT,
            excluded INTEGER DEFAULT 0, source TEXT, updated_ts INTEGER);
        CREATE TABLE mileage_tags (id INTEGER PRIMARY KEY, name TEXT, rate REAL,
            deductible INTEGER, color TEXT, sort INTEGER);
        -- Empty on purpose: with nothing to snap to, endpoint_label() returns null on both
        -- sides, so this fixture compares arithmetic, not geocoding (see labels.test.mjs).
        CREATE TABLE places (id INTEGER PRIMARY KEY, lat REAL, lon REAL, label TEXT);
        CREATE TABLE place_meta (place_id INTEGER PRIMARY KEY, user_label TEXT, name TEXT,
            address TEXT);
        CREATE TABLE geo_cache (lat_r REAL, lon_r REAL, name TEXT, category TEXT,
            address TEXT, candidates TEXT, source TEXT, ts INTEGER, qlat REAL, qlon REAL);
    """)
    for d in raw["drives"]:
        conn.execute("INSERT INTO detail_trips (id,start_ts,start_local,date,distance_km,path,hidden)"
                     " VALUES (:id,:start_ts,:start_local,:date,:distance_km,:path,:hidden)", d)
    for p in raw["purposes"]:
        conn.execute("INSERT INTO trip_purpose (start_ts,tag_id,note,excluded,updated_ts)"
                     " VALUES (:start_ts,:tag_id,:note,:excluded,:updated_ts)", p)
    for t in raw["tags"]:
        conn.execute("INSERT INTO mileage_tags (id,name,rate,deductible,color,sort)"
                     " VALUES (:id,:name,:rate,:deductible,:color,:sort)", t)
    conn.commit()
    return conn


def main():
    g = json.loads(FIXTURE.read_text())
    conn = build_db(g["raw"])
    g["reports"] = {
        f"{frm or 'None'}|{to or 'None'}": mileage.report(conn, frm, to, None)
        for frm, to in WINDOWS
    }
    # One compact line, as committed — the fixture is machine-written and diffed by the test,
    # not read by hand; pretty-printing it turns a two-key change into a 1600-line diff.
    FIXTURE.write_text(json.dumps(g))
    print(f"wrote {FIXTURE.relative_to(REPO)}: {len(g['reports'])} windows"
          f", {len(g['raw']['drives'])} drives")


if __name__ == "__main__":
    main()

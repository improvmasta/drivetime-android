#!/usr/bin/env python3
"""Generate tests/fixtures/labels.golden.json — the parity fixture for lib/labels.js.

Dumps the three replicated tables the client needs to name endpoints (`places`,
`place_meta`, `geo_cache`) plus, for every real drive endpoint in the DB, what
backend/places.py answers for endpoint_label() / trip_stops(). The JS port must match
key-for-key. Also pins short_address() over a set of awkward addresses.

Run from the repo root:  .venv/bin/python frontend/tests/gen-labels-fixture.py
"""
import json
import os
import sqlite3
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "backend"))
import places as P  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
DB = os.path.join(ROOT, "data", "commute.db")
OUT = os.path.join(os.path.dirname(__file__), "fixtures", "labels.golden.json")

SHORT_ADDRESS_CASES = [
    "116 Pleasant Street, Easthampton, MA 01027",
    "153 Russell Road, Westfield",
    "1 Main St, HOLYOKE, Holyoke, MA 01040, United States",
    "Somewhere, USA",
    "5 Elm St, Springfield, MA 01103-1234",
    "MA 01027",
    "",
    None,
]


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row

    tables = {
        "places": [dict(r) for r in conn.execute("SELECT * FROM places")],
        "place_meta": [dict(r) for r in conn.execute("SELECT * FROM place_meta")],
        "geo_cache": [dict(r) for r in conn.execute("SELECT * FROM geo_cache")],
    }

    # Every real drive endpoint, plus each place centroid nudged just inside/outside the
    # 0.6 km snap radius so the port's distance threshold is exercised, not just the hits.
    coords = []
    for r in conn.execute("SELECT path FROM detail_trips WHERE path IS NOT NULL"):
        try:
            path = json.loads(r["path"])
        except Exception:
            continue
        if path:
            coords.append([path[0][0], path[0][1]])
            coords.append([path[-1][0], path[-1][1]])
    for r in conn.execute("SELECT lat, lon FROM places"):
        coords.append([r["lat"], r["lon"]])
        coords.append([r["lat"] + 0.004, r["lon"]])   # ~0.44 km — inside SNAP_KM
        coords.append([r["lat"] + 0.010, r["lon"]])   # ~1.11 km — outside SNAP_KM

    endpoint_label = []
    nearest = []
    for lat, lon in coords:
        endpoint_label.append({"lat": lat, "lon": lon, "label": P.endpoint_label(conn, lat, lon)})
        n = P.nearest(conn, lat, lon)
        nearest.append({"lat": lat, "lon": lon,
                        "id": n["id"] if n else None,
                        "label": n["label"] if n else None,
                        "dist_km": n["dist_km"] if n else None})

    # trip_stops over real drive paths. Its geocoding fallback (reverse_cached) can hit the
    # network; monkeypatch it to the cache-only read so the golden stays offline-equivalent
    # to what the client can do.
    P.reverse_cached = lambda conn, lat, lon: _cached_only(conn, lat, lon)
    stops = []
    for r in conn.execute("SELECT id, path FROM detail_trips WHERE path IS NOT NULL LIMIT 25"):
        try:
            path = json.loads(r["path"])
        except Exception:
            continue
        if path:
            stops.append({"id": r["id"], "path": path, "stops": P.trip_stops(conn, path)})

    short_address = [{"in": a, "out": P.short_address(a)} for a in SHORT_ADDRESS_CASES]

    out = {"tables": tables, "endpoint_label": endpoint_label, "nearest": nearest,
           "trip_stops": stops, "short_address": short_address, "snap_km": P.SNAP_KM}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(out, f, indent=1)
    print(f"wrote {OUT}: {len(coords)} coords, {len(stops)} drives, "
          f"{len(tables['places'])} places, {len(tables['geo_cache'])} geo_cache")


def _cached_only(conn, lat, lon):
    """reverse_cached()'s cache-hit branch verbatim (places.py:126-135) — including the
    json.loads of `candidates`, which the client also parses. Skips the network path."""
    row = conn.execute("SELECT name,category,address,candidates,source FROM geo_cache "
                       "WHERE lat_r=? AND lon_r=?",
                       (round(lat, 3), round(lon, 3))).fetchone()
    if not row:
        return None
    try:
        cand = json.loads(row["candidates"]) if row["candidates"] else []
    except Exception:
        cand = []
    return {"name": row["name"], "category": row["category"], "address": row["address"],
            "candidates": cand, "source": row["source"]}


if __name__ == "__main__":
    main()

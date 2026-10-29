#!/usr/bin/env python3
"""Regenerate tests/fixtures/merge.synthetic.json from backend/detail.py.

The fixture is the contract between detail.py's `merge_suggestions()` and its JS port in
lib/localmerge.js: the same synthetic drives go into both, and the suggestions must match
exactly. `raw` is the input (generated here, deterministic and stable across runs);
`expected` is whatever the real Python produces for it today.

Run after ANY change to the gas-stop rules, then `npm test` to confirm the port agrees:

    python3 tests/gen-merge-fixture.py && npm test

The drives ride a clean north-south line at a fixed longitude, so a distance is just a
latitude delta (1 deg lat ~ 111.19 km) and every threshold below can be aimed at precisely.
Each scenario sits on its own day so a pair can never chain into its neighbour — the only
adjacency being tested is the one named.
"""
import json
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
FIXTURE = HERE / "fixtures" / "merge.synthetic.json"

sys.path.insert(0, str(REPO / "backend"))
import detail  # noqa: E402

T0 = 1720000000          # a fixed epoch; nothing here is "now"-relative
DAY = 86400
LON = -75.0
KM_PER_DEG = 111.19      # north-south, close enough to aim a threshold with

drives = []


def add(day, secs, lat_a, lat_b, *, dur=600, hidden=0, path=True):
    """One drive on `day`, starting `secs` into it, running lat_a -> lat_b."""
    start = T0 + day * DAY + secs
    drives.append({
        "id": len(drives) + 1,
        "start_ts": start,
        "end_ts": start + dur,
        "start_local": "2024-07-03T08:00:00",
        "path": json.dumps([[lat_a, LON], [lat_b, LON]]) if path else "",
        "hidden": hidden,
    })
    return drives[-1]


# 1. The archetype: 6-min stop, resumes 11 m from where it stopped, carries on 5.6 km onward.
add(1, 0, 40.000, 40.020)
add(1, 600 + 360, 40.0201, 40.050)          # -> SUGGEST

# 2. Stop too short (2 min) — that is traffic, not a fuel stop.
add(2, 0, 40.000, 40.020)
add(2, 600 + 120, 40.0201, 40.050)

# 3. Stop too long (20 min) — an actual visit.
add(3, 0, 40.000, 40.020)
add(3, 600 + 1200, 40.0201, 40.050)

# 4. Drove off and came back: the next leg starts 1.1 km from where the last one ended.
add(4, 0, 40.000, 40.020)
add(4, 600 + 360, 40.030, 40.050)

# 5. Out-and-back: resumed on the spot, but ended up back where it began. A real visit.
add(5, 0, 40.000, 40.020)
add(5, 600 + 360, 40.0201, 40.0005)

# 6. Textbook pair, but the user already said "not a stop" — dismissed by right_ts.
add(6, 0, 40.000, 40.020)
dismissed_pair = add(6, 600 + 360, 40.0201, 40.050)

# 7. A hidden drive sits BETWEEN a qualifying pair. Hidden rows are filtered before adjacency
#    is computed, so 13 and 15 are neighbours and the pair still stands.
add(7, 0, 40.000, 40.020)
add(7, 660, 40.021, 40.022, dur=40, hidden=1)
add(7, 600 + 360, 40.0201, 40.050)          # -> SUGGEST

# 8. A pathless drive (nothing to measure) — skipped, never crashed on.
add(8, 0, 40.000, 40.020, path=False)
add(8, 600 + 360, 40.0201, 40.050)

# 9/10. The gap window is INCLUSIVE at both ends: exactly 4 min and exactly 15 min qualify.
add(9, 0, 40.000, 40.020)
add(9, 600 + 240, 40.0201, 40.050)          # -> SUGGEST (gap == 4.0 min)
add(10, 0, 40.000, 40.020)
add(10, 600 + 900, 40.0201, 40.050)         # -> SUGGEST (gap == 15.0 min)

# 11/12. The same-spot threshold (0.5 km): 445 m resumes the drive, 556 m is a different place.
add(11, 0, 40.000, 40.020)
add(11, 600 + 360, 40.024, 40.050)          # -> SUGGEST (0.004 deg = 445 m)
add(12, 0, 40.000, 40.020)
add(12, 600 + 360, 40.025, 40.050)          # (0.005 deg = 556 m)

# 13/14. The onward-progress threshold (1.5 km), measured first leg's START to second's END.
add(13, 0, 40.000, 40.020)
add(13, 600 + 360, 40.0201, 40.0145)        # -> SUGGEST (1.61 km onward)
add(14, 0, 40.000, 40.020)
add(14, 600 + 360, 40.0201, 40.0126)        # (1.40 km — not far enough)


def build_db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE detail_trips (id INTEGER PRIMARY KEY, start_ts INTEGER, end_ts INTEGER,
            start_local TEXT, path TEXT, hidden INTEGER DEFAULT 0);
        CREATE TABLE suggest_dismissed (left_ts INTEGER, right_ts INTEGER, created_ts INTEGER,
            PRIMARY KEY (left_ts, right_ts));
    """)
    for d in drives:
        conn.execute(
            "INSERT INTO detail_trips (id,start_ts,end_ts,start_local,path,hidden)"
            " VALUES (:id,:start_ts,:end_ts,:start_local,:path,:hidden)", d)
    # scenario 6: the dismissal is keyed by the LATER leg's start_ts, like a merge
    conn.execute("INSERT INTO suggest_dismissed (left_ts,right_ts,created_ts) VALUES (?,?,?)",
                 (dismissed_pair["start_ts"] - 360, dismissed_pair["start_ts"], T0))
    conn.commit()
    return conn


def main():
    conn = build_db()
    expected = detail.merge_suggestions(conn)
    out = {
        "raw": {"drives": drives, "dismissed": [dismissed_pair["start_ts"]]},
        "expected": expected,
    }
    FIXTURE.write_text(json.dumps(out))
    print(f"wrote {FIXTURE.relative_to(REPO)}: {len(drives)} drives, "
          f"{len(expected)} suggestions")


if __name__ == "__main__":
    main()

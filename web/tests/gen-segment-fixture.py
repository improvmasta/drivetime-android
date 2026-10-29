#!/usr/bin/env python3
"""Regenerate tests/fixtures/segment.synthetic.json — the golden fixture the JS
segmentation port (src/lib/segment.js) is checked against.

Uses SYNTHETIC fix streams (no real GPS is ever committed) run through the real
backend/detail.py pipeline to produce the expected detail_trips. Rerun this whenever
detail.py's segmentation changes, then confirm `npm test` still passes — that's the
signal the JS port needs updating to match.

    python frontend/tests/gen-segment-fixture.py
"""
import json
import math
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
import detail  # noqa: E402

M_PER_DEG_LAT = 111320.0


def _mps(mph):
    return mph * 0.44704


def drive(fixes, *, start_ts, lat, lon, heading_deg, dt, speed_profile, obd=False):
    """Append a synthetic drive: step along `heading` at each profile speed (mph),
    advancing position by distance = speed*dt so haversine geometry matches the speed."""
    t, la, lo = start_ts, lat, lon
    hd = math.radians(heading_deg)
    for i, mph in enumerate(speed_profile):
        f = {"ts": t, "lat": round(la, 6), "lon": round(lo, 6),
             "speed_mph": mph, **{k: None for k in detail.OBD_COLS}}
        if obd:
            f["rpm"] = 800 + int(mph * 45)
            f["coolant_c"] = min(90, 40 + i)
            f["voltage"] = 14.1
        fixes.append(f)
        d_m = _mps(mph) * dt
        dlat = (d_m * math.cos(hd)) / M_PER_DEG_LAT
        dlon = (d_m * math.sin(hd)) / (M_PER_DEG_LAT * math.cos(math.radians(la)))
        la += dlat
        lo += dlon
        t += dt
    return t, la, lo


def park(fixes, *, start_ts, lat, lon, dur_s, dt=30):
    """Stopped fixes at one spot for dur_s — a park (>=5 min) ends the drive."""
    t = start_ts
    while t <= start_ts + dur_s:
        fixes.append({"ts": t, "lat": round(lat, 6), "lon": round(lon, 6),
                      "speed_mph": 0.0, **{k: None for k in detail.OBD_COLS}})
        t += dt
    return t


def jitter_park(fixes, *, start_ts, lat, lon, dur_s, dt=5):
    """Parked fixes with GPS jitter: positions wobble ±~10 m and reported speeds
    routinely spike over STOP_MPH — the noise a real parked phone produces. Must still
    end the drive (positional park detection); the old speed-timer never fired here."""
    lat_off = [0.0, 8e-5, -6e-5, 3e-5, -9e-5, 5e-5, 0.0, -4e-5]
    lon_off = [0.0, -5e-5, 7e-5, -2e-5, 4e-5, -8e-5, 6e-5, 0.0]
    spd = [0.0, 4.5, 0.6, 6.2, 0.0, 3.7, 1.2, 5.0]
    t, i = start_ts, 0
    while t <= start_ts + dur_s:
        fixes.append({"ts": t, "lat": round(lat + lat_off[i % 8], 6),
                      "lon": round(lon + lon_off[i % 8], 6),
                      "speed_mph": spd[i % 8], **{k: None for k in detail.OBD_COLS}})
        t += dt
        i += 1
    return t


def build_fixes():
    fixes = []
    # Drive A: ramp up, cruise on an arterial, a brief light (<2min, no split), ramp down,
    # with OBD — exercises bands, the internal short stop, and the OBD/settled paths.
    prof = ([0, 0] + list(range(3, 46, 3)) + [45] * 20 + [0, 0, 0] + [45] * 15
            + list(range(42, 0, -6)) + [0, 0])
    t, la, lo = drive(fixes, start_ts=1_700_000_000, lat=42.10, lon=-72.60,
                      heading_deg=30, dt=4, speed_profile=prof, obd=True)
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)  # ends A
    # Drive B: speeds DERIVED from geometry (speed_mph left None) — exercises the
    # haversine-derived speed branch. Build with explicit speeds, then null them out.
    b0 = len(fixes)
    t, la, lo = drive(fixes, start_ts=t + 30, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=200, dt=5, speed_profile=[0, 0] + [30] * 40 + [0, 0])
    for f in fixes[b0:]:
        f["speed_mph"] = None
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)
    # Data gap (> GAP_SPLIT_S) then Drive C.
    t += 700
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=90, dt=4, speed_profile=[0, 0] + [50] * 45 + [0, 0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)
    # Sub-noise blip: goes nowhere in under MIN_ROW_KM/MIN_ROW_MIN — must produce no row.
    drive(fixes, start_ts=t + 30, lat=round(la, 6), lon=round(lo, 6),
          heading_deg=0, dt=4, speed_profile=[0, 5, 5, 0])
    t += 30 + 4 * 4

    # Drive D → JITTERY 8-min park → drive E: the park's speed noise must not stop it
    # ending drive D (positional detection); D and E are two trips.
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=45, dt=4, speed_profile=[0, 0] + [35] * 30 + [3, 0])
    t = jitter_park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=480)
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=135, dt=4, speed_profile=[0, 0] + [35] * 30 + [3, 0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # Drive F with a STUCK-0 Doppler stretch mid-drive (position advances at ~30 mph
    # while speed_mph reads 0.0): must stay ONE drive, and the stretch must count as
    # moving (speed-sanity via smoothed displacement).
    f0 = len(fixes)
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=300, dt=4,
                      speed_profile=[0, 0] + [30] * 15 + [30] * 20 + [30] * 15 + [3, 0])
    for f in fixes[f0 + 17:f0 + 37]:   # the middle 20 fixes: Doppler dropout
        f["speed_mph"] = 0.0
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # SHORT HOP between two nearby stores (~430 m, ~1 min): under the old MIN_TRIP_KM
    # gate this vanished; now it's a real, VISIBLE trip (net displacement).
    t, la, lo = drive(fixes, start_ts=t + 30, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=10, dt=4, speed_profile=[0] + [15] * 15 + [0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # JITTER LOOP: ~360 m of wandering that returns to its start (net ≈ 0) — kept as a
    # row but born HIDDEN (auto_hidden), recoverable via Unhide.
    l0_la, l0_lo = la, lo
    t, la, lo = drive(fixes, start_ts=t + 30, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=0, dt=5, speed_profile=[8] * 10)
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=180, dt=5, speed_profile=[8] * 10)
    t = park(fixes, start_ts=t, lat=round(l0_la, 6), lon=round(l0_lo, 6), dur_s=360)

    # WALK: ~800 m in ~11 min, never breaking 4 mph — a real one, off a real phone.
    # It RELOCATES (so the jitter-loop rule can't touch it) and clears both MIN_TRIP_KM
    # and MIN_TRIP_MIN (so the size gate never engages), which is exactly why it used to
    # land as a fully VISIBLE drive in the mileage ledger. It must be born HIDDEN on
    # max_mph alone. Speeds wander like a real gait — including a near-stop at a kerb —
    # so the row is carried by nothing but never having gone car-fast.
    t, la, lo = drive(fixes, start_ts=t + 30, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=75, dt=5,
                      speed_profile=[0.5] + [2.8, 3.4, 3.9, 2.1, 3.6, 0.3, 3.2, 2.9] * 16 + [0.5])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # WALK-ON HEAD (the leading mirror of the trailing walk-off): walk across the lot at
    # ~3-3.7 mph — hovering OVER the stopped threshold, so the plain stopped-trim can't
    # touch it — sit in the car ~60 s (< PARK_END_S), then drive off. The drive must
    # start at the departure rest, with the walk trimmed off its head.
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=340, dt=4,
                      speed_profile=[3.2, 3.6, 2.9, 3.4, 3.7, 3.1, 3.5, 3.3] * 4)
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=60, dt=4)
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=250, dt=4, speed_profile=[0, 0] + [35] * 35 + [3, 0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # GAS-STOP FINISH (terminal-stop absorb): drive to the pump, sit 150 s, a ~50 m hop
    # to a parking spot, park. The drive must end where it pulled up to the pump — the
    # split-point-grade stop within TERMINAL_STOP_M of the final park IS the arrival.
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=120, dt=4, speed_profile=[0, 0] + [30] * 30 + [3, 0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=150, dt=5)
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=120, dt=4, speed_profile=[10, 10, 10])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # BRIDGED OUTAGE: cruising at 40 mph, a 300 s fixless gap (app killed), resuming
    # ~3.3 km down the road still at speed — one drive, not two.
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=90, dt=4, speed_profile=[0, 0] + [40] * 30)
    t += 300
    la += 0.03  # the road covered during the outage
    t, la, lo = drive(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=90, dt=4, speed_profile=[40] * 30 + [3, 0])
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    # USER SPLIT with a too-small right half: the explicit split must exempt both
    # halves from the min-trip gate (the user said it's two trips).
    s0 = len(fixes)
    t, la, lo = drive(fixes, start_ts=t + 60, lat=round(la, 6), lon=round(lo, 6),
                      heading_deg=220, dt=4, speed_profile=[0, 0] + [30] * 40 + [3, 0])
    split_at = fixes[s0 + 36]["ts"]   # cuts a short (<2 min) tail off the drive
    t = park(fixes, start_ts=t, lat=round(la, 6), lon=round(lo, 6), dur_s=360)

    fixes.sort(key=lambda f: f["ts"])
    return fixes, [split_at]


def main():
    fixes, splits = build_fixes()
    merges, hidden = set(), set()
    # Mirror segmentFixes/rebuild_detail_trips exactly: inferred bridges, the split-seam
    # min-filter exemption, and the auto_hidden→hidden projection.
    items = detail._apply_merges(
        detail._segment_drives(fixes, splits, detail._infer_bridges(fixes)), merges)
    expected = []
    for it in items:
        row = detail._compute_trip(it, min_filter=not detail._near_split(it["fixes"], splits))
        if row is None:
            continue
        auto = row.pop("auto_hidden", 0)
        row["hidden"] = 1 if it["fixes"][0]["ts"] in hidden else auto
        expected.append(row)
    out = {"_note": "synthetic fixes only; regenerate with gen-segment-fixture.py",
           "fixes": fixes, "splits": splits, "merges": sorted(merges),
           "hidden": sorted(hidden), "expected": expected}
    dest = Path(__file__).resolve().parent / "fixtures" / "segment.synthetic.json"
    dest.parent.mkdir(exist_ok=True)
    dest.write_text(json.dumps(out, indent=0))
    print(f"wrote {dest} — {len(fixes)} fixes, {len(expected)} trips "
          f"({sum(1 for e in expected if e['hidden'])} hidden)")


if __name__ == "__main__":
    main()

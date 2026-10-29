// One icon family for the whole app, drawn instead of typed.
//
// The marks on a drive used to be a bag of borrowed glyphs — ⛽ ✂ ⛓ ⊘ 🚫 ⮌ — which is three
// different visual languages sitting next to each other in the same row: two colour emoji the OS
// draws in its own style (and its own size, and its own idea of the theme), a dingbat, and an
// arrow. None of them took the app's accent colour, none of them lined up, and none of them said
// they were related to each other. They are: they are all edits to the same track.
//
// So they are one set now: 24×24, stroked in `currentColor` at ~1.9, round caps — the same
// language as the Settings tab icons and the nav chevrons, which means they inherit the theme,
// the text colour tier they sit in, and the size of the thing that holds them.
//
// The track-editing pair is deliberately symmetrical: SPLIT is one track forking into two, MERGE
// is the same drawing upside down — two tracks joining into one. Undoing a merge splits, and
// undoing a split merges, so those two shapes cover all four operations and the reversal reads as
// the mirror it actually is. Everything that cuts, joins, marks or excludes a drive draws from
// here; never reach for an emoji to say one of those things again.
//
// Path-only (no <circle>/<rect>) so <Icon> stays one `{#each}` — a dot is `M5 12h.01` with a
// round cap, which is how a stroked icon set draws a dot.
export const ICONS = {
  // ── the track-editing family ────────────────────────────────────────────
  split: ['M12 3v6', 'M12 9l-5 5.5V21', 'M12 9l5 5.5V21'], // one track forking into two
  merge: ['M7 3v5.5L12 14v7', 'M17 3v5.5L12 14'], //           two tracks joining into one
  mark: [
    // the driver's own waypoint: a pin on the route
    'M12 21.5s6.8-6.1 6.8-11.5a6.8 6.8 0 1 0-13.6 0c0 5.4 6.8 11.5 6.8 11.5z',
    'M14.2 10a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0z',
  ],
  // a stop the drive paused at and drove on from (a gas/errand layover) — not a gas pump: what
  // matters is that the clock kept running while the wheels didn't
  stop: ['M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0z', 'M10.2 9.3v5.4', 'M13.8 9.3v5.4'],
  // trace the route with a finger — the gesture the drive page's mark/split hint is describing
  trace: ['M3 17.5c3 0 3.2-11 6.5-11s3.2 8 6 8H21', 'M17.6 11.6l3.4 2.9-3.4 2.9'],

  // ── mileage marks ───────────────────────────────────────────────────────
  exclude: ['M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0z', 'M6.4 6.4l11.2 11.2'],
  hidden: [
    'M3 3l18 18',
    'M10.6 10.8a2 2 0 0 0 2.7 2.7',
    'M9.8 5.2A9.5 9.5 0 0 1 12 5c5 0 9 5 9 7 0 .9-.9 2.4-2.3 3.8',
    'M6.6 6.9C4.6 8.3 3 10.6 3 12c0 2 4 7 9 7 1.3 0 2.5-.3 3.6-.8',
  ],
  tag: [
    'M3.6 11.4V4.6a1 1 0 0 1 1-1h6.8a1 1 0 0 1 .7.3l8 8a1 1 0 0 1 0 1.4l-6.8 6.8a1 1 0 0 1-1.4 0l-8-8a1 1 0 0 1-.3-.7z',
    'M7.8 7.8h.01',
  ],

  // ── chrome ──────────────────────────────────────────────────────────────
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  chevronUp: ['M6 14.5l6-6 6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  undo: ['M9 14L4 9l5-5', 'M4 9h10a6 6 0 0 1 0 12h-2.5'],
  pencil: ['M4 20l4.6-1.1 9.6-9.6a2.1 2.1 0 0 0-3-3L5.1 15.4z', 'M14.6 6.6l3 3'],
  compare: ['M4 7h9', 'M4 17h9', 'M17 4l3 3-3 3', 'M17 14l3 3-3 3'],
  trash: ['M4 6.5h16', 'M9 6.5V4.6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1.9', 'M6.5 6.5l.9 12.1a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4l.9-12.1'],
  // a car, side-on — the vehicle that made a drive (wheels are arc sub-paths, not <circle>)
  car: [
    'M5 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
    'M15 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
    'M5 17H3v-6l2-5h9l4 5h1a2 2 0 0 1 2 2v4h-2m-4 0H9m-6-6h15m-6 0V6',
  ],

  // ── the drive-detail tab strip (icon over label, like Settings) ─────────
  speed: ['M4 18a8 8 0 1 1 16 0', 'M12 18l4.2-5.4'],
  legs: ['M6 5v14', 'M18 5v14', 'M6 9h12', 'M6 15h12'],
  roads: ['M9 4L7 20', 'M15 4l2 16', 'M12 5v2.5', 'M12 11v2.5', 'M12 16.5V19'],
  engine: ['M5 15v-3a2 2 0 0 1 2-2h1.5l2-2.5h3L15.5 10H17a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z', 'M3 12.5v2', 'M21 12.5v2'],
}

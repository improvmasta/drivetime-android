// Mileage helpers shared by the Drives chip, drive-detail editor, and Mileage report.
// Tags themselves are user-editable and live in the `tags` store (lib/stores.js) — this
// file only holds format/lookup helpers.

// money — always two decimals
export const usd = (n) =>
  '$' + (n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// resolve a tag object by id from a tags array (falls back to a neutral stub)
export const tagById = (list, id) =>
  (list || []).find((t) => t.id === id) || { name: '—', color: '#8b98a8', rate: 0 }

// one-letter tag badge — "Business" → "B", "Medical" → "M". The tag colour disambiguates
// two tags that happen to share a first letter (Charity vs Commute), so the letter can be
// terse. Used by the drive-detail tag button and the Drives list row.
export const tagAbbr = (name) => ((name || '').trim().charAt(0) || '•').toUpperCase()

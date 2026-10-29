// Shared client-side search over drive rows — Drives and Mileage both filter their
// loaded (replica-first) rows through this, so the two pages match identically. No API:
// every row is already local. Matches a row's human-visible text — its endpoints, road
// corridor, note, tag name, and day label — against the query.
//
// Multi-word queries are AND-matched (each whitespace token must appear somewhere),
// so "home work" finds a drive from Home to Work regardless of field order.
import { dayLabel } from './format.js'
import { tagById } from './purpose.js'

// The searchable text of one row, lowercased and joined with a separator that can't
// appear in the query so tokens don't bridge two fields.
function haystack(row, tags) {
  const parts = []
  if (row.start_label) parts.push(row.start_label)
  if (row.dest_label) parts.push(row.dest_label)
  if (row.corridor) parts.push(row.corridor)
  if (row.note) parts.push(row.note)
  if (row.start_local) parts.push(dayLabel(row.start_local))
  if (row.tag_id != null && tags) {
    const tg = tagById(tags, row.tag_id)
    if (tg && tg.name) parts.push(tg.name)
  }
  return parts.join(' • ').toLowerCase()
}

export function rowMatches(row, query, tags) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return true
  const hay = haystack(row, tags)
  return q.split(/\s+/).every((tok) => hay.includes(tok))
}

// Filter an array of rows by the query; an empty query returns the array untouched
// (same reference) so callers can cheaply skip work when nothing is typed.
export function filterRows(rows, query, tags) {
  if (!(query || '').trim()) return rows
  return rows.filter((r) => rowMatches(r, query, tags))
}

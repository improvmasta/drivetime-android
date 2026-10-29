// First-run wizard state. The wizard auto-opens once on a fresh install (App.svelte
// checks firstRunPending() in the native shell) and can be replayed any time from
// Settings → General. Closing it in ANY way — finishing, skipping, ✕, hardware BACK —
// marks the first run done, so it never nags on the next launch.
import { writable } from 'svelte/store'

const KEY = 'dt_first_run_done'

export const wizardOpen = writable(false)

/** True until the wizard has been seen (or dismissed) once on this install. */
export function firstRunPending() {
  try { return !localStorage.getItem(KEY) } catch (e) { return false }
}

export function openWizard() {
  wizardOpen.set(true)
}

export function markFirstRunDone() {
  try { localStorage.setItem(KEY, '1') } catch (e) {}
}

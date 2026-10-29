import { writable } from 'svelte/store'

// 'system' follows the OS; 'light' / 'dark' / 'oled' are explicit overrides.
//
// There are two dark themes and they are NOT interchangeable: `dark` is the lifted slate
// panel, `oled` is the same panel on true black (so an OLED screen powers those pixels down).
// 'system' resolves to `dark`, never `oled` — true black is a deliberate choice, not something
// the OS should make for you. Everything downstream that only cares "is this a dark surface?"
// (maps, charts, the logo mark) reads `resolvedTheme()`, which folds oled → dark.
const KEY = 'dt_theme'
const MODES = ['light', 'dark', 'oled']

// The page background of each explicit mode, for the address-bar / PWA chrome colour.
const CHROME = { light: '#eef2f8', dark: '#0f141b', oled: '#000000' }

function saved() {
  try {
    const v = localStorage.getItem(KEY)
    return MODES.includes(v) ? v : 'system'
  } catch (e) {
    return 'system'
  }
}

export const theme = writable(saved())

/** Is this mode a dark surface? (Both dark and oled are.) */
const isDarkMode = (m) => m === 'dark' || m === 'oled'

function apply(mode) {
  const root = document.documentElement
  if (MODES.includes(mode)) root.dataset.theme = mode
  else delete root.dataset.theme
  // Declare the scheme we're painting so Android's WebView (which runs with
  // setAlgorithmicDarkeningAllowed=true) stops force-darkening us: without a color-scheme
  // it re-darkens an explicit light theme whenever the OS is in night mode, so "light mode
  // looks like dark mode". Pin it to the choice; 'system' lets prefers-color-scheme decide.
  root.style.colorScheme = mode === 'light' ? 'light' : isDarkMode(mode) ? 'dark' : 'light dark'
  // keep the address-bar / PWA chrome color in step with the resolved theme
  const dark = isDarkMode(mode) || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', CHROME[mode] || (dark ? CHROME.dark : CHROME.light))
}

export function setTheme(mode) {
  try {
    if (mode === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, mode)
  } catch (e) {}
  theme.set(mode)
  apply(mode)
}

export function initTheme() {
  apply(saved())
  // re-apply on OS change while in 'system' mode
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (saved() === 'system') apply('system')
  })
}

// A CSS custom property's current value — for imperative consumers (Leaflet, Chart.js)
// that can't read var() themselves.
export const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()

// Resolve the *effective* theme to the only distinction most consumers care about — light vs
// dark (oled folds into dark, since it differs only in how black the substrate is). Never
// returns 'system'. Used by maps/charts that need a real value.
export function resolvedTheme() {
  const m = saved()
  if (isDarkMode(m)) return 'dark'
  if (m === 'light') return 'light'
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

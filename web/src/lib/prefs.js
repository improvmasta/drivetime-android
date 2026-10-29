// Tiny localStorage-backed display preferences. A view's range/sort choices persist
// across sessions so the app reopens the way the user left it (per the "display options"
// pill on Drives + Mileage). Keys are namespaced `dt_<view>_<field>`; every accessor is
// guarded so a private-mode / no-storage browser just falls back to the default.

export function getPref(key, fallback) {
  try {
    const v = localStorage.getItem(key)
    return v == null ? fallback : v
  } catch (e) {
    return fallback
  }
}

export function setPref(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch (e) {}
}

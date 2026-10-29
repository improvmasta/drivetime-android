<script>
  import { theme, setTheme, resolvedTheme } from '../lib/theme.js'
  // Simple light ⇄ dark toggle; a first-load 'system' state resolves to the real theme.
  // There are two dark flavours (dark, oled) and this button treats both as "dark" — but it
  // toggles BACK to whichever one the user actually chose, so an OLED user doesn't silently
  // get demoted to slate every time they bounce through light. The full picker is in Settings.
  let cur = $derived($theme === 'light' ? 'light' : resolvedTheme())
  let lastDark = $state($theme === 'oled' ? 'oled' : 'dark')
  $effect(() => {
    if ($theme === 'dark' || $theme === 'oled') lastDark = $theme
  })
  const ICON = { light: '☀', dark: '☾' }
  const TITLE = { light: 'Switch to dark', dark: 'Switch to light' }
</script>

<button class="tt" title={TITLE[cur]} aria-label={TITLE[cur]} onclick={() => setTheme(cur === 'dark' ? 'light' : lastDark)}>
  <span class="icon">{ICON[cur]}</span>
</button>

<style>
  .tt {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: var(--r-pill);
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-dim);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
  }
  .tt:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .icon {
    font-size: 17px;
    line-height: 1;
  }
</style>

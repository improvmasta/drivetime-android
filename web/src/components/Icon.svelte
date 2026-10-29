<script>
  // One stroked icon, from the shared family in lib/icons.js. Inherits `currentColor` and sizes
  // to whatever holds it, so a mark in a muted row is muted and a mark in an accent button is
  // accented — the whole reason these are drawn rather than typed (see icons.js).
  //
  // `label` makes it an image with a name; without one it's decoration and hidden from
  // screen readers (the text beside it is already saying what it means).
  import { ICONS } from '../lib/icons.js'

  let { name, size = 16, stroke = 1.9, label = null } = $props()
  let paths = $derived(ICONS[name] || [])
</script>

<svg
  class="ico"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  role={label ? 'img' : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : 'true'}
>
  {#each paths as d}<path {d} />{/each}
</svg>

<style>
  .ico {
    flex: none;
    display: block;
  }
</style>

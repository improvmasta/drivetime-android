<script>
  // An address box that completes as you type — the input the manual-drive form is built around.
  //
  // It has to work in four different worlds, because drivetime is phone-primary and
  // server-optional (lib/geo.js has the provider tiering):
  //
  //   offline          → the user's own saved places, matched by name. No network at all.
  //   online, no key   → Photon (free, keyless, built for typeahead). This is the common case:
  //                      a standalone user with no drivetime server.
  //   online + server  → the server proxies TomTom (better US addresses; the key stays off
  //                      the device, where it could be extracted from the APK).
  //   nothing works    → the field still accepts a saved place, and the form still saves. A dead
  //                      public geocoder must never be the reason a driver can't log his miles.
  //
  // The public geocoders are fair-use (~1 req/sec, no uptime guarantee), so we are a good
  // citizen about it: a 350 ms debounce, a 3-character floor, an in-flight guard, and geo.js
  // caches by query. One address typed at speed costs a handful of requests, not one per keystroke.

  import { suggest } from '../lib/geo.js'

  // `value` is the chosen endpoint: { lat, lon, label } — or null while nothing is picked.
  let { value = $bindable(null), placeholder = 'Address', near = null } = $props()

  let text = $state(value?.label || '')
  let open = $state(false)
  let hits = $state([])
  let busy = $state(false)
  let active = $state(-1)
  let timer = null
  let seq = 0

  // The picked endpoint and the text in the box can drift apart (the user picks "88 Main St", then
  // edits a character). If they have, the pick is stale — clear it, so the form can't save a
  // coordinate the user is no longer looking at.
  function onInput() {
    if (value && text !== value.label) value = null
    active = -1
    clearTimeout(timer)
    const q = text.trim()
    if (q.length < 3) {
      hits = []
      open = false
      return
    }
    timer = setTimeout(run, 350)
  }

  async function run() {
    const q = text.trim()
    const mine = ++seq
    busy = true
    try {
      const r = await suggest(q, { near })
      // A slower earlier request must not overwrite a newer one's results.
      if (mine !== seq) return
      hits = r
      open = r.length > 0
    } finally {
      if (mine === seq) busy = false
    }
  }

  function pick(h) {
    value = { lat: h.lat, lon: h.lon, label: h.label }
    text = h.label
    open = false
    hits = []
    active = -1
  }

  function onKey(e) {
    if (!open || !hits.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      active = (active + 1) % hits.length
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      active = (active - 1 + hits.length) % hits.length
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault()
      pick(hits[active])
    } else if (e.key === 'Escape') {
      open = false
    }
  }

  function clear() {
    text = ''
    value = null
    hits = []
    open = false
  }

  // A blur that lands ON a suggestion would close the list before the click registers.
  const close = () => setTimeout(() => (open = false), 150)
</script>

<div class="af">
  <div class="afbox" class:picked={!!value}>
    <input
      class="tinput"
      type="text"
      autocomplete="off"
      spellcheck="false"
      {placeholder}
      bind:value={text}
      oninput={onInput}
      onkeydown={onKey}
      onfocus={() => hits.length && (open = true)}
      onblur={close}
    />
    {#if busy}
      <span class="spin" aria-hidden="true"></span>
    {:else if text}
      <button class="clr" onclick={clear} aria-label="Clear" tabindex="-1">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"
             stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    {/if}
  </div>

  {#if open && hits.length}
    <ul class="menu" role="listbox">
      {#each hits as h, i (h.lat + ',' + h.lon + h.label)}
        <li>
          <button
            class="hit"
            class:on={i === active}
            role="option"
            aria-selected={i === active}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => pick(h)}
          >
            <span class="hbody">
              <span class="hlabel">{h.label}</span>
              {#if h.sub}<span class="hsub">{h.sub}</span>{/if}
            </span>
            <!-- Say where a suggestion came from. "Saved" means it's one of the driver's own
                 places — the answer he almost always wants, and worth distinguishing from a map
                 service's guess at the same name. -->
            {#if h.src === 'place'}<span class="tag">Saved</span>{/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .af { position: relative; }

  .afbox { position: relative; }
  .tinput {
    width: 100%;
    height: 44px;
    padding: 0 38px 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
  }
  .tinput:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  /* A picked endpoint is a real coordinate; an unpicked one is just text we can't map. The
     border says which, so the user isn't guessing why the map hasn't appeared. */
  .afbox.picked .tinput { border-color: color-mix(in srgb, var(--good) 45%, var(--border)); }

  .clr {
    position: absolute;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text-mut);
    cursor: pointer;
  }
  .clr:hover { color: var(--text); }

  .spin {
    position: absolute;
    right: 12px;
    top: 50%;
    width: 14px;
    height: 14px;
    margin-top: -7px;
    border: 2px solid var(--border-strong);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: af-spin 700ms linear infinite;
  }
  @keyframes af-spin { to { transform: rotate(360deg); } }
  /* Lindsay runs reduced-motion; degrade the spinner to a pulse rather than killing the
     only signal that the field is working. */
  @media (prefers-reduced-motion: reduce) {
    .spin { animation: af-pulse 1s ease-in-out infinite; }
    @keyframes af-pulse { 50% { opacity: 0.35; } }
  }

  .menu {
    position: absolute;
    z-index: 30;
    left: 0;
    right: 0;
    top: calc(100% + 4px);
    margin: 0;
    padding: 4px;
    list-style: none;
    max-height: 260px;
    overflow-y: auto;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--sh-md);
  }
  .hit {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    padding: var(--sp-2) var(--sp-3);
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .hit:hover, .hit.on { background: var(--surface-3); }
  .hbody { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
  .hlabel {
    font-size: var(--fs-14);
    font-weight: var(--fw-medium);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hsub {
    font-size: var(--fs-12);
    color: var(--text-mut);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tag {
    flex: none;
    padding: 2px 6px;
    border-radius: var(--r-sm);
    background: var(--good-soft);
    color: var(--good);
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
  }
</style>

<script>
  // The server connection, in the header — a PROBLEM light, not a status readout. A working
  // cloud is the expected case and says nothing worth a permanent icon, so the pill renders
  // NOTHING while the server is reachable and only appears (left of the notification bell)
  // when it isn't. The full detail stays in Settings → Advanced → Server.
  //
  // And it waits: the phone is not RELIANT on the server (LOCAL_FIRST.md — drives are recorded,
  // segmented and read locally; the server is backup + enrichment), so a dropped request, a
  // dead-zone minute, or a server restart is not news. The pill only lights once the outage has
  // lasted GRACE_MS — long enough that it means "your backup has been down a while", which is
  // the only thing here worth a warning light.
  import { connection, connOk } from '../lib/stores.js'
  import { syncStatus } from '../lib/sync.js'
  import { agoStr } from '../lib/format.js'

  const GRACE_MS = 5 * 60 * 1000

  let c = $derived($connection)
  // Two ways the cloud is broken: the device has no network at all, or the poll reached the
  // network and still couldn't get an answer out of the server (down, wrong URL, dead token).
  let netDown = $derived(!$syncStatus.online)
  let unreachable = $derived($connOk === false)
  let bad = $derived(netDown || unreachable)

  // when the current outage started, and a clock that ticks only while one is running
  let since = $state(null)
  let now = $state(0)
  $effect(() => {
    if (!bad) {
      since = null
      return
    }
    if (since == null) {
      since = Date.now()
      now = since
    }
    const t = setInterval(() => (now = Date.now()), 20000)
    return () => clearInterval(t)
  })

  let show = $derived(bad && since != null && now - since >= GRACE_MS)

  let text = $derived(netDown ? 'Offline · local' : "Can't reach server")
  let title = $derived(
    netDown
      ? 'No network for a few minutes — running on the local replica. Drives are still recorded.'
      : 'The server has not answered for a few minutes. Drives are still recorded on the phone and sync when it is back.' +
        (c ? ` · last seen: ${c.total_fixes} fixes · last POST ${agoStr(c.last_request_age_s)}` : ''),
  )
</script>

{#if show}
  <div class="conn" {title} role="img" aria-label="Server connection: {text}">
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">
      <!-- cloud-off -->
      <path fill="currentColor" d="M19.35 10.04A7.49 7.49 0 0 0 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46C10.21 6.23 11.08 6 12 6c3.04 0 5.5 2.46 5.5 5.5v.5H19c1.66 0 3 1.34 3 3 0 1.13-.64 2.11-1.56 2.62l1.45 1.45C23.16 18.16 24 16.68 24 15c0-2.64-2.05-4.78-4.65-4.96zM3 5.27l2.75 2.74C2.56 8.15 0 10.77 0 14c0 3.31 2.69 6 6 6h11.73l2 2L21 20.73 4.27 4 3 5.27zM7.73 10l8 8H6c-2.21 0-4-1.79-4-4s1.79-4 4-4h1.73z" />
    </svg>
    <span class="txt">{text}</span>
  </div>
{/if}

<style>
  .conn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: var(--fs-13);
    color: var(--warn);
    cursor: default;
    white-space: nowrap;
  }
  .ic {
    width: 20px;
    height: 20px;
    flex: none;
    display: block;
  }
  .txt {
    color: inherit;
  }
  /* mobile: icon-only on the right of the header (the words ride along on desktop) */
  @media (max-width: 720px) {
    .conn .txt {
      display: none;
    }
  }
</style>

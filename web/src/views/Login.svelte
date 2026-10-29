<script>
  import { api } from '../lib/api.js'
  import Button from '../components/Button.svelte'
  import TextField from '../components/TextField.svelte'
  import ThemeToggle from '../components/ThemeToggle.svelte'

  let { onAuthed } = $props()

  // Passwordless (AUTH.md): opening a server's dashboard in a browser needs only the
  // device token — the same secret the phone pairs with. Paste it once → session cookie.
  let token = $state('')
  let busy = $state(false)
  let error = $state('')

  async function submit(e) {
    e.preventDefault()
    error = ''
    busy = true
    try {
      const r = await api.login(token.trim())
      if (r.ok) onAuthed?.()
      else error = r.data?.detail || 'Wrong device token'
    } catch (e2) {
      error = 'Network error'
    } finally {
      busy = false
    }
  }
</script>

<div class="page">
  <div class="corner"><ThemeToggle /></div>
  <form class="card" onsubmit={submit}>
    <div class="brand">drive<span>time</span></div>
    <p class="mut tag">Enter this server's device token to open the dashboard</p>

    <TextField label="Device token" mono bind:value={token} placeholder="paste your device token" autocomplete="off" />
    <p class="mut note">Find it under Settings → Advanced on a paired phone, or run <code>auth.py show-token</code> on the server. A phone pairs with the same token (Settings → Advanced → Scan Pairing QR) — it logs your drives with or without this server.</p>

    {#if error}<div class="err">{error}</div>{/if}
    <Button variant="primary" type="submit" disabled={busy}>{busy ? 'Please wait…' : 'Open dashboard'}</Button>
  </form>
</div>

<style>
  .page {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: var(--sp-4);
    position: relative;
  }
  .corner {
    position: absolute;
    top: var(--sp-4);
    right: var(--sp-4);
  }
  .card {
    width: 100%;
    max-width: 380px;
    background: var(--surface-1);
    border: 1px solid transparent;
    border-radius: var(--r-lg);
    box-shadow: var(--sh-lg);
    padding: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .brand {
    font-size: var(--fs-26);
    font-weight: var(--fw-bold);
    letter-spacing: -0.01em;
  }
  .brand span {
    color: var(--accent);
  }
  .tag {
    margin: -6px 0 var(--sp-2);
    font-size: var(--fs-13);
  }
  .note {
    font-size: var(--fs-12);
    margin: 0;
  }
  .note code {
    font-family: var(--font-mono);
    background: var(--surface-3);
    padding: 1px 5px;
    font-size: 0.92em;
  }
  .err {
    background: var(--bad-soft);
    color: var(--bad);
    border: 1px solid color-mix(in srgb, var(--bad) 40%, transparent);
    border-radius: var(--r-sm);
    padding: 8px 12px;
    font-size: var(--fs-13);
  }
</style>

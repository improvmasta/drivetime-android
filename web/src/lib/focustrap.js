// Keyboard focus belongs to the dialog that's open, and comes back when it closes.
//
// Without this, Tab walks straight out of a Modal/Popover and into the page behind the scrim —
// which is unreachable by mouse and invisible to the eye, so a keyboard or switch user ends up
// driving a UI they can't see. On close, focus was left on <body>, so the next Tab restarted
// from the top of the app instead of the control that opened the dialog.
//
// Deliberately does NOT focus the first control inside: a dialog whose first control is a text
// field would pop the phone's keyboard over the very dialog it opened. The dialog element itself
// takes focus (it carries the aria-label, so that is also what a screen reader announces), and
// Tab from there enters the content in order.
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

export function focustrap(node) {
  const restoreTo = document.activeElement

  const targets = () =>
    [...node.querySelectorAll(FOCUSABLE)].filter(
      // an element inside a display:none / collapsed panel has no box to focus
      (el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement,
    )

  if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1')
  // Deferred, not immediate: Modal and Popover portal themselves into <body> on mount, and
  // re-parenting a node blurs it. The move happens in the same effect flush, so a microtask lands
  // just after it — focusing here directly would silently do nothing for every dialog in the app.
  queueMicrotask(() => {
    if (document.contains(node) && !node.contains(document.activeElement)) {
      node.focus({ preventScroll: true })
    }
  })

  function onKeydown(e) {
    if (e.key !== 'Tab') return
    const f = targets()
    if (!f.length) {
      e.preventDefault() // nothing to tab to — hold focus on the dialog
      return
    }
    const i = f.indexOf(document.activeElement)
    // i === -1 means focus is on the dialog box itself: Tab enters at the top, Shift+Tab at the end
    if (e.shiftKey && i <= 0) {
      e.preventDefault()
      f[f.length - 1].focus()
    } else if (!e.shiftKey && i === f.length - 1) {
      e.preventDefault()
      f[0].focus()
    }
  }

  node.addEventListener('keydown', onKeydown)

  return {
    destroy() {
      node.removeEventListener('keydown', onKeydown)
      // Only if the opener is still in the document — a dialog that deleted the row it was
      // opened from has nothing to hand focus back to, and focusing a detached node is a no-op
      // that silently strands focus on <body>.
      if (restoreTo instanceof HTMLElement && document.contains(restoreTo)) {
        restoreTo.focus({ preventScroll: true })
      }
    },
  }
}

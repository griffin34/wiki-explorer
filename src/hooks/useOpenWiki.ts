import { useEffect } from 'react'
import { api } from '../utils/api'

/**
 * Tell the agent service which wiki is open. Only the open wiki gets AI work
 * (its inbox is watched and new sources are added), so the wikis listed on the
 * main page aren't touched until the user opens one. Opening another wiki, or
 * going back to the main page, closes this one. A job already running finishes.
 *
 * Each view gets its own session id, so a "close" that arrives after the same
 * wiki was opened again (or after another wiki was opened) is ignored.
 */
export function useOpenWiki(wikiId: string): void {
  useEffect(() => {
    if (!wikiId) return
    const session = crypto.randomUUID()
    const send = (action: 'open' | 'close', keepalive = false) =>
      fetch(api(`/api/ai/wikis/${encodeURIComponent(wikiId)}/${action}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session }),
        // Lets the close go out while the window or tab is closing
        keepalive,
      }).catch(() => {
        /* agent service not running: nothing to open or close */
      })

    void send('open')
    const onHide = () => void send('close', true)
    // A page restored from the back/forward cache is shown again without remounting
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) void send('open')
    }
    window.addEventListener('pagehide', onHide)
    window.addEventListener('pageshow', onShow)
    return () => {
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('pageshow', onShow)
      void send('close', true)
    }
  }, [wikiId])
}

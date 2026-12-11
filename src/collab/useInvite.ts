import { useEffect } from 'react'
import { useApp } from '../store/useApp'
import { refreshShared } from '../hooks/useCloud'
import { acceptInvite } from './api'

/*
 * An invite link: ezuth.in/#invite=<token>. The token is kept for this tab
 * (it must survive the trip to Google sign-in and back); once signed in, the
 * writer joins the script and it opens.
 */

const KEY = 'ezuth-invite'

function takeFromLocation(): void {
  const m = /[#&]invite=([\w-]{20,64})/.exec(location.hash)
  if (!m) return
  try {
    sessionStorage.setItem(KEY, m[1])
  } catch {
    /* private mode: handled below while the page stays open */
  }
  pendingInMemory = m[1]
  history.replaceState(null, '', location.pathname + location.search)
  // past Home, so signing in is asked for straight away
  useApp.getState().openDashboard()
}

let pendingInMemory: string | null = null
function pending(): string | null {
  try {
    return sessionStorage.getItem(KEY) ?? pendingInMemory
  } catch {
    return pendingInMemory
  }
}
function done() {
  pendingInMemory = null
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    /* ignore */
  }
}

export function useInvite() {
  const authStatus = useApp((s) => s.authStatus)
  const user = useApp((s) => s.user)

  useEffect(() => {
    takeFromLocation()
    window.addEventListener('hashchange', takeFromLocation)
    return () => window.removeEventListener('hashchange', takeFromLocation)
  }, [])

  useEffect(() => {
    const token = pending()
    if (!token || authStatus !== 'signedIn' || !user) return
    done()
    void (async () => {
      try {
        const id = await acceptInvite(token, user)
        useApp.getState().openDashboard()
        await refreshShared()
        if (useApp.getState().projects.some((p) => p.id === id)) useApp.getState().openEditor(id)
      } catch (err) {
        useApp.getState().setNotice(err instanceof Error ? err.message : 'Couldn’t open this invite.')
      }
    })()
  }, [authStatus, user])
}

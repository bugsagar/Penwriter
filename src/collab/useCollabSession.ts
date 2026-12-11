import { useEffect, useRef } from 'react'
import * as Y from 'yjs'
import { useApp } from '../store/useApp'
import { cloudEnabled, type CloudUser } from '../utils/cloud'
import type { Project } from '../types'
import { sharedDocs, type LoadedShared } from './api'
import { applyProjectToDoc, LOCAL } from './doc'
import { CollabSession } from './session'

/*
 * Runs the live session while a shared script is open in the editor.
 *
 * Trying it locally (no Supabase): open the same script in two tabs with
 * ?collab=Name in the address — the tabs write together through the browser.
 */

const tryName = !cloudEnabled ? new URLSearchParams(location.search).get('collab') : null
export const localTry = tryName !== null

function localEntry(project: Project): LoadedShared {
  // The tabs share one document, kept in this browser: the first tab makes
  // it from the script, later tabs (and reloads) start from it.
  const key = `ezuth-collab-try-${project.id}`
  const doc = new Y.Doc()
  let saved: string | null = null
  try {
    saved = localStorage.getItem(key)
  } catch {
    /* private mode */
  }
  if (saved) Y.applyUpdate(doc, Uint8Array.from(atob(saved), (c) => c.charCodeAt(0)))
  else doc.transact(() => applyProjectToDoc(doc, project), LOCAL)
  const save = () => {
    try {
      const u = Y.encodeStateAsUpdate(doc)
      let bin = ''
      for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i])
      localStorage.setItem(key, btoa(bin))
    } catch {
      /* full */
    }
  }
  if (!saved) save()
  let t: ReturnType<typeof setTimeout> | undefined
  doc.on('update', () => {
    clearTimeout(t)
    t = setTimeout(save, 300)
  })
  return { doc, project, lastId: 0, pending: 0 }
}

const localUser = (): CloudUser => {
  const id = `local-${Math.random().toString(36).slice(2, 8)}`
  return { id, email: '', name: tryName || 'Writer', avatar: null }
}

export function useCollabSession(project: Project | undefined) {
  const user = useApp((s) => s.user)
  const projectRef = useRef(project)
  projectRef.current = project
  const id = project?.id
  const role = project?.shared?.role

  useEffect(() => {
    const p = projectRef.current
    if (!id || !p) return
    let session: CollabSession | null = null
    if (role && user && cloudEnabled) {
      const entry = sharedDocs.get(id)
      if (!entry) return
      session = new CollabSession({ entry, user, mode: 'cloud', role })
    } else if (localTry) {
      session = new CollabSession({ entry: localEntry(p), user: localUser(), mode: 'local', role: 'editor' })
    }
    return () => session?.close()
  }, [id, role, user])
}

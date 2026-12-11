import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import { useApp } from '../store/useApp'
import type { CloudUser } from '../utils/cloud'
import type { Project } from '../types'
import { appendUpdate, claimMembership, compact, fetchUpdatesSince, renameShared, type LoadedShared } from './api'
import { applyProjectToDoc, docToProject, LOCAL, parts } from './doc'
import { collabHistory, colorFor, useCollab } from './store'
import { localTransport, realtimeTransport, type Caret, type PeerState, type Transport } from './transport'

/*
 * The open shared script, live:
 *
 *  my typing    store → document (LOCAL) → the others now (Realtime)
 *                                         → the server ~1 s later (script_updates)
 *  their typing Realtime → document → store (the editor redraws)
 *  offline      edits stay in this browser (IndexedDB) and in a queue; sent
 *               when back. Catching up with what others did meanwhile comes
 *               from the server on reconnect (and every 20 s as a safety net).
 *  undo         only my own edits (Y.UndoManager tracks LOCAL)
 *
 * The editor itself knows nothing of this: it reads and writes the Project
 * in the store as always.
 */

const FLUSH_MS = 900
const CATCH_UP_MS = 20_000
const COMPACT_AFTER = 200

/** One id per open tab, so the same person in two tabs shows twice correctly. */
const TAB_KEY = Math.random().toString(36).slice(2, 10)

export interface SessionOptions {
  entry: LoadedShared
  user: CloudUser
  role: 'owner' | 'editor' | 'viewer'
  /** 'cloud' in the app; 'local' (tabs only, no server) for trying it locally */
  mode: 'cloud' | 'local'
}

export class CollabSession {
  readonly id: string
  private doc: Y.Doc
  private entry: LoadedShared
  private user: CloudUser
  private mode: SessionOptions['mode']
  private transport: Transport
  private idb: IndexeddbPersistence | null = null
  private undo: Y.UndoManager
  private unsub: () => void
  /** my edits not yet stored on the server */
  private queue: Uint8Array[] = []
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private flushing = false
  private catchUpTimer: ReturnType<typeof setInterval> | undefined
  private storeTimer: ReturnType<typeof setTimeout> | undefined
  private applyingRemote = false
  private savedTitle: string
  private caret: Caret | null = null
  private closed = false
  readonly role: SessionOptions['role']

  constructor({ entry, user, mode, role }: SessionOptions) {
    this.role = role
    this.entry = entry
    this.doc = entry.doc
    this.id = entry.project.id
    this.user = user
    this.mode = mode
    this.savedTitle = entry.project.title
    const editable = this.role !== 'viewer'

    const p = parts(this.doc)
    this.undo = new Y.UndoManager([p.elements, p.sceneNotes, p.characters, p.pageNotes, p.meta, p.settings], {
      trackedOrigins: new Set([LOCAL]),
      captureTimeout: 600,
    })
    const syncHistory = () => useCollab.setState({ canUndo: this.undo.canUndo(), canRedo: this.undo.canRedo() })
    this.undo.on('stack-item-added', syncHistory)
    this.undo.on('stack-item-popped', syncHistory)
    this.undo.on('stack-cleared', syncHistory)
    collabHistory.current = editable ? { undo: () => this.undo.undo(), redo: () => this.undo.redo() } : null

    this.doc.on('update', this.onDocUpdate)

    // my edits: whenever the store's copy of this script changes
    this.unsub = useApp.subscribe((s, prev) => {
      if (this.applyingRemote || !editable) return
      const cur = s.projects.find((x) => x.id === this.id)
      const old = prev.projects.find((x) => x.id === this.id)
      if (cur && cur !== old) this.doc.transact(() => applyProjectToDoc(this.doc, cur), LOCAL)
    })

    useCollab.setState({ scriptId: this.id, peers: [], status: 'connecting', unsaved: false, canUndo: false, canRedo: false })

    const events = {
      onUpdate: (u: Uint8Array) => Y.applyUpdate(this.doc, u, 'remote'),
      onPeers: (peers: ReturnType<typeof useCollab.getState>['peers']) => useCollab.setState({ peers }),
      onStatus: (status: ReturnType<typeof useCollab.getState>['status']) => {
        useCollab.setState({ status })
        if (status === 'live') {
          void this.catchUp()
          this.scheduleFlush(0)
        }
      },
    }
    this.transport = mode === 'cloud' ? realtimeTransport(this.id, TAB_KEY, events) : localTransport(this.id, TAB_KEY, events)
    this.publishPresence()
    if (import.meta.env.DEV) (window as unknown as { __collab?: unknown }).__collab = { session: this, doc: this.doc, Y, useApp }
    // the editor shows the document's version (it may hold edits the copy in the list lacks)
    this.scheduleStoreRefresh()
    document.addEventListener('selectionchange', this.onSelection)
    window.addEventListener('online', this.onOnline)

    if (mode === 'cloud') {
      void this.attachLocalCopy()
      void claimMembership(this.id, user).catch(() => {})
      this.catchUpTimer = setInterval(() => void this.catchUp(), CATCH_UP_MS)
    }
  }

  /** Keep a copy in this browser, for offline; send up what it has that the server lacks. */
  private async attachLocalCopy() {
    const serverSV = Y.encodeStateVector(this.doc)
    const idb = new IndexeddbPersistence(`ezuth-script-${this.user.id}-${this.id}`, this.doc)
    this.idb = idb
    await idb.whenSynced
    if (this.closed || this.role === 'viewer') return
    const missing = Y.encodeStateAsUpdate(this.doc, serverSV)
    if (missing.length > 2) {
      this.queue.push(missing)
      this.scheduleFlush(0)
    }
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    const mine = origin === LOCAL || origin === this.undo
    if (mine && this.role !== 'viewer') {
      this.transport.send(update)
      this.queue.push(update)
      this.scheduleFlush(FLUSH_MS)
    }
    if (origin !== LOCAL) this.scheduleStoreRefresh()
  }

  /** Show the document's state in the editor (batched to one redraw per frame;
   *  a timer, not a frame callback, so a tab in the background keeps up too). */
  private scheduleStoreRefresh() {
    if (this.storeTimer) return
    this.storeTimer = setTimeout(() => {
      this.storeTimer = undefined
      if (this.closed) return
      this.applyingRemote = true
      try {
        useApp.setState((s) => ({
          projects: s.projects.map((p) => (p.id === this.id ? this.fromDoc(p) : p)),
        }))
      } finally {
        this.applyingRemote = false
      }
    }, 16)
  }

  private fromDoc(prev: Project): Project {
    const next = docToProject(this.doc, prev, prev)
    this.entry.project = next
    return next
  }

  private scheduleFlush(ms: number) {
    if (this.mode !== 'cloud' || this.role === 'viewer') return
    useCollab.setState({ unsaved: this.queue.length > 0 })
    clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => void this.flush(), ms)
  }

  /** Store my queued edits on the server (as one row). */
  private async flush() {
    if (this.flushing) return this.scheduleFlush(FLUSH_MS)
    if (this.queue.length === 0) {
      useCollab.setState({ unsaved: false })
      return
    }
    this.flushing = true
    const batch = this.queue
    this.queue = []
    try {
      await appendUpdate(this.id, Y.mergeUpdates(batch))
      this.entry.pending++
      const title = this.entry.project.title
      if (title !== this.savedTitle) {
        this.savedTitle = title
        void renameShared(this.id, title)
      }
    } catch (err) {
      console.warn('Saving shared edits failed; will retry', err)
      this.queue = [...batch, ...this.queue]
      this.flushing = false
      useCollab.setState({ unsaved: true })
      if (!this.closed) this.flushTimer = setTimeout(() => void this.flush(), 5000)
      return
    }
    this.flushing = false
    if (this.queue.length) this.scheduleFlush(FLUSH_MS)
    else useCollab.setState({ unsaved: false })
  }

  /** Apply what the server has that I haven't seen (after being offline, say). */
  private async catchUp() {
    if (this.mode !== 'cloud' || this.closed) return
    try {
      const rows = await fetchUpdatesSince(this.id, this.entry.lastId)
      for (const r of rows) {
        try {
          const bin = atob(r.data)
          const u = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
          Y.applyUpdate(this.doc, u, 'server')
        } catch (err) {
          console.warn('Skipped a damaged edit', err)
        }
        this.entry.lastId = Math.max(this.entry.lastId, r.id)
      }
      this.entry.pending += rows.length
      if (this.entry.pending > COMPACT_AFTER && this.role !== 'viewer' && this.queue.length === 0) {
        await compact(this.id, this.doc, this.entry.lastId)
        this.entry.pending = 0
      }
    } catch (err) {
      console.warn('Catching up failed', err)
    }
  }

  private onOnline = () => {
    void this.catchUp()
    this.scheduleFlush(0)
  }

  /* ---------- where I am ---------- */

  private publishPresence() {
    const me: PeerState = {
      userId: this.user.id,
      name: this.user.name,
      avatar: this.user.avatar,
      color: colorFor(this.user.id),
      role: this.role,
      caret: this.caret,
    }
    this.transport.setPresence(me)
  }

  private selTimer: ReturnType<typeof setTimeout> | undefined
  private onSelection = () => {
    clearTimeout(this.selTimer)
    this.selTimer = setTimeout(() => {
      const c = readCaret()
      if (c?.id === this.caret?.id && c?.offset === this.caret?.offset && c?.aid === this.caret?.aid && c?.aoffset === this.caret?.aoffset) return
      if (!c && !this.caret) return
      // leaving the page for a toolbar keeps showing the last spot
      if (!c && document.activeElement && !document.activeElement.closest('[data-elid]') && document.hasFocus()) return
      this.caret = c
      this.publishPresence()
    }, 120)
  }

  close() {
    this.closed = true
    // send what's left right away
    if (this.queue.length && this.mode === 'cloud') void appendUpdate(this.id, Y.mergeUpdates(this.queue)).catch(() => {})
    clearTimeout(this.flushTimer)
    clearTimeout(this.selTimer)
    clearInterval(this.catchUpTimer)
    clearTimeout(this.storeTimer)
    document.removeEventListener('selectionchange', this.onSelection)
    window.removeEventListener('online', this.onOnline)
    this.doc.off('update', this.onDocUpdate)
    this.unsub()
    this.undo.destroy()
    this.transport.close()
    void this.idb?.destroy()
    if (collabHistory.current) collabHistory.current = null
    useCollab.setState({ scriptId: null, peers: [], unsaved: false, canUndo: false, canRedo: false })
  }
}

/** Where my caret (and selection) is, in whole-paragraph offsets. */
export function readCaret(): Caret | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.focusNode) return null
  const at = (node: Node, offset: number) => {
    const host = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-elid]')
    if (!host?.dataset.elid) return null
    const r = document.createRange()
    r.selectNodeContents(host)
    r.setEnd(node, offset)
    return { id: host.dataset.elid, offset: Number(host.dataset.fragStart ?? 0) + r.toString().length }
  }
  const f = at(sel.focusNode, sel.focusOffset)
  if (!f) return null
  const a = sel.anchorNode && !sel.isCollapsed ? at(sel.anchorNode, sel.anchorOffset) : null
  return a ? { ...f, aid: a.id, aoffset: a.offset } : f
}

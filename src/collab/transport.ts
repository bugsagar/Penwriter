import type { RealtimeChannel } from '@supabase/supabase-js'
import { cloud } from '../utils/cloud'
import { fromB64, toB64 } from './api'

/*
 * How edits and "where I am" reach the others in the script right now.
 * Supabase Realtime (a private channel per script, members only) in the
 * app; a BroadcastChannel between tabs for trying it out locally.
 */

export interface Caret {
  /** the block the caret (focus) is in, and where in its text */
  id: string
  offset: number
  /** the other end of a selection, when there is one */
  aid?: string
  aoffset?: number
}

export interface PeerState {
  userId: string
  name: string
  avatar: string | null
  color: string
  role: 'owner' | 'editor' | 'viewer'
  caret: Caret | null
}

export interface Peer extends PeerState {
  /** one per open tab */
  key: string
}

export type LinkStatus = 'connecting' | 'live' | 'offline'

export interface TransportEvents {
  onUpdate: (update: Uint8Array) => void
  onPeers: (peers: Peer[]) => void
  onStatus: (status: LinkStatus) => void
}

export interface Transport {
  send(update: Uint8Array): void
  setPresence(state: PeerState): void
  close(): void
}

/** Realtime messages are small: bigger edits reach the others through the server. */
const MAX_LIVE_BYTES = 180_000

export function realtimeTransport(scriptId: string, tabKey: string, ev: TransportEvents): Transport {
  if (!cloud) throw new Error('No cloud')
  const c = cloud
  let channel: RealtimeChannel | null = null
  let presence: PeerState | null = null
  let closed = false
  let retry: ReturnType<typeof setTimeout> | undefined

  const open = async () => {
    if (closed) return
    ev.onStatus('connecting')
    // private channels check the signed-in writer against the script's members
    await c.realtime.setAuth()
    const ch = c.channel(`script:${scriptId}`, {
      config: { private: true, broadcast: { self: false }, presence: { key: tabKey } },
    })
    channel = ch
    ch.on('broadcast', { event: 'y' }, ({ payload }) => {
      try {
        ev.onUpdate(fromB64((payload as { u: string }).u))
      } catch (err) {
        console.warn('Bad live edit', err)
      }
    })
    ch.on('presence', { event: 'sync' }, () => {
      const state = ch.presenceState<PeerState>()
      const peers: Peer[] = []
      for (const [key, metas] of Object.entries(state)) {
        const m = metas[metas.length - 1]
        if (m && key !== tabKey) peers.push({ ...(m as unknown as PeerState), key })
      }
      ev.onPeers(peers)
    })
    ch.subscribe((status) => {
      if (closed) return
      if (status === 'SUBSCRIBED') {
        ev.onStatus('live')
        if (presence) void ch.track(presence)
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        ev.onStatus('offline')
        ev.onPeers([])
        // come back by ourselves (Supabase also retries; this covers errors)
        clearTimeout(retry)
        retry = setTimeout(() => {
          if (closed) return
          void c.removeChannel(ch).then(open)
        }, 4000)
      }
    })
  }
  void open()

  return {
    send(update) {
      if (!channel || update.length > MAX_LIVE_BYTES) return
      void channel.send({ type: 'broadcast', event: 'y', payload: { u: toB64(update) } })
    },
    setPresence(state) {
      presence = state
      void channel?.track(state)
    },
    close() {
      closed = true
      clearTimeout(retry)
      if (channel) void c.removeChannel(channel)
    },
  }
}

/** Tabs of this browser talking to each other — for trying multiplayer locally. */
export function localTransport(scriptId: string, tabKey: string, ev: TransportEvents): Transport {
  const bc = new BroadcastChannel(`ezuth-collab-${scriptId}`)
  const peers = new Map<string, { state: PeerState; seen: number }>()
  let presence: PeerState | null = null
  const emitPeers = () => ev.onPeers([...peers].map(([key, p]) => ({ ...p.state, key })))
  bc.onmessage = (e) => {
    const m = e.data as { t: 'y'; u: Uint8Array } | { t: 'p'; key: string; s: PeerState } | { t: 'bye'; key: string }
    if (m.t === 'y') ev.onUpdate(m.u)
    else if (m.t === 'p') {
      const isNew = !peers.has(m.key)
      peers.set(m.key, { state: m.s, seen: Date.now() })
      emitPeers()
      if (isNew && presence) bc.postMessage({ t: 'p', key: tabKey, s: presence })
    } else if (m.t === 'bye') {
      peers.delete(m.key)
      emitPeers()
    }
  }
  const beat = setInterval(() => {
    if (presence) bc.postMessage({ t: 'p', key: tabKey, s: presence })
    let changed = false
    for (const [k, p] of peers) if (Date.now() - p.seen > 6000) changed = peers.delete(k) || changed
    if (changed) emitPeers()
  }, 2000)
  const bye = () => bc.postMessage({ t: 'bye', key: tabKey })
  window.addEventListener('pagehide', bye)
  setTimeout(() => ev.onStatus('live'), 0)
  return {
    send: (u) => bc.postMessage({ t: 'y', u }),
    setPresence(state) {
      presence = state
      bc.postMessage({ t: 'p', key: tabKey, s: state })
    },
    close() {
      bye()
      clearInterval(beat)
      window.removeEventListener('pagehide', bye)
      bc.close()
    },
  }
}

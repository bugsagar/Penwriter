import { useApp } from '../../store/useApp'
import { useCollab } from '../../collab/store'
import type { Peer } from '../../collab/transport'
import { cn } from '../ui'

/** One person (they may have the script open in several tabs). */
function people(peers: Peer[], myId: string | undefined): Peer[] {
  const seen = new Map<string, Peer>()
  for (const p of peers) {
    if (p.userId === myId) continue
    const had = seen.get(p.userId)
    // prefer the tab where they're writing
    if (!had || (!had.caret && p.caret)) seen.set(p.userId, p)
  }
  return [...seen.values()]
}

export function Face({ peer, size = 26, className }: { peer: Pick<Peer, 'name' | 'avatar' | 'color'>; size?: number; className?: string }) {
  return (
    <span
      className={cn('relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-white font-semibold text-white', className)}
      style={{ width: size, height: size, boxShadow: `0 0 0 2px ${peer.color}`, fontSize: size * 0.42 }}
    >
      {peer.avatar ? (
        <img src={peer.avatar} alt="" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
      ) : (
        <span className="flex h-full w-full items-center justify-center" style={{ backgroundColor: peer.color }}>
          {(peer.name || '?').trim().charAt(0).toUpperCase()}
        </span>
      )}
    </span>
  )
}

/** Scroll to where someone is writing. */
function jumpTo(peer: Peer) {
  if (!peer.caret) return
  const pieces = [...document.querySelectorAll<HTMLElement>(`[data-elid="${CSS.escape(peer.caret.id)}"]`)]
  const off = peer.caret.offset
  const host =
    pieces.find((h) => {
      const from = Number(h.dataset.fragStart ?? 0)
      return off >= from && off <= from + (h.textContent ?? '').length
    }) ?? pieces[0]
  host?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

/**
 * Who else has this script open, at the top right — like Figma. Click a
 * face to go to where they are.
 */
export function Avatars({ max = 4, size = 26 }: { max?: number; size?: number }) {
  const scriptId = useCollab((s) => s.scriptId)
  const peers = useCollab((s) => s.peers)
  const status = useCollab((s) => s.status)
  const myId = useApp((s) => s.user?.id)
  if (!scriptId) return null
  const list = people(peers, myId)
  if (list.length === 0 && status !== 'offline') return null
  const shown = list.slice(0, max)
  const more = list.length - shown.length
  return (
    <div className="flex items-center" aria-label="People in this script">
      {status === 'offline' && (
        <span className="mr-2 rounded-full bg-ink-100 px-2 py-0.5 text-[11px] font-medium text-ink-500 dark:bg-ink-800 dark:text-ink-400">Offline</span>
      )}
      <div className="flex -space-x-1.5">
        {shown.map((p) => (
          <button
            key={p.userId}
            type="button"
            onClick={() => jumpTo(p)}
            title={`${p.name}${p.role === 'viewer' ? ' (viewing)' : ''}${p.caret ? ' — click to go to them' : ''}`}
            className="rounded-full transition-transform hover:z-10 hover:-translate-y-0.5"
          >
            <Face peer={p} size={size} className="ring-2 ring-white dark:ring-ink-900" />
          </button>
        ))}
        {more > 0 && (
          <span
            className="relative inline-flex items-center justify-center rounded-full bg-ink-100 text-[11px] font-semibold text-ink-600 ring-2 ring-white dark:bg-ink-800 dark:text-ink-300 dark:ring-ink-900"
            style={{ width: size, height: size }}
            title={list.slice(max).map((p) => p.name).join(', ')}
          >
            +{more}
          </span>
        )}
      </div>
    </div>
  )
}

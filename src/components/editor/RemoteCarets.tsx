import { useEffect, useLayoutEffect, useState } from 'react'
import { useApp } from '../../store/useApp'
import { useCollab } from '../../collab/store'
import type { Peer } from '../../collab/transport'

/*
 * The others' carets on the page, Google-Docs style: a coloured line with
 * their name, and their selection tinted. Drawn over the page (fixed, so it
 * doesn't disturb the editable text) and re-placed on scroll, resize and
 * every change of the script.
 */

interface Box {
  key: string
  color: string
  name: string
  caret: { x: number; y: number; h: number } | null
  sel: DOMRect[]
}

/** The text node and offset inside a block piece for a whole-paragraph offset. */
function pointIn(id: string, offset: number): { node: Node; offset: number } | null {
  const pieces = document.querySelectorAll<HTMLElement>(`[data-elid="${CSS.escape(id)}"]`)
  for (const host of pieces) {
    const from = Number(host.dataset.fragStart ?? 0)
    const len = (host.textContent ?? '').length
    if (offset < from || offset > from + len) continue
    let left = offset - from
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
    let last: Text | null = null
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (left <= n.length) return { node: n, offset: left }
      left -= n.length
      last = n
    }
    return last ? { node: last, offset: last.length } : { node: host, offset: 0 }
  }
  return null
}

/** The visible part of the scrolling area a block sits in. */
function viewOf(node: Node): DOMRect {
  for (let el = node instanceof Element ? node : node.parentElement; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) return el.getBoundingClientRect()
  }
  return new DOMRect(0, 0, innerWidth, innerHeight)
}

function place(peer: Peer): Box | null {
  const c = peer.caret
  if (!c) return null
  const at = pointIn(c.id, c.offset)
  if (!at) return null
  const r = document.createRange()
  r.setStart(at.node, at.offset)
  r.collapse(true)
  let rect = r.getClientRects()[0] ?? null
  if (!rect) {
    // an empty line has no text box: use the line itself
    const host = (at.node instanceof Element ? at.node : at.node.parentElement)?.closest<HTMLElement>('[data-elid]')
    const hb = host?.getBoundingClientRect()
    if (!hb) return null
    const lh = parseFloat(getComputedStyle(host!).lineHeight) || hb.height
    rect = new DOMRect(hb.left, hb.top, 0, Math.min(lh, hb.height || lh))
  }
  const sel: DOMRect[] = []
  if (c.aid !== undefined && c.aoffset !== undefined) {
    const a = pointIn(c.aid, c.aoffset)
    if (a) {
      const range = document.createRange()
      const startFirst =
        a.node === at.node ? a.offset <= at.offset : !!(a.node.compareDocumentPosition(at.node) & Node.DOCUMENT_POSITION_FOLLOWING)
      if (startFirst) {
        range.setStart(a.node, a.offset)
        range.setEnd(at.node, at.offset)
      } else {
        range.setStart(at.node, at.offset)
        range.setEnd(a.node, a.offset)
      }
      sel.push(...[...range.getClientRects()].filter((x) => x.width > 0))
    }
  }
  // only what's in view (not over the toolbars when scrolled away)
  const view = viewOf(at.node)
  const inView = (r: DOMRect) => r.bottom > view.top && r.top < view.bottom
  const caretShown = rect.top >= view.top + 14 && rect.bottom <= view.bottom
  const selShown = sel.filter(inView).map((r) => {
    const top = Math.max(r.top, view.top)
    return new DOMRect(r.left, top, r.width, Math.min(r.bottom, view.bottom) - top)
  })
  if (!caretShown && selShown.length === 0) return null
  return {
    key: peer.key,
    color: peer.color,
    name: peer.name,
    caret: caretShown ? { x: rect.left, y: rect.top, h: rect.height } : null,
    sel: selShown,
  }
}

export function RemoteCarets() {
  const peers = useCollab((s) => s.peers)
  const myId = useApp((s) => s.user?.id)
  const elements = useApp((s) => s.projects.find((p) => p.id === s.activeProjectId)?.elements)
  const [boxes, setBoxes] = useState<Box[]>([])
  const [tick, setTick] = useState(0)

  // re-place on scroll / resize (any scroller), at most once a frame
  useEffect(() => {
    let raf = 0
    const bump = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        setTick((t) => t + 1)
      })
    }
    window.addEventListener('scroll', bump, true)
    window.addEventListener('resize', bump)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('scroll', bump, true)
      window.removeEventListener('resize', bump)
    }
  }, [])

  useLayoutEffect(() => {
    // after the page has drawn the latest text
    const raf = requestAnimationFrame(() => {
      const others = peers.filter((p) => p.caret && p.userId !== myId && p.role !== 'viewer')
      setBoxes(others.map(place).filter((b): b is Box => b !== null))
    })
    return () => cancelAnimationFrame(raf)
  }, [peers, elements, tick, myId])

  if (boxes.length === 0) return null
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-20 overflow-hidden">
      {boxes.map((b) => (
        <div key={b.key}>
          {b.sel.map((r, i) => (
            <div
              key={i}
              className="absolute"
              style={{ left: r.left, top: r.top, width: r.width, height: r.height, backgroundColor: b.color, opacity: 0.18 }}
            />
          ))}
          {b.caret && (
            <div className="absolute" style={{ left: b.caret.x - 1, top: b.caret.y, height: b.caret.h }}>
              <div className="h-full w-[2px] rounded-full" style={{ backgroundColor: b.color }} />
              <div
                className="absolute bottom-full left-0 mb-0.5 whitespace-nowrap rounded-[4px] rounded-bl-none px-1.5 py-[1px] text-[10.5px] font-semibold leading-[14px] text-white shadow-sm"
                style={{ backgroundColor: b.color }}
              >
                {b.name.split(' ')[0]}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

import { create } from 'zustand'
import type { LinkStatus, Peer } from './transport'

/** What the open shared script's screen shows about the others. */
interface CollabState {
  /** the script this describes (null when the open script isn't shared) */
  scriptId: string | null
  peers: Peer[]
  status: LinkStatus
  /** edits not yet stored on the server (offline, or saving) */
  unsaved: boolean
  canUndo: boolean
  canRedo: boolean
}

export const useCollab = create<CollabState>(() => ({
  scriptId: null,
  peers: [],
  status: 'connecting',
  unsaved: false,
  canUndo: false,
  canRedo: false,
}))

/** Undo/redo of the open shared script (only my own edits), when one is open. */
export const collabHistory: { current: { undo: () => void; redo: () => void } | null } = { current: null }

const COLORS = ['#e5484d', '#0b8f6b', '#3e63dd', '#d6409f', '#f76b15', '#8e4ec6', '#12a594', '#ad7f58', '#0090ff', '#e54666']

/** A steady colour per person. */
export function colorFor(userId: string): string {
  let h = 0
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0
  return COLORS[h % COLORS.length]
}

import * as Y from 'yjs'
import type { Character, PageNote, Project, ScreenplayElement } from '../types'

/*
 * A shared script lives in a Yjs document, which merges everyone's edits
 * (also ones made offline) without losing any. The editor keeps working on a
 * plain Project in the store; this file converts between the two:
 *
 *   applyProjectToDoc — the writer changed the Project → the smallest edits
 *                       to the document (per block, per letter range)
 *   docToProject      — the document changed (a collaborator, undo) → a new
 *                       Project, reusing unchanged blocks so React stays fast
 *
 * Both are idempotent: applying a Project the document already matches does
 * nothing, so the two directions never echo each other.
 *
 * Layout:
 *   meta        Y.Map    title, author, description, type, createdAt, updatedAt
 *   settings    Y.Map    the script's settings, key by key
 *   elements    Y.Array  of Y.Map { id, type, text: Y.Text, bold, italic, … }
 *   sceneNotes  Y.Map    scene id → note
 *   characters  Y.Map    id → Character
 *   pageNotes   Y.Map    id → PageNote
 */

/** Transactions made from the writer's own edits (undo tracks only these). */
export const LOCAL = 'ezuth-local'

const STYLE_KEYS = ['bold', 'italic', 'underline', 'align', 'color', 'pageBreak'] as const
const META_KEYS = ['title', 'author', 'description', 'type', 'createdAt', 'updatedAt'] as const

export interface Parts {
  meta: Y.Map<unknown>
  settings: Y.Map<unknown>
  elements: Y.Array<Y.Map<unknown>>
  sceneNotes: Y.Map<string>
  characters: Y.Map<Character>
  pageNotes: Y.Map<PageNote>
}

export function parts(doc: Y.Doc): Parts {
  return {
    meta: doc.getMap('meta'),
    settings: doc.getMap('settings'),
    elements: doc.getArray('elements'),
    sceneNotes: doc.getMap('sceneNotes'),
    characters: doc.getMap('characters'),
    pageNotes: doc.getMap('pageNotes'),
  }
}

/** Has this document been filled with a script yet? */
export function isEmptyDoc(doc: Y.Doc): boolean {
  return !parts(doc).meta.has('createdAt')
}

function elementToMap(el: ScreenplayElement): Y.Map<unknown> {
  const m = new Y.Map<unknown>()
  m.set('id', el.id)
  m.set('type', el.type)
  m.set('text', new Y.Text(el.text))
  for (const k of STYLE_KEYS) if (el[k] !== undefined) m.set(k, el[k])
  return m
}

function mapToElement(m: Y.Map<unknown>): ScreenplayElement {
  const el: ScreenplayElement = {
    id: m.get('id') as string,
    type: m.get('type') as ScreenplayElement['type'],
    text: (m.get('text') as Y.Text | undefined)?.toString() ?? '',
  }
  for (const k of STYLE_KEYS) {
    const v = m.get(k)
    if (v !== undefined) (el as unknown as Record<string, unknown>)[k] = v
  }
  return el
}

/** Don't cut between the two halves of an emoji when diffing. */
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** Change a Y.Text to `next` by replacing only the part that differs. */
export function setText(t: Y.Text, next: string): void {
  const cur = t.toString()
  if (cur === next) return
  let start = 0
  const max = Math.min(cur.length, next.length)
  while (start < max && cur.charCodeAt(start) === next.charCodeAt(start)) start++
  let endCur = cur.length
  let endNext = next.length
  while (endCur > start && endNext > start && cur.charCodeAt(endCur - 1) === next.charCodeAt(endNext - 1)) {
    endCur--
    endNext--
  }
  if (start > 0 && isLowSurrogate(cur.charCodeAt(start))) start--
  if (endCur < cur.length && isLowSurrogate(cur.charCodeAt(endCur))) {
    endCur++
    endNext++
  }
  if (endCur > start) t.delete(start, endCur - start)
  if (endNext > start) t.insert(start, next.slice(start, endNext))
}

function syncMap<T>(ymap: Y.Map<T>, next: Record<string, T>, same: (a: T, b: T) => boolean): void {
  for (const k of [...ymap.keys()]) if (!(k in next)) ymap.delete(k)
  for (const [k, v] of Object.entries(next)) {
    const cur = ymap.get(k)
    if (cur === undefined || !same(cur, v)) ymap.set(k, v)
  }
}

const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

/** Longest increasing subsequence: the indexes in `seq` worth keeping in place. */
function lisKeep(seq: number[]): Set<number> {
  const tails: number[] = []
  const prev = new Array<number>(seq.length).fill(-1)
  for (let i = 0; i < seq.length; i++) {
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (seq[tails[mid]] < seq[i]) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  }
  const keep = new Set<number>()
  for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = prev[i]) keep.add(i)
  return keep
}

/** Make the document match `next`, with the fewest edits. Call inside a transaction. */
export function applyProjectToDoc(doc: Y.Doc, next: Project): void {
  const p = parts(doc)

  for (const k of META_KEYS) if (p.meta.get(k) !== next[k]) p.meta.set(k, next[k])
  syncMap(p.settings, next.settings as unknown as Record<string, unknown>, (a, b) => a === b)
  syncMap(p.sceneNotes, next.sceneNotes ?? {}, (a, b) => a === b)
  syncMap(p.characters, Object.fromEntries((next.characters ?? []).map((c) => [c.id, c])), sameJson)
  syncMap(p.pageNotes, Object.fromEntries((next.pageNotes ?? []).map((n) => [n.id, n])), sameJson)

  // ---- blocks: delete, reorder (moved blocks are re-added), insert ----
  const target = next.elements
  const targetIndex = new Map(target.map((el, i) => [el.id, i]))
  for (let i = p.elements.length - 1; i >= 0; i--) {
    if (!targetIndex.has(p.elements.get(i).get('id') as string)) p.elements.delete(i, 1)
  }
  const positions = p.elements.toArray().map((m) => targetIndex.get(m.get('id') as string)!)
  const keep = lisKeep(positions)
  for (let i = positions.length - 1; i >= 0; i--) if (!keep.has(i)) p.elements.delete(i, 1)
  // now the document's blocks are in target order, with gaps
  for (let i = 0; i < target.length; i++) {
    const el = target[i]
    const m = i < p.elements.length ? p.elements.get(i) : undefined
    if (m?.get('id') === el.id) {
      if (m.get('type') !== el.type) m.set('type', el.type)
      for (const k of STYLE_KEYS) {
        if (m.get(k) !== el[k]) {
          if (el[k] === undefined) m.delete(k)
          else m.set(k, el[k])
        }
      }
      const t = m.get('text') as Y.Text | undefined
      if (t) setText(t, el.text)
      else m.set('text', new Y.Text(el.text))
    } else {
      p.elements.insert(i, [elementToMap(el)])
    }
  }
}

const sameElement = (a: ScreenplayElement, b: ScreenplayElement) =>
  a.id === b.id && a.type === b.type && a.text === b.text && STYLE_KEYS.every((k) => a[k] === b[k])

/**
 * The Project the document holds. `base` gives what the document doesn't
 * keep (savedOnComputer…); `prev` lets unchanged blocks keep their objects.
 */
export function docToProject(doc: Y.Doc, base: Project, prev?: Project): Project {
  const p = parts(doc)
  const prevById = new Map((prev?.elements ?? []).map((el) => [el.id, el]))
  const elements = p.elements.toArray().map((m) => {
    const el = mapToElement(m)
    const old = prevById.get(el.id)
    return old && sameElement(old, el) ? old : el
  })
  const keepIfSame = <T,>(a: T | undefined, b: T): T => (a !== undefined && sameJson(a, b) ? a : b)
  const out: Project = {
    ...base,
    title: (p.meta.get('title') as string) ?? base.title,
    author: (p.meta.get('author') as string) ?? base.author,
    description: (p.meta.get('description') as string) ?? base.description,
    type: (p.meta.get('type') as Project['type']) ?? base.type,
    createdAt: (p.meta.get('createdAt') as number) ?? base.createdAt,
    updatedAt: (p.meta.get('updatedAt') as number) ?? base.updatedAt,
    settings: keepIfSame(prev?.settings, { ...base.settings, ...(p.settings.toJSON() as Partial<Project['settings']>) }),
    elements: prev && elements.length === prev.elements.length && elements.every((el, i) => el === prev.elements[i]) ? prev.elements : elements,
    sceneNotes: keepIfSame(prev?.sceneNotes, p.sceneNotes.toJSON() as Record<string, string>),
    characters: keepIfSame(prev?.characters, [...p.characters.values()]),
    pageNotes: keepIfSame(prev?.pageNotes, [...p.pageNotes.values()].sort((a, b) => a.createdAt - b.createdAt)),
  }
  return out
}

/** A new document holding `project`. */
export function docFromProject(project: Project): Y.Doc {
  const doc = new Y.Doc()
  doc.transact(() => applyProjectToDoc(doc, project), LOCAL)
  return doc
}

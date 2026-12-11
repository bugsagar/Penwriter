import * as Y from 'yjs'
import { cloud } from '../utils/cloud'
import type { CloudUser } from '../utils/cloud'
import type { Project, SharedInfo, ShareRole } from '../types'
import { docFromProject, docToProject } from './doc'

/*
 * Shared scripts in Supabase (tables in supabase/collab.sql). A shared
 * script is a Yjs document: a snapshot plus the edits appended since.
 * Bytes travel as base64 text.
 */

export function toB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
export function fromB64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function db() {
  if (!cloud) throw new Error('Sign in to share scripts.')
  return cloud
}

function randomId(prefix: string, bytes = 15): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes))
  return prefix + Array.from(b, (x) => x.toString(36).padStart(2, '0')).join('').slice(0, bytes * 2)
}

/** A loaded shared script: its document, and what we know about the server copy. */
export interface LoadedShared {
  doc: Y.Doc
  project: Project
  /** the newest server edit already in `doc` */
  lastId: number
  /** edits stored since the snapshot (many → time to compact) */
  pending: number
}

/** Shared scripts the documents are kept for while signed in (one per script). */
export const sharedDocs = new Map<string, LoadedShared>()

/** Turn a private script into a shared one; returns it under its new id. */
export async function startSharing(project: Project, user: CloudUser): Promise<Project> {
  const id = randomId('s_')
  const shared: SharedInfo = { role: 'owner', ownerName: user.name, ownerAvatar: user.avatar }
  const next: Project = { ...project, id, shared, savedOnComputer: undefined }
  const doc = docFromProject(next)
  const { error } = await db()
    .from('script_docs')
    .insert({ id, owner_name: user.name, owner_avatar: user.avatar, title: project.title, snapshot: toB64(Y.encodeStateAsUpdate(doc)) })
  if (error) throw error
  sharedDocs.set(id, { doc, project: next, lastId: 0, pending: 0 })
  return next
}

interface DocRow {
  id: string
  owner_id: string
  owner_name: string
  owner_avatar: string | null
  snapshot: string
  snapshot_upto: number
}

/** Every shared script I own or was invited to, with its content. */
export async function loadSharedScripts(user: CloudUser): Promise<Project[]> {
  const c = db()
  const { data: docs, error } = await c.from('script_docs').select('id, owner_id, owner_name, owner_avatar, snapshot, snapshot_upto')
  if (error) throw error
  if (!docs?.length) return []
  const ids = docs.map((d) => d.id)
  const [{ data: mine, error: e2 }, { data: ups, error: e3 }] = await Promise.all([
    c.from('script_members').select('script_id, role, email, user_id').in('script_id', ids),
    c.from('script_updates').select('id, script_id, data').in('script_id', ids).order('id'),
  ])
  if (e2) throw e2
  if (e3) throw e3
  const email = user.email.toLowerCase()
  const out: Project[] = []
  for (const d of docs as DocRow[]) {
    const role: ShareRole =
      d.owner_id === user.id
        ? 'owner'
        : (mine ?? []).some((m) => m.script_id === d.id && (m.user_id === user.id || m.email === email) && m.role === 'editor')
          ? 'editor'
          : 'viewer'
    const doc = new Y.Doc()
    if (d.snapshot) Y.applyUpdate(doc, fromB64(d.snapshot), 'server')
    let lastId = d.snapshot_upto
    let pending = 0
    for (const u of ups ?? []) {
      if (u.script_id !== d.id || u.id <= d.snapshot_upto) continue
      try {
        Y.applyUpdate(doc, fromB64(u.data), 'server')
      } catch (err) {
        console.warn('Skipped a damaged edit', err)
      }
      lastId = Math.max(lastId, u.id)
      pending++
    }
    const base = emptyProject(d.id)
    const project: Project = {
      ...docToProject(doc, base),
      id: d.id,
      shared: { role, ownerName: d.owner_name, ownerAvatar: d.owner_avatar },
    }
    sharedDocs.set(d.id, { doc, project, lastId, pending })
    out.push(project)
  }
  return out
}

function emptyProject(id: string): Project {
  return {
    id,
    title: 'Untitled',
    author: '',
    description: '',
    type: 'feature',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    elements: [],
    sceneNotes: {},
    pageNotes: [],
    characters: [],
    settings: { theme: 'light', showSceneNumbers: true, autoDetectElements: true, fontFamily: 'courier-prime', fontSizePt: 12 },
  }
}

export async function fetchUpdatesSince(id: string, afterId: number): Promise<{ id: number; data: string }[]> {
  const { data, error } = await db().from('script_updates').select('id, data').eq('script_id', id).gt('id', afterId).order('id').limit(1000)
  if (error) throw error
  return data ?? []
}

export async function appendUpdate(id: string, update: Uint8Array): Promise<void> {
  const { error } = await db().from('script_updates').insert({ script_id: id, data: toB64(update) })
  if (error) throw error
}

export async function compact(id: string, doc: Y.Doc, upto: number): Promise<void> {
  const { error } = await db().rpc('compact_script', { sid: id, snap: toB64(Y.encodeStateAsUpdate(doc)), upto })
  if (error) throw error
}

export async function renameShared(id: string, title: string): Promise<void> {
  await db().from('script_docs').update({ title, updated_at: new Date().toISOString() }).eq('id', id)
}

export async function claimMembership(id: string, user: CloudUser): Promise<void> {
  await db().rpc('claim_membership', { sid: id, my_name: user.name, my_avatar: user.avatar ?? '' })
}

/* ---------- people ---------- */

export interface Member {
  email: string
  name: string | null
  avatar: string | null
  role: Exclude<ShareRole, 'owner'>
  joined: boolean
}

export async function listMembers(id: string): Promise<Member[]> {
  const { data, error } = await db().from('script_members').select('email, name, avatar, role, user_id').eq('script_id', id).order('added_at')
  if (error) throw error
  return (data ?? []).map((m) => ({ email: m.email, name: m.name, avatar: m.avatar, role: m.role, joined: !!m.user_id }))
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function addMember(id: string, email: string, role: Member['role']): Promise<void> {
  const e = email.trim().toLowerCase()
  if (!EMAIL_RE.test(e)) throw new Error('That doesn’t look like an email address.')
  const { error } = await db().from('script_members').insert({ script_id: id, email: e, role })
  if (error) {
    if (error.code === '23505') throw new Error('Already invited.')
    if (/at most 10/.test(error.message)) throw new Error('A script can have at most 10 collaborators.')
    throw error
  }
}

export async function setMemberRole(id: string, email: string, role: Member['role']): Promise<void> {
  const { error } = await db().from('script_members').update({ role }).eq('script_id', id).eq('email', email)
  if (error) throw error
}

export async function removeMember(id: string, email: string): Promise<void> {
  const { error } = await db().from('script_members').delete().eq('script_id', id).eq('email', email)
  if (error) throw error
}

/** The script's invite link for a role (made on first use, then reused). */
export async function inviteLink(id: string, role: Member['role']): Promise<string> {
  const c = db()
  const { data, error } = await c.from('script_invites').select('token').eq('script_id', id).eq('role', role).eq('revoked', false).limit(1)
  if (error) throw error
  let token = data?.[0]?.token as string | undefined
  if (!token) {
    token = randomId('i_', 18)
    const { error: e2 } = await c.from('script_invites').insert({ token, script_id: id, role })
    if (e2) throw e2
  }
  return `${location.origin}/#invite=${token}`
}

/** Turn off the old link (anyone holding it can no longer join) and make a new one. */
export async function resetInviteLink(id: string, role: Member['role']): Promise<string> {
  const { error } = await db().from('script_invites').update({ revoked: true }).eq('script_id', id).eq('role', role)
  if (error) throw error
  return inviteLink(id, role)
}

export async function acceptInvite(token: string, user: CloudUser): Promise<string> {
  const { data, error } = await db().rpc('accept_invite', { tok: token, my_name: user.name, my_avatar: user.avatar ?? '' })
  if (error) throw new Error(error.message.includes('expired') ? 'This invite link has expired or was turned off.' : 'Couldn’t open this invite.')
  const row = Array.isArray(data) ? data[0] : data
  return row.script_id as string
}

/** Owner: delete for everyone. Others: leave. */
export async function dropShared(project: Project, user: CloudUser): Promise<void> {
  const c = db()
  if (project.shared?.role === 'owner') {
    const { error } = await c.from('script_docs').delete().eq('id', project.id)
    if (error) throw error
  } else {
    const { error } = await c.from('script_members').delete().eq('script_id', project.id).eq('email', user.email.toLowerCase())
    if (error) throw error
  }
  sharedDocs.delete(project.id)
}

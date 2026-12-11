import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Link2, Loader2, RefreshCw, Share2, UserPlus, Users } from 'lucide-react'
import { useApp } from '../../store/useApp'
import { cloudEnabled } from '../../utils/cloud'
import type { Project } from '../../types'
import {
  addMember,
  inviteLink,
  listMembers,
  removeMember,
  resetInviteLink,
  setMemberRole,
  startSharing,
  type Member,
} from '../../collab/api'
import { colorFor } from '../../collab/store'
import { Face } from './Avatars'
import { cn } from '../ui'

const LIMIT = 10

const selectCls =
  'h-9 rounded-lg border border-ink-200 bg-white px-2 text-[13px] text-ink-900 outline-none focus:border-brass-400 dark:border-ink-700 dark:bg-ink-950 dark:text-ink-50'

/**
 * Write together: invite people by Google email or with a link, as editors
 * or viewers (at most 10). Emails aren't sent by Ezuth — the writer sends
 * the link themselves; the script appears for whoever signs in with an
 * invited email, or opens the link.
 */
export function InvitePanel({ project }: { project: Project }) {
  const user = useApp((s) => s.user)
  const [members, setMembers] = useState<Member[] | null>(null)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Member['role']>('editor')
  const [linkRole, setLinkRole] = useState<Member['role']>('editor')
  const [link, setLink] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const shared = project.shared
  const isOwner = shared?.role === 'owner'

  const reload = useCallback(async () => {
    if (!shared) return
    try {
      setMembers(await listMembers(project.id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t load the people.')
    }
  }, [project.id, shared])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    setLink(null)
    setCopied(false)
  }, [linkRole])

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  if (!cloudEnabled || !user) {
    return <Note>Sign in with Google to write this script together with others.</Note>
  }
  if (project.savedOnComputer) {
    return <Note>This script is saved on your computer. Move it to the cloud (Settings) to write it together with others.</Note>
  }

  if (!shared) {
    return (
      <div>
        <div className="flex gap-3 rounded-xl bg-ink-50 p-4 dark:bg-ink-800/60">
          <Users size={20} className="mt-0.5 shrink-0 text-ink-500" />
          <div className="text-[13px] leading-snug text-ink-600 dark:text-ink-300">
            Write “{project.title || 'Untitled'}” together, live — up to {LIMIT} people. You’ll see each other’s cursors as you type, and
            choose who can edit and who can only read.
          </div>
        </div>
        {error && <p className="mt-3 text-[12.5px] text-red-600 dark:text-red-400">{error}</p>}
        <button
          type="button"
          disabled={!!busy}
          onClick={() =>
            run('start', async () => {
              const next = await startSharing(project, user)
              useApp.setState((s) => ({
                projects: s.projects.map((p) => (p.id === project.id ? next : p)),
                activeProjectId: s.activeProjectId === project.id ? next.id : s.activeProjectId,
                undoStack: [],
                redoStack: [],
              }))
            })
          }
          className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-full bg-ink-950 text-[14.5px] font-semibold text-white transition-colors hover:bg-ink-800 disabled:opacity-60 dark:bg-ink-50 dark:text-ink-950"
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : <Users size={16} />}
          Start writing together
        </button>
      </div>
    )
  }

  const count = members?.length ?? 0
  const full = count >= LIMIT
  const isPhone = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth < 768)

  const copyLink = async (url: string) => {
    if (isPhone && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: project.title || 'Screenplay', text: `Write “${project.title || 'this script'}” with me on Ezuth`, url })
      } catch {
        /* cancelled */
      }
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      window.prompt('Copy this link:', url)
    }
  }

  return (
    <div className="space-y-4">
      {isOwner && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!email.trim() || full) return
            void run('add', async () => {
              await addMember(project.id, email, role)
              setEmail('')
              await reload()
            })
          }}
        >
          <p className="mb-1.5 text-[12.5px] font-medium text-ink-500 dark:text-ink-400">Invite by Google email</p>
          <div className="flex gap-2">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@gmail.com"
              aria-label="Email"
              disabled={full}
              className="h-9 min-w-0 flex-1 rounded-lg border border-ink-200 bg-white px-2.5 text-[13.5px] text-ink-900 outline-none placeholder:text-ink-400 focus:border-brass-400 disabled:opacity-50 dark:border-ink-700 dark:bg-ink-950 dark:text-ink-50"
            />
            <select value={role} onChange={(e) => setRole(e.target.value as Member['role'])} aria-label="Role" className={selectCls}>
              <option value="editor">Can edit</option>
              <option value="viewer">Can view</option>
            </select>
            <button
              type="submit"
              disabled={!email.trim() || full || !!busy}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-ink-950 px-3 text-[13px] font-semibold text-white disabled:opacity-40 dark:bg-ink-50 dark:text-ink-950"
            >
              {busy === 'add' ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}
              Invite
            </button>
          </div>
          <p className="mt-1.5 text-[12px] leading-snug text-ink-500 dark:text-ink-400">
            Ezuth doesn’t email them — send them the link below. The script shows up when they sign in with that email.
          </p>
        </form>
      )}

      {isOwner && (
        <div>
          <p className="mb-1.5 text-[12.5px] font-medium text-ink-500 dark:text-ink-400">Invite link</p>
          <div className="flex items-center gap-2">
            <select value={linkRole} onChange={(e) => setLinkRole(e.target.value as Member['role'])} aria-label="Link gives" className={selectCls}>
              <option value="editor">Anyone with it can edit</option>
              <option value="viewer">Anyone with it can view</option>
            </select>
            <button
              type="button"
              disabled={!!busy || full}
              onClick={() =>
                run('link', async () => {
                  const url = link ?? (await inviteLink(project.id, linkRole))
                  setLink(url)
                  await copyLink(url)
                })
              }
              className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-ink-200 text-[13px] font-semibold text-ink-800 hover:bg-ink-50 disabled:opacity-40 dark:border-ink-700 dark:text-ink-100 dark:hover:bg-ink-800"
            >
              {busy === 'link' ? (
                <Loader2 size={14} className="animate-spin" />
              ) : copied ? (
                <Check size={14} />
              ) : isPhone ? (
                <Share2 size={14} />
              ) : (
                <Copy size={14} />
              )}
              {copied ? 'Copied' : isPhone ? 'Send link…' : 'Copy link'}
            </button>
          </div>
          {link && (
            <div className="mt-1.5 flex items-center gap-2 text-[12px] text-ink-500 dark:text-ink-400">
              <Link2 size={12} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate font-mono">{link}</span>
              <button
                type="button"
                title="Turn off this link and make a new one"
                onClick={() =>
                  run('reset', async () => {
                    setLink(await resetInviteLink(project.id, linkRole))
                  })
                }
                className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-ink-100 hover:text-ink-900 dark:hover:bg-ink-800 dark:hover:text-ink-100"
              >
                <RefreshCw size={11} /> Reset
              </button>
            </div>
          )}
        </div>
      )}

      {error && <p className="text-[12.5px] text-red-600 dark:text-red-400">{error}</p>}

      <div>
        <p className="mb-1.5 flex items-center justify-between text-[12.5px] font-medium text-ink-500 dark:text-ink-400">
          <span>People with access</span>
          <span className={cn('tabular-nums', full && 'text-brass-600')}>
            {count}/{LIMIT}
          </span>
        </p>
        <ul className="max-h-[220px] divide-y divide-ink-100 overflow-y-auto rounded-xl border border-ink-200/80 dark:divide-ink-800 dark:border-ink-700">
          <li className="flex items-center gap-2.5 px-3 py-2">
            <Face
              peer={{
                name: shared.ownerName,
                avatar: shared.ownerAvatar,
                color: colorFor(isOwner ? user.id : shared.ownerName),
              }}
              size={26}
            />
            <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink-900 dark:text-ink-50">
              {shared.ownerName}
              {isOwner && <span className="text-ink-400"> (you)</span>}
            </span>
            <span className="text-[12.5px] text-ink-500">Owner</span>
          </li>
          {members === null ? (
            <li className="flex items-center justify-center py-4 text-ink-400">
              <Loader2 size={16} className="animate-spin" />
            </li>
          ) : (
            members.map((m) => {
              const me = m.email === user.email.toLowerCase()
              return (
                <li key={m.email} className="flex items-center gap-2.5 px-3 py-2">
                  <Face peer={{ name: m.name || m.email, avatar: m.avatar, color: colorFor(m.email) }} size={26} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] text-ink-900 dark:text-ink-50">
                      {m.name || m.email}
                      {me && <span className="text-ink-400"> (you)</span>}
                    </span>
                    <span className="block truncate text-[11.5px] text-ink-500 dark:text-ink-400">
                      {m.name ? m.email : ''}
                      {!m.joined && `${m.name ? ' · ' : ''}Invited — hasn’t opened it yet`}
                    </span>
                  </span>
                  {isOwner ? (
                    <select
                      value={m.role}
                      aria-label={`Access for ${m.email}`}
                      disabled={!!busy}
                      onChange={(e) => {
                        const v = e.target.value
                        void run('role', async () => {
                          if (v === 'remove') await removeMember(project.id, m.email)
                          else await setMemberRole(project.id, m.email, v as Member['role'])
                          await reload()
                        })
                      }}
                      className={cn(selectCls, 'h-8 text-[12.5px]')}
                    >
                      <option value="editor">Can edit</option>
                      <option value="viewer">Can view</option>
                      <option value="remove">Remove</option>
                    </select>
                  ) : (
                    <span className="text-[12.5px] text-ink-500">{m.role === 'editor' ? 'Can edit' : 'Can view'}</span>
                  )}
                </li>
              )
            })
          )}
        </ul>
        {!isOwner && <p className="mt-2 text-[12px] text-ink-500 dark:text-ink-400">Only {shared.ownerName} can invite people.</p>}
      </div>
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-3 rounded-xl bg-ink-50 p-4 text-[13px] leading-snug text-ink-600 dark:bg-ink-800/60 dark:text-ink-300">
      <Users size={20} className="mt-0.5 shrink-0 text-ink-500" />
      <div>{children}</div>
    </div>
  )
}

import { isPhoneNow } from '../hooks/useIsMobile'
import { create } from 'zustand'
import { collabHistory } from '../collab/store'
import type { Character, FolderInfo, PageNote, Project, ProjectType, SaveStatus, ScreenplayElement } from '../types'
import {
  loadProjects,
  loadTheme,
  loadSession,
  saveTheme,
  saveSession,
  loadCanvasStyle,
  saveCanvasStyle,
  type CanvasStyle,
} from '../utils/storage'
import { normalizeElements } from '../utils/scenes'
import { emptyProject, sampleProject } from '../utils/sample'
import { uid } from '../utils/id'
import { moveFileHandle } from '../utils/files'
import { cloudEnabled, type CloudUser } from '../utils/cloud'

/** loading: checking sign-in · signedOut · signedIn (cloud) · local: no cloud set up, browser storage */
export type AuthStatus = 'loading' | 'signedOut' | 'signedIn' | 'local'

interface CreateInput {
  /** Saved only as a file on this computer — never uploaded to the cloud. */
  onComputer?: boolean
  title: string
  author: string
  description: string
  type: ProjectType
}

interface HistoryEntry {
  elements: ScreenplayElement[]
  sceneNotes: Record<string, string>
}

interface AppStore {
  projects: Project[]
  activeProjectId: string | null
  view: 'home' | 'dashboard' | 'editor'
  saveStatus: SaveStatus
  theme: 'light' | 'dark'
  /** Desktop canvas look: plain paper, or paper fed through a typewriter. */
  canvasStyle: CanvasStyle
  undoStack: HistoryEntry[]
  redoStack: HistoryEntry[]
  saveFolder: FolderInfo
  authStatus: AuthStatus
  user: CloudUser | null
  /** Last cloud save problem (e.g. offline); cleared on the next good save. */
  cloudError: string | null
  /** Scripts found in this browser with no account attached, awaiting "move them?" */
  unclaimed: Project[]

  /** After sign-in: the writer's scripts from the cloud, and where they were. */
  signedIn: (user: CloudUser, projects: Project[]) => void
  signedOut: () => void
  setCloudError: (msg: string | null) => void
  /** A short message shown over any screen (e.g. after an import). */
  notice: string | null
  setNotice: (msg: string | null) => void
  openHome: () => void
  openDashboard: () => void
  openEditor: (id: string) => void
  createProject: (input: CreateInput) => string
  createSample: () => string
  /** Add (or refresh) a project read from a screenplay file. */
  importProject: (project: Project) => string
  deleteProject: (id: string) => void
  duplicateProject: (id: string) => string

  updateActive: (patch: Partial<Project>) => void
  updateElement: (id: string, patch: Partial<ScreenplayElement>) => void
  insertElements: (index: number, els: ScreenplayElement[]) => void
  removeElement: (id: string) => void
  removeElements: (ids: string[]) => void
  setElements: (els: ScreenplayElement[]) => void
  setSceneNote: (sceneId: string, note: string) => void
  addPageNote: (note: Omit<PageNote, 'id' | 'createdAt' | 'done'>) => string
  updatePageNote: (id: string, patch: Partial<Pick<PageNote, 'text' | 'done'>>) => void
  removePageNote: (id: string) => void
  setSavedOnComputer: (id: string, value: boolean) => void
  upsertCharacter: (name: string, notes?: string) => void
  updateCharacter: (id: string, patch: Partial<Character>) => void
  removeCharacter: (id: string) => void
  setProjectSettings: (patch: Partial<Project['settings']>) => void
  setSaveFolder: (path: string | null, name: string | null) => void
  undo: () => void
  redo: () => void
  markSaved: () => void
  setTheme: (theme: 'light' | 'dark') => void
  setCanvasStyle: (style: CanvasStyle) => void
}

function touch(project: Project): Project {
  return { ...project, updatedAt: Date.now() }
}

function snapshot(state: AppStore): HistoryEntry | null {
  const id = state.activeProjectId
  const project = state.projects.find((p) => p.id === id)
  if (!project) return null
  return { elements: project.elements, sceneNotes: project.sceneNotes }
}

function mutate(
  state: AppStore,
  fn: (project: Project) => Project,
  recordHistory = true,
): Partial<AppStore> {
  const id = state.activeProjectId
  if (!id) return {}
  // someone else's script I may only read: no changes (the page is read-only too)
  // shared scripts: viewers only read; writing together is a desktop thing,
  // so on a phone a shared script is read-only for everyone
  const sh = state.projects.find((p) => p.id === id)?.shared
  if (sh && (sh.role === 'viewer' || isPhoneNow())) return {}
  const prev = snapshot(state)
  const undoStack = recordHistory && prev ? [...state.undoStack.slice(-199), prev] : state.undoStack
  return {
    saveStatus: 'unsaved',
    undoStack,
    redoStack: [],
    projects: state.projects.map((p) => (p.id === id ? fn(p) : p)),
  }
}

export const useApp = create<AppStore>((set, get) => {
  // With the cloud, scripts arrive after sign-in (see useCloud); without it
  // (local development before setup) they come from the browser as before.
  const projects = cloudEnabled ? [] : loadProjects()
  const session = loadSession()
  const canRestore =
    session?.view === 'editor' &&
    session.activeProjectId &&
    projects.some((p) => p.id === session.activeProjectId)

  return {
    projects,
    activeProjectId: canRestore ? session!.activeProjectId : null,
    view: canRestore ? 'editor' : 'home',
    saveStatus: 'saved',
    theme: loadTheme(),
    canvasStyle: loadCanvasStyle(),
    undoStack: [],
    redoStack: [],
    saveFolder: { path: null, name: null },
    authStatus: cloudEnabled ? 'loading' : 'local',
    user: null,
    cloudError: null,
    notice: null,
    unclaimed: [],

    signedIn: (user, list) => {
      const s = loadSession()
      const restore = s?.view === 'editor' && s.activeProjectId && list.some((p) => p.id === s.activeProjectId)
      const cur = get().view
      set({
        user,
        authStatus: 'signedIn',
        projects: list,
        saveStatus: 'saved',
        cloudError: null,
        ...(restore
          ? { view: 'editor' as const, activeProjectId: s!.activeProjectId }
          : cur === 'home' && s?.view === 'dashboard'
            ? { view: 'dashboard' as const }
            : {}),
      })
    },

    signedOut: () =>
      set({ user: null, authStatus: 'signedOut', projects: [], unclaimed: [], activeProjectId: null, view: 'home', undoStack: [], redoStack: [] }),

    setCloudError: (cloudError) => set({ cloudError }),
    setNotice: (notice) => set({ notice }),

    openHome: () => {
      saveSession({ view: 'home', activeProjectId: null })
      set({ view: 'home', activeProjectId: null })
    },

    openDashboard: () => {
      saveSession({ view: 'dashboard', activeProjectId: null })
      set({ view: 'dashboard', activeProjectId: null })
    },

    openEditor: (id) => {
      saveSession({ view: 'editor', activeProjectId: id })
      set({ view: 'editor', activeProjectId: id, undoStack: [], redoStack: [] })
    },

  createProject: (input) => {
    const project = emptyProject()
    project.title = input.title.trim() || 'Untitled Screenplay'
    project.author = input.author.trim()
    project.description = input.description.trim()
    project.type = input.type
    if (input.onComputer) project.savedOnComputer = true
    set((s) => ({ projects: [project, ...s.projects] }))
    return project.id
  },

  importProject: (incoming) => {
    // a file saved from a shared script opens as a private copy
    let project: Project = { ...incoming, shared: undefined }
    const existing = get().projects.find((p) => p.id === incoming.id)
    // Re-opening a computer script's file refreshes it in place. But a file
    // with the id of a cloud script (an old export) opens as its own copy —
    // replacing would turn the cloud script into a computer one and delete it
    // from the cloud.
    if (existing && !existing.savedOnComputer) {
      project = { ...project, id: uid('proj') }
      moveFileHandle(incoming.id, project.id)
    }
    set((s) => ({
      projects: s.projects.some((p) => p.id === project.id)
        ? s.projects.map((p) => (p.id === project.id ? project : p))
        : [project, ...s.projects],
    }))
    return project.id
  },

  createSample: () => {
    const project = sampleProject()
    set((s) => ({ projects: [project, ...s.projects] }))
    return project.id
  },

  deleteProject: (id) =>
    set((s) => ({
      projects: s.projects.filter((p) => p.id !== id),
      activeProjectId: s.activeProjectId === id ? null : s.activeProjectId,
    })),

  duplicateProject: (id) => {
    const src = get().projects.find((p) => p.id === id)
    if (!src) return id
    const copy: Project = {
      ...src,
      id: uid('proj'),
      title: `${src.title} (Copy)`,
      // a copy of a shared script is my own private script
      shared: undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      elements: src.elements.map((el) => ({ ...el, id: uid('el') })),
      sceneNotes: { ...src.sceneNotes },
      characters: src.characters.map((c) => ({ ...c, id: uid('char') })),
    }
    set((s) => ({ projects: [copy, ...s.projects] }))
    return copy.id
  },

  updateActive: (patch) =>
    set((s) => mutate(s, (p) => touch({ ...p, ...patch }))),

  updateElement: (id, patch) =>
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        elements: p.elements.map((el) => (el.id === id ? { ...el, ...patch } : el)),
      })),
    ),

  insertElements: (index, els) =>
    set((s) =>
      mutate(s, (p) => {
        const next = [...p.elements]
        next.splice(index, 0, ...els)
        return { ...p, elements: normalizeElements(next) }
      }),
    ),

  removeElement: (id) =>
    set((s) =>
      mutate(s, (p) => {
        const next = p.elements.filter((el) => el.id !== id)
        return { ...p, elements: normalizeElements(next) }
      }),
    ),

  removeElements: (ids) =>
    set((s) =>
      mutate(s, (p) => {
        const idSet = new Set(ids)
        const next = p.elements.filter((el) => !idSet.has(el.id))
        return { ...p, elements: normalizeElements(next) }
      }),
    ),

  setElements: (els) =>
    set((s) =>
      mutate(s, (p) => ({ ...p, elements: normalizeElements(els) })),
    ),

  setSceneNote: (sceneId, note) =>
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        sceneNotes: { ...p.sceneNotes, [sceneId]: note },
      })),
    ),

  addPageNote: (note) => {
    const id = uid('note')
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        pageNotes: [
          ...(p.pageNotes ?? []),
          {
            ...note,
            id,
            done: false,
            createdAt: Date.now(),
            // in a shared script, notes are comments: say whose
            ...(p.shared && s.user ? { authorName: s.user.name, authorAvatar: s.user.avatar } : {}),
          },
        ],
      })),
    )
    return id
  },

  updatePageNote: (id, patch) =>
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        pageNotes: (p.pageNotes ?? []).map((n) => (n.id === id ? { ...n, ...patch } : n)),
      })),
    ),

  removePageNote: (id) =>
    set((s) =>
      mutate(s, (p) => ({ ...p, pageNotes: (p.pageNotes ?? []).filter((n) => n.id !== id) })),
    ),

  setSavedOnComputer: (id, value) =>
    set((s) => ({
      saveStatus: 'unsaved',
      projects: s.projects.map((p) =>
        p.id === id ? { ...p, savedOnComputer: value, updatedAt: Date.now() } : p,
      ),
    })),

  upsertCharacter: (name, notes) =>
    set((s) =>
      mutate(s, (p) => {
        const clean = name.trim()
        if (!clean) return p
        const existing = p.characters.find(
          (c) => c.name.toLowerCase() === clean.toLowerCase(),
        )
        if (existing) {
          return {
            ...p,
            characters: p.characters.map((c) =>
              c.id === existing.id
                ? { ...c, notes: notes !== undefined ? notes : c.notes }
                : c,
            ),
          }
        }
        return {
          ...p,
          characters: [
            ...p.characters,
            { id: uid('char'), name: clean, notes: notes ?? '', manual: true },
          ],
        }
      }),
    ),

  updateCharacter: (id, patch) =>
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        characters: p.characters.map((c) => (c.id === id ? { ...c, ...patch } : c)),
      })),
    ),

  removeCharacter: (id) =>
    set((s) =>
      mutate(s, (p) => ({
        ...p,
        characters: p.characters.filter((c) => c.id !== id),
      })),
    ),

  setProjectSettings: (patch) =>
    set((s) =>
      mutate(s, (p) => ({ ...p, settings: { ...p.settings, ...patch } })),
    ),

  setSaveFolder: (path, name) => set({ saveFolder: { path, name } }),

  markSaved: () => set({ saveStatus: 'saved' }),

  undo: () =>
    set((s) => {
      // a shared script: undo only my own edits (the others' stay)
      if (collabHistory.current) {
        collabHistory.current.undo()
        return {}
      }
      const id = s.activeProjectId
      if (!id || s.undoStack.length === 0) return {}
      const prev = s.undoStack[s.undoStack.length - 1]
      const project = s.projects.find((p) => p.id === id)
      if (!project) return {}
      return {
        undoStack: s.undoStack.slice(0, -1),
        redoStack: [
          ...s.redoStack.slice(-199),
          { elements: project.elements, sceneNotes: project.sceneNotes },
        ],
        saveStatus: 'unsaved',
        projects: s.projects.map((p) =>
          p.id === id
            ? touch({ ...p, elements: prev.elements, sceneNotes: prev.sceneNotes })
            : p,
        ),
      }
    }),

  redo: () =>
    set((s) => {
      if (collabHistory.current) {
        collabHistory.current.redo()
        return {}
      }
      const id = s.activeProjectId
      if (!id || s.redoStack.length === 0) return {}
      const next = s.redoStack[s.redoStack.length - 1]
      const project = s.projects.find((p) => p.id === id)
      if (!project) return {}
      return {
        redoStack: s.redoStack.slice(0, -1),
        undoStack: [
          ...s.undoStack.slice(-199),
          { elements: project.elements, sceneNotes: project.sceneNotes },
        ],
        saveStatus: 'unsaved',
        projects: s.projects.map((p) =>
          p.id === id
            ? touch({ ...p, elements: next.elements, sceneNotes: next.sceneNotes })
            : p,
        ),
      }
    }),

  setTheme: (theme) => {
    saveTheme(theme)
    set({ theme })
  },

  setCanvasStyle: (canvasStyle) => {
    saveCanvasStyle(canvasStyle)
    set({ canvasStyle })
  },
  }
})

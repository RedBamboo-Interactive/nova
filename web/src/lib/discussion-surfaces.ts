import { ExternalStore } from "./external-store.ts"

export type SessionInfoTab = "overview" | "workspace"
export type AttachKind = "skill" | "mcp"

export interface DiscussionSurfacesState {
  /** Session Info, open for this discussion on this tab. */
  info: { id: string; tab: SessionInfoTab } | null
  /** The Skill or MCP server picker, open for this discussion. */
  attach: { id: string; kind: AttachKind } | null
  /** The Artifacts panel, showing this discussion's artifacts. */
  artifacts: string | null
}

const CLOSED: DiscussionSurfacesState = { info: null, attach: null, artifacts: null }

/**
 * Which discussion each of a window's discussion surfaces (Session Info, the Skill and MCP pickers,
 * Artifacts) is open for. The centre and every anchored pane open them through the same calls with their own
 * discussion id; whichever chat shows that discussion renders the surface from its own runtime, so its data
 * (messages, session stats, access, skills, cost) is that discussion's and never the centre's by accident.
 *
 * One of each at a time: opening Session Info for one chat closes it for another. A close names its
 * discussion, so a chat that goes away (or moves on) closes only what was open for it.
 */
export class DiscussionSurfacesStore extends ExternalStore<DiscussionSurfacesState> {
  constructor() {
    super(CLOSED)
  }

  readonly openInfo = (id: string, tab: SessionInfoTab = "overview"): void => {
    const state = this.getSnapshot()
    if (state.info?.id !== id || state.info.tab !== tab) this.set({ ...state, info: { id, tab } })
  }

  readonly closeInfo = (id?: string): void => {
    const state = this.getSnapshot()
    if (state.info && (id === undefined || state.info.id === id)) this.set({ ...state, info: null })
  }

  readonly openAttach = (id: string, kind: AttachKind): void => {
    const state = this.getSnapshot()
    if (state.attach?.id !== id || state.attach.kind !== kind) this.set({ ...state, attach: { id, kind } })
  }

  readonly closeAttach = (id?: string): void => {
    const state = this.getSnapshot()
    if (state.attach && (id === undefined || state.attach.id === id)) this.set({ ...state, attach: null })
  }

  readonly openArtifacts = (id: string): void => {
    const state = this.getSnapshot()
    if (state.artifacts !== id) this.set({ ...state, artifacts: id })
  }

  readonly closeArtifacts = (id?: string): void => {
    const state = this.getSnapshot()
    if (state.artifacts !== null && (id === undefined || state.artifacts === id)) this.set({ ...state, artifacts: null })
  }

  /** Alt+A: open for this discussion, or close when it already shows it. */
  readonly toggleArtifacts = (id: string): void => {
    if (this.getSnapshot().artifacts === id) this.closeArtifacts(id)
    else this.openArtifacts(id)
  }

  /**
   * The centre moved from one discussion to another. Artifacts open for the old one follows it (the panel
   * belongs to the view, as it always has); Session Info and the pickers for the old one close.
   */
  readonly centreMoved = (from: string | null, to: string | null): void => {
    if (from === null || from === to) return
    const state = this.getSnapshot()
    const artifacts = state.artifacts === from ? to : state.artifacts
    const info = state.info?.id === from ? null : state.info
    const attach = state.attach?.id === from ? null : state.attach
    if (artifacts !== state.artifacts || info !== state.info || attach !== state.attach) this.set({ info, attach, artifacts })
  }

  /** A chat that shows this discussion is gone: everything open for it closes. */
  readonly release = (id: string): void => {
    const state = this.getSnapshot()
    const info = state.info?.id === id ? null : state.info
    const attach = state.attach?.id === id ? null : state.attach
    const artifacts = state.artifacts === id ? null : state.artifacts
    if (artifacts !== state.artifacts || info !== state.info || attach !== state.attach) this.set({ info, attach, artifacts })
  }
}

/** The main window's surfaces: Nova's centre and the anchored panes. */
export const discussionSurfaces = new DiscussionSurfacesStore()
/** Float is a window of its own, with its own surfaces. */
export const floatingDiscussionSurfaces = new DiscussionSurfacesStore()

/**
 * "Go to message", by discussion: each chat registers how it centres one of its messages, so a surface
 * rendered outside it (Artifacts for an anchored pane lives in the dock beside the pane) can still send
 * the user to the message in the right chat.
 */
export class MessageJumps {
  private readonly jumps = new Map<string, (uid: string) => void>()

  register(id: string, jump: (uid: string) => void): () => void {
    this.jumps.set(id, jump)
    return () => { if (this.jumps.get(id) === jump) this.jumps.delete(id) }
  }

  /** False when no chat shows the discussion. */
  jump(id: string, uid: string): boolean {
    const jump = this.jumps.get(id)
    if (!jump) return false
    jump(uid)
    return true
  }
}

export const messageJumps = new MessageJumps()

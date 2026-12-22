import { useEffect, useReducer } from "react"
import { sessionInfoNodeFrom, type SessionInfoMemory, type SessionInfoNode, type SessionInfoSkill, type SessionInfoSkills, type SessionInfoWorkspace } from "@redbamboo/chat"
import { getEntityHref } from "@redbamboo/utility"
import { api } from "../lib/api"
import { agentMemory, agentSkills, entityData, mergeShown, parseMood, MOOD_PATH, type EntityLike } from "../lib/session-info-sources"
import { mcpServersPath, skillsPath, type CapabilityAbout, type DiscussionSkillsResponse } from "../lib/discussion-skills"

export interface SessionInfoSources {
  /** The agent's own Skills and MCP servers; null when it has none. */
  skills: SessionInfoSkills | null
  /** Descriptions and server URLs by entity id, for what the discussion attaches. */
  capabilityAbout: ReadonlyMap<string, CapabilityAbout>
  node: SessionInfoNode | null
  workspace: SessionInfoWorkspace | null
  memory: SessionInfoMemory | null
}

const NO_ABOUT: ReadonlyMap<string, CapabilityAbout> = new Map()
const NONE: SessionInfoSources = { skills: null, capabilityAbout: NO_ABOUT, node: null, workspace: null, memory: null }

/**
 * Every agent-skill entity, read once per page load: the entities API has no id filter or batch read, so
 * resolving an agent's skill ids needs the list. A failed read is not kept, so the next open tries again.
 */
let skillEntities: Promise<{ items: EntityLike[] }> | null = null
function loadSkillEntities(signal: AbortSignal): Promise<{ items: EntityLike[] }> {
  if (!skillEntities) {
    // Not tied to one open's signal: the answer outlives it.
    skillEntities = api.get<{ items: EntityLike[] }>("/api/entities?type=agent-skill&limit=500")
    skillEntities.catch(() => { skillEntities = null })
  }
  return signal.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : skillEntities
}

/** GET /discussions/{id}/mcp-servers?library=true: a server summary also carries its URL. */
type McpView = Omit<DiscussionSkillsResponse, "defaults" | "library"> & {
  defaults: (DiscussionSkillsResponse["defaults"][number] & { url?: string | null })[]
  library: (DiscussionSkillsResponse["defaults"][number] & { url?: string | null })[] | null
}

const normalizePath = (path: string | null | undefined) => path ? path.replaceAll("\\", "/") : null

/**
 * What each discussion's Info modal last showed, so it opens already filled in. Bounded: the oldest discussion
 * read is forgotten first.
 */
const shown = new Map<string, SessionInfoSources>()
const SHOWN_LIMIT = 32
function remember(key: string, sources: SessionInfoSources) {
  shown.delete(key)
  shown.set(key, sources)
  if (shown.size > SHOWN_LIMIT) shown.delete(shown.keys().next().value!)
}

/**
 * What the Info modal shows beyond the session itself: the agent's skills, its workspace and memory
 * mood, and the node the session runs on, from RedLeaf's own entities, memory file and node list.
 *
 * Read ahead as soon as the discussion is known, so the modal opens with every card in place, then read
 * again each time it opens and updated where it stands. Each source shows as soon as it answers rather
 * than waiting for the slowest. A source that fails to answer leaves its tab out, unless an earlier
 * read already showed it: a failed refresh never takes a card away.
 */
export function useSessionInfoSources(args: {
  open: boolean
  /** The discussion, for what it attaches and the agent's own MCP servers. */
  discussionId?: string | null
  agentId: string | null | undefined
  /** The agent's workspace entity (AgentInfo.workspaceId). */
  workspaceId: string | null | undefined
  /** The node the session runs on, as the session says. */
  sessionNodeId: string | null
  /** The folder the session works in: the agent's workspace on that node. */
  folder: string | null | undefined
}): SessionInfoSources {
  const { open, discussionId, agentId, workspaceId, sessionNodeId, folder } = args
  const key = agentId ? JSON.stringify([discussionId ?? null, agentId, workspaceId ?? null, sessionNodeId, folder ?? null]) : null
  const [, rerender] = useReducer((n: number) => n + 1, 0)

  useEffect(() => {
    if (!key || !agentId) return
    // Already read ahead: the next open reads again.
    if (!open && shown.has(key)) return
    const controller = new AbortController()
    const { signal } = controller
    const attempt = <T,>(request: Promise<T>) => request.then(value => value, () => null)
    const publish = (part: Partial<SessionInfoSources>) => {
      if (signal.aborted) return
      remember(key, mergeShown(shown.get(key) ?? NONE, part))
      rerender()
    }
    const folderPath = normalizePath(folder)
    const workspaceHref = workspaceId ? `/workspace/${encodeURIComponent(workspaceId)}` : null

    // The kernel's node list carries each node's icon and colour but needs a signed-in person; RedCompute's
    // answers anyone, without them.
    void attempt(api.get<unknown>("/api/nodes", signal).catch(() => api.get<unknown>("/compute/nodes", signal)))
      .then(nodes => publish({ node: sessionInfoNodeFrom(nodes, sessionNodeId, folderPath) }))

    void Promise.all([
      workspaceId ? attempt(api.get<EntityLike>(`/api/entities/${encodeURIComponent(workspaceId)}`, signal)) : Promise.resolve(null),
      workspaceId
        ? attempt(api.get<{ content?: string | null }>(`/api/apps/nova/memory/file?agent=${encodeURIComponent(agentId)}&path=${encodeURIComponent(MOOD_PATH)}&optional=true`, signal))
        : Promise.resolve(null),
    ]).then(([workspaceEntity, mood]) => publish({
      workspace: workspaceEntity?.name ? {
        kind: "workspace",
        entity: { id: workspaceEntity.id, typeSlug: "page", name: workspaceEntity.name, href: workspaceHref },
        icon: "ph-bold ph-folder-simple",
        subtitle: typeof entityData(workspaceEntity).description === "string" ? String(entityData(workspaceEntity).description) : null,
        summary: workspaceEntity.name,
        rows: folderPath ? [{ label: "Folder", value: folderPath, mono: true }] : [],
      } : null,
      memory: workspaceEntity ? agentMemory(parseMood(mood?.content), workspaceHref) : null,
    }))

    void Promise.all([
      attempt(api.get<EntityLike>(`/api/entities/${encodeURIComponent(agentId)}`, signal)),
      attempt(loadSkillEntities(signal)),
      // The library views carry descriptions (and a server's URL) for whatever the discussion attaches.
      discussionId ? attempt(api.get<DiscussionSkillsResponse>(`${skillsPath(discussionId)}?library=true`, signal)) : Promise.resolve(null),
      discussionId ? attempt(api.get<McpView>(`${mcpServersPath(discussionId)}?library=true`, signal)) : Promise.resolve(null),
    ]).then(([agent, skillList, skillView, mcpView]) => {
      const ownMcp: SessionInfoSkill[] = (mcpView?.defaults ?? []).map(server => ({
        id: server.entityId, name: server.name, slug: server.slug, description: server.description || null, kind: "mcp",
      }))
      const collections = (skillView?.collections ?? []).map(item => ({
        ...item, href: getEntityHref("agent-skill-collection", item.id),
      }))
      const libraryById = new Map((skillList?.items ?? []).map(item => [item.id, item]))
      const defaults: SessionInfoSkill[] = skillView ? skillView.defaults.map(item => ({
        id: item.entityId, name: item.name, slug: item.slug, description: item.description,
        icon: libraryById.has(item.entityId) ? String(entityData(libraryById.get(item.entityId)!).icon || "") || undefined : undefined,
        direct: item.direct ?? undefined, collectionIds: item.collectionIds ?? undefined,
      })) : agent && skillList ? agentSkills(agent, skillList.items) : []
      const items = [...defaults, ...ownMcp]
      const capabilityAbout = new Map<string, CapabilityAbout>()
      for (const summary of [...(skillView?.library ?? []), ...(skillView?.defaults ?? [])])
        capabilityAbout.set(summary.entityId, { description: summary.description })
      for (const server of [...(mcpView?.library ?? []), ...(mcpView?.defaults ?? [])])
        capabilityAbout.set(server.entityId, { description: server.description, url: server.url ?? null })
      publish({
        skills: items.length > 0 || collections.length > 0
          ? { items, collections, manageHref: getEntityHref("agent", agentId), manageLabel: "Manage on " + (agent?.name || "Agent") } : null,
        capabilityAbout,
      })
    })

    return () => controller.abort()
  }, [key, open, discussionId, agentId, workspaceId, sessionNodeId, folder])

  return (key && shown.get(key)) || NONE
}

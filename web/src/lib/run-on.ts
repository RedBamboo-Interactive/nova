/** GET /compute/nodes as RunOnChoice reads it: the nodes, and the id older records name node zero by. */
export interface NodeListBody {
  nodes?: Array<{ id?: unknown; name?: unknown; isLocal?: unknown }>
  legacyNodeId?: unknown
}

const MANAGED_SESSION_START = "ai-session.typed-start.v1"

function hasCapability(value: unknown, slug: string): value is { slug: string; available?: unknown } {
  return typeof value === "object" && value !== null && "slug" in value && value.slug === slug
}

/** RedCompute lists remote runtime capabilities by protocol version and node zero by feature slug. */
export function withDiscussionSessionCapabilities(body: unknown): unknown {
  const adaptNode = (node: unknown) => {
    if (typeof node !== "object" || node === null || !("capabilities" in node) || !Array.isArray(node.capabilities))
      return node
    if (!node.capabilities.some(capability => hasCapability(capability, MANAGED_SESSION_START) && capability.available !== false) ||
      node.capabilities.some(capability => hasCapability(capability, "ai-session")))
      return node
    return { ...node, capabilities: [...node.capabilities, { slug: "ai-session" }] }
  }
  if (Array.isArray(body)) return body.map(adaptNode)
  if (typeof body === "object" && body !== null && "nodes" in body && Array.isArray(body.nodes))
    return { ...body, nodes: body.nodes.map(adaptNode) }
  return body
}

/**
 * The name of the node a session runs on, for "Running on <node>": its own entry, or node zero when the session
 * names the legacy node (sessions recorded before node ids). Null when the session names no node or one the
 * list does not show (a node this person may not see), so nothing is guessed.
 */
export function runOnSessionNode(list: NodeListBody, sessionNodeId: string | null | undefined): string | null {
  if (!sessionNodeId || !Array.isArray(list.nodes)) return null
  const named = (node: { name?: unknown } | undefined) => typeof node?.name === "string" && node.name ? node.name : null
  const own = list.nodes.find(node => node.id === sessionNodeId)
  if (own) return named(own)
  if (sessionNodeId === list.legacyNodeId || sessionNodeId === "local")
    return named(list.nodes.find(node => node.isLocal === true))
  return null
}

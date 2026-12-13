import assert from "node:assert/strict"
import { test } from "node:test"
import { runOnSessionNode, withDiscussionSessionCapabilities } from "./run-on.ts"

const list = {
  nodes: [
    { id: "node_01ZERO", name: "WORKSTATION", isLocal: true },
    { id: "node_01STUDIO", name: "studio", isLocal: false },
  ],
  legacyNodeId: "node_01LEGACY",
}

test("the session's node is named from the node list", () => {
  assert.equal(runOnSessionNode(list, "node_01ZERO"), "WORKSTATION")
  assert.equal(runOnSessionNode(list, "node_01STUDIO"), "studio")
})

test("a session recorded before node ids names node zero by the legacy id", () => {
  assert.equal(runOnSessionNode(list, "node_01LEGACY"), "WORKSTATION")
  assert.equal(runOnSessionNode(list, "local"), "WORKSTATION")
})

test("nothing is guessed: no node, a node this person cannot see, or no list", () => {
  assert.equal(runOnSessionNode(list, null), null)
  assert.equal(runOnSessionNode(list, undefined), null)
  assert.equal(runOnSessionNode(list, "node_01SOMEONE_ELSES"), null)
  assert.equal(runOnSessionNode({}, "node_01ZERO"), null)
  assert.equal(runOnSessionNode({ nodes: [{ id: "node_01ZERO", isLocal: true }] }, "node_01ZERO"), null, "an unnamed node")
})

test("versioned managed start makes the paired node eligible for the discussion picker", () => {
  const nodeZero = { ...list.nodes[0], capabilities: [{ slug: "ai-session" }] }
  const attachOnly = { ...list.nodes[1], capabilities: [{ slug: "ai-session.v1" }] }
  const managed = {
    id: "node_01LEAFLAB", isLocal: false, placement: { eligible: false, reason: "offline" },
    capabilities: [{ slug: "ai-session.typed-start.v1" }, { slug: "ai-session.v1" }],
  }
  const unavailable = { ...managed, capabilities: [{ slug: "ai-session.typed-start.v1", available: false }] }
  const body = { ...list, nodes: [nodeZero, attachOnly, unavailable, managed] }
  const adaptedManaged = { ...managed, capabilities: [...managed.capabilities, { slug: "ai-session" }] }
  const adapted = { ...body, nodes: [nodeZero, attachOnly, unavailable, adaptedManaged] }
  assert.deepEqual(withDiscussionSessionCapabilities(body), adapted)
  assert.deepEqual(withDiscussionSessionCapabilities(adapted), adapted)
  assert.deepEqual(withDiscussionSessionCapabilities([managed]), [adaptedManaged])
  assert.equal(managed.capabilities.length, 2)
})

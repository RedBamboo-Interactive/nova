import assert from "node:assert/strict"
import test from "node:test"
import { confirmProviderRecovery, projectProviderRecovery, providerRecoveryNodeScope, type RecoverySession } from "./provider-authentication-recovery.ts"

const failed: RecoverySession = {
  id: "session-1",
  status: "Idle",
  workState: "idle",
  nodeId: "node-1",
  provider: "codex",
  providerEntity: "codex-default",
  providerSessionId: "native-1",
  lastTurn: {
    turnId: "turn-1", endedAt: "2026-12-04T14:00:00Z", outcome: "failed", authenticationAction: "reconnect",
    authenticationTarget: { provider: "codex", providerEntity: "codex-default", nodeId: "node-1", providerSessionId: "native-1" },
  },
}

test("only a settled typed failure supplies recovery props", () => {
  const receipt = projectProviderRecovery(undefined, failed)
  assert.equal(receipt?.recovery?.sessionId, failed.id)
  assert.equal(receipt?.recovery?.nodeId, failed.nodeId)
  assert.equal(receipt?.recovery?.providerSlug, failed.providerEntity)
  assert.deepEqual(receipt?.recovery?.lastTurn, {
    authenticationAction: "reconnect", outcome: "failed", turnId: "turn-1", endedAt: "2026-12-04T14:00:00Z",
  })
  for (const state of [{ status: "Starting" }, { status: "Active" }, { workState: "awaiting_answer" }, { workState: "background" }]) {
    assert.equal(projectProviderRecovery(receipt, { ...failed, ...state })?.recovery, null)
  }
  for (const lastTurn of [undefined, null, { outcome: "failed" }, { ...failed.lastTurn, authenticationTarget: null }, { ...failed.lastTurn, outcome: "completed" }] as const) {
    assert.equal(projectProviderRecovery(receipt, { ...failed, lastTurn })?.recovery, null)
  }
})

test("a binding change suppresses the old logical turn across partial frames and repeated snapshots", () => {
  const receipt = projectProviderRecovery(undefined, failed)
  for (const change of [{ nodeId: "node-2" }, { providerEntity: "custom-codex" }, { providerSessionId: "native-2" }, { jobId: "job-2" }]) {
    const nextSession = { ...failed, ...change }
    const changed = projectProviderRecovery(receipt, { ...nextSession, lastTurn: undefined })
    assert.equal(projectProviderRecovery(changed, nextSession)?.recovery, null)
    assert.equal(projectProviderRecovery(changed, failed)?.recovery, null)
    const lastTurn = {
      ...failed.lastTurn,
      turnId: "turn-2", endedAt: "2026-12-04T14:10:00Z", outcome: "failed", authenticationAction: "replace_key",
      authenticationTarget: {
        provider: nextSession.provider!,
        providerEntity: nextSession.providerEntity!,
        nodeId: nextSession.nodeId!,
        providerSessionId: nextSession.providerSessionId!,
      },
    } as const
    const recovery = projectProviderRecovery(changed, { ...nextSession, lastTurn })?.recovery
    assert.equal(recovery?.lastTurn.turnId, "turn-2")
    assert.equal(recovery?.lastTurn.authenticationAction, "replace_key")
  }
  assert.equal(projectProviderRecovery(receipt, { ...failed, id: "session-2", lastTurn: null }), undefined)
})

test("a fresh mount requires backend attribution to the current provider and native binding", () => {
  for (const change of [{ nodeId: "node-2" }, { provider: "claude" }, { providerEntity: "custom" }, { providerSessionId: "native-2" }]) {
    assert.equal(projectProviderRecovery(undefined, { ...failed, ...change }), undefined)
  }
})

test("first reopen after moving to local Codex rejects the previous node's failure", () => {
  const previousTurn = {
    authenticationAction: "reconnect", outcome: "failed", turnId: "remote-turn", endedAt: "2026-12-04T14:00:00Z",
  } as const
  const reopened: RecoverySession = {
    ...failed,
    lastTurn: {
      ...previousTurn,
      authenticationTarget: {
        provider: "codex", providerEntity: "codex-default", nodeId: "remote-node", providerSessionId: "remote-native",
      },
    },
  }

  assert.equal(projectProviderRecovery(undefined, reopened), undefined)
  assert.equal(projectProviderRecovery(undefined, { ...reopened, lastTurn: previousTurn }), undefined)

  const current = projectProviderRecovery(undefined, {
    ...reopened,
    lastTurn: { ...failed.lastTurn, turnId: "local-turn", endedAt: "2026-12-04T14:10:00Z" },
  })
  assert.equal(current?.recovery?.lastTurn.turnId, "local-turn")
  assert.equal(current?.recovery?.nodeId, reopened.nodeId)
})

test("node scope requires a unique exact ID and boolean isLocal", () => {
  const local = { id: "node-1", isLocal: true }
  assert.equal(providerRecoveryNodeScope({ nodes: [local] }, "node-1"), "local")
  assert.equal(providerRecoveryNodeScope({ nodes: [{ ...local, isLocal: false }] }, "node-1"), "remote")
  for (const nodes of [undefined, {}, [local, local], [null, { id: "node-1", isLocal: "true" }]]) {
    assert.equal(providerRecoveryNodeScope({ nodes, legacyNodeId: "node-1" }, "node-1"), "unknown")
  }
  assert.equal(providerRecoveryNodeScope({ nodes: [local], legacyNodeId: "local" }, "local"), "unknown")
})

test("local Codex offers the exact confirmed Setup action for reconnect and key replacement", async () => {
  for (const authenticationAction of ["reconnect", "replace_key"] as const) {
    const session = { ...failed, lastTurn: { ...failed.lastTurn, authenticationAction } }
    const recovery = projectProviderRecovery(undefined, session)?.recovery
    assert.ok(recovery)
    const { signal } = new AbortController()
    const requests: string[] = []
    const get = async <T>(path: string, readSignal?: AbortSignal): Promise<T> => {
      assert.equal(readSignal, signal)
      requests.push(path)
      return (path === "/compute/nodes" ? { nodes: [{ id: "node-1", isLocal: true }] } : { session }) as T
    }

    assert.deepEqual(await confirmProviderRecovery(recovery, get, signal), {
      nodeScope: "local", setupActions: [authenticationAction],
    })
    assert.deepEqual(requests, ["/compute/nodes", "/ai-session/sessions/session-1?tail=0"])
  }
})

test("key replacement falls back for remote or unknown nodes and rejects a mismatched session reread", async () => {
  const session = { ...failed, lastTurn: { ...failed.lastTurn, authenticationAction: "replace_key" as const } }
  const recovery = projectProviderRecovery(undefined, session)?.recovery
  assert.ok(recovery)
  const { signal } = new AbortController()

  for (const [isLocal, nodeScope] of [[false, "remote"], [undefined, "unknown"]] as const) {
    const get = async <T>(path: string): Promise<T> => {
      assert.equal(path, "/compute/nodes")
      return { nodes: [{ id: "node-1", isLocal }] } as T
    }
    assert.deepEqual(await confirmProviderRecovery(recovery, get, signal), { nodeScope, setupActions: [] })
  }

  const getMovedSession = async <T>(path: string): Promise<T> => (path === "/compute/nodes"
    ? { nodes: [{ id: "node-1", isLocal: true }] }
    : { session: { ...session, providerSessionId: "new-binding" } }) as T
  assert.equal(await confirmProviderRecovery(recovery, getMovedSession, signal), null)
})

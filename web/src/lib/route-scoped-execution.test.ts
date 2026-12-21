import test from "node:test"
import assert from "node:assert/strict"
import type { ExecutionTokenClient } from "@redbamboo/utility"
import { createRouteScopedExecutionClient, isNovaRoute } from "./route-scoped-execution.ts"

// A fake of the shared token client: it mints once, on its first request, from the page in
// view then (RedLeaf reads the Referer), and caches that token until invalidated.
function fakeClients(page: () => string) {
  const mints: string[] = []
  const create = (appId: string): ExecutionTokenClient => {
    let token: string | null = null
    return {
      appId,
      async fetch() {
        token ??= (mints.push(page()), isNovaRoute(page()) ? "nova-route" : `shell-service:${page()}`)
        return new Response(token)
      },
      async inspect() { throw new Error("unused") },
      invalidate() { token = null },
    }
  }
  return { mints, create }
}

test("a token minted on Home is never used on Nova's route", async () => {
  let page = "/"
  const { mints, create } = fakeClients(() => page)
  const client = createRouteScopedExecutionClient("nova", create, () => page)
  assert.equal(await (await client.fetch("/api/apps/nova/home")).text(), "shell-service:/")
  page = "/apps/nova/d/f2f4b145"
  assert.equal(await (await client.fetch("/api/apps/nova/discussions/delegations")).text(), "nova-route")
  page = "/apps/codered"
  assert.equal(await (await client.fetch("/api/apps/nova/home")).text(), "shell-service:/", "shell surfaces keep their own token")
  page = "/apps/nova"
  assert.equal(await (await client.fetch("/api/apps/nova/discussions")).text(), "nova-route")
  assert.deepEqual(mints, ["/", "/apps/nova/d/f2f4b145"], "one mint per scope, not per navigation")
  client.invalidate()
  await client.fetch("/api/apps/nova/discussions")
  page = "/"
  await client.fetch("/api/apps/nova/home")
  assert.deepEqual(mints.slice(2), ["/apps/nova", "/"], "invalidate clears both scopes")
})

test("only Nova's own route and its sub-routes count as Nova", () => {
  assert.equal(isNovaRoute("/apps/nova"), true)
  assert.equal(isNovaRoute("/apps/nova/d/abc"), true)
  assert.equal(isNovaRoute("/apps/novalike"), false)
  assert.equal(isNovaRoute("/"), false)
  assert.equal(isNovaRoute("/apps/codered/apps/nova"), false)
})

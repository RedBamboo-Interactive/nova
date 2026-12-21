import test, { mock } from "node:test"
import assert from "node:assert/strict"
import { installFakeDom } from "../test-support/fake-dom.ts"

const { container, document } = installFakeDom()
const React = await import("react")
const { createRoot } = await import("react-dom/client")
const { flushSync } = await import("react-dom")
const { useLeafBootHold, isLeafBootPending, resetLeafBootHolds, LEAF_BOOT_HOLD_TIMEOUT_MS } = await import("./leaf-boot-hold.ts")
const { createElement, StrictMode } = React

const html = document.documentElement as unknown as { dataset?: Record<string, string> }
const events: string[] = []
Object.assign(window, {
  dispatchEvent(event: CustomEvent<{ id: string }>) {
    events.push(`${event.type === "leaf:boot-hold" ? "hold" : "release"} ${event.detail.id}`)
    return true
  },
})

function Holder({ id, pending }: { id: string; pending: boolean }) {
  useLeafBootHold(id, pending)
  return null
}

function setup(curtain: string | undefined) {
  resetLeafBootHolds()
  events.length = 0
  html.dataset = curtain === undefined ? {} : { leafBoot: curtain }
  const root = createRoot(container)
  const render = (element: React.ReactElement) => flushSync(() => root.render(element))
  return { root, render }
}

const microtasks = () => new Promise<void>(resolve => queueMicrotask(resolve))

test("isLeafBootPending reads the curtain attribute", () => {
  html.dataset = {}
  assert.equal(isLeafBootPending(), false)
  html.dataset = { leafBoot: "pending" }
  assert.equal(isLeafBootPending(), true)
  html.dataset = { leafBoot: "done" }
  assert.equal(isLeafBootPending(), false)
  delete html.dataset
  assert.equal(isLeafBootPending(), false)
})

test("holds from the mounting commit and releases once ready", async () => {
  const { root, render } = setup("pending")
  render(createElement(Holder, { id: "nova:home", pending: true }))
  assert.deepEqual(events, ["hold nova:home"])
  render(createElement(Holder, { id: "nova:home", pending: true }))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home"])
  render(createElement(Holder, { id: "nova:home", pending: false }))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home", "release nova:home"])
  // Ready is final for this mount: pending again never re-holds.
  render(createElement(Holder, { id: "nova:home", pending: true }))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home", "release nova:home"])
  root.unmount()
  await microtasks()
  assert.deepEqual(events, ["hold nova:home", "release nova:home"])
})

test("does not hold when already ready at mount", async () => {
  const { root, render } = setup("pending")
  render(createElement(Holder, { id: "nova:home", pending: false }))
  render(createElement(Holder, { id: "nova:home", pending: true }))
  await microtasks()
  assert.deepEqual(events, [])
  root.unmount()
})

test("releases on unmount", async () => {
  const { root, render } = setup("pending")
  render(createElement(Holder, { id: "nova:app", pending: true }))
  root.unmount()
  await microtasks()
  assert.deepEqual(events, ["hold nova:app", "release nova:app"])
})

test("releases after the local timeout even while still pending", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] })
  try {
    const { root, render } = setup("pending")
    render(createElement(Holder, { id: "nova:app", pending: true }))
    mock.timers.tick(LEAF_BOOT_HOLD_TIMEOUT_MS - 1)
    await microtasks()
    assert.deepEqual(events, ["hold nova:app"])
    mock.timers.tick(1)
    await microtasks()
    assert.deepEqual(events, ["hold nova:app", "release nova:app"])
    // A later re-render or unmount sends nothing more.
    render(createElement(Holder, { id: "nova:app", pending: true }))
    root.unmount()
    await microtasks()
    assert.deepEqual(events, ["hold nova:app", "release nova:app"])
  } finally {
    mock.timers.reset()
  }
})

test("is a no-op on a shell without the curtain, or after it lifted", async () => {
  for (const curtain of [undefined, "done"]) {
    const { root, render } = setup(curtain)
    render(createElement(Holder, { id: "nova:home", pending: true }))
    render(createElement(Holder, { id: "nova:home", pending: false }))
    root.unmount()
    await microtasks()
    assert.deepEqual(events, [], `curtain ${curtain}`)
  }
})

test("StrictMode's double effects send one hold and no early release", async () => {
  const { root, render } = setup("pending")
  render(createElement(StrictMode, null, createElement(Holder, { id: "nova:home", pending: true })))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home"])
  render(createElement(StrictMode, null, createElement(Holder, { id: "nova:home", pending: false })))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home", "release nova:home"])
  root.unmount()
})

test("two holders of one id share a single shell hold", async () => {
  const { root, render } = setup("pending")
  const both = (first: boolean, second: boolean) => createElement("div", null,
    createElement(Holder, { key: "a", id: "nova:home", pending: first }),
    createElement(Holder, { key: "b", id: "nova:home", pending: second }))
  render(both(true, true))
  render(both(false, true))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home"])
  render(both(false, false))
  await microtasks()
  assert.deepEqual(events, ["hold nova:home", "release nova:home"])
  root.unmount()
})

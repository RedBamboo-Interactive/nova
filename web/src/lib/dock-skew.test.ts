import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { chooseHook, inertDockDragSource } from "./dock-skew.ts"

test("a host that has the hook gets it; a missing or broken export gets the inert stand-in", () => {
  const real = () => () => {}
  assert.deepEqual(chooseHook(real, inertDockDragSource), { hook: real, available: true })
  // Module federation gives undefined for an export the host's package does not have.
  assert.deepEqual(chooseHook(undefined, inertDockDragSource), { hook: inertDockDragSource, available: false })
  assert.deepEqual(chooseHook(null, inertDockDragSource), { hook: inertDockDragSource, available: false })
  assert.deepEqual(chooseHook({}, inertDockDragSource), { hook: inertDockDragSource, available: false })
})

test("the stand-in never starts a drag", () => {
  const start = inertDockDragSource({ onDrop: () => { throw new Error("dropped") } })
  assert.equal(typeof start, "function")
  assert.equal(start({} as never, { panelId: "nova:anchor:0", title: "t" }), undefined)
  // The same handler every render: nothing for a memoised row to re-render for.
  assert.equal(inertDockDragSource(), start)
})

test("ChatView chooses the drag source once at module scope and turns anchors off without it", () => {
  const source = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  const component = source.indexOf("export function ChatView(")
  // Chosen once, at module scope, in the module the page and the panes service both import.
  const choice = readFileSync(new URL("../hooks/anchor-drag-source.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(choice, /const anchorDragSource = chooseHook\(useDockDragSource, inertDockDragSource\)/)
  assert.match(source, /import \{ anchorsAvailable, useAnchorDragSource \} from "\.\.\/hooks\/anchor-drag-source"/)
  assert.match(source.slice(component), /= useAnchorDragSource\(\{/)
  assert.doesNotMatch(source.slice(component), /\buseDockDragSource\(/)
  assert.match(source, /const anchorsDocked = anchorsAvailable && dockEnabled/)
  assert.match(source, /anchorMenuState\(anchors\.slots, discussion\.id, anchorsAvailable\)/)
})

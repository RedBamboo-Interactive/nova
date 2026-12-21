import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { redLeafPageSource } from "./what-i-see-source.ts"

test("a chat in the overlay captures the RedLeaf page behind it, not the overlay", () => {
  const shellDocument = { title: "Code" } as unknown as Document
  const overlayDocument = { title: "Leaf Voice" } as unknown as Document
  const shell = { document: shellDocument } as unknown as Window
  const overlay = { document: overlayDocument } as unknown as Window
  const source = redLeafPageSource(shell, overlay)
  assert.equal(source.sourceWindow, shell)
  assert.equal(source.sourceDocument, shellDocument)
})

test("What I see captures and previews the shell's page, never the document it renders into", () => {
  const hook = readFileSync(new URL("../components/discussion/what-i-see.tsx", import.meta.url), "utf8")
  const captures = hook.match(/captureVisibleAppContext\(redLeafPageSource\([^)]*\)\)/g) ?? []
  assert.equal(captures.length, 2)
  for (const call of captures) assert.equal(call, "captureVisibleAppContext(redLeafPageSource(window, environment.window))")
  assert.equal(hook.match(/captureVisibleAppContext\(/g)?.length, 2)
  assert.doesNotMatch(hook, /sourceDocument: (environment\.)?document/)
  assert.doesNotMatch(hook, /floating/)
})

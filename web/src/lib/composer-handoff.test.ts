import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { ComposerHandoffStore } from "./composer-handoff.ts"

test("a discussion's files are handed to its composer once", () => {
  const store = new ComposerHandoffStore()
  const files = [new File(["x"], "a.pdf")]
  store.put("one", files)
  assert.equal(store.take("two"), null)
  assert.equal(store.take("one"), files)
  assert.equal(store.take("one"), null)
})

test("the shared composer still has the paperclip input the files go through", () => {
  const composer = readFileSync(new URL("../../node_modules/@redbamboo/chat/src/components/composer.tsx", import.meta.url), "utf8")
  assert.match(composer, /<div data-slot="composer"/)
  // Exactly two file inputs: the image one names what it accepts, the paperclip's does not.
  const inputs = [...composer.matchAll(/<input\s[^]*?\/>/g)].map(match => match[0]).filter(input => input.includes('type="file"'))
  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs.filter(input => !input.includes("accept=")).map(input => /onChange=\{(\w+)\}/.exec(input)?.[1]), ["handleFileSelect"])
})

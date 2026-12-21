import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  PICKER_CACHE_KEY,
  applyUnlessTouched,
  getInitialAgentIndex,
  listChanged,
  loadPickerCache,
  orderAgentsByName,
  reconcileHighlightedAgentId,
  resolveDefaultProvider,
  resolveDefaultTier,
  savePickerCache,
  shouldAutoFocusNewDiscussionFilter,
} from "./new-discussion-picker.ts"
import type { AgentInfo } from "./types.ts"

const pickerSource = readFileSync(new URL("../components/new-discussion-picker.tsx", import.meta.url), "utf8")

function agent(id: string, name: string): AgentInfo {
  return {
    id,
    slug: name.toLowerCase(),
    name,
    description: null,
    avatarUrl: "",
  }
}

function ownerWindow(primaryPointerIsCoarse: boolean): Window {
  return {
    matchMedia: (query: string) => ({
      matches: query === "(pointer: coarse)" && primaryPointerIsCoarse,
    }),
  } as Window
}

test("orders agents alphabetically without mutating the API response", () => {
  const response = [agent("gemma", "Gemma"), agent("nova", "Nova"), agent("axl", "Axl")]

  const ordered = orderAgentsByName(response)

  assert.deepEqual(ordered.map(item => item.name), ["Axl", "Gemma", "Nova"])
  assert.deepEqual(response.map(item => item.name), ["Gemma", "Nova", "Axl"])
})

test("preselects the last used agent inside the alphabetical list", () => {
  const agents = orderAgentsByName([
    agent("gemma", "Gemma"),
    agent("nova", "Nova"),
    agent("axl", "Axl"),
  ])

  assert.equal(getInitialAgentIndex(agents, "nova"), 2)
  assert.equal(getInitialAgentIndex(agents, "missing"), 0)
  assert.equal(getInitialAgentIndex(agents, null), 0)
})

test("a background refresh preserves a valid selection made while loading", () => {
  const agents = orderAgentsByName([
    agent("gemma", "Gemma"),
    agent("nova", "Nova"),
    agent("axl", "Axl"),
  ])

  assert.equal(reconcileHighlightedAgentId(agents, "gemma", "nova"), "gemma")
  assert.equal(reconcileHighlightedAgentId(agents, "missing", "nova"), "nova")
  assert.equal(reconcileHighlightedAgentId(agents, null, "missing"), "axl")
})

test("autofocuses the Agent filter only for fine primary pointers", () => {
  assert.equal(shouldAutoFocusNewDiscussionFilter(ownerWindow(false)), true)
  assert.equal(shouldAutoFocusNewDiscussionFilter(ownerWindow(true)), false)
  assert.equal(shouldAutoFocusNewDiscussionFilter({} as Window), true)
})

test("the picker follows the command palette interior language", () => {
  assert.match(pickerSource, /<DialogHeader>/)
  assert.match(pickerSource, /<DialogDescription>/)
  assert.match(pickerSource, /data-slot="new-discussion-search"/)
  assert.match(pickerSource, /<DialogSearchField>/)
  assert.match(pickerSource, /initialFocus=\{autoFocusFilter \? undefined : dialogRef\}/)
  assert.match(pickerSource, /autoFocus=\{autoFocusFilter\}/)
  assert.match(pickerSource, /if \(open && agents\.length > 1 && autoFocusFilter\) filterRef\.current\?\.focus\(\)/)
  assert.match(pickerSource, /data-slot="new-discussion-agent-item"/)
  assert.match(pickerSource, /w-full rounded-lg px-3 py-2\.5/)
  assert.doesNotMatch(pickerSource, /border-b border-border-subtle last:border-b-0/)
  assert.doesNotMatch(pickerSource, /bg-surface-deep border border-border-subtle/)
})

const tiers = [
  { slug: "fast", isDefault: false },
  { slug: "standard", isDefault: true },
]
const providers = [
  { slug: "a", isDefault: false },
  { slug: "b", isDefault: true },
]

test("resolveDefaultTier prefers a valid agent tier, then the default, then the first", () => {
  assert.equal(resolveDefaultTier(tiers, { qualityTier: "fast" }), "fast")
  assert.equal(resolveDefaultTier(tiers, { qualityTier: "gone" }), "standard")
  assert.equal(resolveDefaultTier(tiers, undefined), "standard")
  assert.equal(resolveDefaultTier([{ slug: "x", isDefault: false }], undefined), "x")
  assert.equal(resolveDefaultTier([], { qualityTier: "fast" }), "")
})

test("resolveDefaultProvider prefers a valid agent provider, then the default, else none", () => {
  assert.equal(resolveDefaultProvider(providers, { provider: "a" }), "a")
  assert.equal(resolveDefaultProvider(providers, { provider: "gone" }), "b")
  assert.equal(resolveDefaultProvider(providers, undefined), "b")
  assert.equal(resolveDefaultProvider([{ slug: "a", isDefault: false }], undefined), undefined)
  assert.equal(resolveDefaultProvider([], { provider: "a" }), undefined)
})

test("tiers and providers resolve independently of each other and of the agents list", () => {
  assert.equal(resolveDefaultTier(tiers, undefined), "standard")
  assert.equal(resolveDefaultProvider([], undefined), undefined)
})

test("applyUnlessTouched keeps the user's choice and otherwise follows the default", () => {
  assert.equal(applyUnlessTouched("mine", "default", true), "mine")
  assert.equal(applyUnlessTouched("", "default", false), "default")
})

test("picker cache round-trips and tolerates missing, corrupt or throwing storage", () => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v) },
  }
  assert.deepEqual(loadPickerCache(storage), { tiers: [], providers: [], agents: [] })
  savePickerCache(storage, { tiers: [1], providers: [2], agents: [] })
  assert.deepEqual(loadPickerCache(storage), { tiers: [1], providers: [2], agents: [] })
  data.set(PICKER_CACHE_KEY, "{not json")
  assert.deepEqual(loadPickerCache(storage), { tiers: [], providers: [], agents: [] })
  data.set(PICKER_CACHE_KEY, JSON.stringify({ tiers: "x" }))
  assert.deepEqual(loadPickerCache(storage), { tiers: [], providers: [], agents: [] })
  assert.deepEqual(loadPickerCache(undefined), { tiers: [], providers: [], agents: [] })
  assert.doesNotThrow(() => savePickerCache({ setItem() { throw new Error("full") } }, { tiers: [], providers: [], agents: [] }))
})

test("listChanged detects real changes only", () => {
  assert.equal(listChanged([{ a: 1 }], [{ a: 1 }]), false)
  assert.equal(listChanged([{ a: 1 }], [{ a: 2 }]), true)
})

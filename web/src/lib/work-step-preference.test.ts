import assert from "node:assert/strict"
import { test } from "node:test"
import {
  keepWorkStepPreference, LEAF_INSTALLATION_ID_KEY, LEGACY_NOVA_DEVICE_ID_KEY, NOVA_SETTINGS_KEY,
} from "./work-step-preference.ts"

function browserStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    settings: () => JSON.parse(values.get(NOVA_SETTINGS_KEY)!),
  }
}

test("a fresh browser keeps its Pulse default after it acquires an installation ID", () => {
  const storage = browserStorage()
  keepWorkStepPreference(storage)
  assert.deepEqual(storage.settings(), { friezeDensity: "pulse" })
  storage.setItem(LEAF_INSTALLATION_ID_KEY, "new-installation")
  keepWorkStepPreference(storage)
  assert.deepEqual(storage.settings(), { friezeDensity: "pulse" })
})

test("a returning browser keeps every explicit Work steps preference and its other settings", () => {
  for (const friezeDensity of ["detailed", "quiet", "minimal", "pulse", null]) {
    const saved = JSON.stringify({ showAvatar: false, friezeDensity })
    const storage = browserStorage({ [NOVA_SETTINGS_KEY]: saved })
    keepWorkStepPreference(storage)
    assert.equal(storage.getItem(NOVA_SETTINGS_KEY), saved)
  }
})

test("a returning browser without a saved mode keeps the previous Detailed default", () => {
  for (const key of [LEAF_INSTALLATION_ID_KEY, LEGACY_NOVA_DEVICE_ID_KEY]) {
    const storage = browserStorage({ [key]: "returning-installation" })
    keepWorkStepPreference(storage)
    assert.deepEqual(storage.settings(), { friezeDensity: "detailed" })
  }
  const legacy = browserStorage({ [NOVA_SETTINGS_KEY]: '{"showAvatar":false}' })
  keepWorkStepPreference(legacy)
  assert.deepEqual(legacy.settings(), { showAvatar: false, friezeDensity: "detailed" })

  const malformed = browserStorage({ [NOVA_SETTINGS_KEY]: "invalid JSON" })
  keepWorkStepPreference(malformed)
  assert.deepEqual(malformed.settings(), { friezeDensity: "detailed" })
})

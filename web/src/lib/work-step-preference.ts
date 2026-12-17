export const NOVA_SETTINGS_KEY = "nova_settings"
export const LEAF_INSTALLATION_ID_KEY = "leaf:installation-id"
export const LEGACY_NOVA_DEVICE_ID_KEY = "nova-device-id"
export const DEFAULT_WORK_STEPS = "pulse"

/** Pin the old implicit default for returning browsers and the new one for first use. */
export function keepWorkStepPreference(storage: Pick<Storage, "getItem" | "setItem">): void {
  const raw = storage.getItem(NOVA_SETTINGS_KEY)
  let saved: Record<string, unknown> = {}
  if (raw !== null) {
    try {
      const value: unknown = JSON.parse(raw)
      if (value && typeof value === "object" && !Array.isArray(value)) saved = value as Record<string, unknown>
    } catch {
      // An unreadable record still identifies a returning browser.
    }
  }
  if ("friezeDensity" in saved) return

  const returning = raw !== null || storage.getItem(LEAF_INSTALLATION_ID_KEY) !== null
    || storage.getItem(LEGACY_NOVA_DEVICE_ID_KEY) !== null
  storage.setItem(NOVA_SETTINGS_KEY, JSON.stringify({
    ...saved,
    friezeDensity: returning ? "detailed" : DEFAULT_WORK_STEPS,
  }))
}

// Both the settings store and the API import this module, so migration runs
// before the store reads defaults or the API assigns a first installation ID.
try {
  if (typeof localStorage !== "undefined") keepWorkStepPreference(localStorage)
} catch {
  // Storage can be disabled in embedded browsers.
}

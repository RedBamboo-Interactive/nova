import { createExecutionTokenClient } from "@redbamboo/utility"
import { LEAF_INSTALLATION_ID_KEY, LEGACY_NOVA_DEVICE_ID_KEY } from "./work-step-preference"
import { createRouteScopedExecutionClient } from "./route-scoped-execution"

const BASE = ""
// Nova's route and the shell services on other pages hold separate tokens; see route-scoped-execution.
export const novaExecution = createRouteScopedExecutionClient("nova", createExecutionTokenClient,
  () => globalThis.location?.pathname ?? "")

function getDeviceId(): string {
  let id = localStorage.getItem(LEAF_INSTALLATION_ID_KEY) ?? localStorage.getItem(LEGACY_NOVA_DEVICE_ID_KEY)
  if (!id) {
    id = crypto.randomUUID()
  }
  localStorage.setItem(LEAF_INSTALLATION_ID_KEY, id)
  return id
}

const _deviceId = typeof localStorage !== "undefined" ? getDeviceId() : null

/**
 * Carries the HTTP status and the server's machine-readable `error` code
 * alongside the message. Callers that need to tell one failure from another —
 * e.g. a 409 `request_not_pending`, which is an expected race rather than a
 * problem to surface — can branch on those instead of matching on prose.
 */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
    this.name = "ApiError"
  }
}

async function request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>, signal?: AbortSignal, keepalive?: boolean): Promise<T> {
  const headers: Record<string, string> = { ...extraHeaders }
  if (body) headers["Content-Type"] = "application/json"
  if (_deviceId) headers["X-Leaf-Installation-Id"] = _deviceId
  const res = await novaExecution.fetch(`${BASE}${path}`, {
    method,
    signal,
    keepalive,
    credentials: "include",
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    // Prefer the server's human-readable message while preserving its stable
    // machine code for callers that need to branch on the failure.
    throw new ApiError(res.status, err.error ?? "", err.message ?? err.error ?? res.statusText)
  }
  return res.json() as Promise<T>
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>("GET", path, undefined, undefined, signal),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>("POST", path, body, undefined, signal),
  postKeepAlive: <T>(path: string) => request<T>("POST", path, undefined, undefined, undefined, true),
  postWithHeaders: <T>(path: string, body: unknown, headers: Record<string, string>) =>
    request<T>("POST", path, body, headers),
  put: <T>(path: string, body?: unknown) => request<T>("PUT", path, body),
  putWithHeaders: <T>(path: string, body: unknown, headers: Record<string, string>) =>
    request<T>("PUT", path, body, headers),
  patch: <T>(path: string, body?: unknown) => request<T>("PATCH", path, body),
  delete: <T>(path: string) => request<T>("DELETE", path),
}

import type { ModelDigest, ModelDigestClient } from "@redbamboo/chat"
import { api } from "./api"

/**
 * Rank, score and price per (provider × quality tier), live from RedCompute. One stable object, so
 * the shared hook loads once per opening. A 404 or any failure rejects, and the UI shows no digest.
 */
export const modelDigestClient: ModelDigestClient = {
  load: signal => api.get<ModelDigest>("/ai-session/model-digest", signal),
}

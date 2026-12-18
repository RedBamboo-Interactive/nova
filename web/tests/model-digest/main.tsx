import { createRoot } from "react-dom/client"
import { SessionInfoButton, type SessionInferenceSettingsClient, type SessionStats } from "@redbamboo/chat"
import { api } from "../../src/lib/api"
import { modelDigestClient } from "../../src/lib/model-digest"
import { NewDiscussionPicker } from "../../src/components/new-discussion-picker"
import "./fixture.css"

// Nova's real new-discussion picker and its real model digest client, over the network: run.cjs
// answers every request (quality modes, configured providers, agents, and GET /ai-session/model-digest
// from the Packages fixture, or a 404). Nothing here mocks the API module.
// ?view=picker: the picker, open.
// ?view=info: the Info button with the session info props ChatView builds (options, inference
//   settings client, model digest client), opening on Settings.
const view = new URLSearchParams(location.search).get("view") ?? "picker"
declare global { interface Window { __selected: unknown[] } }
window.__selected = []

interface QualityTierInfo { slug: string; label: string; color?: string; icon?: string }
interface ProviderInfo { slug: string; name: string; backend: string; icon?: string; iconSvgPath?: string; color?: string }

// As ChatView.
const inferenceSettingsClient: SessionInferenceSettingsClient = {
  load: sessionId => api.get(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`),
  set: (sessionId, change) => api.put(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`, change),
}

async function info() {
  const [{ tiers }, providers] = await Promise.all([
    api.get<{ tiers: QualityTierInfo[] }>("/ai-session/quality-modes"),
    api.get<ProviderInfo[]>("/ai-session/providers/configured"),
  ])
  const stats = {
    sessionId: "session-1", name: "API Probe: benchlm.ai Endpoints", provider: "claude-code", providerEntity: "anthropic-direct",
    model: "claude-opus-5-5", status: "active", qualityTier: "deep", accessLevel: "auto",
    supportedAccessLevels: ["plan", "ask", "auto", "full"],
  } as SessionStats
  return (
    <div className="p-6">
      <SessionInfoButton
        stats={stats}
        messages={[]}
        agent={{ id: "nova", name: "Nova" }}
        // The options exactly as ChatView maps them.
        qualityTierOptions={tiers.map(t => ({ value: t.slug, label: t.label, color: t.color, icon: t.icon }))}
        providerOptions={providers.map(p => ({
          value: p.slug, aliases: [p.backend], label: p.name, color: p.color, icon: p.icon, iconSvgPath: p.iconSvgPath,
        }))}
        node={{ name: "Leaf PC", icon: "ph-bold ph-desktop-tower" }}
        initialTab="settings"
        inferenceSettingsClient={inferenceSettingsClient}
        modelDigestClient={modelDigestClient}
      />
    </div>
  )
}

const root = createRoot(document.getElementById("root")!)
if (view === "info") info().then(element => root.render(element))
else root.render(
  <NewDiscussionPicker open onClose={() => {}}
    onSelect={(...args) => { window.__selected.push(args) }} />,
)

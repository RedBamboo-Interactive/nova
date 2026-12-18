import { useState } from "react"
import { createRoot } from "react-dom/client"
import { SessionInfoButton, type SessionStats } from "@redbamboo/chat"
import { api } from "../../src/lib/api"
import { modelDigestClient } from "../../src/lib/model-digest"
import { useDiscussionUsage } from "../../src/hooks/use-discussion-usage"
import "./fixture.css"

// Nova's real discussion usage hook and model digest client, over the network: run.cjs answers
// GET /api/apps/nova/discussions/discussion-1/usage (or fails it) and the model digest. The Info
// modal gets discussionUsage exactly as ChatView passes it: present while there is a discussion,
// undefined while loading, null on failure.

interface QualityTierInfo { slug: string; label: string; color?: string; icon?: string }
interface ProviderInfo { slug: string; name: string; backend: string; icon?: string; iconSvgPath?: string; color?: string }

const stats = {
  sessionId: "parent-session", name: "Plan the release", provider: "claude-code", providerEntity: "anthropic-direct",
  model: "claude-opus-5-5", status: "idle", qualityTier: "deep", costUsd: 12.4,
} as SessionStats

function Info({ tiers, providers }: { tiers: QualityTierInfo[]; providers: ProviderInfo[] }) {
  const [open, setOpen] = useState(false)
  const discussionUsage = useDiscussionUsage("discussion-1", stats.sessionId, open)
  return (
    <div className="p-6">
      <SessionInfoButton
        stats={stats}
        messages={[]}
        agent={{ id: "nova", name: "Nova" }}
        qualityTierOptions={tiers.map(t => ({ value: t.slug, label: t.label, color: t.color, icon: t.icon }))}
        providerOptions={providers.map(p => ({
          value: p.slug, aliases: [p.backend], label: p.name, color: p.color, icon: p.icon, iconSvgPath: p.iconSvgPath,
        }))}
        open={open}
        onOpenChange={setOpen}
        initialTab="usage"
        modelDigestClient={modelDigestClient}
        discussionUsage={discussionUsage}
      />
    </div>
  )
}

Promise.all([
  api.get<{ tiers: QualityTierInfo[] }>("/ai-session/quality-modes"),
  api.get<ProviderInfo[]>("/ai-session/providers/configured"),
]).then(([{ tiers }, providers]) =>
  createRoot(document.getElementById("root")!).render(<Info tiers={tiers} providers={providers} />))

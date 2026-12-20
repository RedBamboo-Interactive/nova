import { createElement, Fragment } from "react"
import type { LeafAppPlugin } from "@redbamboo/utility"
import { HomeAgentSettings } from "./components/home-agent-settings"
import { HomeConversation, HomeDashboard } from "./components/home-dashboard"
import { NovaApp } from "./App"
import { NovaAnchorsService } from "./components/nova-anchors"
import { VoiceCallService } from "./components/voice-call-service"
import { VoiceSessionSettingsPanel } from "./components/voice-call-settings"
import { NovaSettingsPanel } from "./components/NovaSettingsPanel"
import {
  FLOATING_NOVA_COMMAND_ID,
  FLOATING_NOVA_SHORTCUT,
  FLOATING_NOVA_SURFACE_ID,
  FloatingNovaService,
} from "./components/floating-nova-service"
import { getFloatingNovaSupport } from "./components/floating-nova-support"
import { runUiSurfaceAction } from "@redbamboo/utility"
import { ASK_NOVA_PROVIDERS } from "./lib/ask-nova-actions"

// Anchored panes render here, so they live where the shell mounts its services: in every app on a shell that
// mounts them inside the dock host, in Nova only (rendered by the page) on one that does not.
function NovaShellServices() {
  return createElement(Fragment, null, createElement(VoiceCallService), createElement(HomeDashboard), createElement(FloatingNovaService), createElement(NovaAnchorsService))
}

export const plugin: LeafAppPlugin = {
  id: "nova",
  Page: NovaApp,
  shellServices: { "floating-chat-controller": NovaShellServices },
  commands: getFloatingNovaSupport().supported ? [{
    id: FLOATING_NOVA_COMMAND_ID,
    label: "Float Nova",
    description: "Open or focus a compact Nova chat in a desktop always-on-top window.",
    group: "AI",
    shortcut: FLOATING_NOVA_SHORTCUT,
    keywords: ["nova", "floating", "overlay", "always on top", "picture in picture", "pip", "companion"],
    requiresUserActivation: true,
    targetSurfaceId: FLOATING_NOVA_SURFACE_ID,
    action: async () => { await runUiSurfaceAction(FLOATING_NOVA_SURFACE_ID, "open") },
  }] : [],
  settingsPanel: { Component: NovaSettingsPanel, sections: { home: HomeAgentSettings } },
  extensions: {
    "voice-settings": VoiceSessionSettingsPanel,
    "home-conversation": HomeConversation,
    "home-agent": () => createElement(HomeAgentSettings, { agentOnly: true }),
  },
  // "Ask Nova about this" on entities, images and selected text.
  contextMenu: { providers: ASK_NOVA_PROVIDERS },
}

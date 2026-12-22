import { createElement, Fragment } from "react"
import type { LeafAppPlugin } from "@redbamboo/utility"
import { HomeAgentSettings } from "./components/home-agent-settings"
import { HomeConversation, HomeDashboard } from "./components/home-dashboard"
import { NovaApp } from "./App"
import { NovaAnchorsService } from "./components/nova-anchors"
import { NovaAskService } from "./components/nova-ask"
import { VoiceCallService } from "./components/voice-call-service"
import { VoiceSessionSettingsPanel } from "./components/voice-call-settings"
import { NovaSettingsPanel } from "./components/NovaSettingsPanel"
import { ASK_NOVA_PROVIDERS } from "./lib/ask-nova-actions"

// Leaf Voice, the anchored panes and the dialog a page's Ask opens render here, so they live where the shell mounts its services: in every app
// on a shell that mounts them inside the dock host, in Nova only (rendered by the page) on one that does not.
function NovaShellServices() {
  return createElement(Fragment, null, createElement(VoiceCallService), createElement(HomeDashboard), createElement(NovaAnchorsService), createElement(NovaAskService))
}

export const plugin: LeafAppPlugin = {
  id: "nova",
  Page: NovaApp,
  // The id predates these services: it is the one the installed manifest activates, so it stays.
  shellServices: { "floating-chat-controller": NovaShellServices },
  settingsPanel: { Component: NovaSettingsPanel, sections: { home: HomeAgentSettings } },
  extensions: {
    "voice-settings": VoiceSessionSettingsPanel,
    "home-conversation": HomeConversation,
    "home-agent": () => createElement(HomeAgentSettings, { agentOnly: true }),
  },
  // "Ask Nova about this" on entities, images and selected text.
  contextMenu: { providers: ASK_NOVA_PROVIDERS },
}

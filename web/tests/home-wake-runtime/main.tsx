import { useState } from "react"
import { createRoot } from "react-dom/client"
import { VoiceHome } from "../../src/components/voice-home"

function Fixture() {
  const [enabled, set] = useState(false)
  return (
    <VoiceHome widget={{}} wakePreference={{ enabled, confirmed: true, set }} agentName="Nova" discussionName="LIVE"
      phase="ready" error={null} onStart={() => { document.title = "call" }}>{null}</VoiceHome>
  )
}

createRoot(document.getElementById("root")!).render(<Fixture />)

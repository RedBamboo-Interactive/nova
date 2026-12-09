export interface VoiceRelayPreflight {
  provider?: string
  relayTicket?: string
  iceServers?: RTCIceServer[]
  expiresAt?: string
}

// location.hostname is normalized by the URL parser, including IPv4 shorthand.
export function isRemoteVoiceOrigin(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return host !== "" && host !== "localhost" && !host.endsWith(".localhost")
    && host !== "[::1]" && host !== "::1"
    && !/^127(?:\.\d{1,3}){3}$/.test(host)
    && !/^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host)
}

export function voiceRelayConfig(preflight: VoiceRelayPreflight): RTCConfiguration | undefined {
  if (!preflight.relayTicket && preflight.provider && preflight.provider !== "voice-pipeline") return
  if (!preflight.relayTicket || !preflight.iceServers?.length || !preflight.expiresAt
    || !(Date.parse(preflight.expiresAt) > Date.now()))
    throw new Error("Remote Local Voice relay credentials are unavailable or expired. Try again.")
  return { iceServers: preflight.iceServers, iceTransportPolicy: "relay" }
}

export function hasRelayCandidate(sdp: string): boolean {
  return sdp.split(/\r?\n/).some(line => line.startsWith("a=candidate:") && /\styp relay(?:\s|$)/.test(line))
}

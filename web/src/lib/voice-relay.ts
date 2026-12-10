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

const ICE_GATHERING_TIMEOUT_MS = 10_000
const RELAY_CANDIDATE_GRACE_MS = 250

export function waitForIceGathering(
  pc: Pick<RTCPeerConnection, "localDescription" | "iceGatheringState" | "addEventListener" | "removeEventListener">,
  signal: AbortSignal,
  relay: boolean,
): Promise<string | undefined> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    let grace: ReturnType<typeof setTimeout> | undefined
    const deadline = setTimeout(() => check("deadline"), ICE_GATHERING_TIMEOUT_MS)

    function cleanup() {
      clearTimeout(deadline)
      clearTimeout(grace)
      pc.removeEventListener("icegatheringstatechange", onChange)
      if (relay) pc.removeEventListener("icecandidate", onChange)
      signal.removeEventListener("abort", onAbort)
    }

    function onAbort() {
      cleanup()
      reject(signal.reason)
    }

    function check(trigger: "change" | "grace" | "deadline") {
      if (signal.aborted) return onAbort()
      const sdp = pc.localDescription?.sdp
      const complete = pc.iceGatheringState === "complete"
      if (relay && sdp && hasRelayCandidate(sdp)) {
        if (complete || trigger !== "change") {
          cleanup()
          resolve(sdp)
        } else {
          // Give other transports a short, one-time window while keeping the original deadline.
          grace ??= setTimeout(() => check("grace"), RELAY_CANDIDATE_GRACE_MS)
        }
      } else if (complete || trigger === "deadline") {
        cleanup()
        if (complete && !relay) {
          resolve(sdp)
        } else {
          const elapsed = Math.round(performance.now() - startedAt)
          reject(new Error(relay
            ? (complete
              ? `Remote Local Voice finished gathering without a TURN relay candidate (${elapsed} ms).`
              : `Remote Local Voice timed out gathering a TURN relay candidate (${elapsed} ms).`)
            : "Voice connection timed out while gathering network candidates"))
        }
      }
    }

    function onChange() { check("change") }

    pc.addEventListener("icegatheringstatechange", onChange)
    if (relay) pc.addEventListener("icecandidate", onChange)
    signal.addEventListener("abort", onAbort, { once: true })
    onChange()
  })
}

# Leaf Voice and navigation

## Call ownership

Nova's voice call service owns the browser call for the lifetime of one
authenticated RedLeaf document. It mounts alongside Float through Nova's existing
`floating-chat-controller` shell registration, outside the app routes and on
clients with or without Document PiP. The shared registration lets a new bundle
work with the existing shell manifest during a source rebuild. The call service
owns one microphone stream, one WebRTC peer and data channel, one audio sink,
the wake lock, and one live caption projection. The call captures the authorized
discussion ID, Agent display identity and portrait when the user opens Voice.
Opening Voice is free. The **Call** button starts admission.

The selected app, route and discussion can change without changing that binding.
The discussion pane, shell call bar and Float are views over the service's
in-memory call state. They address controls to the service and never acquire
media. Nova composer dictation and Float's native push-to-talk lease yield while
the call reserves its microphone.

Nova's existing discussion-addressed endpoints authorize admission, voice
changes and close. They keep call transcripts, events, Agent identity,
delegation and signed provenance in the originating discussion and AI session.
RedCompute owns the provider session, durable turn boundaries and provider
expiry. Switching surfaces makes no admission or close request and does not
replay audio. Live captions use the same WebRTC events in every surface.

## Desktop

On a desktop with Float support, **Alt+V** and the discussion's **Voice**
action open the call panel directly in the always-on-top Float window.
**Call** starts the session from that panel. Float uses the same settings,
portrait, transcript, activity details and call controls as the in-app panel.
A supported call remains in Float as the user navigates RedLeaf. **Open call
discussion** opens the original chat with the call still in Float. Closing
an active call's window puts its controls in the Leaf header beside the shell
menu. Reopening from the header returns the same call to Float when available.
A new Voice Float requests a 576 × 1024 content area. The browser can constrain
the first size and restore a manually chosen size on reopening from the same tab.

When the browser lacks Document Picture-in-Picture or denies opening the
window, Nova uses its docked panel. On a narrow screen the in-app panel fills
the view. The portrait fills the panel through connection, then slides up
to reveal the shared Nova chat transcript. Regular Float chat keeps its own
shortcut, placement and discussion selection.

Switching tabs or desktop apps does not end a healthy call while its owning
RedLeaf document is alive. Closing, reloading or discarding that document ends
its media. Other browser documents cannot assume ownership of its transport.

## Mobile PWA

The call bar sits at the bottom of the RedLeaf shell, with safe-area padding.
App and discussion navigation preserves one call. Tapping the bar reopens the
portrait and live transcript in the originating discussion. **Minimize call**
returns to the prior route when it was opened from elsewhere. Mute and End are
always reachable in the bar.

When a mobile document is hidden, Leaf Voice immediately stops capture and
playback and requests the close of the exact provider leg. A still-loaded
document shows **Resume call** on return. The tap uses the previous selection
and mute state, acquires media again and starts one new leg in the same
discussion. Committed spoken rows remain available to the call view.
A reload or discarded document loses this in-memory resume affordance.
The mobile PWA depends on foreground browser microphone access.

## Call activity

A Luna handoff creates a square in the call transcript. For exact-turn Voice
Pipeline delegations, Nova correlates the call, delegation, authorized input
queue receipt and canonical Sol turn. While a handoff is pending, the shell
reads the call's private activity projection. Nova pages the compact transcript
within the matched turn, deduplicates by durable record ID and stops following
when it has collected the settled activity. The spoken captions and canonical
discussion history keep their existing paths.

The call uses the same thinking and tool squares, details, and navigation as
a regular Nova discussion. Session details are available on opening a square. A verified
written reply opens in its own square with formatted text and links. A cancelled
or unavailable result preserves any activity observed before it ended. A resumed
call keeps already displayed rows and follows only activity from the new leg.

## Lifecycle and recovery

- **End call** in the header or mobile row releases the active transport and
  dismisses the controls. **End call** in an expanded view keeps the transcript,
  activity and written replies there until the view closes.
  A new Call from the retained view uses a fresh transport in the original
  discussion. Page exit, logout and service disposal release media.
- An interrupted pending admission cannot attach its peer or revive a call.
  If its response arrives late, Nova closes that exact admitted ID. A subsequent
  admission waits for any previous local close or admission cleanup. Server
  admission also drains the existing discussion binding before reading history.
- A provider close clears the local media. A connection failure or disruption
  reports the degraded or error state instead of appearing healthy.
- Browser visibility policy, audio output selection and wake lock apply only to
  the shell owner. Provider and per-Agent voice choices continue through the
  existing validated Leaf Voice settings and admission contracts.
- The immersive view keeps focus within the call and retains the established
  Escape behavior. It uses the shared Leaf controls and reduced-motion styles.

## Verification

In a desktop and mobile browser run, start a call in discussion A and visit other
apps, sections and discussions. Assert that the same peer, mic, audio sink and
admission survive and that new speech is written once into A. Exercise desktop
Float open, window close, repop and Conversation, including the unsupported
fallback. Exercise phone minimize, visibility pause, resume, and explicit end.
Check that a pending successful admission cleaned up after End cannot show
controls or double-close the provider. Verify microphone release on shell
unmount and page exit. Use real installed phones for the OS suspend and audio
checks, independently of viewport emulation.

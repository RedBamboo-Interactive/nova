# Leaf Voice and navigation

## Call ownership

Nova's voice call service owns the browser call for the lifetime of one
authenticated RedLeaf document. It mounts with the anchored panes through Nova's
`floating-chat-controller` shell registration, outside the app routes. The id
predates the current services and is kept so a new bundle works with the shell
manifest already installed during a source rebuild. The call service
owns one microphone stream, one WebRTC peer and data channel, one audio sink,
the wake lock, and one live caption projection. The call captures the authorized
discussion ID, Agent display identity and portrait when the user opens Voice.
Opening Voice is free. The **Call** button starts admission.

The selected app, route and discussion can change without changing that binding.
The Leaf Voice dock panel, the discussion pane, Home and the shell call bar are
views over the service's in-memory call state. They address controls to the
service and never acquire media. Nova composer dictation yields while the call
reserves its microphone.

Nova's existing discussion-addressed endpoints authorize admission, voice
changes and close. They keep call transcripts, events, Agent identity,
delegation and signed provenance in the originating discussion and AI session.
RedCompute owns the provider session, durable turn boundaries and provider
expiry. Switching surfaces makes no admission or close request and does not
replay audio. Live captions use the same WebRTC events in every surface.

## Desktop

Where the shell docks (1024 px and wider), the call's full view is the
`nova:voice` dock panel, **Leaf Voice**: portrait, captions, the shared Nova chat
transcript with its activity squares, settings and controls. The shell service
renders it inside RedLeaf's dock, so it opens on the right beside the chat, can
be moved and docked like any panel, and stays up as the user navigates RedLeaf.
**Alt+V** and the discussion's **Voice** action commit the panel and, in the same
key press or click, pop it out as the dock overlay: the browser's one
always-on-top Document Picture-in-Picture window, shared by every dock panel.
**Call** starts the session from the panel. The panel's **Pop out call** button
and the grip's **Pop out as overlay** do the same later. **Dock back** and
closing the overlay window return the panel to its place in the dock. Moving
between the dock and the overlay moves the same mounted content, so the call
keeps its audio, captions and controls with no new admission.

Closing the panel while the call is talking minimises it to the call bar in the
Leaf header, as **Minimize call** does; before connecting, after End or on
failure it closes Voice. While the panel is in the overlay the header bar stays
in the main window, and its open action focuses the overlay. **Open call
discussion** opens the original chat in the main window. The overlay opens at
the size last left for the app's layout, else the panel's own.

When the browser lacks Document Picture-in-Picture, refuses the window or the
dock layout is locked, the panel stays docked. On a narrow screen there is no
dock: the in-app panel fills the view. The portrait fills the panel through
connection, then slides up to reveal the shared Nova chat transcript. An
anchored discussion pane is a dock panel too, so a chat pops out the same way.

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

The same agent can keep talking while a work session researches or acts on the
request. The call transcript shows actual work activity, spoken captions and
written replies. Nova correlates each work item with the call, its authorized
input queue receipt and the exact discussion turn. While work is pending, the
shell reads the call's private activity projection. Nova pages the matched
turn's compact transcript, deduplicates by durable record ID and stops
following when it has collected the settled activity.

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
Alt+V into the overlay, dock back, pop out from the grip, overlay close and
Conversation, including the unsupported fallback. Exercise phone minimize, visibility pause, resume, and explicit end.
Check that a pending successful admission cleaned up after End cannot show
controls or double-close the provider. Verify microphone release on shell
unmount and page exit. Use real installed phones for the OS suspend and audio
checks, independently of viewport emulation.

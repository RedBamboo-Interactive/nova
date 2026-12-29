# Nova (Leaf plugin)

AI companion chat for the Leaf kernel (RedLeaf) — multi-agent discussions,
delegation, and voice.

Nova exposes the `nova` capability and a declared `chat-avatar-overlay`
frontend slot. Optional experiences such as Outfits depend on that capability
and contribute UI through the slot without becoming part of Nova itself.

## Layout

- `plugin.json` — plugin manifest (id `nova`)
- `src/Leaf.Plugins.Nova/` — backend; references `Leaf.Sdk` only, never the kernel
- `web/` — frontend package `@redbamboo/plugin-nova` (exports a `LeafAppPlugin`)

## Leaf Voice

[Call navigation and lifecycle](docs/voice-mode-experience.md) describes the
shell call owner, desktop dock panel and overlay, mobile call bar, and verification.

[Avatar modes](docs/voice-visual-modes.md) covers adaptive LivePortrait expressions and the optional local renderer.

## Ask from any page

A page in any app opens a discussion about itself with one window event, `leaf:ask`.
[The contract](docs/ask-from-any-page.md) says what the page sends and what Nova does with it.

## Building

This repo is consumed directly through the machine-local Leaf workspace manifest.
`leaf.workspace.local.json` in the RedLeaf checkout, or the registered
`%LOCALAPPDATA%\RedLeaf\leaf.workspace.json`, maps the `nova` plugin to this
checkout's absolute path. RedLeaf loads the checkout in place; no junction or copied
plugin tree is involved. `rebuild.ps1` builds registered plugin backends and frontend
packages before staging the suite. To build Nova standalone, pass
`-p:LeafSdkProject=<path-to-Leaf.Sdk.csproj>`.

## Memory Dreaming continuation

On an existing Memory Dreaming Workflow, set `action_config.continueMemoryDreaming`
to `true` on its Codex `nova-session` node. Review the updated Workflow graph and verify the scheduled automation points to that Workflow. Keep the automation's overlap policy at
`forbid`, retries at zero, and its workflow time budget at least as long as the
node's configured timeout. The night’s schedule and Agent ownership come from that
same automation.

The node allows one continuation after reading back a partial receipt, a fresh
exact-range review, and the catalogue and harvest digests. Each pass gets its own
Compute child key and a durable receipt under the existing job artifact directory.
The terminal result requires the final receipt and matching contiguous cutoff.
A failed pass, a repeated checkpoint, or a second incomplete pass ends the run.

## Compact discussion history rollout

Stage the compact RedLeaf and Compute readers together with Nova's compact
history and field proxies. The Nova browser opts into `compact-v1` when the
Nova and Compute catalogs both advertise their compact page, arguments, and
result GET routes. It keeps the chosen profile through pagination and retries.
A stale cursor reloads the newest page in that profile. A missing route after
selection surfaces a compatibility error. Size and service failures retain
their own status. Explicit Markdown export and Share use the full authorized
transcript contract.

Coordinate compact live publication with the Chat, Nova, and Code bundle
rollout. Verify the Compute artifact scan and the shell's authenticated
discovery on the staged revision set before activation.

## Optional project grouping

The discussion-list ellipsis offers **Group by project**, off by default and saved
with the local display preferences. Nova groups the same open discussion rows and
supplies concise display labels without changing their canonical titles, selected
IDs, actions, read state or lifecycle. Archive browsing remains independent.

`GET /api/apps/nova/discussion-groups` reads the caller's cached projection;
`POST /api/apps/nova/discussion-groups/refresh` updates it through RedCompute's
configured Fast tier and verified tool-free stateless inference. The client does
this asynchronously on meaningful title/membership changes, not on activity or
streaming events. Only authorized, non-confidential open chat metadata enters the
bounded classifier. Projection snapshots live in Nova's per-user
`discussion-groups` record stream. The owner's Nova Agent supplies the provider,
whichever discussions are open. Reads recheck access, and results are rechecked
before persistence: a pass is kept when every discussion it saw is still eligible
with the same title, session and repositories, so new messages or new rows only
make it stale. Prior choices for still-eligible rows are offered to the model as
hints, never when a departed row cannot be verified closed. Invalid fields in the
model's answer are dropped individually. Model failures or quota notices keep the
ordinary list usable, are logged with their reason, and apply a two-minute server backoff. Existing artifacts provide lazy row
thumbnails; missing or unsupported images retain a small icon.

## Delegation recovery and verification

Authenticated next-message recovery preserves the current caller's app/user/Agent
identity and exact owner/provenance scope. It cannot override a manual stop.
Automatic Agent recovery uses fresh current authorization from RedLeaf.

Nova opts into durable prompt callbacks with explicit `promptMessageUid`, separate
from the logical HTTP `callbackId`. Legacy callbacks remain session-based.
Cancelled/superseded input reports that outcome and never completion. Definitively
rejected admission can remove its exact unaccepted preregistration through the
owner-authorized `/callback/unaccepted` operation; uncertain acceptance is retained.
Webhook delivery uses a bounded outbox with durable backoff and does not block input.

Delegation callers can optionally send `deploymentVerificationTarget: { service:
"redleaf" | "redcompute", runId: "<exact rebuild run>" }` to `POST
/api/apps/nova/delegate`. Nova forwards the typed target with the accepted prompt;
Compute waits for that exact canonical request and a consistent successful terminal
receipt before delivery. Pending, unknown, and failed targets remain visible in
delegation activity and Info. A newer deployment does not imply success or replacement
of an earlier one. Untyped delegation calls retain their existing behavior.
Explicit replacement uses the authenticated Compute endpoint `POST
/ai-session/sessions/{sessionId}/input-queue/{itemId}/supersede-verification`, with
`{ target: { service, runId }, replacement: { service, runId } }`. It cancels only
the matching never-delivered pending verification, retaining its terminal audit.
It neither admits a replacement prompt nor cancels ordinary queued work.

A continuation can send `delivery`: `after-current` (default), `steer-current` or
`interrupt-current`, forwarded verbatim to RedCompute's message admission. Unknown
values return 400 `invalid_delivery`; a new session accepts only `after-current`
(400 `delivery_requires_session`). Every attempt of the bounded retry reuses one
idempotency key and body, so a lost acknowledgement replays and never steers or
interrupts twice. The response's `delivery` object reports RedCompute's admission
record (`requested`, `effective`, `effectiveFinal`, `state`, `deliveryReason`, with
`demotionReason` as its first name, `inputsAhead`, `queueItemId`, `replayed`), and for
`interrupt-current` RedCompute's `turnInterrupted` and `interruptResult`. RedCompute
delivers `interrupt-current` ahead of older queued input.

Agent notes posted to another discussion through `/event` and server-originated
completion and reply callbacks default to `steer-current`. Self-notes default to
`after-current`. An explicit event delivery policy takes precedence. A steer returns
on durable admission. `deliveryReport` describes the admission snapshot, including
whether the effective policy is final. Read the discussion's
`/input-queue/{queueItemId}` for the settled result.

Completion callbacks carry RedCompute's `turnId`, `turnOutcome` and `interruptedBy`.
An interrupted turn becomes a `session-interrupted` event naming who interrupted it,
never a completion. A turn is de-duplicated on `turnId` (falling back to
`deliveredMessageUid` from older senders), so a steered prompt and the turn it joined
arrive once.

## Release candidate input

`release/producer-input.v1.json` defines the compact, channel-neutral release
producer. It intentionally blocks until the exact RedLeaf release-tool and
`Leaf.Sdk` commit pins are present. The current release tool resolves to RedLeaf
`9076a5791e79f368390ea4475c9c724a85ca6bea`; the SDK resolves to
`8a49a45cf4d80d354925d0c950b76a38b838486b`. It never signs trusted metadata.
The candidate derives only
`https://github.com/RedBamboo-Interactive/nova/releases/download/nova-unsigned-candidates/nova-<version>.leafpkg`.
The separate, serialized `nova-unsigned-candidates` prerelease bridge appends
only the candidate-ID-named unsigned descriptor and versioned `.leafpkg`, then
re-downloads and hashes both. It is unsigned acquisition plumbing, not a trust
boundary. Package staging is restricted to the manifest, published backend,
frontend `web/dist`, and declared application seeds/payload/provisioning; Nova
workspaces and user/private/generated state are excluded. From `web/`, use
`pnpm run typecheck`, `pnpm run build:pkg`, and `pnpm test` for the frontend
release checks.

## Before landing a web change

From `web/`, run `pnpm run typecheck`, `pnpm run build:pkg` and `pnpm test:local`.
`test:local` is `pnpm test` plus two browser tests that drive the real components
on their own local port: `tests/discussion-runtime` (when a discussion counts as
running, waiting or idle) and `tests/voice-session-runtime` (the call view, its
settings and the relay). It needs `REDLEAF_SCRATCH_DIR` and the Chromium that
Playwright installs. After a failure, its error and failed requests are kept there
in `*-failure-*.json`.

Keep browser tests out of `pnpm test`. The Nightly and the release workflow run
that command, on machines that may have no browser.

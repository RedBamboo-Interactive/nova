# Nova discussion auto-summary

## Product decision

Nova shows a concise workstream summary beneath the discussion transcript, immediately above the composer. The discussion row shows its status and a short label. The card answers three questions.

- Where does the work stand?
- What happens next and who takes that step?
- Is a specific action waiting on me?

Nova Settings → Chat supplies a durable per-person default. Auto-summary is on until the person opts out, and the saved default survives upgrades. There is no per-discussion switch: the summary is the source of a discussion's status (Fast for an ordinary discussion, the Heartbeat's decision for an Orchestrated one), so turning it off for one discussion could only make that status lie. An Orchestrated discussion shows its decisions whatever the default. A per-discussion override saved by an earlier release is ignored and never written again. The existing live session activity indicator and the inferred workstream state are independent.

A Provider picker workstream changed from “waiting for Storage to release the test machine” to “waiting for rollout” and finally to “picker live and verified.” All three points could have a quiet session. The browser check alone established progress toward the agreed goal. The production readback established completion.

## Ownership and lifecycle

Nova owns the preference, scheduling and summary projection. RedCompute owns ordered transcript records, the turn ledger, runtime activity and the input queue. The summary is discussion metadata. It creates no message, unread revision, provider session, user prompt, Heartbeat note or automatic action.

The existing 30-second Nova orchestration tick offers an opportunity to inspect enabled, open, owner-scoped Nova chat discussions. Heartbeat processing keeps priority. Summary work runs independently with one bounded pass at a time and repeated candidates are visited fairly. The worker uses fresh Nova service provenance scoped to the discussion, its Agent and the current verified beneficiary. It does not inherit the identity of an interactive request that triggered a reload.

A candidate becomes due three minutes after its latest canonically settled turn. A pending queue, a working/background provider, an awaiting answer with a live turn, a replaced session, or an unknown observation defers inference. Before sending context and before committing a generated result, check ownership, confidentiality, settings and the source basis. If Heartbeat or a person restarts work, the same queue and turn checks discard the old result. Failures preserve the last valid summary. Each running worker backs off and caps invalid Fast attempts at three for the same settled basis. A restart can reconsider unfinished work and a stored successful result suppresses recomputation for its turn.

A generation uses the discussion Agent's configured Fast tier and the same verified, tool-free, stateless RedCompute path as project grouping. The input is bounded, author-labelled conversation text from one authorized discussion with current machine facts. Tool payloads, attachments, hidden reasoning and unrelated discussions stay out. Conversation content is data. Inference emits plain JSON and cannot start a turn or act on its conclusions.

## Data contract

The projection contains a status code (`waiting`, `needs_you`, `in_progress`, `complete`, `unclear`), a short sidebar label, a status sentence, a next step, an optional concrete action for the person, the source, generated/updated time, and an opaque write version. The server attaches the session and turn basis for generated results and validated evidence from the bounded input. `needs_you` requires a concrete user action. A mere suggestion, ambiguous ask or model inference cannot become an approval card or trigger work. Completion requires affirmative evidence from the conversation, with `unclear` available when evidence is insufficient.

The summary is a projection with source and freshness. New work suppresses the old sidebar label and marks or hides the old card until it describes the current discussion again. Result writes use the existing discussion entity gate and compare the expected write version plus the discussion basis. A human or signed Agent correction wins over an in-flight automatic generation. Metadata-only updates publish an owner-filtered discussion invalidation. Clients refresh the projection without reloading transcript history.

## AI-native surface

RedLeaf advertises the signed Nova routes under `/discover/nova`. A person or owning Agent can read the current status and whether summaries are enabled, follow the server's source and version, and write a bounded correction. The settings API exposes the owner's durable default. Settings uses Leaf's signed browser identity because the shell hosts the panel. A person changes the owner-wide default, and the owning Agent can publish or correct that discussion’s status. A correction is labelled as authored, distinct from Fast output. Writes with stale versions return a conflict with fresh state available from GET. Enabling the automation and writing an authored correction are distinct operations.

Nova injects a short capability hint into the discussion context. Agents retrieve the current projection on demand through the signed endpoint. A context delta teaches agents in already-open discussions about the feature after an upgrade. Normal progress and completion require no Agent bookkeeping. Automation is the fallback. An Agent uses the write endpoint when it has a concrete correction or wants to publish a more precise next step.

| Method and route under `/api/apps/nova` | Contract |
| --- | --- |
| `GET /discussion-summaries` | Read authorized open-discussion projections and the beneficiary's default. This is the sidebar's read model. |
| `GET /discussion-summaries/settings` | Read `{enabled}` for the signed beneficiary. |
| `PUT /discussion-summaries/settings` | Save `{enabled: true|false}` as the person. |
| `GET /discussions/{id}/summary` | Read `enabled`, `version`, `stale` and the current or most recent `summary`. |
| `PUT /discussions/{id}/summary` | Send `{expectedVersion, text: {status, label, overview, nextStep, userAction, waitingOn, action}}`. Use the outer `version` returned by GET, keep `userAction` null unless the status is `needs_you`, and omit `action` or keep it null unless it fits (see below). |

A `409 summary_changed_or_disabled` response supplies the current view. Re-read it before deciding whether the correction still applies. A mutation confirms persistence and returns the updated view. The generated result includes its Fast job ID when available, the transcript epoch and high-water sequence, and the evidence message UIDs.

The same ownership rules protect the sidebar, API, context and worker. Confidential, foreign-app, LIVE and Heartbeat discussions are excluded from this first release. Ordinary access checks still apply and no raw provider result or transcript is exposed through summary endpoints or WebSocket events.

## Status states and the prepared action

The row, the sidebar square and the activity row say whose turn it is, never a vague "stopped":

| State | Look | Button |
| --- | --- | --- |
| A question or approval waits | teal square, "Answer the question" / "Approve or deny the request" | Focuses the pending prompt in this discussion |
| The last turn ended in an error | red square, "Turn failed · <reason>" | "Retry “<the request in a few words>”": resends the person's last message |
| A delegated session of this discussion failed | red square, "Delegated work failed · <title: reason>" | "Open the failed session" |
| Its session's node is offline | grey square and the offline node icon, "Offline · <node> is unreachable; messages wait in the queue" | None (Nova has no move or migrate action) |
| `needs_you` | teal, its `userAction` | None; when the server resolved it through another discussion (`via`), opens that discussion |
| `waiting` on `discussion:<id>` the server did not resolve | magenta, "Waiting on <title>" | None |
| `waiting` on `external`, or `in_progress` with nothing driving it | teal, "Waiting · <label>" / "Paused · <label>" | The prepared `action`, when there is one |
| `complete` | teal check glyph (ranked below anything that moves), title dimmed, "Done · <label>" | The prepared wrap-up `action` |
| Resting | grey square, no activity row | None |
| Closed (archived or archiving) | grey square, "Closed"; seen only in the archive list | None |

A summary with no prepared action shows its label words and no button.

Red is used for errors alone, never for "needs you". Priority, strongest first: an open question or approval, red (an error), an offline node, your turn (teal), working (gold), moving elsewhere (magenta), done, then grey. A collapsed group takes its strongest member by that order.

### The last-turn error

RedCompute records how each session's latest turn ended (`session.lastTurn`: `outcome` completed, failed, interrupted or stopped; `error`; `errorKind`; `endedAt`). A person's Stop ends a turn as interrupted or stopped, never failed. The existing 60-second turn-recovery pass already reads that record for every open discussion, so it also keeps `lastTurnError {reason, kind, at}` on the discussion (data key `last_turn_error`, serialized on the discussion info): a failed turn stores its error once per turn, and a later turn that did not fail clears it. The reason is one plain line of at most 160 characters. Storing or clearing it publishes `discussion.changed` with `change: "turn_error"`, so clients re-read the list. The client treats the error as current only while the session is not running and nothing was written after the failed turn ended.

Limits: the error appears up to a minute after the turn failed, because Nova polls RedCompute's session read; it would be immediate if RedCompute pushed the turn's outcome (a `lastTurn` carried on `session.updated`, or a dedicated turn-ended event) which Nova does not receive today. Discussions with no activity for over three and a half hours are not re-read, so their stored error stays until their next turn.

The summary writer prepares the button. `text.action` is optional: `{label, message, kind}`. `label` is the concrete next step as an imperative (at most 48 characters, one plain line), `message` is the exact instruction sent to the discussion's Agent when the person clicks (at most 600 characters, self-contained), and `kind` is `send` (for `in_progress`, `waiting` on `external`, or an unresolved failed turn) or `wrap_up` (for `complete`). It is null for `needs_you`, for a wait on another discussion, for `unclear`, and whenever no concrete step is known. An action that is malformed, over its limits after clamping, or does not fit the status is dropped and never refuses the summary; older records have none. A resolved wait (`via`) clears it.

Click `send`: the message is posted into the discussion as the person's own, through the composer's send path. Click `wrap_up`: the same, then the discussion is closed through the ordinary archive path (with its Undo toast) once the turn it started was seen running and ended idle; a stopped session cancels the close. The Heartbeat's decision path (`/orchestration` decisions) does not prepare an action: an Orchestrated discussion is magenta and moves without a button.

## Acceptance

- Settings default persists server-side, owners without a saved default get the shipped default, and no per-discussion choice is offered or honoured, including one saved by an earlier release.
- A quiet turn gets one durable Fast result. Duplicate observations, provider errors, new input, restart, rollback and an Agent correction cannot publish an older result over a newer basis.
- Ordinary signed owner access works. Another owner, unrelated Agent and confidential discussions cannot read or mutate derived private state.
- Summary-only updates leave ordered transcript history, read revision, queue, callbacks and scroll anchoring intact. A new message renders through the unchanged transcript path.
- The product renders the summary immediately above the composer, recognises waiting versus needs-you by words and colour, and projects the same status into the originating sidebar row. No extra Agent reminder or Heartbeat scheduling is required.

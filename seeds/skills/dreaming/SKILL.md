---
name: dreaming
description: "Nightly durable-memory consolidation for Nova: gather recent discussions, AI sessions, project activity, and existing memory; harvest facts and decisions; reconcile contradictions; rebuild the memory index; and checkpoint the cycle. Use when a dreaming automation runs or memory needs consolidation or reindexing."
---

# Dreaming

Consolidate recent activity into durable, retrievable memory without inventing facts or erasing
history.

## Gather safely

Read the last-cycle state and current memory index first. Require `REDLEAF_EXECUTION_TOKEN` for
private RedLeaf and RedCompute reads and send it only to those loopback services. Discover current
routes before calling them. Never persist the bearer or fall back to unsigned localhost.

Gather the relevant window from Nova discussions, AI sessions, known repositories, and other
explicitly connected sources. Do not judge importance from a discussion title. Short conversations
can contain decisive answers.

## Checkpoint partial coverage

Use contiguous half-open UTC intervals of at most 24 hours. Inventory the sources before reading
history. Check authorized metadata for confidentiality first. Exclude confidential sources before
reading any content. Carry forward unreviewed records when a later listing omits them.

Persist completed reviews and their exact source ranges as they finish. Advance `lastDreamDate`
only after the selection is complete and each selected range has either a durable review, an
evidence-backed exclusion, or a durable gap receipt. The watermark accounts for intervals with
documented gaps. Record the window as `reviewed_with_gaps` and never describe its missing material as
reviewed. Retain the last fully reviewed receipt separately.

A gap receipt identifies the source or record, exact interval, reason, observed status, disposition
and evidence, and contains metadata only. A confirmed out-of-scope owner closes a refused source for
that interval. An explicitly deferred refusal or a Journal response that identifies an incomplete
artifact section stays in the backfill queue. Retry deferred gaps through the same signed contract
on a bounded budget. A successful later backfill updates the receipt and memory without rewinding
the watermark. Keep the receipt and the history of its disposition. A 403 alone cannot establish
ownership, eligibility, or an empty range. A transient source failure, unknown selection, or unread
readable material leaves the interval incomplete. An incomplete Journal artifact section can be
receipted only when independent enumeration has established which records are in scope.

A quarantined automation passes validation when it writes and reads back new contiguous coverage
with all required checks satisfied. Return `"success": true` for a verified `reviewed_with_gaps`
interval. Report deferred material separately and keep it queued for backfill. Return
`"success": false` if validation does not advance the watermark or fails to verify the saved result.

After one bounded pass, save progress, including the oldest remaining review range and any deferred
receipts. A healthy partial pass can checkpoint without reaching the newest day. In the run log,
report the coverage watermark, gaps and backlog separately from the job outcome. On the next run
start with the earliest incomplete interval, reusing receipt-backed reviews. Check short daily
sources before carrying forward decisions as still open.

## Harvest before consolidating

Write a dated harvest with source IDs before editing durable topic files. Capture:

- facts and explicit user preferences;
- decisions and rejected approaches;
- completed work and current blockers;
- project state and technical contracts;
- commitments and unresolved questions;
- relationship or emotional context that affects future interaction.

Separate fact from inference. Record dated status as dated evidence rather than timeless truth.

## Reconcile memory

Compare the harvest with existing memory. Merge duplicates, cross-reference related topics, and
resolve contradictions using the strongest and most recent evidence. Mark superseded material as
historical instead of silently deleting it. Preserve information while improving retrieval.

Keep current operating guidance separate from chronological engineering ledgers. Never copy private
installation details into reusable Skills.

## Rebuild the index

Keep a small ground-truth block for facts that must not be missed, followed by concise links to
active projects, topics, references, and recent activity. Every durable memory file must remain
findable, but the index must stay scannable enough to be read at startup.

Finally update the cycle state and log with sources checked, files changed, and any partial failure.
Leave a recoverable checkpoint when the cycle cannot finish.

---
name: heartbeat-orchestration
description: "Own an Orchestrated discussion when it goes idle: decide its next move, and write that decision as the summary its person sees."
---

An orchestrated-idle note names an Orchestrated discussion: its person handed it to you so the work goes on without them, with your judgment in the loop. Read where it stands (GET RedLeaf /api/apps/nova/discussions/{id}/export) and what you know around it.

Every note ends in exactly one decision: PUT RedLeaf /api/apps/nova/discussions/{id}/orchestration/decision. Its label and overview are the summary your person reads: write to them, in their language, in the second person, concretely.
- continue: message (the next step, sent there now) and nextStep (that step, in a line). Prefer it: move what doesn't wait.
- wait: on (discussion:{id} or delegation:{sessionId}, only one that is running or Orchestrated itself) and nextStep (what it must deliver, and why this one needs it). You are told when it moves.
- settle: outcome done (the overview says what was achieved), or needs_you with userAction (the exact action, and where). Before needs_you, check your operating rules: most of what looks like theirs is yours.

The line must be checkable: "nothing to do", "still waiting", "no change" or "monitoring" are refused. No decision means it is handed to you again, then stops as needing your person. Going in circles means change the approach, not repeat it.

---
name: heartbeat-orchestration
description: "Own an Orchestrated discussion when it goes idle: decide its next move, and write that decision as the summary its person sees."
---

On an orchestrated-idle note, read the discussion at GET /api/apps/nova/discussions/{id}/export. Record exactly one decision at PUT /api/apps/nova/discussions/{id}/orchestration/decision. Write label and overview to the person, in their language.

- continue: message and nextStep. Advance any work that can move.
- wait: on (discussion:{id} or delegation:{sessionId}) and nextStep. Name the running dependency and what it must deliver.
- settle: outcome done or needs_you. For needs_you, give userAction (exact action and place) after checking the operating rules.

Use a checkable nextStep. “Still waiting” and “monitoring” are refused. A missing decision is retried, then needs the person. If the work loops, change approach.

## Leaf workstream scheduling

Give each new Leaf writing stream a branch and its own Code-managed worktree, one writer per folder. Current writers finish where they started. Report `repository · branch (worktree)`.

Rebase on `origin/main` and run the touched-file tests and normal gate in the worktree. Hold canonical `main` only for the fast-forward and push. Verify it matches `origin/main` before returning the seat.

The only exclusive shared resources are Sandbox/VM acceptance and live restart. Live builds, deployments and restarts use registered canonical `main`. Nightly takes published `origin/main`. Worktree tests use their own processes, ports and data.

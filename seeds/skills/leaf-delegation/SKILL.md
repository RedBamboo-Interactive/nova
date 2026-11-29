---
name: leaf-delegation
description: "Delegate bounded implementation or research to Leaf Code, verify the receiving workspace has the required Skills and context, and review results as Nova. Use when sending or reviewing delegated work, deciding whether to continue a session, or preparing a fresh handoff."
---

# Leaf delegation

Delegate work through Nova's product API to a persistent RedCompute session. This is a Leaf
capability, not the harness feature for spawning internal sub-agents. A rule that only restricts
internal sub-agents does not disable this API. Delegation is still a mutation: preserve the user's
scope and obtain any separate authority required for rebuilds, publication, destructive changes,
remote creation, or external communication.

## Nova owns the work

Keep product judgment, architecture, established decisions, and acceptance review with Nova. Delegate a bounded implementation or research task when the receiving session has the context needed to do it well. A separate session does not inherit this discussion, Nova's memory, identity instructions, or selected Skills merely because the response names Nova as its Agent.

For repository-backed delegation, Code resolves the registered checkout or the branch’s worktree as the working directory. The current delegate endpoint does not forward Agent instructions or selected Skill packages to that session. Supplying `agent` resolves attribution and workspace/provider defaults; it does not make the Agent workspace's Skills discoverable from a different repository. Do not invent a `skills`, `addDirs`, or `developerInstructions` request field: those are not in the delegate request contract.

## Decide whether to start fresh

Prefer a fresh Code session when the feature, milestone, or scope changes materially, even in
the same repository. Continue the existing session for focused review feedback, fixes, or
verification on the same bounded task while its context is still reliable. Repeated compaction
can degrade judgment and lose decisions. Rotate earlier if compactions accumulate or the worker
starts revisiting settled decisions, missing constraints, or repeating investigation.

At a handoff, review a checkpoint and confirm the previous worker has finished writing before
the next worker takes over the same checkout. Give the new session a concise, self-contained
brief with the current goal and scope, the checked-out revision and any uncommitted work,
decisions and constraints that still apply, what is done and verified, remaining work, and
acceptance criteria. Point to the exact files, symbols, commits, tests, and readable references
it needs. Keep any separate handoff in an authorized location the worker can read.

## Prepare the receiving session's Leaf knowledge

Before delegating Leaf work, inspect the canonical checkout's applicable instructions and available Skill packages. Resolve the selected Agent and its Skills through their authoritative entities or generated workspace projection. Verify actual availability; a Skill name in this prompt or the existence of a Skill entity does not establish that the worker can discover or read it.

Select only knowledge relevant to the task:

- Leaf architecture, API discovery, entities, signed identity, plugins, scratch and rebuild conventions: `red-suite`, or the installation's `leaf-foundations` and `leaf-engineering` packages when those are available. Read the current packages before passing them on.
- Chat, transcripts, streaming, conversation state or restart recovery: the installed chat-stability Skill, plus the relevant authoritative journal entry, protected invariant and regression risks. Resolve its referenced memory files from the owning Agent workspace; do not assume they exist in the source repository.
- Leaf UI implementation and acceptance: the installed `playwright-testing` Skill, with the real shell route and required user-visible behavior.
- RedCompute provider work: the installed `build-redcompute-provider` Skill and the current provider/session contracts.
- Other optional extensions: their owning Skill and installed contract when the task calls for them, rather than Nova's entire personal Skill set.

Include a short knowledge section in the delegated prompt. Give each required Skill's exact readable entrypoint and the relevant reference or journal paths, resolved for this installation. Explicitly tell the worker to read them before changing source. If a package cannot be read from the receiving environment, include its current authoritative instructions and necessary references in the prompt, within the task's authorized data scope. Never include raw credentials. If neither method provides the required knowledge, do the work directly or report the missing context; do not send an under-informed worker anyway.

Ask the worker to establish the checkout, loaded Skills/references, relevant decisions and integration ownership before edits. Review that evidence in its session output. Correct missing context before implementation. On continuation, refresh any required contract or reference that changed.

Never repair discovery by editing generated `AGENTS.md`, `CLAUDE.md`, `.agents/skills`, or `.claude/skills` files, or by copying private Nova memory into a repository. Agent/Skill entities own those projections. Automatic attachment of Skills to repository sessions requires a separately scoped product change; a prompt handoff is not proof that attachment exists.

## Route and identity

Use the installed Nova endpoint:

```text
POST http://127.0.0.1:18804/api/apps/nova/delegate
```

Require `REDLEAF_EXECUTION_TOKEN` and send it as a bearer only to trusted loopback RedLeaf or
RedCompute. Never retry without the token or forward it to another origin. Verify
`/auth/execution-context` when the accepted actor or beneficiary is in doubt.

Plugin-owned routes are not always listed by RedLeaf discovery. This packaged Skill is the route
contract; also verify that Nova and RedCompute are healthy. Code supplies the session UI, but
`navigate` is best effort and UI availability is separate from prompt delivery.

## Start repository-backed work

Resolve the intended checkout through active Repository entities. When Code is installed, its
canonical projection is:

```text
GET http://127.0.0.1:18804/api/apps/codered/repositories
```

Match the repository entity by identity or remote, not by a remembered machine path. Then send:

```json
{
  "repository": "<repository entity id or slug>",
  "prompt": "<bounded outcome and acceptance criteria>",
  "discussionId": "<current discussion id>",
  "qualityTier": "deep",
  "navigate": false
}
```

For Agent-initiated and background delegation, omit `navigate` or keep it `false`. Successful
delegation records a magenta marker in the requesting discussion; the user can open its detail and
navigate to the Code session from the client they are using. Never set `navigate: true` from an Agent
execution: delegation must not steal the active route on any connected Leaf client.

For non-repository work, `agent` may select the Agent workspace. `projectPath` is compatibility-only
and must exactly match an active Repository checkout. Creating a local repository, creating a remote
repository, and delegating work are separate operations.

Prefer the installation's abstract quality tier. Set `model` or `provider` only when the user names
one or verified provider-specific behavior is required. Do not send `dockerImage`; it is not part of
the delegate request.

## Work on a branch

For new Leaf implementation work, supply a dedicated `branch` and give its worktree one writer. Review and rebase there, then hold the canonical `main` checkout only for fast-forward and push after the touched-file tests and the normal repository gate pass. Canonical `main` supplies live builds, deploys and restarts, and Nightly uses published `origin/main`. Disposable worktree test hosts use their own processes, ports and data. Report `repository · branch (worktree)` and use Code’s dry-run remove after merge.

A new repository session can work on a branch instead of the repository's checkout. Add `branch`
(and, for a branch that does not exist yet, `base`) next to `repository`:

```json
{
  "repository": "<repository entity id or slug>",
  "branch": "laurent/outils-mj",
  "base": "main",
  "prompt": "<bounded outcome and acceptance criteria>",
  "discussionId": "<current discussion id>"
}
```

The branch is the user-facing and Agent-facing choice. A worktree is Code's storage mechanism, not
a second choice: the branch in the repository checkout uses that checkout, a branch already held by
an isolated workspace reuses it, and any other existing or new branch gets an isolated workspace.
Code's Start Session dialog follows this model: choose or create a branch, then Code resolves the
folder automatically. Worktrees remain visible in the Worktrees management screen because cleanup,
missing folders and ownership are folder concerns.

Nova asks Code to resolve the branch: an existing worktree is reused, a missing one is created at
`<checkout>.worktrees/<branch with "/" replaced by "-">` (from `base`, default the repository's
default branch), and a branch already checked out in the repository's own checkout uses the
checkout. The session starts in that folder. Never create worktrees yourself with `git worktree add`
or a provider's `--worktree` flag; Code owns them.

Rules:

- `branch` is for a **new session with `repository`**. With `sessionId` (a continuation keeps the
  folder it started in) or with `projectPath` the request is refused with 400
  (`branch_requires_new_session`, `branch_conflicts_with_project_path`); `base` without `branch`
  is 400 `base_requires_branch`.
- A repository can be **main-only**, meaning its sessions work in the checkout, never in branches
  or worktrees. Then `branch` is refused with 409 `main_only` and Code's message, and nothing is
  created. Do not retry with another branch; delegate without `branch`, or ask the user.
- If Code is not installed or not reachable the call fails with 503 `code_unavailable` before any
  session exists. A worktree git still records but whose folder is gone is 409 `worktree_missing`:
  ask the user to clean it up in Code.
- Without `branch` nothing changes: the session runs in the checkout.

The response and the delegation marker in the discussion add `branch` (what was asked for, else
`null`) and `worktreePath` (the worktree folder, `null` when the session runs in the repository
checkout). The marker text reads `… on <repository> · <branch> (worktree)`. Continuations keep the
session's original folder, so report them from the first response.

A discussion can also record the worktrees it works in, without moving its own folder. Attach with
`POST /api/apps/nova/discussions/{id}/worktrees` `{ "repository", "branch", "base"? }` (same
resolution and the same `main_only` / 503 rules; attaching twice changes nothing), detach with
`DELETE` on the same route and `{ "path" }` (it forgets the attachment and never removes the
worktree), and list with `GET`. Each turn's context then carries
`Working in worktree: <repository> · <branch> at <path>`, so edit files at that path.

## Continue existing work

For focused follow-up on the current task, send:

```json
{
  "sessionId": "<existing session id>",
  "prompt": "<focused feedback or verification on the current task>",
  "discussionId": "<current discussion id>"
}
```

Continuation resumes stopped or errored sessions when possible, sends one idempotent prompt, and
registers a fresh terminal callback.

`delivery` chooses how the prompt meets a turn that is already running. It uses RedCompute's values
exactly; anything else is refused with 400 `invalid_delivery`, never sent as another mode:

- `after-current` (default, "queue"): runs after the current turn and any input queued before it.
- `steer-current`: joins the running turn without stopping it. RedCompute demotes it to
  `after-current` (`deliveryReason: steer_unavailable`) when the session is starting, the provider
  or turn cannot be steered, or delivery is paused for maintenance. With no turn running it runs as
  the next turn (`effective: after-current`, `deliveryReason: no_active_turn`).
- `interrupt-current`: interrupts the running turn and is delivered next, ahead of prompts queued
  before it, which keep their order behind it. Nothing overtakes a prompt already being delivered
  or a failed one. During a maintenance drain the running turn is left to finish.

A new session has no turn to act on: only `after-current` is accepted there, and other values return
400 `delivery_requires_session`. Use `interrupt-current` for an urgent correction such as "stop
touching that repository"; queue ordinary follow-ups.

The response's `delivery` object reports what RedCompute recorded at admission: `requested`,
`effective` (the policy RedCompute holds now), `effectiveFinal` (false while a steer can still be
demoted), `state`, `deliveryReason` (`steer_unavailable` or `no_active_turn`; `demotionReason` is
the same value under its first name), `inputsAhead` (other prompts are delivered first),
`queueItemId` and `replayed`. `turnInterrupted` is `false` for queue and steer. For
`interrupt-current` it is `true` when a running turn accepted the interrupt; otherwise
`interruptResult` says why not (`not_active`, `maintenance`, `unsupported`, `not_found`, `error`).
A retry replays the first admission's result and never interrupts twice.

Server-originated completion and reply callbacks default to `steer-current` into the
receiving discussion. An Agent note posted to another discussion through `/event` has
the same default. Self-notes default to `after-current` and an explicit event policy
takes precedence. The event endpoint acknowledges a steer on durable admission.
Use its `deliveryReport` and `queueItemId` to distinguish a pending steer from its final
delivery through `GET /api/apps/nova/discussions/{id}/input-queue/{queueItemId}`.

The completion callback is always bound to this prompt. A steered prompt reports when the turn it
joined ends, and that turn arrives in the discussion once, not once per prompt it carried. The turn
an interrupt ended reports through its own registration as a `session-interrupted` event that names
who interrupted it ("interrupted by prompt … (interrupt-current)"); it never reads as completed. The
interrupting prompt then reports its own turn. A turn that finished before the interrupt landed is
an ordinary completion: the interrupt arrived too late to stop it.

## Verify delivery and completion

Treat the response fields independently. Delegation succeeded only when `promptSent` is `true`.
`callbackRegistered` proves notification wiring, not implementation quality. `delegationEventRecorded`
confirms that the requesting discussion received its semantic marker. A newly created session
whose prompt cannot be accepted is cleaned up by Nova.

With `discussionId`, terminal state produces a Nova session-complete event in that discussion.
Afterward, inspect the repository status and artifacts, read the exact RedCompute session when
needed, and verify tests plus real product behavior. Use concrete review feedback for revisions
to the current task. Apply the session selection guidance above before continuing.

Persistent Claude and Codex sessions can emit correlated questions. Treat pending questions as
control state and answer them through the session question route. One-shot inference closes input
after its prompt and cannot ask interactively.

## Prompt contract

Give the delegated session the concrete outcome, repository scope, verified required Skills and references, decisions already made,
acceptance behavior, required verification, dirty-worktree boundaries, and anything that must remain
untouched. Serialize work that can touch the same files, including when handing off to a fresh
session. Follow repository ownership rules for any parallel work.

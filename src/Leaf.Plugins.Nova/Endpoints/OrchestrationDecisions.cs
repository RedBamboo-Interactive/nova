using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace Leaf.Plugins.Nova.Endpoints;

/// <summary>
/// One decision on an Orchestrated discussion. <c>decision</c>: continue, wait or settle. <c>label</c> (at most 64
/// characters) and <c>overview</c> (one or two sentences, at most 240) are the summary its person sees. continue:
/// <c>message</c> (sent to the discussion now) and <c>nextStep</c> (that step, in a line). wait: <c>on</c>
/// (<c>discussion:&lt;id&gt;</c> or <c>delegation:&lt;sessionId&gt;</c>) and <c>nextStep</c> (what it must deliver and why
/// this one needs it). settle: <c>outcome</c> done (the overview says what was achieved) or needs_you, with
/// <c>userAction</c> (the exact action, and where).
/// </summary>
public sealed record OrchestrationDecisionRequest(string? Decision, string? Label, string? Overview, string? NextStep = null,
    string? UserAction = null, string? Message = null, string? On = null, string? Outcome = null);

/// <summary>
/// <c>PUT /discussions/{id}/orchestration/decision</c>: how a hand-off to the Heartbeat ends. The decision is the
/// discussion's summary (source agent) and its orchestration state, written together: continue (in_progress,
/// nextStep), wait on a discussion or delegation that is itself driven (waiting, waitingOn, nextStep), settle done
/// (complete, overview) or needs you (needs_you, userAction). Every decision carries one actionable line, and a vague
/// one is refused.
/// </summary>
public static class OrchestrationDecisions
{
    internal const int MaxLabel = 64;
    internal const int MaxOverview = 240;
    internal const int MaxLine = 200;
    internal const int MaxMessage = 20_000;
    /// <summary>Fewer letters and digits than this says nothing ("n/a", "none", "tbd").</summary>
    internal const int MinLineLetters = 8;

    /// <summary>Lines that only say nothing will happen. One of these with little else beside it is refused.</summary>
    internal static readonly string[] VaguePhrases =
    [
        "nothing to do", "nothing yet", "nothing new", "nothing", "no change", "no changes", "no action", "no further action",
        "still waiting", "keep waiting", "waiting", "wait and see", "monitoring", "keep monitoring", "monitor it", "monitor",
        "rien à faire", "rien de nouveau", "rien", "toujours en attente", "en attente", "attendre", "aucun changement",
        "pas de changement", "surveiller", "en surveillance", "à surveiller",
    ];

    private static readonly HashSet<string> Filler = new(StringComparer.Ordinal)
    {
        "it", "its", "for", "on", "the", "a", "an", "to", "and", "yet", "now", "just", "still", "keep", "we", "i", "is",
        "of", "this", "that", "so", "be", "will", "more", "until", "then", "here", "there", "at", "in",
        "de", "du", "la", "le", "les", "un", "une", "pour", "sur", "et", "encore", "on", "je", "il", "elle", "à", "en",
        "que", "qui", "ici",
    };

    private static readonly Regex NotWord = new(@"[^\p{L}\p{N}']+", RegexOptions.Compiled);

    /// <summary>
    /// True when <paramref name="line"/> says nothing actionable: too short to name anything, or a phrase from
    /// <see cref="VaguePhrases"/> with fewer than three words of substance beside it ("Still waiting on the build" is
    /// vague; "Waiting for PR 42's CI to pass before merging it" is not).
    /// </summary>
    public static bool IsVague(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return true;
        var text = line.Trim().ToLowerInvariant();
        if (text.Count(char.IsLetterOrDigit) < MinLineLetters) return true;
        var normalized = $" {NotWord.Replace(text, " ").Trim()} ";
        var found = false;
        foreach (var phrase in VaguePhrases.OrderByDescending(p => p.Length))
        {
            var padded = $" {phrase} ";
            if (!normalized.Contains(padded, StringComparison.Ordinal)) continue;
            found = true;
            while (normalized.Contains(padded, StringComparison.Ordinal)) normalized = normalized.Replace(padded, " ");
        }
        if (!found) return false;
        return normalized.Split(' ', StringSplitOptions.RemoveEmptyEntries).Count(word => !Filler.Contains(word)) < 3;
    }

    private static bool Line(string? value, int max)
        => !string.IsNullOrWhiteSpace(value) && value.Trim().Length <= max && !value.Any(char.IsControl);

    private static IResult Invalid(string message) => Results.BadRequest(new { error = "invalid_request", message });

    private static IResult VagueLine(string field) => Results.BadRequest(new
    {
        error = "vague_line", field,
        message = $"{field} must say something concrete its person can act on or check: the step, what is awaited and why, what was achieved, or the exact action and where. Lines like \"nothing to do\", \"still waiting\", \"no change\" or \"monitoring\" are refused.",
    });

    private static IResult NotDriven(string message) => Results.Conflict(new { error = "wait_target_not_driven", message });

    internal static async Task<IResult> DecideAsync(DiscussionRead discussion, OrchestrationDecisionRequest? request,
        HttpContext ctx, DiscussionStore store, EventInjector injector, DiscussionSummaries summaries,
        RedComputeClient? redCompute = null, DelegationActivity? delegations = null, TimeProvider? clock = null)
    {
        var ct = ctx.RequestAborted;
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return DiscussionEndpoints.AccessDenied(discussion);
        var subject = DiscussionSummaries.Subject(ctx);
        if (subject is null || !string.Equals(subject, discussion.OwnerId, StringComparison.OrdinalIgnoreCase)
            || !DiscussionAccessPolicy.CanManageDiscussionProjection(discussion, ctx))
            return Results.Json(new { error = "Forbidden" }, statusCode: 403);
        if (DiscussionStatus.IsClosed(discussion.Status)) return DiscussionEndpoints.Closed();
        if (!DiscussionOrchestration.IsActive(discussion))
            return Results.Conflict(new { error = "not_orchestrated", message = "This discussion is not Orchestrated." });

        if (request is null) return Invalid("a JSON body with decision, label and overview is required");
        if (!Line(request.Label, MaxLabel)) return Invalid($"label is required, one line of at most {MaxLabel} characters");
        if (!Line(request.Overview, MaxOverview))
            return Invalid($"overview is required, one or two sentences on one line, at most {MaxOverview} characters");
        var label = request.Label!.Trim();
        var overview = request.Overview!.Trim();
        var nextStep = request.NextStep?.Trim();
        var userAction = request.UserAction?.Trim();

        SummaryText text;
        string? waitTarget = null;
        switch (request.Decision)
        {
            case "continue":
                if (string.IsNullOrWhiteSpace(request.Message) || request.Message.Length > MaxMessage)
                    return Invalid($"continue sends message, the next step, to the discussion now (at most {MaxMessage} characters)");
                if (!Line(nextStep, MaxLine)) return Invalid($"continue needs nextStep: the step sent, one line of at most {MaxLine} characters");
                if (IsVague(nextStep)) return VagueLine("nextStep");
                text = new("in_progress", label, overview, nextStep, null);
                break;
            case "wait":
                if (!Line(nextStep, MaxLine))
                    return Invalid($"wait needs nextStep: what it waits for and why this discussion needs it, one line of at most {MaxLine} characters");
                if (IsVague(nextStep)) return VagueLine("nextStep");
                var on = request.On?.Trim();
                if (on is null || !(on.StartsWith(SummaryText.DiscussionPrefix, StringComparison.Ordinal)
                        && SummaryText.IsDiscussionId(on[SummaryText.DiscussionPrefix.Length..])
                    || on.StartsWith(DiscussionOrchestration.DelegationPrefix, StringComparison.Ordinal)
                        && on.Length is > 11 and <= 211 && !on.Any(char.IsControl)))
                    return Invalid("wait needs on: discussion:<id> or delegation:<sessionId>");
                if (await DrivenRefusalAsync(discussion, on, store, summaries, redCompute, delegations, ct) is { } refusal)
                    return NotDriven(refusal);
                waitTarget = on;
                text = new("waiting", label, overview, nextStep, null,
                    DiscussionOrchestration.WaitingDiscussion(on) is not null ? on : SummaryText.External);
                break;
            case "settle" when request.Outcome == "done":
                if (IsVague(overview)) return VagueLine("overview");
                text = new("complete", label, overview, null, null);
                break;
            case "settle" when request.Outcome == "needs_you":
                if (!Line(userAction, MaxLine))
                    return Invalid($"needs_you needs userAction: the exact action and where, one line of at most {MaxLine} characters");
                if (IsVague(userAction)) return VagueLine("userAction");
                text = new("needs_you", label, overview, null, userAction, SummaryText.You);
                break;
            case "settle":
                return Invalid("settle needs outcome: done or needs_you");
            default:
                return Invalid("decision must be continue, wait or settle");
        }
        if (!text.IsValid) return Invalid("the decision does not make a valid summary");

        var actor = DiscussionAccessPolicy.ReadSignedActor(ctx.User);
        var author = actor?.IsAgent == true ? actor.Id : subject;
        var by = actor?.IsAgent == true ? $"agent:{actor.Id}" : $"person:{subject}";
        var now = (clock ?? TimeProvider.System).GetUtcNow();
        var pending = discussion.Orchestration?.HandOffKey;

        if (request.Decision == "continue")
        {
            if (redCompute is not null
                && await SessionLevelGuard.RefuseUpwardAsync(ctx.User, discussion.SessionId, redCompute, ct) is { } upward)
                return upward;
            var stamped = await EventSender.ResolveAsync(ctx.User, store, discussion, ct);
            var source = stamped is not null ? EventSender.DefaultSource : DiscussionOrchestration.EventSource;
            var sent = await injector.InjectEventAsync(discussion, request.Message!, null, source, null, null, null, subject,
                pending is null ? null : $"orchestration-continue:{pending}", ct, stamped);
            await SentNote.RecordAsync(ctx.User, store, injector, discussion, request.Message!, sent.MessageUid,
                SentNote.Failed(sent.Delivery), subject, ct);
            if (sent.Delivery is not (EventDelivery.Delivered or EventDelivery.Queued or EventDelivery.Reused or EventDelivery.Held))
                return Results.Json(new
                {
                    error = sent.ErrorCode ?? "event_delivery_failed",
                    message = "The next step was not delivered, so nothing was decided: try again.",
                }, statusCode: StatusCodes.Status502BadGateway);
        }

        Func<OrchestrationState, OrchestrationState> change = request.Decision switch
        {
            // Its prompt already cancelled what was armed; a turn that settled since keeps its arm.
            "continue" => s => PendingArm(s.TurnKey) ? s.Unsettled() with { DueAt = null, TurnKey = null } : s.Unsettled(),
            "wait" => s => s.Unsettled() with
            {
                WaitingOn = waitTarget, WaitingSince = now,
                DueAt = now + DiscussionOrchestration.SafetyNet, TurnKey = DiscussionOrchestration.WaitPrefix + waitTarget,
            },
            _ => s => s.SettledFor(text.Status == "complete" ? OrchestrationState.Complete : OrchestrationState.NeedsYou, by, now),
        };
        var updated = await summaries.RecordAsync(discussion, text, author, change, ct);
        if (updated is null)
            return Results.Conflict(new { error = "not_orchestrated", message = "This discussion is no longer Orchestrated." });
        return Results.Ok(new
        {
            decision = request.Decision,
            discussion = DiscussionStore.ToInfo(updated),
            summary = DiscussionSummaries.View(updated, true),
        });
    }

    /// <summary>An arm that waited on the Heartbeat or on another discussion, which a decision resolves.</summary>
    private static bool PendingArm(string? turnKey)
        => DiscussionOrchestration.Is(turnKey, DiscussionOrchestration.DecisionPrefix)
            || DiscussionOrchestration.Is(turnKey, DiscussionOrchestration.RetryPrefix)
            || DiscussionOrchestration.Is(turnKey, DiscussionOrchestration.NoDecisionPrefix)
            || DiscussionOrchestration.Is(turnKey, DiscussionOrchestration.WaitPrefix)
            || DiscussionOrchestration.Is(turnKey, DiscussionOrchestration.WakePrefix);

    /// <summary>
    /// Why <paramref name="target"/> is not something this discussion can wait on, or null when it is: it must be
    /// driven, so that an event it already produces wakes this one. A discussion: the same person's, open, not this
    /// one and not waiting on this one, and either Orchestrated and ongoing (its turns and its settling wake it) or
    /// running now with Auto-summary on (its next summary wakes it). A delegation: one of this discussion's own,
    /// still outstanding (its completion wakes it).
    /// </summary>
    internal static async Task<string?> DrivenRefusalAsync(DiscussionRead discussion, string target, DiscussionStore store,
        DiscussionSummaries summaries, RedComputeClient? redCompute, DelegationActivity? delegations, CancellationToken ct)
    {
        if (DiscussionOrchestration.WaitingDiscussion(target) is { } id)
        {
            if (string.Equals(id, discussion.Id, StringComparison.OrdinalIgnoreCase)) return "A discussion cannot wait on itself.";
            var other = await store.GetAsync(id, ct);
            if (other is null || DiscussionStatus.IsClosed(other.Status)
                || !string.Equals(other.OwnerId, discussion.OwnerId, StringComparison.OrdinalIgnoreCase))
                return $"Discussion {id} is not one of its person's open discussions.";
            if (other.Orchestration?.WaitingOn == DiscussionOrchestration.Discussion(discussion.Id))
                return $"Discussion {id} already waits on this one: neither would ever move. Continue one of them, or settle.";
            if (DiscussionOrchestration.IsOngoing(other)) return null;
            var probe = redCompute is null || other.SessionId is null ? null : await redCompute.ProbeSessionAsync(other.SessionId, ct);
            if (probe is { Reachable: true } && OrchestrationSweeper.Running(probe))
                return DiscussionSummaries.Eligible(other)
                    && DiscussionSummaries.Effective(other.AutoSummaryOverride, await summaries.DefaultAsync(other.OwnerId!, ct))
                    ? null
                    : $"Discussion {id} is running, but its Auto-summary is off, so nothing would tell this one when its turn settles. Continue, or settle.";
            return $"Discussion {id} is not driven: it is not running and not Orchestrated, so nothing would ever move it. Continue it yourself, or settle.";
        }
        var session = target[DiscussionOrchestration.DelegationPrefix.Length..];
        if (delegations is null) return "Delegations cannot be checked here.";
        var outstanding = await delegations.OutstandingAsync(discussion, 20, ct);
        if (outstanding is null) return "Its delegations cannot be read right now: try again, or decide otherwise.";
        return outstanding.Any(d => string.Equals(d.SessionId, session, StringComparison.Ordinal)) ? null
            : $"Session {session} is not a delegation of this discussion that is still running, so its completion would never wake it.";
    }
}

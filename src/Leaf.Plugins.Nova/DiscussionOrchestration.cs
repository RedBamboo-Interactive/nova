using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Leaf.Plugins.Nova;

/// <summary>
/// The mechanics of an Orchestrated discussion between turns: what is armed, and why. What it means for its
/// person (what was sent, what it waits for, what was achieved, what they must do) is its summary, which the
/// Heartbeat's decision writes; nothing here repeats it.
/// <para>
/// <see cref="DueAt"/> is when the sweeper acts (null: nothing armed, which the sweeper repairs);
/// <see cref="TurnKey"/> says what it does then (see the prefixes on <see cref="DiscussionOrchestration"/>):
/// a settled turn's key hands it to the Heartbeat. <see cref="Chain"/> counts the hand-offs since its person last
/// wrote there. <see cref="HandOffKey"/> names the hand-off still waiting for the Heartbeat's decision, and
/// <see cref="HandOffAttempt"/> which attempt it is (a second one that ends without a decision settles it).
/// <see cref="WaitingOn"/> is the driven discussion or delegation it waits on, since <see cref="WaitingSince"/>.
/// </para>
/// <para>
/// <see cref="Settled"/> parks it: complete, needs its person, or no decision from its Heartbeat (<c>heartbeat</c>
/// is the reason older Heartbeats settled with). Nothing is armed until new input reaches the discussion.
/// </para>
/// </summary>
public sealed record OrchestrationState(DateTimeOffset? DueAt, string? TurnKey, int Chain, bool LastTurnFailed = false,
    string? Settled = null, string? SettledBy = null, DateTimeOffset? SettledAt = null,
    string? HandOffKey = null, int HandOffAttempt = 0, string? WaitingOn = null, DateTimeOffset? WaitingSince = null)
{
    public const string DataKey = "orchestration";
    public static readonly OrchestrationState Empty = new(null, null, 0);
    public const string Complete = "complete";
    public const string NeedsYou = "needs_you";
    public const string NoDecision = "no_decision";
    /// <summary>Read only: what a Heartbeat's settle meant before decisions existed.</summary>
    public const string ByHeartbeat = "heartbeat";

    public bool IsSettled => Settled is not null;

    internal static bool IsReason(string? value) => value is Complete or NeedsYou or NoDecision or ByHeartbeat;

    /// <summary>Back to ongoing with nothing pending: what new input does. Pacing and arming are left to the caller.</summary>
    public OrchestrationState Unsettled() => this with
    {
        Settled = null, SettledBy = null, SettledAt = null,
        HandOffKey = null, HandOffAttempt = 0, WaitingOn = null, WaitingSince = null,
    };

    /// <summary>Parked for <paramref name="reason"/>: nothing armed, nothing pending.</summary>
    internal OrchestrationState SettledFor(string reason, string by, DateTimeOffset now) => Unsettled() with
    {
        DueAt = null, TurnKey = null, Settled = reason, SettledBy = by, SettledAt = now,
    };

    public static OrchestrationState Read(JsonObject data)
    {
        if (data[DataKey] is not JsonObject o) return Empty;
        string? Text(string key) => o[key] is JsonValue v && v.TryGetValue<string>(out var value) ? value : null;
        DateTimeOffset? Time(string key) => DateTimeOffset.TryParse(Text(key), null,
            System.Globalization.DateTimeStyles.RoundtripKind, out var at) ? at : null;
        var chain = o["chain"] is JsonValue c && c.TryGetValue<int>(out var n) && n > 0 ? n : 0;
        var failed = o["lastTurnFailed"] is JsonValue f && f.TryGetValue<bool>(out var b) && b;
        var settled = Text("settled") is var reason && IsReason(reason) ? reason : null;
        // Settled arms nothing, whatever an older writer left beside it.
        if (settled is not null) return new(null, null, chain, failed, settled, Text("settledBy"), Time("settledAt"));
        var attempt = o["handOffAttempt"] is JsonValue a && a.TryGetValue<int>(out var m) && m > 0 ? m : 0;
        var handOff = Text("handOff");
        var waitingOn = Text("waitingOn");
        return new(Time("dueAt"), Text("turn"), chain, failed,
            HandOffKey: handOff, HandOffAttempt: handOff is null ? 0 : Math.Max(attempt, 1),
            WaitingOn: waitingOn, WaitingSince: waitingOn is null ? null : Time("waitingSince"));
    }

    public JsonObject ToJson() => new()
    {
        ["dueAt"] = DueAt?.ToString("O"),
        ["turn"] = TurnKey,
        ["chain"] = Chain,
        ["lastTurnFailed"] = LastTurnFailed,
        ["settled"] = Settled,
        ["settledBy"] = SettledBy,
        ["settledAt"] = SettledAt?.ToString("O"),
        ["handOff"] = HandOffKey,
        ["handOffAttempt"] = HandOffAttempt,
        ["waitingOn"] = WaitingOn,
        ["waitingSince"] = WaitingSince?.ToString("O"),
    };
}

/// <summary>
/// Orchestrated discussions. The person, or an Agent acting for them, marks a discussion Orchestrated. Every
/// prompt it receives then registers a durable RedCompute completion callback. A turn that settles with nothing
/// left arms a quiet window (<see cref="QuietWindow"/>); new input cancels it. When it ends and the session is
/// idle, the <see cref="OrchestrationSweeper"/> hands it to the Agent's Heartbeat, whose
/// <c>heartbeat-orchestration</c> Skill decides.
/// <para>
/// Every hand-off ends in exactly one decision, recorded with <c>PUT /orchestration/decision</c>, which is also the
/// discussion's summary: <b>continue</b> (the next step is sent now), <b>wait</b> on a discussion or delegation
/// that is itself driven (it wakes when that one's turn settles, its orchestration settles or the delegation
/// completes: existing events, no polling; after <see cref="SafetyNet"/> with no change there, it is handed back
/// once), or <b>settle</b> (done, or needs its person). There is no open-ended watch.
/// </para>
/// <para>
/// A hand-off whose Heartbeat turn ends without a decision (failed, or said nothing) is handed over again after
/// <see cref="RetryDelay"/>; a second one settles it as <c>no_decision</c>, which shows its person red. A
/// Heartbeat that never reports its turn has <see cref="DecisionDeadline"/>. An ongoing discussion with nothing
/// armed (a callback lost, background work that never woke it, a mark set mid-turn) is repaired on every sweep,
/// the first at startup.
/// </para>
/// <para>
/// The callbacks reuse <c>/callbacks/session-complete</c> (on the kernel's auth bypass list): the discussion's own
/// turns with <c>orchestrated=1</c>, the Heartbeat's turn with <c>orchestrationDecision=</c>, each under a
/// callbackId of its own, so neither consumes or replaces a delegation's registration on the same prompt.
/// RedCompute's outbox and the state on the entity are durable: a restart loses nothing.
/// </para>
/// </summary>
public static class DiscussionOrchestration
{
    internal const string QueryFlag = "orchestrated";
    internal const string DecisionQuery = "orchestrationDecision";
    internal const string CallbackPrefix = "orch-";
    internal const string DecisionCallbackPrefix = "orchdec-";
    internal const string EventSource = "orchestration";
    public const string SkillSlug = "heartbeat-orchestration";

    public static readonly TimeSpan QuietWindow = TimeSpan.FromMinutes(3);
    /// <summary>A turn that ended with background work still running is looked at again after this, if nothing woke it.</summary>
    public static readonly TimeSpan BackgroundWindow = TimeSpan.FromMinutes(30);
    /// <summary>An ongoing discussion found with nothing armed is handed over after this, if it is idle then.</summary>
    public static readonly TimeSpan RepairGrace = TimeSpan.FromMinutes(5);
    /// <summary>How long a hand-off waits for its Heartbeat turn to report, when it never does.</summary>
    public static readonly TimeSpan DecisionDeadline = TimeSpan.FromHours(2);
    public static readonly TimeSpan RetryDelay = TimeSpan.FromMinutes(2);
    /// <summary>A wait whose target has not changed for this long is handed back to the Heartbeat once.</summary>
    public static readonly TimeSpan SafetyNet = TimeSpan.FromHours(24);
    public const int MaxAttempts = 2;

    // What the armed TurnKey makes the sweeper do. A bare key is a settled turn.
    internal const string DecisionPrefix = "decision:";
    internal const string RetryPrefix = "retry:";
    internal const string NoDecisionPrefix = "no-decision:";
    internal const string WaitPrefix = "wait:";
    internal const string WakePrefix = "wake:";
    internal const string BackgroundPrefix = "background:";
    internal const string RepairPrefix = "repair:";
    internal const string MarkedPrefix = "marked:";

    internal const string DelegationPrefix = "delegation:";
    internal const string ByNova = "nova";

    internal static bool Is(string? turnKey, string prefix) => turnKey?.StartsWith(prefix, StringComparison.Ordinal) == true;

    /// <summary>Why this discussion cannot be Orchestrated, or null when it can.</summary>
    public static string? Refusal(DiscussionRead discussion)
    {
        if (discussion.Type is "live" or HeartbeatService.DiscussionType)
            return "LIVE and Heartbeat discussions are not orchestrated: the Heartbeat is the orchestrator.";
        if (discussion.Confidential)
            return "A confidential discussion cannot be orchestrated: the Heartbeat would read it.";
        if (DiscussionApplicationOwner.IsForeign(discussion))
            return "This discussion belongs to another app.";
        if (string.IsNullOrWhiteSpace(discussion.AgentId))
            return "This discussion has no Agent, so it has no Heartbeat.";
        return null;
    }

    public const string NoHeartbeat = "Its Agent has no Heartbeat, so nothing would pick it up.";

    /// <summary><see cref="Refusal"/>, plus the one condition that needs a lookup: the Agent must have an open Heartbeat.</summary>
    public static async Task<string?> RefusalAsync(DiscussionStore store, DiscussionRead discussion, CancellationToken ct)
        => Refusal(discussion) ?? (await HasHeartbeatAsync(store, discussion.AgentId, ct) ? null : NoHeartbeat);

    public static async Task<bool> HasHeartbeatAsync(DiscussionStore store, string? agentId, CancellationToken ct)
        => await OpenHeartbeatAsync(store, agentId, ct) is not null;

    private static async Task<DiscussionRead?> OpenHeartbeatAsync(DiscussionStore store, string? agentId, CancellationToken ct)
        => string.IsNullOrWhiteSpace(agentId) ? null
            : (await store.ListByTypeAsync(HeartbeatService.DiscussionType, agentId, ct))
                .FirstOrDefault(d => d.Type == HeartbeatService.DiscussionType && !DiscussionStatus.IsClosed(d.Status));

    public static bool IsActive(DiscussionRead discussion)
        => discussion.Orchestrated && Refusal(discussion) is null && !DiscussionStatus.IsClosed(discussion.Status);

    /// <summary>Active and not settled: something keeps driving it.</summary>
    public static bool IsOngoing(DiscussionRead discussion)
        => IsActive(discussion) && discussion.Orchestration?.IsSettled != true;

    internal static string CallbackUrl(string discussionId)
        => $"http://127.0.0.1:18804/api/apps/nova/callbacks/session-complete?discussionId={Uri.EscapeDataString(discussionId)}&{QueryFlag}=1";

    internal static string DecisionCallbackUrl(string discussionId, string handOffKey)
        => $"http://127.0.0.1:18804/api/apps/nova/callbacks/session-complete?discussionId={Uri.EscapeDataString(discussionId)}&{DecisionQuery}={Uri.EscapeDataString(handOffKey)}";

    /// <summary>The uid the injector gives an event sent under <paramref name="idempotencyKey"/>.</summary>
    internal static string NoteUid(string idempotencyKey)
        => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(idempotencyKey)));

    internal static string Discussion(string id) => SummaryText.DiscussionPrefix + id;

    /// <summary>The discussion a wait target names, if it names one.</summary>
    internal static string? WaitingDiscussion(string? target)
        => target is not null && target.StartsWith(SummaryText.DiscussionPrefix, StringComparison.Ordinal)
            ? target[SummaryText.DiscussionPrefix.Length..] : null;

    /// <summary>Read-modify-write of the orchestration state under the discussion's entity gate.</summary>
    internal static Task<OrchestrationState?> UpdateAsync(IEntityStore entities, Guid entityId,
        Func<OrchestrationState, OrchestrationState> change, CancellationToken ct)
        => DiscussionEntityGate.RunAsync<OrchestrationState?>(entityId, async () =>
        {
            var entity = await entities.GetAsync(entityId, ct);
            if (entity is null) return null;
            var before = OrchestrationState.Read(entity.Data);
            var after = change(before);
            if (after != before)
                await entities.PatchAsync(entityId, new JsonObject { [OrchestrationState.DataKey] = after.ToJson() }, ct: ct);
            return after;
        }, ct);

    /// <summary>
    /// A prompt is about to reach an Orchestrated discussion: register its idle callback (before sending, so a fast
    /// turn cannot outrun it) and cancel whatever was armed or pending, since the discussion has work again: a
    /// hand-off waiting for a decision and a wait are both resolved by it. Any prompt, the person's or a note's,
    /// also unsettles a settled discussion. A person's prompt also resets the count of hand-offs. Best effort: a
    /// failure loses one hand-off (the sweeper repairs it), never the prompt.
    /// </summary>
    public static async Task RegisterPromptAsync(RedComputeClient redCompute, IEntityStore entities, DiscussionRead discussion,
        string? sessionId, string? promptMessageUid, bool fromPerson, ILogger? logger, CancellationToken ct)
    {
        if (!IsActive(discussion) || string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(promptMessageUid))
            return;
        try
        {
            await UpdateAsync(entities, discussion.EntityId,
                s => s.Unsettled() with { DueAt = null, TurnKey = null, Chain = fromPerson ? 0 : s.Chain }, ct);
            if (!await redCompute.RegisterCallbackAsync(sessionId, CallbackUrl(discussion.Id), force: true, ct,
                    callbackId: CallbackPrefix + promptMessageUid, promptMessageUid: promptMessageUid))
                logger?.LogWarning("Orchestrated discussion {Discussion}: RedCompute refused the idle callback", discussion.Id);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger?.LogWarning(ex, "Orchestrated discussion {Discussion}: idle callback not registered", discussion.Id);
        }
    }

    /// <summary>The line the discussion's own turns carry, so its Agent leaves a state worth picking up.</summary>
    public static IEnumerable<string> ContextLines(DiscussionRead discussion)
    {
        if (!IsActive(discussion)) yield break;
        yield return "This discussion is Orchestrated: the work keeps going without its person. A few minutes after it goes idle, your Heartbeat picks it up and decides what comes next, so leave each turn easy to pick up: where it really stands and what comes next.";
    }

    /// <summary>What the completion callback says about the turn, reduced to the orchestration decision.</summary>
    internal sealed record IdleReport(string? Status, string? TurnOutcome, string? StopReason, int PendingInputs,
        int BackgroundTasksRunning, string? Outcome, string? TurnKey);

    internal static IdleReport ReadReport(JsonElement body)
    {
        static string? Text(JsonElement e, string name)
            => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        static int Count(JsonElement e, string name)
            => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) && n > 0 ? n : 0;
        var turnKey = Text(body, "turnId") ?? Text(body, "deliveredMessageUid") ?? Text(body, "callbackId");
        if (turnKey is { Length: > 200 }) turnKey = null;
        return new(Text(body, "status"), Text(body, "turnOutcome"), Text(body, "stopReason"),
            Count(body, "pendingInputs"), Count(body, "backgroundTasksRunning"), Text(body, "outcome"), turnKey);
    }

    /// <summary>
    /// Why this report arms nothing, or null when it does. Only a turn that settled with nothing queued counts as
    /// idle. A stop or interrupt is someone's decision, not idleness (the sweeper's repair still reaches it later).
    /// Background work still running arms too, for later: see <see cref="HandleCallbackAsync"/>.
    /// </summary>
    internal static string? SkipReason(IdleReport report)
    {
        if (report.Outcome is "paused" or "cancelled" or "superseded") return $"outcome {report.Outcome}";
        if (report.PendingInputs > 0) return "more input queued";
        if (report.TurnOutcome is "interrupted" or "stopped") return $"turn {report.TurnOutcome}";
        if (report.Status is not "Idle") return $"session {report.Status ?? "unknown"}";
        if (report.TurnKey is null) return "no turn identity";
        return null;
    }

    /// <summary>
    /// The <c>session-complete?orchestrated=1</c> branch: arms the quiet window, and wakes the discussions waiting
    /// on this one. A turn that ended with background work still running arms <see cref="BackgroundWindow"/>
    /// instead: RedCompute reports again only for a turn that work wakes, which may never come (578b9fde sat idle
    /// with nothing armed behind two shell tasks that never reported). Always 200, so RedCompute never retries it.
    /// </summary>
    internal static async Task<IResult> HandleCallbackAsync(JsonElement body, string discussionId,
        DiscussionStore store, IEntityStore entities, TimeProvider clock, CancellationToken ct, ILogger? logger = null)
    {
        var discussion = await store.GetAsync(discussionId, ct);
        if (discussion is null || !IsActive(discussion))
            return Results.Ok(new { handled = false, reason = "not orchestrated" });
        var report = ReadReport(body);
        if (SkipReason(report) is { } skip)
            return Results.Ok(new { handled = false, reason = skip });

        var now = clock.GetUtcNow();
        var background = report.BackgroundTasksRunning > 0;
        var key = background ? BackgroundPrefix + report.TurnKey : report.TurnKey;
        var window = background ? BackgroundWindow : QuietWindow;
        var armed = await UpdateAsync(entities, discussion.EntityId,
            // Settled during this turn: it stays parked. Its prompt already unsettled anything settled before it.
            s => s.IsSettled ? s
                : s.TurnKey == key && s.DueAt is not null
                ? s // the same turn reported again keeps its original deadline
                : s.Unsettled() with { DueAt = now + window, TurnKey = key, LastTurnFailed = report.TurnOutcome == "failed" },
            ct);
        if (!background)
            await WakeWaitersSafelyAsync(store, entities, Discussion(discussion.Id), "turn", now, logger, ct);
        return Results.Ok(new { handled = armed is { IsSettled: false }, dueAt = armed?.DueAt, settled = armed?.Settled });
    }

    /// <summary>
    /// The <c>session-complete?orchestrationDecision=</c> branch: the Heartbeat's turn that carried a hand-off
    /// ended. Still no decision for it: the first attempt is handed over again after <see cref="RetryDelay"/>, the
    /// second settles it (the sweeper writes why). A turn that only paused, or ended with its background work
    /// running, is not over yet. Always 200.
    /// </summary>
    internal static async Task<IResult> HandleDecisionCallbackAsync(JsonElement body, string discussionId, string handOffKey,
        DiscussionStore store, IEntityStore entities, TimeProvider clock, CancellationToken ct)
    {
        var discussion = await store.GetAsync(discussionId, ct);
        if (discussion is null || !IsActive(discussion))
            return Results.Ok(new { handled = false, reason = "not orchestrated" });
        var report = ReadReport(body);
        if (report.Outcome is "paused" || report.BackgroundTasksRunning > 0)
            return Results.Ok(new { handled = false, reason = "the Heartbeat's turn is not over" });
        var now = clock.GetUtcNow();
        var before = discussion.Orchestration ?? OrchestrationState.Empty;
        var after = await UpdateAsync(entities, discussion.EntityId, s => WithoutDecision(s, handOffKey, now), ct);
        return Results.Ok(new { handled = after is not null && after != before, dueAt = after?.DueAt });
    }

    /// <summary>The hand-off <paramref name="key"/> got no decision: retry it once, then settle it.</summary>
    internal static OrchestrationState WithoutDecision(OrchestrationState s, string key, DateTimeOffset now)
        => s.IsSettled || s.HandOffKey != key || s.TurnKey != DecisionPrefix + key ? s
            : s.HandOffAttempt < MaxAttempts ? s with { DueAt = now + RetryDelay, TurnKey = RetryPrefix + key }
            : s with { DueAt = now, TurnKey = NoDecisionPrefix + key };

    /// <summary>
    /// Something a discussion waits on changed (<paramref name="reason"/>: its turn settled, its orchestration
    /// settled, it closed, the delegation completed): every ongoing discussion waiting on
    /// <paramref name="target"/> stops waiting and is handed to its Heartbeat on the next sweep.
    /// </summary>
    internal static async Task<int> WakeWaitersAsync(DiscussionStore store, IEntityStore entities, string target,
        string reason, DateTimeOffset now, CancellationToken ct)
    {
        var woken = 0;
        foreach (var d in await store.ListOpenAsync(ct: ct))
        {
            if (!IsActive(d) || d.Orchestration is not { IsSettled: false } s || s.WaitingOn != target) continue;
            var after = await UpdateAsync(entities, d.EntityId, x => x.IsSettled || x.WaitingOn != target ? x
                : x with { WaitingOn = null, WaitingSince = null, DueAt = now, TurnKey = $"{WakePrefix}{reason}:{target}" }, ct);
            if (Is(after?.TurnKey, WakePrefix)) woken++;
        }
        return woken;
    }

    internal static async Task WakeWaitersSafelyAsync(DiscussionStore? store, IEntityStore entities, string target,
        string reason, DateTimeOffset now, ILogger? logger, CancellationToken ct)
    {
        if (store is null) return;
        try { await WakeWaitersAsync(store, entities, target, reason, now, ct); }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The safety net hands them over anyway.
            logger?.LogWarning(ex, "Discussions waiting on {Target} not woken", target);
        }
    }

    /// <summary>
    /// Parks an Orchestrated discussion: nothing armed, no hand-off, until new input reaches it, and wakes the
    /// discussions waiting on it. Settling again for the same reason by the same settler changes nothing. Null
    /// when it is not active.
    /// </summary>
    internal static async Task<OrchestrationState?> SettleAsync(IEntityStore entities, DiscussionRead discussion,
        string reason, string by, DateTimeOffset now, IPluginEvents? events, CancellationToken ct, DiscussionStore? store = null)
    {
        if (!IsActive(discussion) || !OrchestrationState.IsReason(reason)) return null;
        var changed = false;
        var after = await UpdateAsync(entities, discussion.EntityId, s =>
        {
            if (s.Settled == reason && s.SettledBy == by && s.DueAt is null) return s;
            changed = true;
            return s.SettledFor(reason, by, now);
        }, ct);
        if (changed)
        {
            await PublishChangedAsync(events, discussion.Id, now, ct);
            await WakeWaitersSafelyAsync(store, entities, Discussion(discussion.Id), "settled", now, null, ct);
        }
        return after;
    }

    internal static async Task PublishChangedAsync(IPluginEvents? events, string discussionId, DateTimeOffset now, CancellationToken ct)
    {
        if (events is null) return;
        try
        {
            await events.PublishAsync("discussion.changed", new JsonObject
            {
                ["discussionId"] = discussionId, ["change"] = "orchestration",
                ["timestamp"] = now.ToString("O"), ["confidential"] = false,
            }, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException) { _ = ex; }
    }

    internal static string HeartbeatNote(DiscussionRead discussion, string why, int step, int attempt, bool lastTurnFailed)
    {
        var title = NovaEventText.Field(discussion.Title, CallbackEndpoints.MaxTitle) ?? "Untitled";
        var failed = lastTurnFailed ? " Its last turn failed." : "";
        var again = attempt > 1
            ? "\nYour last hand-off of it ended with no decision. Without one now, it settles as needing its person."
            : "";
        return $"""
            <nova-event source="{EventSource}" type="orchestrated-idle" discussion="{NovaEventText.Attribute(discussion.Id)}" step="{step}" attempt="{attempt}">
            Orchestrated discussion [{discussion.Id}] "{title}" {why}.{failed} Hand-off {step} since its person last wrote there.
            Read it: GET /api/apps/nova/discussions/{discussion.Id}/export. Decide with your {SkillSlug} Skill, then record exactly one decision: PUT /api/apps/nova/discussions/{discussion.Id}/orchestration/decision with decision continue (message, nextStep), wait (on, nextStep) or settle (outcome done, or needs_you with userAction), plus label and overview. That decision is the summary its person sees.{again}
            </nova-event>
            """;
    }

    internal enum HandOff { Delivered, NoHeartbeat, Failed }

    internal sealed record HandOffResult(HandOff Outcome, string Key);

    /// <summary>
    /// Tells the Agent's open Heartbeat, after its current turn, and registers a callback for the Heartbeat turn
    /// that carries the note (before sending it, so that turn cannot outrun it): that turn ending with no decision
    /// is how a silent hand-off is noticed. A Heartbeat without a session keeps the note queued for its next one,
    /// which counts as delivered; then only <see cref="DecisionDeadline"/> notices.
    /// </summary>
    internal static async Task<HandOffResult> HandOffAsync(DiscussionStore store, EventInjector injector, RedComputeClient? redCompute,
        DiscussionRead discussion, string why, int step, int attempt, bool lastTurnFailed, string idempotencyKey,
        ILogger? logger, CancellationToken ct)
    {
        var key = NoteUid(idempotencyKey);
        var heartbeat = await OpenHeartbeatAsync(store, discussion.AgentId, ct);
        if (heartbeat is null) return new(HandOff.NoHeartbeat, key);
        if (redCompute is not null && heartbeat.SessionId is { } heartbeatSession)
        {
            try
            {
                if (!await redCompute.RegisterCallbackAsync(heartbeatSession, DecisionCallbackUrl(discussion.Id, key), force: true, ct,
                        callbackId: DecisionCallbackPrefix + key, promptMessageUid: key))
                    logger?.LogWarning("Orchestrated discussion {Discussion}: RedCompute refused the decision callback", discussion.Id);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger?.LogWarning(ex, "Orchestrated discussion {Discussion}: decision callback not registered", discussion.Id);
            }
        }
        var metadata = JsonSerializer.SerializeToElement(new { orchestratedDiscussionId = discussion.Id, reason = why, step, attempt });
        var forwarded = await injector.InjectAsync(heartbeat, HeartbeatNote(discussion, why, step, attempt, lastTurnFailed), null, EventSource,
            metadata: metadata, idempotencyKey: idempotencyKey, redeliverOnReuse: true,
            deliveryIdempotencyKey: idempotencyKey, ct: ct, framed: true, delivery: "after-current");
        return new(forwarded || heartbeat.SessionId is null ? HandOff.Delivered : HandOff.Failed, key);
    }

    /// <summary>A delivered hand-off waits for its decision.</summary>
    internal static OrchestrationState Pending(OrchestrationState s, string key, int step, int attempt, DateTimeOffset now)
        => s.Unsettled() with
        {
            DueAt = now + DecisionDeadline, TurnKey = DecisionPrefix + key, Chain = step,
            HandOffKey = key, HandOffAttempt = attempt,
        };

    /// <summary>Nothing to hand over yet: look again after <see cref="RepairGrace"/>.</summary>
    internal static OrchestrationState Repairing(OrchestrationState s, DateTimeOffset now)
        => s.Unsettled() with { DueAt = now + RepairGrace, TurnKey = RepairPrefix + now.UtcTicks };

    /// <summary>
    /// Turning the mark on while the discussion is idle is the person saying "take it from here": the Heartbeat is
    /// told at once and the count starts fresh. Mid-turn, nothing is sent: that turn's prompt has no idle
    /// callback, and the sweeper's repair hands it over once it is idle.
    /// </summary>
    internal static async Task HandOffNowAsync(DiscussionStore store, IEntityStore entities, EventInjector injector,
        DiscussionRead discussion, CancellationToken ct, TimeProvider? clock = null, RedComputeClient? redCompute = null)
    {
        var result = await HandOffAsync(store, injector, redCompute, discussion, "was just marked Orchestrated", 1, 1, false,
            $"orchestrated-marked:{discussion.Id}:{discussion.ConversationRevision}", null, ct);
        var now = (clock ?? TimeProvider.System).GetUtcNow();
        await UpdateAsync(entities, discussion.EntityId,
            _ => result.Outcome == HandOff.Delivered ? Pending(OrchestrationState.Empty, result.Key, 1, 1, now)
                : Repairing(OrchestrationState.Empty, now) with { TurnKey = MarkedPrefix + now.UtcTicks }, ct);
    }
}

/// <summary>
/// Acts on armed Orchestrated discussions whose time has come. A hand-off asks RedCompute first whether the session
/// is idle (a parked session counts: it resumes on the next message): one that is working again is looked at after
/// <see cref="DiscussionOrchestration.RepairGrace"/>. A hand-off still waiting for its decision past its deadline is
/// retried, then settled. A wait past <see cref="DiscussionOrchestration.SafetyNet"/> with no change on its target
/// is handed back once. An ongoing discussion with nothing armed is repaired, from the first sweep at startup.
/// RedCompute unreachable, or a delivery that failed, leaves the state for the next sweep.
/// Each pass also gives <paramref name="waitingMessages"/> its turn: people's first messages that wait for an
/// update to finish (<see cref="MessagePipeline.DeliverWaitingMessagesAsync"/>), so at startup and then every
/// <see cref="Interval"/>.
/// </summary>
public sealed class OrchestrationSweeper(
    DiscussionStore store, IEntityStore entities, EventInjector injector, RedComputeClient redCompute,
    ILogger<OrchestrationSweeper>? logger = null, TimeProvider? clock = null, DiscussionSummaries? summaries = null,
    IPluginEvents? events = null, Func<CancellationToken, Task>? waitingMessages = null)
{
    internal static readonly TimeSpan Interval = TimeSpan.FromSeconds(30);
    private Task _waitingPass = Task.CompletedTask;
    private readonly TimeProvider clock = clock ?? TimeProvider.System;
    private readonly ILogger logger = (ILogger?)logger ?? NullLogger.Instance;

    /// <summary>Sweeps at once (the startup repair), then every <see cref="Interval"/>.</summary>
    public async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            // Beside the sweep, one pass at a time: a slow session start delays neither.
            if (waitingMessages is not null && _waitingPass.IsCompleted) _waitingPass = DeliverWaitingAsync(waitingMessages, ct);
            try { await SweepAsync(ct); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Orchestration sweep failed; the next one retries");
            }
            try { await Task.Delay(Interval, clock, ct); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task DeliverWaitingAsync(Func<CancellationToken, Task> deliver, CancellationToken ct)
    {
        try { await deliver(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Messages waiting for an update could not be sent; the next pass retries");
        }
    }

    internal async Task<int> SweepAsync(CancellationToken ct = default)
    {
        var now = clock.GetUtcNow();
        var handed = 0;
        var open = await store.ListOpenAsync(ct: ct);
        foreach (var discussion in open)
        {
            if (!DiscussionOrchestration.IsActive(discussion) || discussion.SessionId is null) continue;
            var state = discussion.Orchestration ?? OrchestrationState.Empty;
            if (state.IsSettled) continue;

            // The discussion it waits on closed: that is a change too.
            if (state.WaitingOn is { } target && DiscussionOrchestration.WaitingDiscussion(target) is { } waitedOn
                && !open.Any(o => string.Equals(o.Id, waitedOn, StringComparison.OrdinalIgnoreCase) && !DiscussionStatus.IsClosed(o.Status)))
                state = await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId, s => s.WaitingOn != target ? s
                    : s with { WaitingOn = null, WaitingSince = null, DueAt = now, TurnKey = $"{DiscussionOrchestration.WakePrefix}closed:{target}" },
                    ct) ?? state;

            // Ongoing with nothing armed: nothing would ever pick it up. Repair it.
            if (state.DueAt is null)
            {
                await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
                    s => s.IsSettled || s.DueAt is not null ? s : DiscussionOrchestration.Repairing(s, now), ct);
                logger.LogDebug("Orchestrated discussion {Discussion} was ongoing with nothing armed; repaired", discussion.Id);
                continue;
            }
            if (state.DueAt > now) continue;

            var key = state.TurnKey;
            if (DiscussionOrchestration.Is(key, DiscussionOrchestration.DecisionPrefix))
            {
                // Its Heartbeat turn never reported: treat it as ended without a decision.
                await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
                    s => s.TurnKey != key ? s : s.HandOffKey is { } pending
                        ? DiscussionOrchestration.WithoutDecision(s, pending, now) : DiscussionOrchestration.Repairing(s, now), ct);
                continue;
            }
            if (DiscussionOrchestration.Is(key, DiscussionOrchestration.NoDecisionPrefix))
            {
                await SettleWithoutDecisionAsync(discussion, state, now, ct);
                continue;
            }
            string? why = null;
            if (DiscussionOrchestration.Is(key, DiscussionOrchestration.WaitPrefix))
            {
                if (await WaitStillFreshAsync(discussion, state, open, now, ct)) continue;
                why = $"has waited {DiscussionOrchestration.SafetyNet.TotalHours:0} hours on {Describe(state.WaitingOn, open)} with no change there";
            }
            handed += await HandOverAsync(discussion, state, why, open, now, ct);
        }
        summaries?.Tick(open, ct);
        return handed;
    }

    private static bool Same(OrchestrationState s, OrchestrationState armed)
        => !s.IsSettled && s.TurnKey == armed.TurnKey && s.DueAt == armed.DueAt;

    private async Task<int> HandOverAsync(DiscussionRead discussion, OrchestrationState state, string? why,
        IReadOnlyList<DiscussionRead> open, DateTimeOffset now, CancellationToken ct)
    {
        // Its current summary says it is done or needs its person: settle it instead of handing it over.
        if (summaries is not null && await summaries.SettlingReasonAsync(discussion, open, ct) is { } reason)
        {
            await DiscussionOrchestration.SettleAsync(entities, discussion, reason, DiscussionSummaries.SettledBySummary,
                now, events, ct, store);
            return 0;
        }

        var probe = await redCompute.ProbeSessionAsync(discussion.SessionId!, ct);
        if (!probe.Reachable) return 0;
        if (Running(probe))
        {
            // Working again: its prompt's callback arms it when it settles; until then, look again later.
            await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
                s => Same(s, state) ? DiscussionOrchestration.Repairing(s, now) : s, ct);
            return 0;
        }

        var retry = DiscussionOrchestration.Is(state.TurnKey, DiscussionOrchestration.RetryPrefix);
        var attempt = retry ? Math.Max(state.HandOffAttempt, 1) + 1 : 1;
        var step = retry ? Math.Max(state.Chain, 1) : state.Chain + 1;
        why ??= Why(state, probe, open);
        var result = await DiscussionOrchestration.HandOffAsync(store, injector, redCompute, discussion, why, step, attempt,
            state.LastTurnFailed, $"orchestrated-idle:{discussion.Id}:{state.TurnKey}:{state.DueAt!.Value.UtcTicks}", logger, ct);
        if (result.Outcome == DiscussionOrchestration.HandOff.Failed) return 0;
        var delivered = result.Outcome == DiscussionOrchestration.HandOff.Delivered;
        await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
            s => !Same(s, state) ? s
                : delivered ? DiscussionOrchestration.Pending(s, result.Key, step, attempt, now) with { LastTurnFailed = state.LastTurnFailed }
                : DiscussionOrchestration.Repairing(s, now), ct);
        return delivered ? 1 : 0;
    }

    /// <summary>Working right now: anything but idle, parked or ended.</summary>
    internal static bool Running(RedComputeClient.SessionProbe probe)
        => probe.Status is { } status && status is not ("Idle" or "Stopped" or "Ended" or "Error" or "Cancelled" or "Failed");

    /// <summary>A wait whose discussion changed within <see cref="DiscussionOrchestration.SafetyNet"/> runs on from that change.</summary>
    private async Task<bool> WaitStillFreshAsync(DiscussionRead discussion, OrchestrationState state,
        IReadOnlyList<DiscussionRead> open, DateTimeOffset now, CancellationToken ct)
    {
        if (DiscussionOrchestration.WaitingDiscussion(state.WaitingOn) is not { } id
            || open.FirstOrDefault(o => string.Equals(o.Id, id, StringComparison.OrdinalIgnoreCase)) is not { } other)
            return false;
        var changed = new DateTimeOffset(DateTime.SpecifyKind(other.LastActivity, DateTimeKind.Utc));
        var due = changed + DiscussionOrchestration.SafetyNet;
        if (due <= now) return false;
        await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
            s => Same(s, state) ? s with { DueAt = due } : s, ct);
        return true;
    }

    /// <summary>The second hand-off ended without a decision too: it needs its person, and its summary says so.</summary>
    private async Task SettleWithoutDecisionAsync(DiscussionRead discussion, OrchestrationState state, DateTimeOffset now,
        CancellationToken ct)
    {
        logger.LogWarning("Orchestrated discussion {Discussion}: its Heartbeat gave no decision twice; settled for its person", discussion.Id);
        if (summaries is not null)
        {
            await summaries.RecordAsync(discussion, DiscussionSummaries.NoDecisionSummary(discussion), discussion.AgentId!,
                s => Same(s, state) ? s.SettledFor(OrchestrationState.NoDecision, DiscussionOrchestration.ByNova, now) : s, ct);
            return;
        }
        await DiscussionOrchestration.UpdateAsync(entities, discussion.EntityId,
            s => Same(s, state) ? s.SettledFor(OrchestrationState.NoDecision, DiscussionOrchestration.ByNova, now) : s, ct);
        await DiscussionOrchestration.PublishChangedAsync(events, discussion.Id, now, ct);
        await DiscussionOrchestration.WakeWaitersSafelyAsync(store, entities, DiscussionOrchestration.Discussion(discussion.Id),
            "settled", now, logger, ct);
    }

    /// <summary>Why the Heartbeat is told now, from what was armed.</summary>
    internal static string Why(OrchestrationState state, RedComputeClient.SessionProbe probe, IReadOnlyList<DiscussionRead> open)
    {
        var key = state.TurnKey ?? "";
        var what = key switch
        {
            _ when DiscussionOrchestration.Is(key, DiscussionOrchestration.RetryPrefix)
                => "is handed to you again: your last hand-off of it ended without a decision",
            _ when DiscussionOrchestration.Is(key, DiscussionOrchestration.WakePrefix) => WakeWhy(key, open),
            _ when DiscussionOrchestration.Is(key, DiscussionOrchestration.BackgroundPrefix)
                => $"went idle {DiscussionOrchestration.BackgroundWindow.TotalMinutes:0} minutes ago with background work still reported running, and nothing has woken it since",
            _ when DiscussionOrchestration.Is(key, DiscussionOrchestration.RepairPrefix)
                || DiscussionOrchestration.Is(key, DiscussionOrchestration.MarkedPrefix)
                => "is idle with nothing armed to pick it up",
            _ => "went idle",
        };
        if (probe.Status is "Idle") return what;
        var status = NovaEventText.Field(probe.Status?.ToLowerInvariant(), 40) ?? "gone";
        var stop = NovaEventText.Field(probe.StopReason, 60);
        return $"{what} (its session is {status}{(stop is null ? "" : $": {stop}")})";
    }

    private static string WakeWhy(string key, IReadOnlyList<DiscussionRead> open)
    {
        var rest = key[DiscussionOrchestration.WakePrefix.Length..];
        var colon = rest.IndexOf(':');
        var reason = colon < 0 ? rest : rest[..colon];
        var target = colon < 0 ? null : rest[(colon + 1)..];
        var what = Describe(target, open);
        return reason switch
        {
            "turn" => $"can move on: {what}, which it waits on, finished a turn",
            "settled" => $"can move on: {what}, which it waits on, settled",
            "closed" => $"can move on: {what}, which it waits on, was closed",
            "completed" => $"can move on: {what}, which it waits on, completed",
            _ => $"can move on: {what}, which it waits on, changed",
        };
    }

    internal static string Describe(string? target, IReadOnlyList<DiscussionRead> open)
    {
        if (DiscussionOrchestration.WaitingDiscussion(target) is { } id)
        {
            var title = open.FirstOrDefault(o => string.Equals(o.Id, id, StringComparison.OrdinalIgnoreCase))?.Title;
            var shown = NovaEventText.Field(id, CallbackEndpoints.MaxIdentity);
            return title is null ? $"discussion [{shown}]" : $"discussion [{shown}] \"{NovaEventText.Field(title, CallbackEndpoints.MaxTitle)}\"";
        }
        if (target is not null && target.StartsWith(DiscussionOrchestration.DelegationPrefix, StringComparison.Ordinal))
            return $"the delegated session {NovaEventText.Field(target[DiscussionOrchestration.DelegationPrefix.Length..], CallbackEndpoints.MaxIdentity)}";
        return "what it waits on";
    }
}

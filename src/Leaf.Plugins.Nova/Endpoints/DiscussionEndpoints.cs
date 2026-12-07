using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Leaf.Sdk;

namespace Leaf.Plugins.Nova.Endpoints;

public class CreateDiscussionRequest
{
    public string? AgentId { get; set; }
    public string? Type { get; set; }
    public string? QualityTier { get; set; }
    public string? Provider { get; set; }
    public bool DeferSession { get; set; }
    public string? IdempotencyKey { get; set; }
    /// <summary>Set once at creation; automatic titling never overwrites it.</summary>
    public string? Title { get; set; }
    /// <summary>What the new discussion should do: posted as an event, then its session starts and takes it.</summary>
    public string? Brief { get; set; }
    /// <summary>Where he asked for this. Stamped on the brief's record; signed Agents only.</summary>
    public RequestedInBody? RequestedIn { get; set; }
    /// <summary>
    /// Whether its context carries the LIVE timeline. Omitted: the type's default, on for live and
    /// heartbeat, off otherwise.
    /// </summary>
    public bool? LiveTimeline { get; set; }
    /// <summary>
    /// "Run on": the node its sessions run on, a RedCompute <c>/nodes</c> id. Omitted or null is Automatic.
    /// Stored as the discussion's <c>node_id</c>.
    /// </summary>
    [System.Text.Json.Serialization.JsonPropertyName("nodeId")]
    public string? RunOnNodeId { get; set; }
    /// <summary>Orchestrated from the start: whenever it goes idle, its Agent's Heartbeat decides what's next.</summary>
    public bool? Orchestrated { get; set; }
}

/// <summary>
/// <c>nodeId</c>: the node a discussion's new sessions run on, or null for Automatic. Kept as raw JSON so a
/// missing field (a 400) is not mistaken for null.
/// </summary>
public class DiscussionRunOnRequest
{
    public JsonElement NodeId { get; set; }
}

/// <summary>"He asked for this there": a discussion and the message in it.</summary>
public class RequestedInBody
{
    public string? DiscussionId { get; set; }
    public string? MessageUid { get; set; }
}

public class DiscussionTitleRequest
{
    public string? Title { get; set; }
}

public class DiscussionConfidentialRequest
{
    public bool Confidential { get; set; }
}

/// <summary>
/// <c>liveTimeline</c>: true or false to choose, null to follow the type's default again. Kept as
/// raw JSON so a missing field (Undefined, a 400) is not mistaken for null.
/// </summary>
public class DiscussionLiveTimelineRequest
{
    public JsonElement LiveTimeline { get; set; }
}

/// <summary><c>orchestrated</c>: true to hand the discussion to its Agent's Heartbeat whenever it goes idle.</summary>
public class DiscussionOrchestratedRequest
{
    public JsonElement Orchestrated { get; set; }
}

public class AttachWorktreeRequest
{
    public string? Repository { get; set; }
    public string? Branch { get; set; }
    public string? Base { get; set; }
}

public class DetachWorktreeRequest
{
    public string? Path { get; set; }
}

public class DiscussionReadRequest
{
    public long? ConversationRevision { get; set; }
}

public class DiscussionEventRequest
{
    public string Content { get; set; } = "";
    public string? Type { get; set; }
    public string? Source { get; set; }
    public string? SenderAgentId { get; set; }
    public string? ReplyToDiscussionId { get; set; }
    public JsonElement? Metadata { get; set; }
    /// <summary>Optional caller key: a retry under it neither stores nor delivers the event twice.</summary>
    public string? IdempotencyKey { get; set; }
    /// <summary>Where he asked for this. Stamped with the sender; signed Agents only.</summary>
    public RequestedInBody? RequestedIn { get; set; }
    /// <summary>after-current (default) or steer-current. Only the sender knows it is urgent.</summary>
    public string? Delivery { get; set; }
}

public class NovaMessageRequest
{
    public string Content { get; set; } = "";
    public string? Title { get; set; }
    public string? AudioUrl { get; set; }
    public string? SenderAgentId { get; set; }
    public string? IdempotencyKey { get; set; }
}

public class DiscussionMessageRequest
{
    public string Content { get; set; } = "";
    public ImageAttachmentDto[]? Images { get; set; }
    public InputPartDto[]? Input { get; set; }
    public string? InputMethod { get; set; }
    public string? Delivery { get; set; }
    public string? DisplayContent { get; set; }
    public string? MessageUid { get; set; }
}

public class ReactionRequest
{
    public string Emoji { get; set; } = "";
    public string? MessageKey { get; set; }
    public string? AgentId { get; set; }
    public string? AgentName { get; set; }
}

internal sealed record HistoryOverlayDto(
    string Id,
    string? MessageUid,
    string Role,
    object[] Parts,
    string Timestamp,
    string? SenderAgentId,
    string Source,
    object? StampedSender = null,
    // True while the event waits for the session's next turn (delivery with-next).
    bool? Held = null);

internal sealed record OverlayPageRead(
    IReadOnlyList<DiscussionMessage> Messages,
    bool HasEarlier,
    bool HasLater,
    long? OldestId,
    long? NewestId);

internal sealed class HistoryOverlayPageTooLargeException : Exception
{
    public HistoryOverlayPageTooLargeException()
        : base("One canonical history interval contains more than 10,000 Nova overlay records")
    {
    }
}

public static class DiscussionEndpoints
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private static string? UserId(HttpContext ctx) => ctx.User.FindFirstValue("sub");

    private static IResult Forbidden() => Results.Json(new { error = "Forbidden" }, statusCode: 403);
    internal static IResult NotFound() => Results.NotFound(new { error = "Discussion not found" });
    internal static IResult AccessDenied(DiscussionRead discussion)
        => discussion.Confidential ? NotFound() : Forbidden();
    internal static IResult Closed()
        => Results.Json(new { error = "closed", message = "Archived discussions are read-only" }, statusCode: 409);

    private static readonly TimeSpan EventSessionWait = TimeSpan.FromSeconds(20);

    /// <summary>
    /// <c>success</c> means RedCompute admitted the event (200), or Nova durably queued it (202).
    /// The report distinguishes admission from provider delivery. A system event is display-only.
    /// Anything that did not and will not reach the session is a non-success the caller can act on.
    /// </summary>
    internal static IResult EventResponse(EventInjectionResult result) => result.Delivery switch
    {
        EventDelivery.Delivered or EventDelivery.Reused =>
            Results.Ok(new { success = true, delivery = "delivered", messageUid = result.MessageUid, deliveryReport = result.Report }),
        EventDelivery.Recorded =>
            Results.Ok(new { success = true, delivery = "recorded", messageUid = result.MessageUid, deliveryReport = result.Report }),
        EventDelivery.Queued => Results.Json(new
        {
            success = true, delivery = "queued", messageUid = result.MessageUid, deliveryReport = result.Report,
            message = "The discussion has no AI session yet; the event is stored and will be delivered, once, when it starts.",
        }, statusCode: StatusCodes.Status202Accepted),
        EventDelivery.Held => Results.Ok(new
        {
            success = true, delivery = "held", messageUid = result.MessageUid, deliveryReport = result.Report,
            message = "The event is stored and shown. It starts no turn: it joins the session's next turn, once.",
        }),
        EventDelivery.Failed => Results.Json(new
        {
            success = false, delivery = "failed", messageUid = result.MessageUid, retryable = true, deliveryReport = result.Report,
            error = result.ErrorCode ?? "event_delivery_failed",
            message = result.ErrorMessage ?? "The event was stored but the AI session did not accept it. Retry with an idempotencyKey to avoid a duplicate.",
        }, statusCode: StatusCodes.Status502BadGateway),
        EventDelivery.Denied => Closed(),
        _ => Results.Json(new
        {
            success = false, delivery = "undeliverable", messageUid = result.MessageUid, retryable = false, deliveryReport = result.Report,
            error = result.ErrorCode ?? "event_undeliverable",
            message = result.ErrorMessage ?? "The event cannot be delivered to this discussion's AI session.",
        }, statusCode: StatusCodes.Status422UnprocessableEntity),
    };

    internal static async Task<IResult> PostEventAsync(string id, DiscussionEventRequest request, HttpContext ctx,
        DiscussionStore store, AgentDirectory agents, EventInjector injector, MessagePipeline pipeline,
        RedComputeClient? redCompute = null)
    {
        // "live" resolves to the current LIVE discussion — the heartbeat posts
        // its note-events through this form since the LIVE id rotates daily.
        var discussion = await LiveDiscussionAlias.ResolveAsync(id, SignedAgentId(ctx), agents.NovaAgentId,
            i => store.GetAsync(i, ctx.RequestAborted),
            () => store.ListByTypeAsync("live", ct: ctx.RequestAborted));
        if (discussion is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
        if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();

        if (string.IsNullOrWhiteSpace(request.Content))
            return Results.BadRequest(new { error = "Content is required" });
        if (request.IdempotencyKey is { } requestKey && (string.IsNullOrWhiteSpace(requestKey) || requestKey.Length > 200))
            return Results.BadRequest(new { error = "invalid_idempotency_key", message = "idempotencyKey must be 1-200 characters" });
        if (request.IdempotencyKey == EventInjector.CreationBriefKey(discussion.Id))
            return Results.BadRequest(new { error = "reserved_idempotency_key", message = "This key belongs to the initial discussion brief." });
        if (DelegateEndpoints.EventDeliveryError(request.Delivery) is { } deliveryError)
            return Results.BadRequest(deliveryError);
        // An event is delivered into the discussion's session: not into one above the caller's own level.
        if (redCompute is not null
            && await SessionLevelGuard.RefuseUpwardAsync(ctx.User, discussion.SessionId, redCompute, ctx.RequestAborted) is { } upward)
            return upward;

        // A signed Agent's identity comes from its token, whatever the body says. Registering the
        // reply callback stays the caller's explicit choice: stamping alone must not arm it.
        var (requestedIn, requestRefusal) = await ReadRequestedInAsync(request.RequestedIn, discussion, ctx, store);
        if (requestRefusal is not null) return requestRefusal;
        var stamped = await EventSender.ResolveAsync(ctx.User, store, discussion, ctx.RequestAborted);
        if (stamped is not null) stamped = stamped with { RequestedIn = requestedIn };
        var source = stamped is not null && string.IsNullOrWhiteSpace(request.Source)
            ? EventSender.DefaultSource : request.Source;
        var replyTo = request.SenderAgentId is null ? null : request.ReplyToDiscussionId;

        // Use the signed origin for policy even when confidentiality hides it in the note itself.
        var sender = DiscussionAccessPolicy.ReadSignedActor(ctx.User);
        var crossDiscussion = request.Type != "system" && sender is { IsAgent: true, DiscussionId: { } origin }
            && !string.Equals(origin, discussion.Id, StringComparison.OrdinalIgnoreCase)
            && IsAgentNoteSource(source, origin);
        var delivery = request.Delivery ?? (crossDiscussion ? DelegateEndpoints.SteerCurrent : null);
        var result = await injector.InjectEventAsync(discussion, request.Content, request.Type, source,
            request.SenderAgentId, replyTo, request.Metadata, UserId(ctx),
            request.IdempotencyKey, ctx.RequestAborted, stamped, delivery);

        // A discussion created a moment ago is still getting its session. The event is queued
        // and the creation delivers it; wait a bounded while so the answer can say delivered.
        if (result.Delivery == EventDelivery.Queued && result.MessageUid is { } queuedUid
            && pipeline.PendingSessionCreation(discussion.Id) is { } creation)
        {
            try { await creation.WaitAsync(EventSessionWait, ctx.RequestAborted); }
            catch (TimeoutException) { }
            await injector.DeliverPendingAsync(discussion.EntityId, ctx.RequestAborted);
            result = await injector.QueuedStateAsync(discussion.EntityId, queuedUid, ctx.RequestAborted) with { Report = result.Report };
        }

        await SentNote.RecordAsync(ctx.User, store, injector, discussion, request.Content, result.MessageUid,
            SentNote.Failed(result.Delivery), UserId(ctx), ctx.RequestAborted);
        return EventResponse(result);
    }

    // A named machine event keeps its policy even when an Agent posts it from a discussion.
    // Older Agent notes addressed the receiving session using the origin as the source.
    private static bool IsAgentNoteSource(string? source, string origin) =>
        source == EventSender.DefaultSource
        || string.Equals(source, origin, StringComparison.OrdinalIgnoreCase)
        || source?.EndsWith("-" + origin, StringComparison.OrdinalIgnoreCase) == true;

    private const int MaxRequestUidLength = 200;

    /// <summary>
    /// A request reference is the server's claim, so it comes only from a signed Agent and names only
    /// a discussion that Agent can read. Like a sender, a confidential discussion's id never reaches a
    /// record outside it. An unreadable discussion and a missing one answer alike, so this is no oracle.
    /// </summary>
    internal static async Task<(RequestReference? Reference, IResult? Refusal)> ReadRequestedInAsync(
        RequestedInBody? body, DiscussionRead? target, HttpContext ctx, DiscussionStore store)
    {
        if (body is null) return (null, null);
        if (DiscussionAccessPolicy.ReadSignedActor(ctx.User) is not { IsAgent: true })
            return (null, Results.Json(new
            {
                error = "requested_in_agent_only",
                message = "Only a signed Agent can state where it was asked.",
            }, statusCode: StatusCodes.Status403Forbidden));
        if (string.IsNullOrWhiteSpace(body.DiscussionId) || string.IsNullOrWhiteSpace(body.MessageUid)
            || body.MessageUid.Length > MaxRequestUidLength)
            return (null, Results.BadRequest(new
            {
                error = "invalid_requested_in",
                message = $"requestedIn needs discussionId and messageUid (at most {MaxRequestUidLength} characters).",
            }));

        var from = await store.GetAsync(body.DiscussionId.Trim(), ctx.RequestAborted);
        if (from is null || !DiscussionAccessPolicy.CanRead(from, ctx) || (from.Confidential && target?.Confidential != true))
            return (null, Results.Json(new
            {
                error = "requested_in_unreadable",
                message = "requestedIn names a discussion this Agent can't cite here.",
            }, statusCode: StatusCodes.Status403Forbidden));
        return (new RequestReference(from.Id, body.MessageUid.Trim()), null);
    }

    internal static async Task<IResult> ResumeDiscussionAsync(string id, HttpContext ctx,
        DiscussionStore store, RedComputeClient redCompute, AgentDirectory agents, IEntityStore entities,
        MessagePipeline pipeline)
    {
        var discussion = await store.GetAsync(id);
        if (discussion is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (DiscussionStatus.IsClosed(discussion.Status))
            return Results.Json(new { error = "closed", message = "Archived discussions cannot be resumed" }, statusCode: 409);

        if (discussion.SessionId is null)
        {
            if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
            var actor = DiscussionAccessPolicy.ReadSignedActor(ctx.User);
            var ownerId = UserId(ctx);
            if (discussion.Status == DiscussionStatus.Idle && actor is { IsAgent: true }
                && ownerId is not null
                && string.Equals(ownerId, discussion.OwnerId, StringComparison.OrdinalIgnoreCase)
                && string.Equals(actor.Id, discussion.AgentId, StringComparison.OrdinalIgnoreCase)
                && DelegateEndpoints.CallerSessionId(ctx.User) is { } callerSessionId)
            {
                var questionDiscussionId = await BriefQuestionDiscussionAsync(discussion, ctx, store);
                var result = await pipeline.ResumeAcceptedBriefAsync(discussion, actor.Id, ownerId,
                    callerSessionId, questionDiscussionId, ctx.RequestAborted);
                var current = await store.GetAsync(discussion.EntityId, ctx.RequestAborted);
                if (current is null) return NotFound();
                if (DiscussionStatus.IsClosed(current.Status)) return Closed();
                if (result.ErrorCode == ComputeMaintenanceException.ErrorCode)
                    return Results.Json(new
                    {
                        error = result.ErrorCode,
                        message = "The brief is saved. Retry resume after the update finishes.",
                    }, statusCode: 503);
                if (result.ErrorCode is not null)
                    return Results.Json(new { error = result.ErrorCode, message = result.ErrorMessage },
                        statusCode: 502);
                return Results.Ok(new { sessionId = current.SessionId, status = current.Status, initialized = current.SessionId is not null });
            }
            // A blank or assistant-populated deferred discussion starts on the first user reply.
            return Results.Ok(new { sessionId = (string?)null, status = discussion.Status, initialized = false });
        }

        // The ID can be attached before the initial drain completes and before Compute's readable
        // session mirror catches up. A concurrent resume must not detach that new session.
        if (pipeline.PendingSessionCreation(discussion.Id) is not null)
            return Results.Ok(new { sessionId = discussion.SessionId, status = discussion.Status, initialized = true });

        var probe = await redCompute.ProbeSessionForResumeAsync(discussion.SessionId);
        if (!probe.Reachable)
            return Results.Json(new { error = "redcompute_unavailable", message = "RedCompute could not be reached" }, statusCode: 503);

        if (!probe.Exists || string.IsNullOrWhiteSpace(probe.ProviderSessionId))
        {
            // Reopen must never discard the retained archive/session link.
            // Leave it visibly stopped so the user sees the provider history
            // is unavailable and can retry or inspect the read-only transcript.
            if (ctx.Request.Query["reopened"].FirstOrDefault() == "true")
                return Results.Json(new
                {
                    error = "resume_failed",
                    message = "The archived provider session is no longer available",
                }, statusCode: 502);
            var oldSessionId = discussion.SessionId;
            await store.PatchAsync(discussion.EntityId, new JsonObject
            {
                ["session_id"] = null,
                ["status"] = DiscussionStatus.Idle,
            });
            await redCompute.DismissAsync(oldSessionId);
            return Results.Ok(new { sessionId = (string?)null, status = DiscussionStatus.Idle, initialized = false });
        }

        // A send from a stale client view can land on a session that is already
        // running; RedCompute answers that resume with a 500. Resume is idempotent
        // here: a live session is the outcome the caller wanted.
        if (probe.Status is "Active" or "Idle" or "Starting")
        {
            var liveStatus = await store.TrySetStatusAsync(discussion.EntityId,
                DiscussionStatus.FromSessionStatus(probe.Status, discussion.Type) ?? DiscussionStatus.Idle);
            return Results.Ok(new { sessionId = discussion.SessionId, status = liveStatus ?? discussion.Status, initialized = true });
        }

        var agent = discussion.AgentId != null ? await agents.GetAgentAsync(discussion.AgentId, ctx.RequestAborted) : null;
        if (agent == null)
            return Results.Json(new { error = "missing_agent", message = "The discussion has no linked Agent entity" }, statusCode: 422);
        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, discussion.OwnerId, ctx.RequestAborted);
        var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, beneficiary,
            $"/api/apps/nova/discussions/{id}/resume",
            [new ComputeContextReference("discussion", id),
             new ComputeContextReference("session", discussion.SessionId)], method: "POST",
            ct: ctx.RequestAborted, cause: NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId));
        if (!await redCompute.ResumeAndAwaitReadAsync(discussion.SessionId, provenance, ctx.RequestAborted))
            return Results.Json(new { error = "resume_failed", message = "The provider session could not be resumed" }, statusCode: 502);

        var resumedStatus = await store.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Idle);
        return Results.Ok(new { sessionId = discussion.SessionId, status = resumedStatus ?? discussion.Status, initialized = true });
    }

    private static async Task<string?> BriefQuestionDiscussionAsync(
        DiscussionRead discussion, HttpContext ctx, DiscussionStore store)
    {
        if (DiscussionAccessPolicy.ReadSignedActor(ctx.User) is not { IsAgent: true, DiscussionId: { } callerId }
            || callerId == discussion.Id || await store.GetAsync(callerId, ctx.RequestAborted) is not { } caller
            || !DiscussionAccessPolicy.CanRead(caller, ctx)
            || !string.Equals(caller.OwnerId, discussion.OwnerId, StringComparison.Ordinal)
            || (discussion.Confidential && !string.Equals(caller.AgentId, discussion.AgentId, StringComparison.Ordinal)))
            return null;
        return caller.Id;
    }

    private const int MaxCreationTitleLength = 200;

    private static string? SignedAgentId(HttpContext ctx)
        => DiscussionAccessPolicy.ReadSignedActor(ctx.User) is { IsAgent: true } actor ? actor.Id : null;

    internal static async Task<IResult> CreateDiscussionAsync(CreateDiscussionRequest? createReq, HttpContext ctx,
        DiscussionStore store, AgentDirectory agents, MessagePipeline pipeline, IPluginEvents events,
        LiveEvents live, EventInjector injector)
    {
        var brief = string.IsNullOrWhiteSpace(createReq?.Brief) ? null : createReq.Brief;
        var title = string.IsNullOrWhiteSpace(createReq?.Title) ? null : createReq.Title.Trim();
        if (brief is not null && createReq?.DeferSession == true)
            return Results.BadRequest(new
            {
                error = "brief_with_deferred_session",
                message = "A brief needs a session to take it, and deferSession starts none. Drop one of them.",
            });
        if (title is { Length: > MaxCreationTitleLength })
            return Results.BadRequest(new { error = "invalid_title", message = $"title must be at most {MaxCreationTitleLength} characters" });
        if (createReq?.RunOnNodeId is { } requestedNode && !ComputePlacement.IsText(requestedNode))
            return InvalidRunOnNode();

        // Refused before anything exists. It stamps the brief's record, so with no brief it has no home.
        if (createReq?.RequestedIn is not null && brief is null)
            return Results.BadRequest(new
            {
                error = "requested_in_without_brief",
                message = "requestedIn is stamped on the brief's record, so it needs a brief.",
            });
        var (requestedIn, requestRefusal) = await ReadRequestedInAsync(createReq?.RequestedIn, null, ctx, store);
        if (requestRefusal is not null) return requestRefusal;

        // An Agent opening a discussion opens its own. Falling through to Nova would run its brief
        // under another Agent's identity and memory.
        var agentId = createReq?.AgentId ?? SignedAgentId(ctx) ?? agents.NovaAgentId;
        var type = createReq?.Type ?? "chat";
        if (createReq?.Orchestrated == true && type is "live" or HeartbeatService.DiscussionType)
            return Results.BadRequest(new
            {
                error = "not_orchestratable",
                message = "LIVE and Heartbeat discussions are not orchestrated: the Heartbeat is the orchestrator.",
            });
        // Refused before anything exists: an Orchestrated discussion nobody would pick up is a silent trap.
        if (createReq?.Orchestrated == true && !await DiscussionOrchestration.HasHeartbeatAsync(store, agentId, ctx.RequestAborted))
            return Results.Conflict(new { error = "not_orchestratable", message = DiscussionOrchestration.NoHeartbeat });

        if (type is "live" or HeartbeatService.DiscussionType)
        {
            var existing = (await store.ListByTypeAsync(type, agentId, ctx.RequestAborted))
                .Any(d => !DiscussionStatus.IsClosed(d.Status));
            if (existing)
                return Results.Json(new { error = $"A {type.ToUpperInvariant()} discussion already exists for this agent" }, statusCode: 409);
        }

        DiscussionRead discussion;
        var created = true;
        if (!string.IsNullOrWhiteSpace(createReq?.IdempotencyKey))
        {
            (discussion, created) = await store.GetOrCreateIdempotentAsync(
                createReq.IdempotencyKey, agentId, UserId(ctx), type,
                createReq.QualityTier, createReq.Provider, ctx.RequestAborted, title);
        }
        else
        {
            discussion = await store.CreateAsync(title, agentId, UserId(ctx), type,
                createReq?.QualityTier, createReq?.Provider, ctx.RequestAborted);
        }

        // A reused key may name a discussion this caller can't touch, or one closed since.
        if (!created && brief is not null)
        {
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();
        }

        // Chosen before anything is published or briefed, so the first turn already follows it.
        if (created && createReq?.LiveTimeline is { } liveTimeline)
            discussion = await store.SetLiveTimelineAsync(discussion.EntityId, liveTimeline, ctx.RequestAborted)
                ?? discussion;
        // "Run on", stored before the session starts so the first one already runs there.
        if (created && createReq?.RunOnNodeId is { } runOnNodeId)
            discussion = await store.SetRunOnNodeAsync(discussion.EntityId, runOnNodeId, ctx.RequestAborted)
                ?? discussion;
        // Orchestrated before the brief, so the first turn already registers its idle callback.
        if (created && createReq?.Orchestrated == true && DiscussionOrchestration.Refusal(discussion) is null)
            discussion = await store.SetOrchestratedAsync(discussion.EntityId, true, ctx.RequestAborted) ?? discussion;

        if (created)
        {
            await events.PublishAsync("discussion.created", new JsonObject
            {
                ["discussionId"] = discussion.Id,
                ["agentId"] = discussion.AgentId,
                ["status"] = discussion.Status,
                ["type"] = discussion.Type,
            });

            if (discussion.Type != "live")
                _ = live.PostAsync("discussion", $"New discussion: \"{discussion.Title ?? "untitled"}\"");
        }
        else if (brief is null)
            return Results.Ok(DiscussionStore.ToInfo(discussion));

        // Before the session starts, so its creation drains the brief. Keyed on the discussion: a
        // retry after a crash anywhere in here finds the same record and the same admission key.
        EventInjectionResult? briefResult = null;
        if (brief is not null)
        {
            var stamped = await EventSender.ResolveAsync(ctx.User, store, discussion, ctx.RequestAborted);
            if (stamped is not null) stamped = stamped with { RequestedIn = requestedIn };
            briefResult = await injector.InjectCreationBriefAsync(discussion, brief, UserId(ctx), stamped, ctx.RequestAborted);
            await SentNote.RecordAsync(ctx.User, store, injector, discussion, brief, briefResult.MessageUid,
                SentNote.Failed(briefResult.Delivery), UserId(ctx), ctx.RequestAborted);
        }

        // Delivery discussions populated through nova-message do not need an
        // empty provider session. Create it on the first user reply instead,
        // when MessagePipeline can also replay the persisted assistant post.
        if (createReq?.DeferSession != true && briefResult?.Delivery != EventDelivery.Denied)
        {
            var questionDiscussionId = brief is null ? null : await BriefQuestionDiscussionAsync(discussion, ctx, store);
            pipeline.BeginSessionCreation(discussion,
                NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId),
                DelegateEndpoints.CallerSessionId(ctx.User), questionDiscussionId);
        }

        if (briefResult is null) return Results.Ok(DiscussionStore.ToInfo(discussion));

        var info = JsonSerializer.SerializeToNode(DiscussionStore.ToInfo(discussion))!.AsObject();
        info["brief"] = new JsonObject
        {
            ["delivery"] = briefResult.Delivery switch
            {
                EventDelivery.Delivered or EventDelivery.Reused => "delivered",
                EventDelivery.Queued => "queued",
                EventDelivery.Failed => "failed",
                EventDelivery.Denied => "denied",
                _ => "undeliverable",
            },
            ["messageUid"] = briefResult.MessageUid,
        };
        // The discussion exists either way, so a caller retrying under its key can recover it.
        var status = briefResult.Delivery switch
        {
            EventDelivery.Delivered or EventDelivery.Reused or EventDelivery.Queued => StatusCodes.Status200OK,
            EventDelivery.Failed => StatusCodes.Status502BadGateway,
            EventDelivery.Denied => StatusCodes.Status409Conflict,
            _ => StatusCodes.Status422UnprocessableEntity,
        };
        return Results.Json(info, statusCode: status);
    }

    /// <summary>
    /// <c>/message</c> means a person talking: display text, images, delivery modes and queue
    /// items have no meaning for a note, and quietly converting would keep the wrong call alive.
    /// </summary>
    internal static IResult? RefuseAgentMessage(HttpContext ctx, string discussionId)
        => DiscussionAccessPolicy.ReadSignedActor(ctx.User) is { IsAgent: true }
            ? Results.Json(new
            {
                error = "agent_must_post_event",
                message = $"This route is a person talking, and you are an Agent. POST /api/apps/nova/discussions/{discussionId}/event with {{content}} instead: the server states who sent it. To start a new discussion in one call, POST /api/apps/nova/discussions with {{title, brief}}.",
            }, statusCode: StatusCodes.Status409Conflict)
            : null;

    internal static async Task<IResult> AttachWorktreeAsync(DiscussionRead discussion, AttachWorktreeRequest request,
        HttpContext ctx, DiscussionStore store, CodeWorktreeClient code, IEntityStore entities,
        IPluginEvents? events = null)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
        if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();
        if (string.IsNullOrWhiteSpace(request.Repository) || string.IsNullOrWhiteSpace(request.Branch))
            return Results.BadRequest(new { error = "invalid_request", message = "repository and branch are required" });

        var (repository, repositoryError) = await DelegateEndpoints.ResolveRepositoryAsync(
            entities, request.Repository, ctx.RequestAborted);
        if (repositoryError is not null) return repositoryError;

        var outcome = await code.ResolveAsync(ctx, repository!, request.Branch, request.Base, ctx.RequestAborted);
        if (outcome.Failure is { } failure)
            return Results.Json(new { error = failure.Error, message = failure.Message }, statusCode: failure.StatusCode);
        var worktree = outcome.Worktree!;

        var attached = await store.AttachWorktreeAsync(discussion.EntityId,
            new WorktreeAttachment(worktree.RepositoryId, worktree.RepositoryName, worktree.Branch,
                worktree.Path.Replace('\\', '/'), DateTimeOffset.UtcNow), ctx.RequestAborted);
        if (attached is not var (items, added)) return NotFound();
        if (added) await PublishChangedAsync(events, discussion, ctx.RequestAborted);
        return Results.Ok(new
        {
            attached = added,
            created = worktree.Created,
            isCheckout = worktree.IsCheckout,
            items,
        });
    }

    internal static async Task<IResult> DetachWorktreeAsync(DiscussionRead discussion, DetachWorktreeRequest request,
        HttpContext ctx, DiscussionStore store, IPluginEvents? events = null)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
        if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();
        if (string.IsNullOrWhiteSpace(request.Path))
            return Results.BadRequest(new { error = "invalid_request", message = "path is required" });

        var detached = await store.DetachWorktreeAsync(discussion.EntityId, request.Path, ctx.RequestAborted);
        if (detached is not var (items, removed)) return NotFound();
        if (removed) await PublishChangedAsync(events, discussion, ctx.RequestAborted);
        return Results.Ok(new { detached = removed, items });
    }

    /// <summary>
    /// Sets whether a discussion's context carries the LIVE timeline. Whoever may access the
    /// discussion (as for its title and worktrees) may choose: the person, or an Agent acting for them.
    /// </summary>
    internal static async Task<IResult> SetLiveTimelineAsync(DiscussionRead discussion,
        DiscussionLiveTimelineRequest? request, HttpContext ctx, DiscussionStore store, IPluginEvents? events = null)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        bool? value;
        switch (request?.LiveTimeline.ValueKind)
        {
            case JsonValueKind.True: value = true; break;
            case JsonValueKind.False: value = false; break;
            case JsonValueKind.Null: value = null; break;
            default:
                return Results.BadRequest(new
                {
                    error = "invalid_request",
                    message = "liveTimeline must be true, false, or null to follow the discussion type's default",
                });
        }

        var updated = await store.SetLiveTimelineAsync(discussion.EntityId, value, ctx.RequestAborted);
        if (updated is null) return NotFound();
        if (updated.LiveTimelineSetting != discussion.LiveTimelineSetting)
            await PublishChangedAsync(events, updated, ctx.RequestAborted);
        return Results.Ok(DiscussionStore.ToInfo(updated));
    }

    /// <summary>
    /// Marks or clears a discussion as Orchestrated. Same access as its LIVE timeline: the person, or an Agent
    /// acting for them. Turning it on while the discussion is idle hands it to the Heartbeat at once; mid-turn, the
    /// orchestration sweeper's repair hands it over once that turn is done.
    /// </summary>
    internal static async Task<IResult> SetOrchestratedAsync(DiscussionRead discussion,
        DiscussionOrchestratedRequest? request, HttpContext ctx, DiscussionStore store, EventInjector injector,
        IPluginEvents? events = null, RedComputeClient? redCompute = null)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (request?.Orchestrated.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Results.BadRequest(new { error = "invalid_request", message = "orchestrated must be true or false" });
        var value = request!.Orchestrated.ValueKind == JsonValueKind.True;
        if (DiscussionStatus.IsClosed(discussion.Status)) return Closed();
        if (value && await DiscussionOrchestration.RefusalAsync(store, discussion, ctx.RequestAborted) is { } refusal)
            return Results.Conflict(new { error = "not_orchestratable", message = refusal });

        var updated = await store.SetOrchestratedAsync(discussion.EntityId, value, ctx.RequestAborted);
        if (updated is null) return NotFound();
        if (updated.Orchestrated != discussion.Orchestrated)
        {
            await PublishChangedAsync(events, updated, ctx.RequestAborted);
            if (value && updated.Status == DiscussionStatus.Idle && updated.SessionId is not null)
            {
                await DiscussionOrchestration.HandOffNowAsync(store, store.Entities, injector, updated, ctx.RequestAborted,
                    redCompute: redCompute);
                updated = await store.GetAsync(updated.Id, ctx.RequestAborted) ?? updated;
            }
        }
        return Results.Ok(DiscussionStore.ToInfo(updated));
    }

    private static IResult InvalidRunOnNode() => Results.BadRequest(new
    {
        error = "invalid_node_id",
        message = "nodeId must be a node id from GET /compute/nodes (at most 512 characters), or null for Automatic",
    });

    /// <summary>
    /// Sets the node a discussion's new sessions run on ("Run on"), or null for Automatic. Whoever may access the
    /// discussion may choose, as for its LIVE timeline. The current session stays where it runs: sessions are
    /// pinned, so the change applies from the next one. Each session start checks the node against RedCompute's
    /// node list and starts automatically when it is no longer listed.
    /// </summary>
    internal static async Task<IResult> SetRunOnNodeAsync(DiscussionRead discussion,
        DiscussionRunOnRequest? request, HttpContext ctx, DiscussionStore store, IPluginEvents? events = null)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        string? value;
        switch (request?.NodeId.ValueKind)
        {
            case JsonValueKind.String when ComputePlacement.IsText(request.NodeId.GetString()):
                value = request.NodeId.GetString();
                break;
            case JsonValueKind.Null: value = null; break;
            default: return InvalidRunOnNode();
        }

        var updated = await store.SetRunOnNodeAsync(discussion.EntityId, value, ctx.RequestAborted);
        if (updated is null) return NotFound();
        if (updated.RunOnNodeId != discussion.RunOnNodeId)
            await PublishChangedAsync(events, updated, ctx.RequestAborted);
        return Results.Ok(DiscussionStore.ToInfo(updated));
    }

    /// <summary>
    /// The caller's current LIVE timeline: the open LIVE they can read (a signed Agent's own first,
    /// as the <c>live</c> alias resolves), read exactly as reading that discussion is authorized.
    /// Query: limit (1-100, default 15), before and since (ISO 8601, exclusive), source (as a
    /// context line names it, e.g. <c>mail</c>).
    /// </summary>
    internal static async Task<IResult> ReadLiveTimelineAsync(HttpContext ctx, DiscussionStore store,
        IDiscussions discussions, AgentDirectory agents)
    {
        var query = ctx.Request.Query;
        var limit = LiveTimelineContext.MaxEvents;
        if (query["limit"].FirstOrDefault() is { Length: > 0 } rawLimit
            && (!int.TryParse(rawLimit, out limit) || limit < 1 || limit > LiveTimelineContext.MaxPage))
            return Results.BadRequest(new { error = "invalid_request", message = $"limit must be 1-{LiveTimelineContext.MaxPage}" });
        if (!LiveTimelineContext.TryParseTime(query["before"].FirstOrDefault(), out var before))
            return Results.BadRequest(new { error = "invalid_request", message = "before must be an ISO 8601 timestamp" });
        if (!LiveTimelineContext.TryParseTime(query["since"].FirstOrDefault(), out var since))
            return Results.BadRequest(new { error = "invalid_request", message = "since must be an ISO 8601 timestamp" });
        var source = query["source"].FirstOrDefault();

        // On an install with several people the first open LIVE can be someone else's: pick among
        // those the caller may read, and only when there is none answer as reading the alias would.
        var lives = await store.ListByTypeAsync("live", ct: ctx.RequestAborted);
        var callerAgent = SignedAgentId(ctx);
        var live = LiveDiscussionAlias.FirstOpenFor(
                lives.Where(d => DiscussionAccessPolicy.CanRead(d, ctx)).ToList(), callerAgent, agents.NovaAgentId)
            ?? LiveDiscussionAlias.FirstOpenFor(lives, callerAgent, agents.NovaAgentId);
        if (live is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(live, ctx)) return AccessDenied(live);

        var messages = await discussions.GetMessagesAsync(live.EntityId, ct: ctx.RequestAborted);
        var (events, hasMore) = LiveTimelineContext.Page(messages, limit, before, since, source);
        return Results.Ok(new
        {
            discussionId = live.Id,
            events = events.Select(e => new
            {
                source = LiveTimelineContext.SourceName(e.Source),
                content = e.Content,
                timestamp = e.Timestamp,
            }),
            hasMore,
        });
    }

    // The header chips read the discussion record; this is the event that makes clients re-read it.
    internal static Task PublishDiscussionChangedAsync(IPluginEvents? events, DiscussionRead discussion, CancellationToken ct)
        => PublishChangedAsync(events, discussion, ct);

    private static async Task PublishChangedAsync(IPluginEvents? events, DiscussionRead discussion, CancellationToken ct)
    {
        if (events is null) return;
        try
        {
            await events.PublishAsync("discussion.changed", new JsonObject
            {
                ["discussionId"] = discussion.Id,
                ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                ["confidential"] = discussion.Confidential,
            }, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException) { }
    }

    internal static async Task<IResult> WorktreeAttachmentsAsync(string? repositoryId, HttpContext ctx, DiscussionStore store)
    {
        if (string.IsNullOrWhiteSpace(repositoryId))
            return Results.BadRequest(new { error = "invalid_request", message = "repositoryId is required" });
        var matches = (await store.ListOpenAsync(ct: ctx.RequestAborted))
            .Where(d => DiscussionAccessPolicy.CanRead(d, ctx))
            .SelectMany(d => (d.Worktrees ?? [])
                .Where(a => string.Equals(a.RepositoryId, repositoryId, StringComparison.OrdinalIgnoreCase))
                .Select(a => new
                {
                    discussionId = d.Id,
                    title = d.Title,
                    status = d.Status,
                    agentId = d.AgentId,
                    repositoryId = a.RepositoryId,
                    repositoryName = a.RepositoryName,
                    branch = a.Branch,
                    path = a.Path,
                    attachedAt = a.AttachedAt,
                }))
            .ToList();
        return Results.Ok(new { repositoryId, items = matches });
    }

    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/maintenance", async (RedComputeClient redCompute, HttpContext context) =>
        {
            var result = await redCompute.GetMaintenanceStatusAsync(context.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithDescription("Authenticated update pause and aggregate active-turn progress; no private session details.");

        group.MapGet("/discussions/delegations", async (HttpContext ctx, DiscussionStore store, DelegationActivity activity) =>
        {
            var changed = ctx.Request.Query["sessionId"].Select(id => id ?? "").ToHashSet(StringComparer.Ordinal);
            if (changed.Count > 200 || changed.Any(id => !DelegationActivity.ValidSessionId(id)))
                return Results.BadRequest(new { error = "invalid_session_id" });
            return Results.Ok(await activity.ReadAsync(await store.ListOpenAsync(ct: ctx.RequestAborted), ctx,
                ctx.RequestAborted, changed, ctx.Request.Query["fresh"] == "true"));
        })
            .WithName("NovaDiscussionDelegations")
            .WithSummary("Ongoing originating-discussion delegations")
            .WithDescription("Authorized read-only activity for distinct durably linked delegated sessions, using canonical session and input-queue state. Unavailable observations preserve unresolved work without claiming completion; parent discussion status is unchanged.")
            .Produces<IReadOnlyDictionary<string, DiscussionDelegationActivity>>();

        group.MapGet("/discussions", async (HttpContext ctx, DiscussionStore store) =>
        {
            var status = ctx.Request.Query["status"].FirstOrDefault();
            var search = ctx.Request.Query["search"].FirstOrDefault();
            var agentFilter = ctx.Request.Query["agent"].FirstOrDefault();

            // Opt-in page envelope for archive mode. Callers that omit limit keep
            // the historical array response, while the UI never downloads the
            // entire archive. Authorization is applied before the cursor boundary.
            if (status == DiscussionStatus.Archived
                && ctx.Request.Query.TryGetValue("limit", out var archivedLimitValue))
            {
                if (!int.TryParse(archivedLimitValue.FirstOrDefault(), out var archivedLimit))
                    return Results.BadRequest(new { error = "invalid_limit" });
                var includeLive = ctx.Request.Query["includeLive"].FirstOrDefault() != "false";
                var includeHeartbeats = ctx.Request.Query["includeHeartbeats"].FirstOrDefault() == "true";
                var includeArchiving = ctx.Request.Query["includeArchiving"].FirstOrDefault() != "false";
                try
                {
                    var page = await store.ListArchivedPageAsync(
                        archivedLimit,
                        ctx.Request.Query["cursor"].FirstOrDefault(),
                        search,
                        agentFilter,
                        includeLive,
                        includeHeartbeats,
                        includeArchiving,
                        discussion => DiscussionAccessPolicy.CanRead(discussion, ctx),
                        ctx.RequestAborted);
                    return Results.Ok(new
                    {
                        items = page.Items.Select(DiscussionStore.ToInfo),
                        nextCursor = page.NextCursor,
                        hasMore = page.HasMore,
                    });
                }
                catch (ArgumentException)
                {
                    return Results.BadRequest(new { error = "invalid_cursor" });
                }
            }

            IEnumerable<DiscussionRead> filtered = !string.IsNullOrEmpty(status)
                ? await store.ListByStatusAsync(status, agentFilter, ctx.RequestAborted)
                : await store.ListOpenAsync(agentFilter, ctx.RequestAborted);

            if (!string.IsNullOrEmpty(search))
                filtered = filtered.Where(d => d.Title != null && d.Title.Contains(search, StringComparison.OrdinalIgnoreCase));

            filtered = filtered.Where(d => DiscussionAccessPolicy.CanRead(d, ctx));

            return Results.Ok(filtered.Select(DiscussionStore.ToInfo));
        })
            .WithSummary("Lists the discussions the caller can read. Query: status, search, agent; with status archived and a limit it returns a cursor page instead of a plain array.");

        group.MapGet("/discussions/pending", async (HttpContext ctx, DiscussionStore store) =>
        {
            var discussions = (await store.ListOpenAsync())
                // Heartbeat discussions never count as pending: no unread pill, no
                // badge — the heartbeat is a place you visit, not one that calls you.
                .Where(d => d.Type != HeartbeatService.DiscussionType)
                .Where(d => DiscussionAccessPolicy.CanRead(d, ctx))
                .ToList();

            var count = discussions.Count(d =>
                d.Status == DiscussionStatus.Idle
                && d.ConversationRevision > d.ReadConversationRevision);

            return Results.Ok(new { count });
        })
            .WithSummary("Returns the count of idle open discussions with replies the caller has not read, excluding heartbeat discussions.");

        group.MapPost("/discussions/sync", async (HttpContext ctx, DiscussionStore store,
            RedComputeClient redCompute, ConversationUnread conversationUnread) =>
        {
            var discussions = (await store.ListOpenAsync())
                .Where(d => d.SessionId != null)
                .Where(d => DiscussionAccessPolicy.CanRead(d, ctx))
                .ToList();

            if (discussions.Count == 0)
                return Results.Ok(new { synced = 0 });

            var sessions = await redCompute.GetSessionsAsync(50);
            if (sessions == null)
                return Results.Ok(discussions.Select(DiscussionStore.ToInfo)); // RedCompute unreachable — leave as-is

            var statuses = sessions.ToDictionary(s => s.Id);
            for (var i = 0; i < discussions.Count; i++)
            {
                var d = discussions[i];
                if (d.SessionId == null) continue;
                statuses.TryGetValue(d.SessionId, out var rcSession);

                // The session list is a recency window, not the full set — a quiet
                // session falling out of it is no evidence it stopped. Probe it
                // directly before declaring a live discussion dead; a null probe
                // (RedCompute unreachable) leaves the status unchanged.
                if (rcSession == null && d.Status is "idle" or "thinking")
                {
                    var state = await redCompute.GetSessionStateAsync(d.SessionId);
                    if (state is not null)
                        rcSession = new RedComputeClient.SessionListEntry(
                            d.SessionId, state.Status, 0, state.StopReason);
                }

                // Reconcile activity as well as liveness. Previously an Active
                // RedCompute session remained `idle` in the discussion entity,
                // so a refresh could turn a visibly running thread green.
                var newStatus = DiscussionStatus.FromSessionStatus(
                    rcSession?.Status, d.Type, rcSession?.StopReason);

                if (newStatus != null && newStatus != d.Status)
                {
                    // State-machine write: refused (null) if the discussion closed
                    // (archiving/archived) while this sweep was probing sessions.
                    var applied = await store.TrySetStatusAsync(d.EntityId, newStatus);
                    if (applied != null)
                        discussions[i] = d with { Status = applied };
                }

                if (newStatus == DiscussionStatus.Idle)
                    discussions[i] = await conversationUnread.ReconcileSettledAsync(discussions[i]);
            }

            return Results.Ok(discussions.Select(DiscussionStore.ToInfo));
        })
            .WithSummary("Reconciles the status of the caller's open discussions with their RedCompute sessions and returns them. Sends nothing to the sessions.");

        group.MapPost("/discussions", async (HttpContext ctx, DiscussionStore store, AgentDirectory agents, MessagePipeline pipeline, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events, LiveEvents live, EventInjector injector) =>
        {
            CreateDiscussionRequest? createReq = null;
            try { createReq = await ctx.Request.ReadFromJsonAsync<CreateDiscussionRequest>(JsonOptions); }
            catch { /* body is optional */ }
            return await CreateDiscussionAsync(createReq, ctx, store, agents, pipeline, events, live, injector);
        })
            .WithSummary("Creates a discussion and starts its provider session, owned by the signed-in person or the calling Agent's beneficiary. The body is optional: agentId, type, qualityTier, provider, deferSession, idempotencyKey, title (kept: automatic titling won't overwrite it), liveTimeline (boolean: whether its context carries the LIVE timeline; omitted follows the type: on for live and heartbeat, off otherwise), nodeId (\"Run on\": a node id from GET /compute/nodes its sessions run on; omitted or null is Automatic), brief (what it should do: posted as an event the new session takes, the server stating who sent it), requestedIn ({discussionId, messageUid}: the message where the person asked for this; signed Agents only, needs a brief, 403 for a discussion the caller can't read). brief with deferSession is a 400; a retry under idempotencyKey reuses the discussion and its brief. A second open live or heartbeat discussion for the same Agent returns 409. orchestrated (boolean): Orchestrated from the start (see PUT /discussions/{id}/orchestrated); 400 for live or heartbeat, 409 not_orchestratable when the Agent has no open Heartbeat.")
            .WithMetadata(new AcceptsMetadata([], typeof(CreateDiscussionRequest)));

        group.MapGet("/discussions/live", async (HttpContext ctx, DiscussionStore store) =>
        {
            var agentFilter = ctx.Request.Query["agent"].FirstOrDefault();
            var live = (await store.ListByTypeAsync("live", agentFilter, ctx.RequestAborted))
                .Where(d => !DiscussionStatus.IsClosed(d.Status)
                    && DiscussionAccessPolicy.CanRead(d, ctx))
                .Select(DiscussionStore.ToInfo);
            return Results.Ok(live);
        })
            .WithSummary("Lists the open LIVE discussions the caller can read. Query: agent.");

        group.MapGet("/discussions/search", async (
            HttpContext ctx,
            DiscussionStore store,
            ISearch search,
            ISearchAccessScopeProvider searchAccess) =>
        {
            var q = ctx.Request.Query["q"].FirstOrDefault();
            var requestedStatus = ctx.Request.Query["status"].FirstOrDefault();
            var agentFilter = ctx.Request.Query["agent"].FirstOrDefault();
            var includeLive = ctx.Request.Query.TryGetValue("includeLive", out var includeLiveValue)
                ? includeLiveValue.FirstOrDefault() != "false"
                : (bool?)null;
            var includeHeartbeats = ctx.Request.Query.TryGetValue("includeHeartbeats", out var includeHeartbeatsValue)
                ? includeHeartbeatsValue.FirstOrDefault() == "true"
                : (bool?)null;
            if (string.IsNullOrWhiteSpace(q))
                return Results.BadRequest(new { error = "Query parameter 'q' is required" });

            var limit = 20;
            if (ctx.Request.Query.TryGetValue("limit", out var lv) && int.TryParse(lv, out var parsed))
                limit = Math.Clamp(parsed, 1, 100);

            // Thin adapter over the kernel conversation search. Two streams cover a
            // discussion's content: nova-messages (events, proactive posts, image
            // messages — keyed by the discussion entity) and session-messages (the
            // actual transcript, keyed by the ai-session entity and mapped back to
            // the discussion through its session_id).
            var accessScope = await searchAccess.ResolveAsync(ctx.User, ctx.RequestAborted);
            var result = await search.SearchConversationsAsync(new ConversationSearchQuery
            {
                Query = q,
                Streams = ["nova-messages", "session-messages"],
                Limit = 100,
                SnippetsPerConversation = 3,
                AccessScope = accessScope,
            }, ctx.RequestAborted);

            var byEntityId = new Dictionary<Guid, DiscussionRead?>();
            var bySessionId = new Dictionary<string, DiscussionRead?>();

            // Kernel groups arrive best-ranked first; a discussion hit in both streams
            // merges into one result. Non-Nova conversations (other apps' sessions or
            // discussions) simply don't resolve and are skipped.
            var merged = new Dictionary<string, (DiscussionRead Discussion, int MatchCount, List<ConversationSearchHit> Hits)>();
            foreach (var g in result.Groups)
            {
                DiscussionRead? disc = null;
                if (g.EntityId is { } eid)
                {
                    if (!byEntityId.TryGetValue(eid, out disc))
                    {
                        disc = await store.GetAsync(eid, ctx.RequestAborted);
                        byEntityId[eid] = disc;
                    }
                }
                if (disc is null && g.Entity is { TypeSlug: "ai-session" }
                    && g.Entity.Data["session_id"]?.GetValue<string>() is { } sid)
                {
                    if (!bySessionId.TryGetValue(sid, out disc))
                    {
                        disc = await store.GetBySessionIdAsync(sid, ctx.RequestAborted);
                        bySessionId[sid] = disc;
                    }
                }
                if (disc == null || !DiscussionAccessPolicy.CanRead(disc, ctx)) continue;
                if (requestedStatus == DiscussionStatus.Archived
                    && !DiscussionStatus.IsClosed(disc.Status)) continue;
                if (agentFilter is not null && disc.AgentId is not null
                    && disc.AgentId != agentFilter) continue;
                if (!MatchesSearchTypeScope(disc, includeLive, includeHeartbeats)) continue;

                if (merged.TryGetValue(disc.Id, out var existing))
                    merged[disc.Id] = (disc, existing.MatchCount + g.HitCount, [.. existing.Hits, .. g.Hits]);
                else
                    merged[disc.Id] = (disc, g.HitCount, g.Hits.ToList());
            }

            var displayTitle = DiscussionDisplayTitle.Resolver(
                merged.Values.Select(m => DiscussionDisplayTitle.Of(m.Discussion)));
            var results = merged.Values
                .Take(limit)
                .Select(m => new
                {
                    discussionId = m.Discussion.Id,
                    title = m.Discussion.Title,
                    // Agent-facing name: untitled LIVEs read "Live · <UTC start date>".
                    // The browser derives its own in the viewer's locale.
                    displayTitle = displayTitle(DiscussionDisplayTitle.Of(m.Discussion)),
                    status = m.Discussion.Status,
                    lastActivity = m.Discussion.LastActivity,
                    matchCount = m.MatchCount,
                    snippets = m.Hits
                        .OrderByDescending(h => h.CreatedAt)
                        .Take(3)
                        .Select(h => new
                        {
                            role = h.Role ?? "",
                            timestamp = h.CreatedAt.UtcDateTime,
                            snippet = h.Snippet.Replace("**", ""),
                        }),
                    discussion = DiscussionStore.ToInfo(m.Discussion),
                });

            return Results.Ok(new { query = q, results });
        })
            .WithSummary("Searches discussion content for the q query parameter (required). Optional: status, agent, includeLive, includeHeartbeats, limit (1 to 100, default 20).");

        group.MapGet("/discussions/export", async (HttpContext ctx, DiscussionStore store, ConversationExporter exporter) =>
        {
            var since = DateTime.UtcNow.AddDays(-7);
            if (ctx.Request.Query["since"].FirstOrDefault() is { } s
                && !DateTime.TryParse(s, null, System.Globalization.DateTimeStyles.RoundtripKind, out since))
                return Results.BadRequest(new { error = "invalid_since", message = "since must be an ISO 8601 date and time" });
            var limit = 50;
            if (ctx.Request.Query.TryGetValue("limit", out var lv) && int.TryParse(lv, out var parsed))
                limit = Math.Clamp(parsed, 1, 200);

            var discussions = (await store.ListOpenAndRecentlyClosedAsync(since, ct: ctx.RequestAborted))
                .Where(d => d.LastActivity >= since && DiscussionAccessPolicy.CanRead(d, ctx))
                .Where(d => !d.Confidential)
                .Take(limit)
                .ToList();

            var markdown = await exporter.ExportAsync(discussions, since);
            return Results.Text(markdown, "text/markdown");
        })
            .WithSummary("Exports recent readable, non-confidential discussions as Markdown. Query: since (ISO time, default last 7 days), limit (1 to 200, default 50).");

        group.MapGet("/discussions/{id}/delegation-exchange", async (
            string id, [FromQuery] string session, HttpContext ctx, DiscussionStore store,
            IDiscussions discussions, RedComputeClient compute) =>
        {
            var current = await store.GetAsync(id, ctx.RequestAborted);
            if (current is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(current, ctx)) return AccessDenied(current);
            if (!DelegationActivity.ValidSessionId(session)) return NotFound();

            try
            {
                var exchange = await DelegationExchange.ReadAsync(discussions, compute, current, session, ctx.RequestAborted);
                return exchange is null ? NotFound() : Results.Ok(exchange);
            }
            catch (OperationCanceledException) when (ctx.RequestAborted.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                ctx.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("Nova.DelegationExchange")
                    .LogWarning(ex, "Could not read delegation exchange for discussion {DiscussionId}", id);
                return Results.Json(new { error = "delegation_exchange_unavailable" }, statusCode: 503);
            }
        })
            .WithSummary("Reads the authorized exchange between this discussion and a Code session it delegated to. Query: session (Code session ID).");

        group.MapGet("/discussions/{id}/note-exchange", async (
            string id, [FromQuery] string other, HttpContext ctx, DiscussionStore store, IDiscussions discussions) =>
        {
            var current = await store.GetAsync(id, ctx.RequestAborted);
            if (current is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(current, ctx)) return AccessDenied(current);

            var counterpart = await store.GetAsync(other, ctx.RequestAborted);
            if (counterpart is null || counterpart.Id == current.Id
                || (counterpart.Confidential && !current.Confidential)
                || !DiscussionAccessPolicy.CanRead(counterpart, ctx))
                return NotFound();

            var notes = await AgentNoteExchange.ReadAsync(discussions, current, counterpart, ctx.RequestAborted);
            return Results.Ok(new { discussion = DiscussionStore.ToInfo(counterpart), notes });
        })
            .WithSummary("Reads the authorized exchange of Agent notes between this discussion and the other discussion. Query: other (discussion ID).");

        group.MapGet("/discussions/{id}/history-page", async (
            string id,
            HttpContext ctx,
            DiscussionStore store,
            IDiscussions discussions,
            RedComputeClient redCompute,
            ConversationUnread conversationUnread) =>
        {
            var before = ctx.Request.Query["before"].FirstOrDefault();
            var after = ctx.Request.Query["after"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(before) && !string.IsNullOrWhiteSpace(after))
                return HistoryError(400, "invalid_pagination", "before and after are mutually exclusive");

            var limit = 500;
            var requestedLimit = ctx.Request.Query["limit"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(requestedLimit))
            {
                if (!int.TryParse(requestedLimit, out limit))
                    return HistoryError(400, "invalid_pagination", "limit must be an integer");
                limit = Math.Clamp(limit, 1, 500);
            }

            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var direction = !string.IsNullOrWhiteSpace(before)
                ? "before"
                : !string.IsNullOrWhiteSpace(after) ? "after" : "newest";
            var edge = direction == "before"
                ? HistoryPageCursorEdge.Oldest
                : HistoryPageCursorEdge.Newest;
            var sessionlessEpoch = discussion.SessionId is null
                ? $"discussion:{discussion.EntityId:N}"
                : null;

            HistoryPageCursor? cursor = null;
            try
            {
                var encoded = direction == "before" ? before : after;
                if (!string.IsNullOrWhiteSpace(encoded))
                {
                    cursor = HistoryPageCursorCodec.Decode(
                        encoded,
                        discussion.Id,
                        discussion.SessionId,
                        sessionlessEpoch,
                        edge);
                }
            }
            catch (HistoryPageCursorException ex)
            {
                return HistoryError(
                    ex.Code == "invalid_cursor" ? 400 : 409,
                    ex.Code,
                    ex.Message);
            }

            SessionTranscriptPage? transcript = null;
            if (discussion.SessionId is not null)
            {
                // An empty transcript has no Compute keyset anchor. Older requests
                // then advance only the overlay half of the composite cursor.
                var skipComputeBefore = direction == "before"
                    && cursor is { ComputeCursor: null };
                if (!skipComputeBefore)
                {
                    SessionTranscriptPageResult result;
                    try
                    {
                        result = await redCompute.GetTranscriptPageAsync(
                            discussion.SessionId,
                            limit,
                            before: direction == "before" ? cursor?.ComputeCursor : null,
                            after: direction == "after" ? cursor?.ComputeCursor : null,
                            ctx.RequestAborted);
                    }
                    catch (Exception ex) when (!ctx.RequestAborted.IsCancellationRequested)
                    {
                        return HistoryError(503, "redcompute_unavailable", ex.Message);
                    }

                    if (!result.Success)
                    {
                        if (result.StatusCode == 200)
                            return HistoryError(502, "invalid_transcript_page", "RedCompute returned an invalid transcript page");

                        var upstreamError = ReadErrorCode(result.Content);
                        if (upstreamError == "transcript_cursor_stale")
                            return HistoryError(409, "history_cursor_stale", "The history cursor belongs to an earlier transcript epoch");
                        if (upstreamError == "transcript_cursor_mismatch")
                            return HistoryError(409, "history_cursor_mismatch", "The history cursor does not match this discussion");
                        return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
                    }
                    transcript = result.Value!;
                }

                if (cursor?.Epoch is { } cursorEpoch
                    && transcript is not null
                    && !string.Equals(cursorEpoch, transcript.Page.Epoch, StringComparison.Ordinal))
                    return HistoryError(409, "history_cursor_stale", "The history cursor belongs to an earlier transcript epoch");

                // A discussion can begin with overlays before its first canonical
                // transcript record exists. If more than one canonical page then
                // appears, treating the newest page as an ordinary `after` append
                // would strand its older prefix because the prior composite cursor
                // had no Compute anchor. Force the client through its existing
                // per-discussion reset/newest path so it installs a truthful oldest
                // cursor and hasEarlier fact.
                if (RequiresCanonicalBackfillReset(direction, cursor, transcript))
                    return HistoryError(
                        409,
                        "history_cursor_stale",
                        "Canonical transcript history appeared behind an overlay-only cursor; restart at the newest page");

                if (transcript is not null)
                {
                    if (transcript.Messages.Any(message => message.RecordCreatedAt is null))
                        return HistoryError(502, "invalid_transcript_page", "RedCompute transcript records do not expose storage boundaries");

                    var sessionStatus = DiscussionStatus.FromSessionStatus(
                        transcript.Session.Status,
                        discussion.Type,
                        transcript.Session.StopReason);
                    if (sessionStatus is not null && sessionStatus != discussion.Status)
                    {
                        var applied = await store.TrySetStatusAsync(
                            discussion.EntityId,
                            sessionStatus,
                            ctx.RequestAborted);
                        if (applied is not null)
                            discussion = discussion with { Status = applied };
                    }
                    if (transcript.Session.Status == "Idle")
                    {
                        discussion = await conversationUnread.ReconcileSettledAsync(
                            discussion,
                            ctx.RequestAborted);
                    }

                    var titled = await store.TryApplySessionTitleAsync(
                        discussion.EntityId,
                        transcript.Session.Title,
                        ctx.RequestAborted);
                    if (titled is not null)
                        discussion = titled;
                }
            }

            var epoch = transcript?.Page.Epoch ?? cursor?.Epoch ?? sessionlessEpoch!;
            OverlayPageRead overlayPage;
            try
            {
                overlayPage = await ReadOverlayPageAsync(
                    discussions,
                    discussion,
                    transcript,
                    cursor,
                    direction,
                    limit,
                    ctx.RequestAborted);
            }
            catch (HistoryOverlayPageTooLargeException ex)
            {
                return HistoryError(413, "history_overlay_page_too_large", ex.Message);
            }
            catch (NotSupportedException ex)
            {
                return HistoryError(503, "history_paging_unavailable", ex.Message);
            }

            var canonicalUserUids = (transcript?.Messages ?? [])
                .Where(message => message.Role == "user" && !string.IsNullOrWhiteSpace(message.MessageUid))
                .Select(message => message.MessageUid!)
                .ToHashSet(StringComparer.Ordinal);
            var canonicalAssistantUids = (transcript?.Messages ?? [])
                .Where(message => message.Role == "assistant" && !string.IsNullOrWhiteSpace(message.MessageUid))
                .Select(message => message.MessageUid!)
                .ToHashSet(StringComparer.Ordinal);
            var overlays = ProjectHistoryOverlays(
                overlayPage.Messages,
                canonicalUserUids,
                canonicalAssistantUids,
                sessionBacked: discussion.SessionId is not null,
                allowUserBridges: direction != "before",
                heldUids: discussion.HeldEventUids);

            var canonicalMessages = ProjectCanonicalHistoryMessages(transcript?.Messages ?? []);
            var oldestBoundary = BoundaryAt(canonicalMessages, first: true)
                ?? BoundaryAt(overlayPage.Messages, first: true)
                ?? cursor?.Boundary;
            var newestBoundary = MaxBoundary(
                BoundaryAt(canonicalMessages, first: false),
                BoundaryAt(overlayPage.Messages, first: false))
                ?? cursor?.Boundary;
            var oldestOverlayAnchor = canonicalMessages.Count > 0
                ? canonicalMessages[0].Id
                : overlayPage.OldestId ?? cursor?.OverlayAnchorId;
            var newestOverlayAnchor = ResolveNewestOverlayAnchor(
                direction,
                overlayPage,
                cursor);
            // A null cursor on an authoritative Compute response means that edge is
            // exhausted. Only retain the previous nested cursor when Compute was
            // intentionally skipped for an already overlay-only older request.
            var oldestComputeCursor = ResolveComputeCursor(transcript, cursor, oldest: true);
            var newestComputeCursor = ResolveComputeCursor(
                transcript,
                cursor,
                oldest: false,
                preservePreviousOnEmpty: direction == "after");

            var hasEarlier = (transcript?.Page.HasEarlier ?? false) || overlayPage.HasEarlier;
            var hasLater = (transcript?.Page.HasLater ?? false) || overlayPage.HasLater;
            var pageHasRecords = canonicalMessages.Count > 0 || overlayPage.Messages.Count > 0;
            var oldestCursor = oldestBoundary is null
                || !ShouldEmitHistoryCursor(direction, HistoryPageCursorEdge.Oldest, pageHasRecords, hasEarlier, hasLater)
                ? null : HistoryPageCursorCodec.Encode(new(
                discussion.Id,
                discussion.SessionId,
                epoch,
                HistoryPageCursorEdge.Oldest,
                oldestComputeCursor,
                oldestBoundary,
                oldestOverlayAnchor));
            var newestCursor = newestBoundary is null
                || !ShouldEmitHistoryCursor(direction, HistoryPageCursorEdge.Newest, pageHasRecords, hasEarlier, hasLater)
                ? null : HistoryPageCursorCodec.Encode(new(
                discussion.Id,
                discussion.SessionId,
                epoch,
                HistoryPageCursorEdge.Newest,
                newestComputeCursor,
                newestBoundary,
                newestOverlayAnchor));

            return Results.Ok(new
            {
                discussion = DiscussionStore.ToInfo(discussion),
                session = transcript?.Session,
                messages = canonicalMessages,
                overlays,
                // Additive: the stored context of each user message on this page, by its uid. The
                // canonical row stays RedCompute's; the client stamps this onto the same-uid block.
                messageContexts = NovaMessageContext.ForUserMessages(overlayPage.Messages),
                page = new
                {
                    epoch,
                    direction,
                    oldestCursor,
                    newestCursor,
                    hasEarlier,
                    hasLater,
                    fromSequence = transcript?.Page.FromSequence,
                    throughSequence = transcript?.Page.ThroughSequence,
                    boundaryComplete = transcript?.Page.BoundaryComplete ?? true,
                },
            });
        })
            .WithSummary("Returns one page of a discussion's transcript. Query: before or after (a cursor from a previous page, not both), limit (1 to 500, default 500).");

        group.MapGet("/discussions/{id}", async (string id, HttpContext ctx, DiscussionStore store, IDiscussions discussions, RedComputeClient redCompute, ConversationUnread conversationUnread) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            DateTime? since = null;
            if (ctx.Request.Query["since"].FirstOrDefault() is { } sv)
            {
                if (!DateTimeOffset.TryParse(sv, null, System.Globalization.DateTimeStyles.RoundtripKind, out var parsedSince))
                    return Results.BadRequest(new { error = "invalid_since", message = "since must be an ISO 8601 date and time" });
                since = parsedSince.UtcDateTime;
            }

            int? tail = null;
            if (ctx.Request.Query["tail"].FirstOrDefault() is { } tv && int.TryParse(tv, out var tp))
                tail = Math.Clamp(tp, 1, 10_000);

            if (discussion.SessionId is not null)
            {
                var snapshot = await redCompute.GetSessionAsync(discussion.SessionId, tail: tail);
                if (snapshot is { Messages.Count: > 0 })
                {
                    // This projection is consumed by Nova itself and by the embedded
                    // Meet Nova chat. Reconcile the backing session here so every
                    // surface observes one canonical status and conversation revision
                    // without depending on Nova's separate list-sync timer.
                    var sessionStatus = DiscussionStatus.FromSessionStatus(
                        snapshot.Status,
                        discussion.Type,
                        snapshot.StopReason);
                    if (sessionStatus is not null && sessionStatus != discussion.Status)
                    {
                        var applied = await store.TrySetStatusAsync(
                            discussion.EntityId,
                            sessionStatus,
                            ctx.RequestAborted);
                        if (applied is not null)
                            discussion = discussion with { Status = applied };
                    }
                    if (snapshot.Status == "Idle")
                        discussion = await conversationUnread.ReconcileSettledAsync(
                            discussion,
                            ctx.RequestAborted);

                    var records = await discussions.GetMessagesAsync(discussion.EntityId);
                    var userAttachmentsByUid = records
                        .Where(m => IsAcceptedUserMessageSource(m.Metadata["source"]?.GetValue<string>()))
                        .Where(m => !string.IsNullOrWhiteSpace(m.Metadata["uid"]?.GetValue<string>()))
                        .GroupBy(m => m.Metadata["uid"]!.GetValue<string>())
                        .ToDictionary(g => g.Key, g => g.OrderByDescending(m => m.CreatedAt).First());

                    var collapsed = ConversationExporter.CollapseMessages(snapshot.Messages)
                        .Where(message => !(message.Role == "user"
                            && message.MessageUid == discussion.SetupBootstrapMessageUid))
                        .ToList();
                    var pendingUserUids = FindPendingUserMessageUids(
                        collapsed.Where(m => m.Role == "user").Select(m => m.MessageUid),
                        records
                            .Where(m => m.Metadata["source"]?.GetValue<string>() == "user-message")
                            .Select(m => m.Metadata["uid"]?.GetValue<string>()));
                    var pendingNovaMessageUids = FindPendingUserMessageUids(
                        collapsed.Where(m => m.Role == "assistant").Select(m => m.MessageUid),
                        records
                            .Where(m => m.Metadata["source"]?.GetValue<string>() == "nova-message")
                            .Select(m => m.Metadata["uid"]?.GetValue<string>()));
                    var sessionMsgs = collapsed
                        .Where(IsVisibleSessionMessage)
                        .Select(m =>
                        {
                            var content = m.EventType == "text"
                                ? ConversationExporter.StripInjectedTags(m.Content ?? "")
                                : m.ToolResult ?? m.Content ?? "";
                            var saved = m.Role == "user" && m.MessageUid is not null
                                ? userAttachmentsByUid.GetValueOrDefault(m.MessageUid)
                                : null;
                            return new
                            {
                                id = (string?)null,
                                // Carried through so API callers (agents reacting via
                                // /reactions) can address the same message the UI does.
                                // Null for records predating the uid rollout -- better
                                // than synthesising a key that would not match.
                                messageUid = m.MessageUid,
                                role = m.Role,
                                parts = saved is not null
                                    ? MapUserMessageParts(saved.Metadata["parts_json"]?.GetValue<string>(),
                                        ConversationExporter.StripInjectedTags(saved.Content))
                                    : MapSessionMessageParts(m, content),
                                timestamp = m.Timestamp.ToString("o"),
                                senderAgentId = (string?)null,
                                source = (string?)"session-transcript",
                                stampedSender = (object?)null,
                                // The context the agent read ahead of this user message, from the
                                // record that shares its uid (null for older records and replies).
                                metadata = NovaMessageContext.Read(saved),
                            };
                        });

                    // RedCompute's session mirror can lag a successful send. Keep
                    // Nova's synchronously persisted copy visible until its stable
                    // uid appears in the session transcript, then let the transcript
                    // replace it without ever rendering a duplicate.
                    var pendingUserMsgs = records
                        .Where(m => m.Metadata["source"]?.GetValue<string>() == "user-message")
                        .Where(m => !string.IsNullOrWhiteSpace(m.Metadata["uid"]?.GetValue<string>()))
                        .GroupBy(m => m.Metadata["uid"]!.GetValue<string>())
                        .Select(g => g.OrderByDescending(m => m.CreatedAt).First())
                        .Where(m => pendingUserUids.Contains(m.Metadata["uid"]!.GetValue<string>()))
                        .Select(m => new
                        {
                            id = (string?)m.Id.ToString(),
                            messageUid = m.Metadata["uid"]?.GetValue<string>(),
                            role = m.Role,
                            parts = MapUserMessageParts(m.Metadata["parts_json"]?.GetValue<string>(), m.Content),
                            timestamp = m.CreatedAt.UtcDateTime.ToString("o"),
                            senderAgentId = (string?)null,
                            source = (string?)"user-message",
                            stampedSender = (object?)null,
                            metadata = NovaMessageContext.Read(m),
                        });

                    // Automation-created discussions exist before their RedCompute
                    // session. Their opening assistant message is persisted locally,
                    // then replayed into the session when the user first replies. The
                    // replay is deliberately best-effort, so keep the persisted copy
                    // unless its stable uid is actually present in the transcript.
                    var pendingNovaMsgs = records
                        .Where(m => m.Metadata["source"]?.GetValue<string>() == "nova-message")
                        .Where(m => !string.IsNullOrWhiteSpace(m.Metadata["uid"]?.GetValue<string>()))
                        .GroupBy(m => m.Metadata["uid"]!.GetValue<string>())
                        .Select(g => g.OrderByDescending(m => m.CreatedAt).First())
                        .Where(m => pendingNovaMessageUids.Contains(m.Metadata["uid"]!.GetValue<string>()))
                        .Select(m => new
                        {
                            id = (string?)m.Id.ToString(),
                            messageUid = m.Metadata["uid"]?.GetValue<string>(),
                            role = m.Role,
                            parts = MapParts(m.Metadata["parts_json"]?.GetValue<string>(), m.Content),
                            timestamp = m.CreatedAt.UtcDateTime.ToString("o"),
                            senderAgentId = m.Metadata["sender_agent_id"]?.GetValue<string>(),
                            source = (string?)"nova-message",
                            stampedSender = (object?)null,
                            metadata = (JsonObject?)null,
                        });

                    var eventMsgs = records
                        .Where(m => (m.Metadata["source"]?.GetValue<string>() ?? "").StartsWith("event:"))
                        .Select(m =>
                        {
                            var ts = (m.Metadata["timestamp"]?.GetValue<string>() is { } t
                                ? DateTimeOffset.Parse(t)
                                : m.CreatedAt).UtcDateTime;
                            return new
                            {
                                id = (string?)m.Id.ToString(),
                                messageUid = m.Metadata["uid"]?.GetValue<string>(),
                                role = m.Role,
                                parts = MapParts(m.Metadata["parts_json"]?.GetValue<string>(), m.Content),
                                timestamp = ts.ToString("o"),
                                senderAgentId = m.Metadata["sender_agent_id"]?.GetValue<string>(),
                                source = m.Metadata["source"]?.GetValue<string>(),
                                stampedSender = EventSender.Read(m.Metadata)?.ToDto(),
                                metadata = (JsonObject?)null,
                            };
                        });

                    var merged = sessionMsgs.Concat(pendingUserMsgs).Concat(pendingNovaMsgs).Concat(eventMsgs)
                        .OrderBy(m => m.timestamp)
                        .AsEnumerable();

                    if (since.HasValue)
                        merged = merged.Where(m => DateTimeOffset.Parse(m.timestamp, null, System.Globalization.DateTimeStyles.RoundtripKind).UtcDateTime > since.Value);
                    if (tail.HasValue)
                        merged = merged.TakeLast(tail.Value);

                    return Results.Ok(new
                    {
                        discussion = DiscussionStore.ToInfo(discussion),
                        messages = merged,
                    });
                }
            }

            // Fallback: nova-messages only (no active session or empty session transcript)
            var fallbackRecords = await discussions.GetMessagesAsync(discussion.EntityId);
            var msgs = fallbackRecords
                .Where(m => m.Metadata["source"]?.GetValue<string>() != "queued-user-message")
                .Select(m =>
            {
                var partsJson = m.Metadata["parts_json"]?.GetValue<string>();
                var isUserMessage = m.Metadata["source"]?.GetValue<string>() == "user-message";
                var ts = (m.Metadata["timestamp"]?.GetValue<string>() is { } t
                    ? DateTimeOffset.Parse(t)
                    : m.CreatedAt).UtcDateTime;
                return new
                {
                    id = (string?)m.Id.ToString(),
                    messageUid = m.Metadata["uid"]?.GetValue<string>(),
                    role = m.Role,
                    parts = isUserMessage
                        ? MapUserMessageParts(partsJson, m.Content)
                        : MapParts(partsJson, m.Content),
                    timestamp = ts.ToString("o"),
                    senderAgentId = m.Metadata["sender_agent_id"]?.GetValue<string>(),
                    source = m.Metadata["source"]?.GetValue<string>(),
                    metadata = isUserMessage ? NovaMessageContext.Read(m) : null,
                };
            }).AsEnumerable();

            if (since.HasValue)
                msgs = msgs.Where(m => DateTimeOffset.Parse(m.timestamp, null, System.Globalization.DateTimeStyles.RoundtripKind).UtcDateTime > since.Value);
            if (tail.HasValue)
                msgs = msgs.TakeLast(tail.Value);

            return Results.Ok(new
            {
                discussion = DiscussionStore.ToInfo(discussion),
                messages = msgs,
            });
        })
            .WithSummary("Returns one discussion with its transcript from the linked session, and reconciles its stored status with the session. Query: since, tail (last N messages, 1 to 10000).");

        group.MapGet("/discussions/{id}/messages/{recordId:long}/output", async (
            string id,
            long recordId,
            HttpContext ctx,
            DiscussionStore store,
            RedComputeClient redCompute) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (string.IsNullOrWhiteSpace(discussion.SessionId))
                return Results.NotFound(new { error = "session_not_found" });
            if (recordId <= 0)
                return Results.BadRequest(new { error = "invalid_record_id" });

            using var upstream = await redCompute.OpenTranscriptOutputAsync(
                discussion.SessionId,
                recordId,
                ctx.Request.Headers.Range.ToString(),
                ctx.Request.Query["download"] == "true",
                ctx.RequestAborted);

            ctx.Response.StatusCode = (int)upstream.StatusCode;
            if (upstream.Content.Headers.ContentType is { } contentType)
                ctx.Response.ContentType = contentType.ToString();
            if (upstream.Content.Headers.ContentLength is { } contentLength)
                ctx.Response.ContentLength = contentLength;
            if (upstream.Content.Headers.ContentRange is { } contentRange)
                ctx.Response.Headers.ContentRange = contentRange.ToString();
            if (upstream.Headers.AcceptRanges.Count > 0)
                ctx.Response.Headers.AcceptRanges = string.Join(", ", upstream.Headers.AcceptRanges);
            if (upstream.Headers.ETag is { } etag)
                ctx.Response.Headers.ETag = etag.ToString();
            if (upstream.Content.Headers.LastModified is { } lastModified)
                ctx.Response.Headers.LastModified = lastModified.ToString("R");
            if (upstream.Content.Headers.ContentDisposition is { } disposition)
                ctx.Response.Headers.ContentDisposition = disposition.ToString();

            await upstream.Content.CopyToAsync(ctx.Response.Body, ctx.RequestAborted);
            return Results.Empty;
        })
            .WithName("NovaDiscussionTranscriptOutput")
            .WithSummary("Authorized transcript media output")
            .WithDescription("Streams one payload-backed RedCompute transcript output after enforcing access to its owning Nova discussion. Supports HTTP byte ranges.");

        group.MapGet("/discussions/{id}/usage", async (
            string id, HttpContext ctx, DiscussionStore store, DelegationActivity activity) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();

            var usage = await activity.ReadCostAsync(discussion, ctx, ctx.RequestAborted);
            return usage is not null ? Results.Ok(usage) : AccessDenied(discussion);
        })
            .WithName("NovaDiscussionUsage")
            .WithSummary("Known cost of a discussion and its delegated sessions")
            .WithDescription("On-demand current session cost and distinct delegated Code session costs. Requires the discussion owner or its owning Agent. Missing costs are counted, and the total sums only reported costs.");

        group.MapGet("/discussions/{id}/artifacts", GetArtifactsAsync)
            .WithName("NovaDiscussionArtifacts")
            .WithSummary("Artifacts of a discussion")
            .WithDescription("Images, video, audio, documents, links and entity references the discussion shows, derived by RedCompute from the canonical transcript. Authorized like history-page; assistant-image targets are rewritten to this discussion's authorized output proxy. Query: kinds, origins, sinceSequence, limit, cursor.");

        group.MapGet("/discussions/{id}/images", async (string id, HttpContext ctx, DiscussionStore store, IDiscussions discussions) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var records = await discussions.GetMessagesAsync(discussion.EntityId);
            var result = records
                .Where(m => m.Metadata["parts_json"]?.GetValue<string>() != null
                    && m.Metadata["source"]?.GetValue<string>() == "user-message")
                .Select(m => new
                {
                    content = m.Content,
                    images = JsonSerializer.Deserialize<JsonElement[]>(m.Metadata["parts_json"]!.GetValue<string>(), JsonOptions),
                    timestamp = m.CreatedAt.UtcDateTime.ToString("o"),
                });

            return Results.Ok(result);
        })
            .WithSummary("Lists the images attached to the user messages of a discussion, with the message content and timestamp.");

        group.MapGet("/discussions/{id}/context", async (string id, HttpContext ctx, DiscussionStore store, MessagePipeline pipeline, ExtensionContributions extensions) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            var userId = UserId(ctx);
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var cutoff = DateTime.UtcNow.AddDays(-2);
            var all = (await store.ListOpenAndRecentlyClosedAsync(
                    cutoff, ct: ctx.RequestAborted))
                .Where(d => DiscussionAccessPolicy.CanRead(d, ctx))
                .Where(d => !d.Confidential || d.Id == id)
                .ToList();

            var own = discussion.AgentId != null
                ? all.Where(d => d.AgentId == discussion.AgentId).ToList()
                : all;
            var others = discussion.AgentId != null
                ? all.Where(d => d.AgentId != discussion.AgentId && !DiscussionStatus.IsClosed(d.Status)).Take(5).ToList()
                : null;

            var (outfit, outfitAsset) = await pipeline.ResolveOutfitContextAsync(discussion.AgentId);
            var extensionContexts = await extensions.CollectContextAsync(
                userId, discussion.AgentId, discussion.Id, "inspection");
            var snapshot = NovaContextBuilder.BuildSnapshot(
                own, others, outfit, outfitAsset,
                extensionContexts: extensionContexts);
            return Results.Ok(snapshot);
        })
            .WithSummary("Returns the context snapshot Nova builds for a discussion: the Agent's recent discussions, other open ones, outfit and extension contributions.");

        group.MapGet("/discussions/{id}/export", async (string id, HttpContext ctx, DiscussionStore store, ConversationExporter exporter) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var markdown = await exporter.ExportSingleAsync(discussion);
            return Results.Text(markdown, "text/markdown");
        })
            .WithSummary("Exports one discussion as Markdown.");

        group.MapPut("/discussions/{id}/title", async (string id, DiscussionTitleRequest request, HttpContext ctx, DiscussionStore store) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var updated = await store.SetManualTitleAsync(
                discussion.EntityId, request.Title, ctx.RequestAborted);
            return updated is null ? NotFound() : Results.Ok(DiscussionStore.ToInfo(updated));
        })
            .WithSummary("Sets a discussion's title manually. Body: title.");

        group.MapPost("/discussions/{id}/title/generate", async (
            string id, HttpContext ctx, DiscussionStore store, AgentDirectory agents,
            RedComputeClient redCompute,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (!string.Equals(discussion.Type, "chat", StringComparison.Ordinal))
                return Results.Json(new { error = "title_generation_not_supported", message = "Only chat discussions can generate a title." }, statusCode: 409);
            if (discussion.SessionId is null)
                return Results.Json(new { error = "session_required", message = "This discussion has no session transcript yet." }, statusCode: 409);

            var agent = discussion.AgentId is not null
                ? await agents.GetAgentAsync(discussion.AgentId, ctx.RequestAborted)
                : null;
            if (agent is null)
                return Results.Json(new { error = "missing_agent", message = "The discussion agent is unavailable." }, statusCode: 422);

            var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(
                entities, discussion.OwnerId, ctx.RequestAborted);
            var provenance = await NovaComputeProvenance.CreateAsync(
                entities, agent, beneficiary,
                $"/api/apps/nova/discussions/{id}/title/generate",
                [new ComputeContextReference("discussion", id),
                 new ComputeContextReference("session", discussion.SessionId)],
                method: "POST", ct: ctx.RequestAborted,
                cause: NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId));
            // RedCompute owns the one title generator (prompt, fast tier, cleaning, confidentiality);
            // it stores nothing here, and the discussion store's policy decides what is kept.
            var generated = await redCompute.GenerateSessionTitleAsync(
                discussion.SessionId, "Update Nova discussion title", provenance, ctx.RequestAborted);
            if (!generated.Success)
            {
                if (generated.StatusCode == 404)
                    return Results.Json(new { error = "session_unavailable", message = "The discussion transcript is unavailable." }, statusCode: 503);
                if (generated.ErrorCode == "transcript_empty")
                    return Results.Json(new { error = "transcript_empty", message = "There is not enough conversation to generate a title." }, statusCode: 409);
                return Results.Json(new
                {
                    error = "title_generation_failed",
                    message = generated.Error ?? "The fast model did not return a usable title.",
                    jobId = generated.JobId,
                }, statusCode: generated.StatusCode is >= 400 and < 600 ? generated.StatusCode : 502);
            }
            var title = generated.Title!;

            var updated = await store.SetGeneratedTitleAsync(
                discussion.EntityId, title, ctx.RequestAborted);
            return updated is null
                ? NotFound()
                : Results.Ok(new
                {
                    discussion = DiscussionStore.ToInfo(updated),
                    jobId = generated.JobId,
                    qualityTier = "fast",
                });
        })
            .WithSummary("Generates a title for a chat discussion from its session transcript with RedCompute's title generator (fast model) and saves it under the discussion's title policy. Needs a session with enough conversation, otherwise 409.");

        group.MapPut("/discussions/{id}/title/fallback", async (string id, DiscussionTitleRequest request, HttpContext ctx, DiscussionStore store) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var updated = await store.TrySetFallbackTitleAsync(
                discussion.EntityId, request.Title ?? "", ctx.RequestAborted);
            return updated is null ? NotFound() : Results.Ok(DiscussionStore.ToInfo(updated));
        })
            .WithSummary("Sets a fallback title for a discussion. Body: title; the title policy decides whether it replaces the current one.");

        // A session.updated event is only an invalidation signal. Re-read the
        // linked session here so an old pushed title can never win a race with
        // fresher RedCompute state or bypass the store's provenance policy.
        group.MapPut("/discussions/{id}/title/session", async (
            string id, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (discussion.SessionId is null || !string.Equals(discussion.Type, "chat", StringComparison.Ordinal))
                return Results.Ok(DiscussionStore.ToInfo(discussion));

            var snapshot = await redCompute.GetSessionAsync(
                discussion.SessionId, ctx.RequestAborted, tail: 1);
            if (snapshot is null)
                return Results.Json(new { error = "RedCompute session unavailable", code = "session_unavailable" }, statusCode: 503);

            var updated = await store.TryApplySessionTitleAsync(
                discussion.EntityId, snapshot.Title, ctx.RequestAborted);
            return updated is null ? NotFound() : Results.Ok(DiscussionStore.ToInfo(updated));
        })
            .WithSummary("Re-reads the linked session and applies its title to a chat discussion if the title policy allows. Takes no body.");

        group.MapPut("/discussions/{id}/confidential", async (string id,
            DiscussionConfidentialRequest request, HttpContext ctx, DiscussionStore store,
            AgentDirectory agents, RedComputeClient redCompute,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanManageConfidentiality(discussion, ctx))
                return AccessDenied(discussion);

            if (request.Confidential && !discussion.Confidential && discussion.SessionId is not null)
            {
                var agent = discussion.AgentId is not null
                    ? await agents.GetAgentAsync(discussion.AgentId, ctx.RequestAborted)
                    : null;
                if (agent is null)
                    return Results.Json(new { error = "missing_agent" }, statusCode: 422);
                var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(
                    entities, discussion.OwnerId, ctx.RequestAborted);
                var provenance = await NovaComputeProvenance.CreateAsync(
                    entities, agent, beneficiary,
                    $"/api/apps/nova/discussions/{id}/confidential",
                    [new ComputeContextReference("discussion", id),
                     new ComputeContextReference("session", discussion.SessionId)],
                    method: "PUT", ct: ctx.RequestAborted,
                    cause: NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId));
                if (!await redCompute.SetConfidentialAsync(
                        discussion.SessionId, provenance, ctx.RequestAborted))
                    return Results.Json(new
                    {
                        error = "confidentiality_propagation_failed",
                        message = "RedCompute did not accept the confidential session boundary",
                    }, statusCode: 502);
            }

            await store.PatchAsync(discussion.EntityId, new JsonObject
            {
                ["confidential"] = request.Confidential,
                [DiscussionSummary.DataKey] = null,
            });
            return Results.Ok(DiscussionStore.ToInfo(discussion with { Confidential = request.Confidential }));
        })
            .WithSummary("Sets or clears the confidential flag of a discussion. Body: confidential (boolean). Only callers allowed to manage confidentiality; making it confidential also applies the boundary to its session.");

        group.MapPut("/discussions/{id}/live-timeline", async (string id,
            DiscussionLiveTimelineRequest request, HttpContext ctx, DiscussionStore store,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound() : await SetLiveTimelineAsync(discussion, request, ctx, store, events);
        })
            .WithSummary("Sets whether a discussion's context carries the LIVE timeline (the latest 15 LIVE events from every source: mail, automations, lights, music, other discussions...). Off, its context lists no LIVE events and says how to read them from GET /live/timeline. Body: liveTimeline (true or false; null follows the type's default again: on for live and heartbeat, off otherwise). Same access as renaming; the discussion carries liveTimeline and liveTimelineSource (explicit or default).");

        group.MapPut("/discussions/{id}/orchestrated", async (string id,
            DiscussionOrchestratedRequest request, HttpContext ctx, DiscussionStore store, EventInjector injector,
            RedComputeClient redCompute, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound()
                : await SetOrchestratedAsync(discussion, request, ctx, store, injector, events, redCompute);
        })
            .WithSummary("Marks a discussion Orchestrated, or clears it. Body: orchestrated (true or false). Orchestrated, a turn that settles with nothing queued (not a stop or interrupt) arms a quiet window of 3 minutes (30 with background work still running); new input cancels it. When it ends and the session is idle, its Agent's Heartbeat is told and records exactly one decision with PUT /discussions/{id}/orchestration/decision: continue, wait on a driven discussion or delegation, or settle. A Heartbeat turn that ends with no decision is retried once, then settles it as needing its person. Marked while idle, it is handed over at once; marked mid-turn, once that turn is done. Refused (409 not_orchestratable) for LIVE, Heartbeat, confidential and other apps' discussions, and when its Agent has no open Heartbeat. Same access as the discussion. Returns the discussion.");

        group.MapPut("/discussions/{id}/orchestration/decision", async (string id,
            OrchestrationDecisionRequest? request, HttpContext ctx, DiscussionStore store, EventInjector injector,
            DiscussionSummaries summaries, RedComputeClient redCompute, DelegationActivity delegations) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound()
                : await OrchestrationDecisions.DecideAsync(discussion, request, ctx, store, injector, summaries, redCompute, delegations);
        })
            .WithSummary("The Heartbeat's decision on an Orchestrated discussion, which is also its summary (source agent), written with its orchestration state. Body: decision, label (at most 64 characters), overview (one or two sentences, at most 240), and: continue: message (sent to the discussion now) and nextStep (that step); wait: on (discussion:<id> or delegation:<sessionId>, which must be driven: Orchestrated and ongoing, running and summarized, or an outstanding delegation of this discussion; else 409 wait_target_not_driven) and nextStep (what it must deliver and why this discussion needs it); it wakes when that one's turn or orchestration settles or the delegation completes, and after 24 hours with no change there it is handed back once; settle: outcome done (overview says what was achieved) or needs_you with userAction (the exact action and where). nextStep, userAction and a done overview must be concrete: a vague line (nothing to do, still waiting, no change, monitoring...) is refused with 400 vague_line. Only the discussion's owner or its owning Agent acting for that owner (403 otherwise); 409 not_orchestrated when it is not Orchestrated. Returns the decision, the discussion and its summary view.");

        group.MapPut("/discussions/{id}/node", async (string id,
            DiscussionRunOnRequest request, HttpContext ctx, DiscussionStore store,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound() : await SetRunOnNodeAsync(discussion, request, ctx, store, events);
        })
            .WithSummary("Sets the node a discussion's new sessions run on (\"Run on\"). Body: nodeId (a node id from GET /compute/nodes, or null for Automatic: RedCompute routes). The current session stays on its node; the change applies from the next session. A node RedCompute no longer lists is skipped at the next start, which then runs automatically. Same access as the LIVE timeline setting; the discussion carries nodeId.");

        group.MapGet("/live/timeline", (HttpContext ctx, DiscussionStore store, IDiscussions discussions, AgentDirectory agents)
                => ReadLiveTimelineAsync(ctx, store, discussions, agents))
            .WithSummary("Reads the caller's current LIVE timeline: events of the open LIVE discussion they can read, newest last, each with source (e.g. mail, automation), content (the text a context line shows) and timestamp. Query: limit (1-100, default 15), before and since (ISO 8601, exclusive), source. hasMore is true when older matching events exist: pass the first event's timestamp as before. Authorized exactly as reading that LIVE discussion.");

        // Worktree attachments: where a discussion works inside a repository. The discussion keeps
        // its Agent-workspace cwd; this records the folders it touches so every turn can say so.
        group.MapGet("/discussions/{id}/worktrees", async (string id, HttpContext ctx, DiscussionStore store) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            return Results.Ok(new { items = discussion.Worktrees ?? [] });
        })
            .WithSummary("Lists the repository worktrees attached to a discussion.");

        group.MapPost("/discussions/{id}/worktrees", async (string id, AttachWorktreeRequest request,
            HttpContext ctx, DiscussionStore store, CodeWorktreeClient code,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound() : await AttachWorktreeAsync(discussion, request, ctx, store, code, entities, events);
        })
            .WithSummary("Attaches a repository worktree to a discussion, creating the branch worktree when needed. Body: repository and branch (required), optional base.");

        // Detaching only forgets the attachment; the worktree and its branch stay untouched.
        group.MapDelete("/discussions/{id}/worktrees", async (string id, [FromBody] DetachWorktreeRequest request,
            HttpContext ctx, DiscussionStore store,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            return discussion is null ? NotFound() : await DetachWorktreeAsync(discussion, request, ctx, store, events);
        })
            .WithSummary("Detaches a worktree from a discussion. Body: path. Only the attachment is forgotten; the worktree and its branch stay untouched.");

        // Every open discussion the caller can read that works in one of the repository's worktrees.
        group.MapGet("/worktree-attachments", (HttpContext ctx, DiscussionStore store) =>
            WorktreeAttachmentsAsync(ctx.Request.Query["repositoryId"].FirstOrDefault(), ctx, store))
            .WithSummary("Lists the open discussions the caller can read that work in a worktree of one repository. Query: repositoryId (required).");

        group.MapPut("/discussions/{id}/read", async (string id, HttpContext ctx, DiscussionStore store) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            DiscussionReadRequest? request = null;
            try { request = await ctx.Request.ReadFromJsonAsync<DiscussionReadRequest>(JsonOptions); }
            catch { /* compatibility with bodyless callers */ }
            var updated = await store.MarkConversationReadAsync(discussion.EntityId,
                request?.ConversationRevision ?? discussion.ConversationRevision);
            return Results.Ok(DiscussionStore.ToInfo(updated ?? discussion));
        })
            .WithSummary("Marks a discussion as read up to a conversation revision. The body is optional (conversationRevision); it defaults to the current revision.")
            .WithMetadata(new AcceptsMetadata([], typeof(DiscussionReadRequest)));

        group.MapPut("/discussions/{id}/activity", async (string id, HttpContext ctx,
            DiscussionStore store, ConversationUnread conversationUnread) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var now = DateTime.UtcNow;
            await store.TouchAsync(discussion.EntityId);
            var updated = await conversationUnread.ReconcileSettledAsync(
                discussion with { LastActivity = now });
            var status = await store.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Idle);
            if (status is not null) updated = updated with { Status = status };
            return Results.Ok(DiscussionStore.ToInfo(updated));
        })
            .WithSummary("Records activity on a discussion: updates its last activity time and sets its status to idle.");

        group.MapPut("/discussions/{id}/stopped", async (string id, HttpContext ctx, DiscussionStore store) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var result = await store.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Stopped);
            return Results.Ok(DiscussionStore.ToInfo(discussion with { Status = result ?? discussion.Status }));
        })
            .WithSummary("Marks a discussion as stopped in Nova. This only records the status; it does not stop the session.");

        group.MapPost("/discussions/{id}/resume", (string id, HttpContext ctx,
            DiscussionStore store, RedComputeClient redCompute, AgentDirectory agents, MessagePipeline pipeline,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities)
            => ResumeDiscussionAsync(id, ctx, store, redCompute, agents, entities, pipeline))
            .WithSummary("Resumes a discussion's provider session so it can take a new turn. A signed Agent can also start its own sessionless discussion's pending creation brief. Archived discussions return 409.");

        group.MapPost("/discussions/{id}/reopen", async (
            string id,
            HttpContext ctx,
            DiscussionStore store,
            DiscussionActivity activity,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return NotFound();

            var decision = DiscussionMutationPolicy.Reopen(discussion, ctx);
            if (decision == DiscussionReopenDecision.AccessDenied) return AccessDenied(discussion);
            if (decision == DiscussionReopenDecision.Archiving)
                return Results.Json(new { error = "archiving", message = "Archive finalization is still in progress" }, statusCode: 409);
            if (decision == DiscussionReopenDecision.UnsupportedType)
                return Results.Json(new { error = "unsupported_type", message = "LIVE and Heartbeat discussions cannot be reopened" }, statusCode: 409);
            if (decision == DiscussionReopenDecision.MissingSession)
                return Results.Json(new { error = "missing_session", message = "This archive has no provider session to reopen" }, statusCode: 409);
            if (decision == DiscussionReopenDecision.AlreadyOpen)
                return Results.Ok(DiscussionStore.ToInfo(discussion));

            var reopened = await store.TryReopenArchivedAsync(discussion.EntityId, ctx.RequestAborted);
            if (reopened is null)
                return Results.Json(new { error = "archiving", message = "Archive finalization is still in progress" }, statusCode: 409);

            await events.PublishAsync("discussion.changed", new JsonObject
            {
                ["discussionId"] = id,
                ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                ["confidential"] = reopened.Confidential,
            }, ctx.RequestAborted);
            _ = activity.OnReopened(reopened);
            return Results.Ok(DiscussionStore.ToInfo(reopened));
        })
            .WithSummary("Reopens an archived discussion. LIVE and heartbeat discussions cannot be reopened, and the archive must still have its provider session.");

        group.MapDelete("/discussions/{id}", async (string id, HttpContext ctx, DiscussionStore store, DiscussionLifecycle lifecycle, DiscussionActivity activity, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            if (discussion.Type == "live")
                return Results.Json(new { error = "Live discussions cannot be archived" }, statusCode: 400);

            if (discussion.Type == HeartbeatService.DiscussionType)
                return Results.Json(new { error = "Heartbeat discussions are managed by Agent LIVE — disable LIVE to remove the paired presence" }, statusCode: 400);

            if (DiscussionStatus.IsClosed(discussion.Status))
                return Results.Ok(DiscussionStore.ToInfo(discussion)); // idempotent

            // Two-phase: commit the archive intent now (wins any status race), stop
            // and verify the session in the background, archived once confirmed.
            var status = await lifecycle.BeginArchiveAsync(discussion);
            if (status == null) return NotFound();

            await events.PublishAsync("discussion.changed", new JsonObject
            {
                ["discussionId"] = id,
                ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                ["confidential"] = discussion.Confidential,
            }, ctx.RequestAborted);
            _ = activity.OnArchived(discussion);
            return Results.Ok(DiscussionStore.ToInfo(discussion with { Status = status }));
        })
            .WithSummary("Archives a discussion: the session is stopped and verified in the background before it shows as archived. LIVE and heartbeat discussions cannot be archived (400).");

        group.MapPost("/discussions/{id}/clear", async (string id, HttpContext ctx, DiscussionStore store, IDiscussions discussions, RedComputeClient redCompute, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            if (discussion.Type != "live")
                return Results.Json(new { error = "Only LIVE discussions can be cleared" }, statusCode: 400);

            if (discussion.SessionId is not null)
            {
                try { await redCompute.StopAsync(discussion.SessionId); }
                catch { }
            }

            await discussions.ClearMessagesAsync(discussion.EntityId);

            await store.PatchAsync(discussion.EntityId, new JsonObject
            {
                ["session_id"] = null,
                ["message_count"] = 0,
                ["last_context_json"] = null,
                ["last_activity"] = DateTimeOffset.UtcNow.ToString("O"),
            });
            await store.ResetConversationReadAsync(discussion.EntityId);

            // Day marker; the post bumps message_count back to 1.
            await store.PostMessageAsync(discussion.EntityId, "assistant", "New day. Timeline cleared.", new JsonObject
            {
                ["source"] = "event:system",
                ["uid"] = Guid.NewGuid().ToString("N"),
            });

            await events.PublishAsync("discussion.cleared", new JsonObject { ["discussionId"] = id });

            var cleared = await store.GetAsync(id)
                ?? discussion with { SessionId = null, MessageCount = 1,
                    ConversationRevision = 0, ReadConversationRevision = 0,
                    LastProcessedSessionAssistantUid = "" };
            return Results.Ok(new { cleared = true, discussion = DiscussionStore.ToInfo(cleared) });
        })
            .WithSummary("Stops a LIVE discussion's session and clears its timeline, leaving a single day marker. LIVE discussions only (others return 400); the cleared messages are not recoverable.");

        group.MapPost("/discussions/{id}/rotate", async (string id, HttpContext ctx, DiscussionStore store, AgentDirectory agents, DiscussionLifecycle lifecycle, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events, MessagePipeline pipeline, DiscussionActivity activity, HeartbeatService heartbeat) =>
        {
            var idempotencyKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault();
            // "live" resolves to Nova's current LIVE discussion — the system:live-rotation
            // http-action automation calls this form because it cannot resolve the id itself.
            var candidates = id == "live"
                ? await store.ListByTypeAsync("live", ct: ctx.RequestAborted)
                : null;
            var discussion = id == "live"
                ? LiveDiscussionAlias.FirstOpen(candidates!, agents.NovaAgentId)
                : await store.GetAsync(id);
            if (discussion is null && id == "live" && !string.IsNullOrWhiteSpace(idempotencyKey))
            {
                // Recover the narrow crash window after the old LIVE was marked
                // archiving but before the replacement entity was created.
                discussion = candidates!.FirstOrDefault(d => d.Type == "live"
                    && (agents.NovaAgentId == null || d.AgentId == null
                        || d.AgentId == agents.NovaAgentId));
            }
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            if (!string.IsNullOrWhiteSpace(idempotencyKey))
            {
                var prior = await store.GetByCreationIdempotencyKeyAsync(
                    $"live-rotation:{idempotencyKey}", ctx.RequestAborted);
                if (prior is not null)
                {
                    // The person's new LIVE: never a child of whatever session rotated it (an automation's would
                    // leave it unattended and capped for good). Its level comes from the policy.
                    pipeline.BeginSessionCreation(prior,
                        NovaComputeProvenance.RequestCause(ctx, prior.OwnerId));
                    heartbeat.OnLiveRotated(prior.AgentId, idempotencyKey);
                    return Results.Ok(new
                    {
                        reused = true,
                        created = DiscussionStore.ToInfo(prior),
                    });
                }
            }

            if (discussion.Type != "live")
                return Results.Json(new { error = "Only LIVE discussions can be rotated" }, statusCode: 400);

            // Same two-phase archive as DELETE; session_id stays until the finalizer
            // confirms the stop, so the session cannot be orphaned by a rotation.
            await lifecycle.BeginArchiveAsync(discussion);
            _ = activity.OnArchived(discussion);

            DiscussionRead fresh;
            if (!string.IsNullOrWhiteSpace(idempotencyKey))
            {
                (fresh, _) = await store.GetOrCreateIdempotentAsync(
                    $"live-rotation:{idempotencyKey}", discussion.AgentId,
                    discussion.OwnerId, "live", ct: ctx.RequestAborted);
            }
            else
            {
                fresh = await store.CreateAsync(null, discussion.AgentId,
                    discussion.OwnerId, "live", ct: ctx.RequestAborted);
            }

            await events.PublishAsync("discussion.rotated", new JsonObject
            {
                ["oldDiscussionId"] = discussion.Id,
                ["newDiscussionId"] = fresh.Id,
                ["agentId"] = fresh.AgentId,
            });

            // LIVE rotation is the heartbeat's day boundary: end-of-day tick,
            // handoff, session reset (§5 of the heartbeat design).
            heartbeat.OnLiveRotated(fresh.AgentId, idempotencyKey);

            // The person's new LIVE: never a child of whatever session rotated it (an automation's would
            // leave it unattended and capped for good). Its level comes from the policy.
            pipeline.BeginSessionCreation(fresh,
                NovaComputeProvenance.RequestCause(ctx, fresh.OwnerId));

            return Results.Ok(new
            {
                archived = DiscussionStore.ToInfo(discussion with { Status = DiscussionStatus.Archiving }),
                created = DiscussionStore.ToInfo(fresh),
            });
        })
            .WithSummary("Archives a LIVE discussion and creates its replacement, which is the day boundary for heartbeat. LIVE discussions only; the id may be live, and an Idempotency-Key header makes a retry reuse the replacement.");

        group.MapPost("/discussions/{id}/event", (string id, DiscussionEventRequest request, HttpContext ctx, DiscussionStore store, AgentDirectory agents, EventInjector injector, MessagePipeline pipeline, RedComputeClient redCompute)
            => PostEventAsync(id, request, ctx, store, agents, injector, pipeline, redCompute))
            .WithSummary("Injects an event into a discussion and delivers it to its session; this is how an Agent writes to a discussion, its own included. A note to another discussion also shows, for the reader only, in the discussion it was sent from. For a signed Agent the server states the sender and sending discussion from the token and ignores senderAgentId in the body, and source defaults to agent-note. Body: content (required), optional type, source, senderAgentId, replyToDiscussionId (with senderAgentId, registers a reply callback), metadata, idempotencyKey, requestedIn ({discussionId, messageUid}: the message where the person asked for this; signed Agents only, 403 for a discussion the caller can't read), delivery (after-current, steer-current, or with-next; anything else is a 400). with-next starts no turn: the event is stored and shown, answers delivery \"held\", and joins the session's next turn once, whatever starts it. Use it for a note the receiver needs no action on now. Agent notes to other discussions default to steer-current. Self-notes and events without a signed discussion origin default to after-current. A steer returns when admitted, without waiting for the provider. deliveryReport gives requested, effective, effectiveFinal, state, deliveryReason and queueItemId when available. Read the queue item for the final outcome. Never creates a session: to a discussion without one it answers 202 queued. The id may be live for the current LIVE discussion.");

        group.MapPost("/discussions/{id}/nova-message", async (string id, NovaMessageRequest request,
            HttpContext ctx, DiscussionStore store, ConversationUnread conversationUnread,
            RedComputeClient redCompute, AgentDirectory agents,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities,
            [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events,
            DiscussionActivity activity, VoiceBackendForwarder voiceForwarder) =>
        {
            var discussion = await LiveDiscussionAlias.ResolveAsync(id, SignedAgentId(ctx), agents.NovaAgentId,
                i => store.GetAsync(i, ctx.RequestAborted),
                () => store.ListByTypeAsync("live", ct: ctx.RequestAborted));
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
            if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();
            // The message is injected into the session as an assistant turn: not into one above the caller's.
            if (await SessionLevelGuard.RefuseUpwardAsync(ctx.User, discussion.SessionId, redCompute, ctx.RequestAborted) is { } upward)
                return upward;

            if (string.IsNullOrWhiteSpace(request.Content))
                return Results.BadRequest(new { error = "Content is required" });

            // From here on use the concrete id: "live" is only a route alias.
            id = discussion.Id;
            discussion = await conversationUnread.EnsureBaselineAsync(discussion, ctx.RequestAborted);

            string? partsJson = null;
            if (!string.IsNullOrEmpty(request.AudioUrl))
            {
                partsJson = JsonSerializer.Serialize(new object[]
                {
                    new { type = "text", content = request.Content },
                    new { type = "audio", content = request.AudioUrl },
                });
            }

            var uid = string.IsNullOrWhiteSpace(request.IdempotencyKey)
                ? Guid.NewGuid().ToString("N")
                : Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(
                    System.Text.Encoding.UTF8.GetBytes(request.IdempotencyKey)));
            var messageMetadata = new JsonObject
            {
                ["parts_json"] = partsJson,
                ["source"] = "nova-message",
                ["sender_agent_id"] = request.SenderAgentId,
                ["uid"] = uid,
            };
            var (created, revisedDiscussion) = await store.PostConversationMessageAsync(
                discussion.EntityId, request.Content, messageMetadata, request.IdempotencyKey,
                UserId(ctx), ctx.RequestAborted);
            if (!created)
                return Results.Ok(new
                {
                    success = true,
                    reused = true,
                    discussion = DiscussionStore.ToInfo(revisedDiscussion ?? discussion),
                });
            discussion = revisedDiscussion ?? discussion;

            var patch = new JsonObject { ["injected_context"] = request.Content };
            string? namePatch = null;
            if (!string.IsNullOrWhiteSpace(request.Title))
            {
                patch["title"] = request.Title;
                patch["title_source"] = DiscussionTitleSource.System;
                namePatch = request.Title;
            }
            await store.PatchAsync(discussion.EntityId, patch, namePatch);

            discussion = await store.GetAsync(id, ctx.RequestAborted) ?? discussion;
            // Best-effort inject into live session (message is already persisted above).
            // If the session isn't ready, SendAsync replays it when the user first
            // messages the discussion.
            if (discussion.SessionId is not null)
            {
                try
                {
                    var agent = discussion.AgentId is null
                        ? null : await agents.GetAgentAsync(discussion.AgentId, ctx.RequestAborted);
                    if (agent is null) throw new InvalidOperationException("The discussion has no linked Agent");
                    var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(
                        entities, discussion.OwnerId, ctx.RequestAborted);
                    var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, beneficiary,
                        $"/api/apps/nova/discussions/{discussion.Id}/nova-message",
                        [new ComputeContextReference("discussion", discussion.Id),
                         new ComputeContextReference("session", discussion.SessionId)],
                        method: "POST", ct: ctx.RequestAborted,
                        cause: NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId));
                    object? metadata = request.SenderAgentId is not null
                        ? new { senderAgentId = request.SenderAgentId }
                        : null;
                    await redCompute.InjectAsync(discussion.SessionId, new
                    {
                        role = "assistant",
                        content = request.Content,
                        audioUrl = string.IsNullOrEmpty(request.AudioUrl) ? null : request.AudioUrl,
                        metadata,
                        messageUid = uid,
                    }, provenance, ctx.RequestAborted);
                }
                catch { /* best-effort — message is already persisted */ }
            }

            var eventName = discussion.Confidential
                ? "discussion.changed"
                : "discussion.nova-message";
            await events.PublishAsync(eventName, discussion.Confidential
                ? new JsonObject
                {
                    ["discussionId"] = id,
                    ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                    ["confidential"] = true,
                }
                : new JsonObject
                {
                    ["discussionId"] = id,
                    ["content"] = request.Content,
                    ["audioUrl"] = request.AudioUrl,
                    ["senderAgentId"] = request.SenderAgentId,
                    ["messageUid"] = uid,
                    ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                    ["conversationRevision"] = discussion.ConversationRevision,
                    ["readConversationRevision"] = discussion.ReadConversationRevision,
                });

            _ = activity.OnNovaMessage(discussion, request.Content, uid);
            // A proactive message never settles a session turn; tell an open voice directly.
            _ = voiceForwarder.OnDirectAssistantMessageAsync(id, uid, request.Content, CancellationToken.None);
            return Results.Ok(new { success = true, discussion = DiscussionStore.ToInfo(discussion) });
        })
            .WithSummary("Posts a message as Nova into a discussion without starting a turn: it is stored, shown and injected into the session as an assistant message. Body: content (required), optional title, audioUrl, senderAgentId, idempotencyKey. The id may be live.");

        group.MapPost("/discussions/{id}/message", async (string id, DiscussionMessageRequest request, HttpContext ctx, DiscussionStore store, MessagePipeline pipeline, DeviceResolver devices, LiveEvents live, DiscussionActivity activity, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            var userId = UserId(ctx);
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (DiscussionApplicationOwner.IsForeign(discussion)) return DiscussionApplicationOwner.Refusal(discussion);
            if (DiscussionMutationPolicy.RejectSend(discussion)) return Closed();
            if (RefuseAgentMessage(ctx, id) is { } refusal) return refusal;

            if (string.IsNullOrWhiteSpace(request.Content)
                && (request.Images == null || request.Images.Length == 0)
                && (request.Input == null || request.Input.Length == 0))
                return Results.BadRequest(new { error = "Content or at least one attachment is required" });

            var ua = ctx.Request.Headers.UserAgent.ToString();
            var browserId = ctx.Request.Headers.TryGetValue("X-Leaf-Installation-Id", out var leafId)
                ? leafId.ToString()
                : ctx.Request.Headers.TryGetValue("X-Device-Id", out var legacyId) ? legacyId.ToString() : null;
            var resolved = await devices.ResolveAsync(ua, browserId);

            live.NoteDevice(resolved);

            var idempotencyKey = ctx.Request.Headers["X-Idempotency-Key"].FirstOrDefault();

            var humanInitiated = DiscussionAccessPolicy.IsHumanInitiated(ctx.User);
            var attendSession = DiscussionAccessPolicy.CanAttendSession(ctx.User);
            var cause = NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId);
            var outcome = request.Input is { Length: > 0 }
                ? await pipeline.SendInputAsync(
                    discussion, userId, request.Input, resolved,
                    request.InputMethod ?? "typed", request.Delivery,
                    idempotencyKey, request.DisplayContent, request.MessageUid,
                    humanInitiated: humanInitiated, cause: cause,
                    callerSessionId: DelegateEndpoints.CallerSessionId(ctx.User), attendSession: attendSession)
                : await pipeline.SendAsync(
                    discussion, userId, request.Content, request.Images, resolved,
                    request.InputMethod ?? "typed", request.Delivery,
                    idempotencyKey, request.DisplayContent, request.MessageUid,
                    humanInitiated: humanInitiated, cause: cause,
                    callerSessionId: DelegateEndpoints.CallerSessionId(ctx.User), attendSession: attendSession);

            if (!outcome.Success)
            {
                var statusCode = outcome.ErrorCode switch
                {
                    "closed" or DiscussionApplicationOwner.ErrorCode or MessagePipeline.SessionStoppedCode => 409,
                    "invalid_images" or "invalid_image" or "unsupported_image_type" or "missing_content" => 400,
                    "image_attachments_not_supported" or "file_attachments_not_supported" => 422,
                    "attachment_not_found" or "attachment_expired" or "attachment_forbidden" or "invalid_attachment" or "attachment_limit_exceeded" => 422,
                    ComputeMaintenanceException.ErrorCode => 503,
                    _ => 502,
                };
                return Results.Json(new
                {
                    error = outcome.ErrorCode ?? "delivery_failed",
                    message = outcome.ErrorMessage ?? "The message could not be delivered",
                }, statusCode: statusCode);
            }

            if (outcome.Disposition == "delivered")
            {
                _ = activity.OnUserMessage(discussion,
                    string.IsNullOrWhiteSpace(request.Content)
                        ? request.Input is { Length: > 0 } ? "[attachment]" : "[image]"
                        : request.Content,
                    ctx.User.FindFirstValue("name"), outcome.MessageUid);

                // Only a provider-accepted turn is a transcript message. Durable
                // admission while another turn runs is represented by the shared
                // queue ghost and converges through session.input-queue.updated.
                try
                {
                    await events.PublishAsync(
                        discussion.Confidential ? "discussion.changed" : "discussion.user-message",
                        discussion.Confidential
                            ? new JsonObject
                            {
                                ["discussionId"] = id,
                                ["timestamp"] = DateTimeOffset.UtcNow.ToString("O"),
                                ["confidential"] = true,
                            }
                            : new JsonObject
                            {
                                ["discussionId"] = id,
                                ["sessionId"] = outcome.SessionId,
                                ["messageUid"] = outcome.MessageUid,
                            });
                }
                catch { /* best-effort convergence; reconnect/reselection revalidates */ }
            }

            return Results.Json(new
            {
                success = true,
                accepted = true,
                sessionId = outcome.SessionId,
                disposition = outcome.Disposition,
                queueItemId = outcome.QueueItemId,
                metadata = outcome.Metadata,
                messageUid = outcome.MessageUid,
                queue = outcome.Queue,
                item = outcome.Item,
            }, statusCode: outcome.Disposition == "delivered" ? 200 : 202);
        })
            .WithSummary("Sends a person's message into a discussion. It returns 200 when the provider accepted the turn, or 202 when it was queued behind a running turn. Body: content, or images or input (at least one); optional delivery, inputMethod, displayContent, messageUid. A signed Agent gets 409 agent_must_post_event: it posts to the event route instead. A discussion whose session is stopped for a reason RedCompute does not resume from on its own (a memory stop, a stop by the person) answers 409 session_stopped and delivers nothing: POST the discussion's resume route first, as the web client does. Use ask instead to wait for the reply.");

        // Discussion-scoped facade over RedCompute's canonical durable queue. The
        // browser never needs to discover or retain the backing session id, while
        // agents get the same inspect/cancel/retry/send-now control surface.
        group.MapGet("/discussions/{id}/input-queue", async (
            string id, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
            await ProxyInputQueueAsync(id, "" + ctx.Request.QueryString,
                HttpMethod.Get, ctx, store, redCompute, emptyWhenSessionless: true))
            .WithSummary("Lists the inputs queued on the discussion's session; empty when the discussion has no session yet.");

        group.MapGet("/discussions/{id}/input-queue/{itemId}", async (
            string id, string itemId, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
            await ProxyInputQueueAsync(id, $"/{Uri.EscapeDataString(itemId)}",
                HttpMethod.Get, ctx, store, redCompute))
            .WithSummary("Returns one queued input of the discussion's session.");

        group.MapDelete("/discussions/{id}/input-queue/{itemId}", async (
            string id, string itemId, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
            await ProxyInputQueueAsync(id, $"/{Uri.EscapeDataString(itemId)}",
                HttpMethod.Delete, ctx, store, redCompute))
            .WithSummary("Cancels one queued input before it runs.");

        group.MapPost("/discussions/{id}/input-queue/{itemId}/retry", async (
            string id, string itemId, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
            await ProxyInputQueueAsync(id, $"/{Uri.EscapeDataString(itemId)}/retry",
                HttpMethod.Post, ctx, store, redCompute))
            .WithSummary("Retries one queued input that failed to run.");

        group.MapPost("/discussions/{id}/input-queue/{itemId}/steer", SteerQueuedInputAsync)
            .WithSummary("Sends one queued input into the running turn without interrupting it. Answers outcome (steering, delivering, delivered or unavailable) and, when unavailable, the reason; the item stays queued.");

        group.MapPost("/discussions/{id}/input-queue/send-now", async (
            string id, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute) =>
            await ProxyInputQueueAsync(id, "/send-now",
                HttpMethod.Post, ctx, store, redCompute))
            .WithSummary("Asks the session to run its queued inputs now instead of waiting for the current turn to finish.");

        // ── Reactions ──────────────────────────────────────────────────

        group.MapPost("/discussions/{id}/reactions", async (string id, ReactionRequest request, HttpContext ctx, DiscussionStore store, IDiscussions discussions, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events, DeviceResolver devices, ReactionTriggers triggers, ILogger<ReactionTriggers> logger) =>
            await SetReactionAsync(id, request, ctx, store, discussions, events, devices, triggers, logger, remove: false))
            .WithSummary("Adds an emoji reaction to a message. Body: emoji and messageKey (required), optional agentId and agentName. A reaction from a signed-in human may also steer or start a turn.");

        group.MapPost("/discussions/{id}/reactions/remove", async (string id, ReactionRequest request, HttpContext ctx, DiscussionStore store, IDiscussions discussions, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events, DeviceResolver devices, ReactionTriggers triggers, ILogger<ReactionTriggers> logger) =>
            await SetReactionAsync(id, request, ctx, store, discussions, events, devices, triggers, logger, remove: true))
            .WithSummary("Removes an emoji reaction from a message. Body: emoji and messageKey (required), optional agentId and agentName.");

        group.MapGet("/discussions/{id}/reactions", async (string id, HttpContext ctx, DiscussionStore store, IDiscussions discussions) =>
        {
            var discussion = await store.GetAsync(id);
            if (discussion is null) return NotFound();
            var userId = UserId(ctx);
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

            var records = await discussions.GetReactionsAsync(discussion.EntityId);
            var reactions = AggregateReactions(records, userId);
            return Results.Ok(new { reactions });
        })
            .WithSummary("Lists the emoji reactions on a discussion's messages, aggregated per message.");

        // ── Cards ──────────────────────────────────────────────────────

        group.MapGet("/discussions/{id}/cards", async (string id, HttpContext ctx, DiscussionStore store, CardStates cards, CancellationToken ct) =>
        {
            var discussion = await store.GetAsync(id, ct);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var list = await cards.ListAsync(discussion.EntityId, ct);
            return Results.Ok(new { cards = list.Select(card => card.ToJson()).ToArray() });
        })
            .WithSummary("Lists the interactive cards of a discussion that people have set, each with its latest state, plain values, revision and whether it was sent. Agents read their cards here without the person pressing Send.");

        group.MapGet("/discussions/{id}/cards/{messageKey}/{blockKey}", async (string id, string messageKey, string blockKey, HttpContext ctx, DiscussionStore store, CardStates cards, CancellationToken ct) =>
        {
            var discussion = await store.GetAsync(id, ct);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var card = await cards.GetAsync(discussion.EntityId, messageKey, blockKey, ct);
            return card is null
                ? Results.NotFound(new { error = "card_not_set", message = "Nobody has set this card yet." })
                : Results.Ok(card.ToJson());
        })
            .WithSummary("Reads one interactive card's latest state, addressed by its message key and block key.");

        group.MapPut("/discussions/{id}/cards/{messageKey}/{blockKey}", async (string id, string messageKey, string blockKey, CardStateWrite request, HttpContext ctx, DiscussionStore store, CardStates cards, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events, CancellationToken ct) =>
        {
            var discussion = await store.GetAsync(id, ct);
            if (discussion is null) return NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (ResolveCardWriter(ctx.User, UserId(ctx)) is not { } writer)
                return Results.Json(new { error = "people_only", message = "Only a person sets a card; Agents read it." },
                    statusCode: StatusCodes.Status403Forbidden);
            if (CardStates.Validate(messageKey, blockKey, request) is { } invalid)
                return Results.BadRequest(new { error = "invalid_card_state", message = invalid });

            var card = await cards.SaveAsync(discussion, messageKey, blockKey, request, writer.Id, writer.Name, ct);
            var payload = card.ToJson();
            payload["discussionId"] = id;
            await events.PublishAsync("discussion.card-state", payload);
            return Results.Ok(card.ToJson());
        })
            .WithSummary("Stores a person's change to an interactive card. Body: state (the card's $-keyed state object, at most 16 KB), optional title, library, sent (the person is sending it with their message) and clientId. People only: an Agent execution is refused. Publishes discussion.card-state.");

        group.MapGet("/event-types", async ([FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities) =>
        {
            var items = await entities.QueryAsync(new EntityQuery { TypeSlug = "event-type", Limit = 1000 });
            var colors = await entities.QueryAsync(new EntityQuery { TypeSlug = "color", Limit = 1000 });

            static string? StringValue(LeafEntity entity, string key)
                => entity.Data[key] is JsonValue value && value.TryGetValue<string>(out var text)
                    ? text
                    : null;

            var colorByReference = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var color in colors)
            {
                var hex = StringValue(color, "hex");
                if (string.IsNullOrWhiteSpace(hex)) continue;
                colorByReference[color.Id.ToString()] = hex;
                colorByReference[color.Slug] = hex;
            }

            string? ResolveColor(LeafEntity entity)
            {
                var reference = StringValue(entity, "color");
                if (string.IsNullOrWhiteSpace(reference)) return null;
                return colorByReference.TryGetValue(reference, out var hex) ? hex : reference;
            }

            // Historical API-created event types can coexist with their canonical
            // system seed. Prefer event-type-{key}, then system ownership, so callers
            // always receive one stable definition for a source.
            var types = items
                .Select(item => new { Item = item, Key = StringValue(item, "key") })
                .Where(entry => !string.IsNullOrWhiteSpace(entry.Key))
                .GroupBy(entry => entry.Key!, StringComparer.OrdinalIgnoreCase)
                .Select(group => group
                    .OrderByDescending(entry => string.Equals(
                        entry.Item.Slug,
                        $"event-type-{group.Key}",
                        StringComparison.OrdinalIgnoreCase))
                    .ThenByDescending(entry => string.Equals(
                        entry.Item.CreatedBy,
                        "system",
                        StringComparison.OrdinalIgnoreCase))
                    .ThenBy(entry => entry.Item.CreatedAt)
                    .First())
                .Select(entry => new
                {
                    key = entry.Key,
                    name = entry.Item.Name,
                    icon = StringValue(entry.Item, "icon"),
                    color = ResolveColor(entry.Item),
                    description = StringValue(entry.Item, "description"),
                });
            return Results.Ok(types);
        })
            .WithSummary("Lists the event types Nova knows, with key, name, icon, resolved color and description.");
    }

    internal static bool MatchesSearchTypeScope(
        DiscussionRead discussion,
        bool? includeLive,
        bool? includeHeartbeats)
    {
        // Search historically covered every discussion type. Preserve that contract
        // for callers such as Ctrl+Shift+F unless a type scope is explicitly supplied.
        if (includeLive is null && includeHeartbeats is null)
            return true;

        return discussion.Type switch
        {
            "live" => includeLive is not false,
            HeartbeatService.DiscussionType => includeHeartbeats is true,
            _ => true,
        };
    }

    internal static Task<IResult> SteerQueuedInputAsync(
        string id, string itemId, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute)
        => ProxyInputQueueAsync(id, $"/{Uri.EscapeDataString(itemId)}/steer", HttpMethod.Post, ctx, store, redCompute);

    private static async Task<IResult> ProxyInputQueueAsync(
        string discussionId, string suffix, HttpMethod method, HttpContext ctx,
        DiscussionStore store, RedComputeClient redCompute, bool emptyWhenSessionless = false)
    {
        var discussion = await store.GetAsync(discussionId, ctx.RequestAborted);
        if (discussion is null) return NotFound();
        var userId = UserId(ctx);
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (discussion.SessionId is null)
        {
            if (emptyWhenSessionless)
                return Results.Ok(new
                {
                    items = Array.Empty<object>(),
                    queue = new
                    {
                        depth = 0,
                        state = "empty",
                        blockedReason = (string?)null,
                        headItemId = (string?)null,
                        errorCode = (string?)null,
                    },
                });
            return Results.Json(new
            {
                error = "session_not_started",
                message = "This discussion has no RedCompute session yet",
            }, statusCode: 409);
        }

        ComputeProvenance? provenance = null;
        if (method != HttpMethod.Get && method != HttpMethod.Head)
        {
            var agents = ctx.RequestServices.GetRequiredService<AgentDirectory>();
            var agent = discussion.AgentId is null
                ? null
                : await agents.GetAgentAsync(discussion.AgentId, ctx.RequestAborted);
            if (agent is null)
                return Results.Json(new
                {
                    error = "missing_agent",
                    message = "The discussion has no linked Agent entity",
                }, statusCode: 422);
            var entities = ctx.RequestServices.GetRequiredKeyedService<IEntityStore>(NovaAppPlugin.PluginId);
            var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(
                entities, discussion.OwnerId, ctx.RequestAborted);
            provenance = await NovaComputeProvenance.CreateAsync(
                entities, agent, beneficiary,
                $"/api/apps/nova/discussions/{discussionId}/input-queue{suffix}",
                [new ComputeContextReference("discussion", discussionId),
                 new ComputeContextReference("session", discussion.SessionId)],
                method: method.Method, ct: ctx.RequestAborted,
                cause: NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId));
        }

        var result = await redCompute.ProxyInputQueueAsync(
            discussion.SessionId, method, suffix, provenance, ctx.RequestAborted);
        return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
    }

    /// <summary>
    /// Who is reacting. A signed Agent execution is that Agent, whatever the body says, so an Agent
    /// needs no hand-passed id. Without one, a body agentId still names the Agent (older recipes).
    /// A person is the caller. Anything else signed (an automation, a derived worker) is recorded
    /// as itself, never as the person, so it cannot pass for them or trigger a turn.
    /// Removes resolve the same way: the aggregation key is (messageKey, emoji, actorId), so an
    /// Agent's remove attributed to the user would never cancel its add.
    /// </summary>
    internal static (string Type, string Id, string Name) ResolveReactionActor(
        ReactionRequest request, ClaimsPrincipal user, string? userId)
    {
        var signed = DiscussionAccessPolicy.ReadSignedActor(user);
        if (signed is { IsAgent: true })
            return ("agent", signed.Id, signed.Name ?? request.AgentName ?? "Agent");
        if (!string.IsNullOrEmpty(request.AgentId))
            return ("agent", request.AgentId, request.AgentName ?? "Agent");
        if (signed is null || DiscussionAccessPolicy.IsHumanInitiated(user))
            return ("user", userId ?? "anonymous", user.FindFirstValue("name") ?? "User");
        return ("automation", signed.Id, signed.Name ?? "Automation");
    }

    /// <summary>
    /// Who may set a card: a person, never an Agent or an automation. A card is the person's answer;
    /// an Agent that could write it could answer for them.
    /// </summary>
    internal static (string Id, string Name)? ResolveCardWriter(ClaimsPrincipal user, string? userId)
    {
        var signed = DiscussionAccessPolicy.ReadSignedActor(user);
        if (signed is { IsAgent: true }) return null;
        if (signed is not null && !DiscussionAccessPolicy.IsHumanInitiated(user)) return null;
        return (userId ?? "anonymous", user.FindFirstValue("name") ?? "User");
    }

    private static async Task<IResult> SetReactionAsync(string id, ReactionRequest request, HttpContext ctx,
        DiscussionStore store, IDiscussions discussions, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events,
        DeviceResolver devices, ReactionTriggers triggers, ILogger logger, bool remove)
    {
        var discussion = await store.GetAsync(id);
        if (discussion is null) return NotFound();
        var userId = UserId(ctx);
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

        if (string.IsNullOrWhiteSpace(request.Emoji) || string.IsNullOrWhiteSpace(request.MessageKey))
            return Results.BadRequest(new { error = "Emoji and messageKey are required" });

        var (actorType, actorId, actorName) = ResolveReactionActor(request, ctx.User, userId);
        var humanInitiated = actorType == "user" && DiscussionAccessPolicy.IsHumanInitiated(ctx.User);

        await discussions.SetReactionAsync(discussion.EntityId,
            new ReactionChange(request.MessageKey!, request.Emoji.Trim(), remove, actorType, actorId, actorName));

        // Steering or starting a turn reads RedCompute and may wait out a debounce: never hold the
        // response for it, and never let the work inherit this request (its HTTP context and
        // execution scope end with it). The send carries its own Agent provenance.
        if (actorType == "user" && humanInitiated)
        {
            var device = await devices.ResolveAsync(ctx.Request.Headers.UserAgent.ToString(), null);
            var signal = new ReactionSignal(discussion, new ReactionEntry(0, request.MessageKey!,
                request.Emoji.Trim(), remove, actorType, actorId, actorName, DateTimeOffset.UtcNow), true, device);
            using (ExecutionContext.SuppressFlow())
                _ = Task.Run(async () =>
                {
                    try { await triggers.OnReactionAsync(signal); }
                    catch (Exception ex) { logger.LogWarning(ex, "Reaction trigger for discussion {DiscussionId} failed", id); }
                });
        }

        await events.PublishAsync("discussion.reaction", new JsonObject
        {
            ["discussionId"] = id,
            ["messageKey"] = request.MessageKey,
            ["emoji"] = request.Emoji.Trim(),
            ["action"] = remove ? "remove" : "add",
            ["actorId"] = actorId,
            ["actorName"] = actorName,
            ["actorType"] = actorType,
        });

        return Results.Ok(new { success = true });
    }

    private static Dictionary<string, object[]> AggregateReactions(IReadOnlyList<LeafRecord> records, string? currentUserId)
    {
        var state = new Dictionary<(string msgKey, string emoji, string actorId), (string name, string type)>();

        foreach (var rec in records)
        {
            var d = rec.Data;
            var msgKey = d["message_key"]?.GetValue<string>() ?? "";
            if (string.IsNullOrEmpty(msgKey))
            {
                // backward compat: fall back to message_id
                var mid = d["message_id"];
                msgKey = mid is JsonValue v
                    ? (v.TryGetValue<long>(out var l) ? l.ToString() : v.TryGetValue<string>(out var ms) ? ms ?? "" : "")
                    : "";
            }
            var emoji = d["emoji"]?.GetValue<string>() ?? "";
            var action = d["action"]?.GetValue<string>() ?? "add";
            var actorId = d["actor_id"]?.GetValue<string>() ?? "";
            var actorName = d["actor_name"]?.GetValue<string>() ?? "";
            var actorType = d["actor_type"]?.GetValue<string>() ?? "user";

            var key = (msgKey, emoji, actorId);
            if (action == "add")
                state[key] = (actorName, actorType);
            else
                state.Remove(key);
        }

        var result = new Dictionary<string, object[]>();
        foreach (var g in state.GroupBy(kv => kv.Key.msgKey))
        {
            result[g.Key] = g
                .GroupBy(kv => kv.Key.emoji)
                .Select(eg => (object)new
                {
                    emoji = eg.Key,
                    count = eg.Count(),
                    actors = eg.Select(kv => new { id = kv.Key.actorId, name = kv.Value.name, type = kv.Value.type }).ToArray(),
                    userReacted = eg.Any(kv => kv.Key.actorId == currentUserId),
                })
                .ToArray();
        }
        return result;
    }

    private static IResult HistoryError(int status, string error, string message)
        => Results.Json(new { error, message }, statusCode: status);

    /// <summary>The page a discussion without an AI session yet reports: nothing to list, not an error.</summary>
    internal static readonly string EmptyArtifactsPageJson =
        """{"sessionId":null,"epoch":null,"throughSequence":0,"extractorVersion":null,"items":[],"page":{"nextCursor":null}}""";

    internal static async Task<IResult> GetArtifactsAsync(
        string id,
        HttpContext ctx,
        DiscussionStore store,
        RedComputeClient redCompute)
    {
        // Same resolution and access checks as history-page, confidential included.
        var discussion = await store.GetAsync(id);
        if (discussion is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (string.IsNullOrWhiteSpace(discussion.SessionId))
            return Results.Content(EmptyArtifactsPageJson, "application/json");

        var query = ctx.Request.Query;
        RedComputeClient.ProxyResult result;
        try
        {
            result = await redCompute.GetSessionArtifactsAsync(
                discussion.SessionId,
                query["kinds"].FirstOrDefault(),
                query["origins"].FirstOrDefault(),
                query["sinceSequence"].FirstOrDefault(),
                query["limit"].FirstOrDefault(),
                query["cursor"].FirstOrDefault(),
                ctx.RequestAborted);
        }
        catch (Exception ex) when (!ctx.RequestAborted.IsCancellationRequested)
        {
            return HistoryError(503, "redcompute_unavailable", ex.Message);
        }

        if (result.StatusCode == 200)
        {
            var rewritten = RewriteArtifactTargets(result.Content, discussion.Id, discussion.SessionId);
            return rewritten is null
                ? HistoryError(502, "invalid_artifacts_page", "RedCompute returned an invalid artifacts page")
                : Results.Content(rewritten, "application/json");
        }

        var upstreamError = ReadErrorCode(result.Content);
        // A 404 that names the session is a real refusal. Any other 404 is a RedCompute that does
        // not serve the route yet; an empty panel would pass that off as "nothing was shared".
        if (result.StatusCode == 404 && upstreamError != "not_found")
            return HistoryError(503, "artifacts_unavailable", "RedCompute does not provide the artifacts endpoint yet");

        if (result.StatusCode is 400 or 403 or 404 or 409 or 413 or 503)
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);

        return HistoryError(502, "redcompute_error", $"RedCompute answered the artifacts read with HTTP {result.StatusCode}");
    }

    private static readonly System.Text.RegularExpressions.Regex SessionOutputTarget = new(
        @"^/ai-session/sessions/(?<session>[^/?#]+)/messages/(?<record>\d+)/output(?<rest>[?#].*)?$",
        System.Text.RegularExpressions.RegexOptions.CultureInvariant | System.Text.RegularExpressions.RegexOptions.Compiled);

    /// <summary>
    /// RedCompute addresses an assistant image by its own session route, which the browser cannot
    /// call. Nova serves the same bytes behind the discussion's access check, so those targets move
    /// to that route; every other field and target passes through untouched. Null when the body is
    /// not an artifacts page.
    /// </summary>
    internal static string? RewriteArtifactTargets(string content, string discussionId, string sessionId)
    {
        JsonNode? root;
        try { root = JsonNode.Parse(content); }
        catch (JsonException) { return null; }
        if (root is not JsonObject page || page["items"] is not JsonArray items) return null;

        foreach (var item in items)
        {
            if (item is not JsonObject artifact
                || artifact["target"] is not JsonValue targetValue
                || !targetValue.TryGetValue<string>(out var target))
                continue;
            var match = SessionOutputTarget.Match(target);
            if (!match.Success || Uri.UnescapeDataString(match.Groups["session"].Value) != sessionId)
                continue;
            artifact["target"] =
                $"/api/apps/nova/discussions/{Uri.EscapeDataString(discussionId)}/messages/{match.Groups["record"].Value}/output{match.Groups["rest"].Value}";
        }
        return root.ToJsonString();
    }

    private static string? ReadErrorCode(string content)
    {
        try
        {
            using var document = JsonDocument.Parse(content);
            return document.RootElement.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.String
                    ? error.GetString()
                    : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static async Task<OverlayPageRead> ReadOverlayPageAsync(
        IDiscussions discussions,
        DiscussionRead discussion,
        SessionTranscriptPage? transcript,
        HistoryPageCursor? cursor,
        string direction,
        int limit,
        CancellationToken ct)
    {
        var canonical = transcript?.Messages ?? [];
        if (discussion.SessionId is null || canonical.Count == 0 || direction == "after")
        {
            var direct = await discussions.GetMessagePageAsync(
                discussion.EntityId,
                new DiscussionMessagePageRequest(
                    Limit: limit,
                    BeforeId: direction == "before" ? cursor?.OverlayAnchorId : null,
                    AfterId: direction == "after"
                        ? ResolveOverlayAfterAnchor(cursor)
                        : null,
                    FromInclusive: direction == "after"
                        && cursor is { OverlayAnchorId: null, Boundary: { } boundary }
                            ? new DiscussionMessagePageBoundary(boundary.Timestamp, boundary.Id)
                            : null),
                ct);
            return new(
                direct.Messages,
                direct.HasEarlier,
                direct.HasLater,
                direct.OldestId,
                direct.NewestId);
        }

        var lower = ToSdkBoundary(canonical[0]);
        var upper = direction == "before" && cursor?.Boundary is { } priorBoundary
            ? new DiscussionMessagePageBoundary(priorBoundary.Timestamp, priorBoundary.Id)
            : null;
        var messages = await ReadCompleteOverlayIntervalAsync(
            discussions,
            discussion.EntityId,
            lower,
            upper,
            ct);

        var hasEarlier = transcript?.Page.HasEarlier ?? false;
        if (!hasEarlier)
        {
            hasEarlier = await HasVisibleOverlayBeforeAsync(
                discussions,
                discussion.EntityId,
                lower,
                sessionBacked: true,
                ct);
        }

        return new(
            messages,
            hasEarlier,
            HasLater: transcript?.Page.HasLater ?? direction == "before",
            messages.Count > 0 ? messages[0].Id : null,
            messages.Count > 0 ? messages[^1].Id : null);
    }

    internal static async Task<IReadOnlyList<DiscussionMessage>> ReadCompleteOverlayIntervalAsync(
        IDiscussions discussions,
        Guid discussionId,
        DiscussionMessagePageBoundary fromInclusive,
        DiscussionMessagePageBoundary? toExclusive,
        CancellationToken ct)
    {
        const int storagePageSize = 1000;
        const int maxAlignedOverlayRecords = 10_000;
        var result = new List<DiscussionMessage>();
        long? beforeId = null;

        while (true)
        {
            var page = await discussions.GetMessagePageAsync(
                discussionId,
                new DiscussionMessagePageRequest(
                    Limit: storagePageSize,
                    BeforeId: beforeId,
                    FromInclusive: fromInclusive,
                    ToExclusive: toExclusive),
                ct);
            if (page.Messages.Count == 0)
                break;

            result.InsertRange(0, page.Messages);
            if (result.Count > maxAlignedOverlayRecords)
                throw new HistoryOverlayPageTooLargeException();
            if (!page.HasEarlier || page.OldestId is null)
                break;
            beforeId = page.OldestId;
        }

        return result;
    }

    private static async Task<bool> HasVisibleOverlayBeforeAsync(
        IDiscussions discussions,
        Guid discussionId,
        DiscussionMessagePageBoundary boundary,
        bool sessionBacked,
        CancellationToken ct)
    {
        long? beforeId = null;
        while (true)
        {
            var page = await discussions.GetMessagePageAsync(
                discussionId,
                new DiscussionMessagePageRequest(
                    Limit: 1000,
                    BeforeId: beforeId,
                    ToExclusive: boundary),
                ct);
            if (page.Messages.Any(message => IsHistoryOverlaySourceVisible(
                message.Metadata["source"]?.GetValue<string>(),
                sessionBacked,
                allowUserBridges: false)))
                return true;
            if (!page.HasEarlier || page.OldestId is null)
                return false;
            beforeId = page.OldestId;
        }
    }

    private static DiscussionMessagePageBoundary ToSdkBoundary(SessionMessage message)
        => new(message.RecordCreatedAt!.Value, message.Id);

    internal static List<SessionMessage> ProjectCanonicalHistoryMessages(
        IReadOnlyList<SessionMessage> messages)
        => messages.Select(message =>
        {
            if (!string.Equals(message.Role, "user", StringComparison.Ordinal)
                || !string.Equals(message.EventType, "text", StringComparison.Ordinal))
                return message;

            return new SessionMessage
            {
                Id = message.Id,
                SessionId = message.SessionId,
                Provider = message.Provider,
                Role = message.Role,
                EventType = message.EventType,
                Content = ConversationExporter.StripInjectedTags(message.Content ?? ""),
                ToolName = message.ToolName,
                ToolInput = message.ToolInput,
                ToolResult = message.ToolResult,
                PayloadRef = message.PayloadRef,
                Phase = message.Phase,
                MessageId = message.MessageId,
                Epoch = message.Epoch,
                Sequence = message.Sequence,
                Timestamp = message.Timestamp,
                RecordCreatedAt = message.RecordCreatedAt,
                AttachmentsJson = message.AttachmentsJson,
                MessageUid = message.MessageUid,
                ParentToolUseId = message.ParentToolUseId,
                TurnOrigin = message.TurnOrigin,
            };
        }).ToList();

    private static HistoryPageBoundary? BoundaryAt(IReadOnlyList<SessionMessage> messages, bool first)
    {
        if (messages.Count == 0) return null;
        var message = first ? messages[0] : messages[^1];
        return message.RecordCreatedAt is { } createdAt
            ? new HistoryPageBoundary(createdAt, message.Id)
            : null;
    }

    private static HistoryPageBoundary? BoundaryAt(IReadOnlyList<DiscussionMessage> messages, bool first)
    {
        if (messages.Count == 0) return null;
        var message = first ? messages[0] : messages[^1];
        return new HistoryPageBoundary(message.CreatedAt, message.Id);
    }

    private static HistoryPageBoundary? MaxBoundary(
        HistoryPageBoundary? left,
        HistoryPageBoundary? right)
    {
        if (left is null) return right;
        if (right is null) return left;
        var timestamp = left.Timestamp.CompareTo(right.Timestamp);
        return timestamp > 0 || (timestamp == 0 && left.Id >= right.Id) ? left : right;
    }

    internal static string? ResolveComputeCursor(
        SessionTranscriptPage? transcript,
        HistoryPageCursor? previous,
        bool oldest,
        bool preservePreviousOnEmpty = false)
        => transcript is null
            ? previous?.ComputeCursor
            : preservePreviousOnEmpty && transcript.Messages.Count == 0
                ? previous?.ComputeCursor
            : oldest ? transcript.Page.OldestCursor : transcript.Page.NewestCursor;

    internal static bool RequiresCanonicalBackfillReset(
        string direction,
        HistoryPageCursor? previous,
        SessionTranscriptPage? transcript)
        => direction == "after"
            && previous is { ComputeCursor: null }
            && transcript is { Messages.Count: > 0 }
            && transcript.Page.HasEarlier;

    internal static long? ResolveNewestOverlayAnchor(
        string direction,
        OverlayPageRead overlayPage,
        HistoryPageCursor? previous)
    {
        // Compute and Nova overlays advance independently. The overlay keyset may
        // advance only to an overlay row actually consumed, never to a later
        // canonical record id. When no overlay has existed yet, the cursor's
        // storage-time boundary keeps a later after-read from replaying old rows.
        return overlayPage.NewestId
            ?? (direction == "after" ? previous?.OverlayAnchorId : null);
    }

    internal static long? ResolveOverlayAfterAnchor(HistoryPageCursor? cursor)
        => cursor?.OverlayAnchorId ?? cursor?.Boundary?.Id;

    internal static bool ShouldEmitHistoryCursor(
        string direction,
        HistoryPageCursorEdge edge,
        bool pageHasRecords,
        bool hasEarlier,
        bool hasLater)
    {
        if (direction == "before" && edge == HistoryPageCursorEdge.Oldest
            && !pageHasRecords && !hasEarlier)
            return false;
        if (direction == "after" && edge == HistoryPageCursorEdge.Newest
            && !pageHasRecords && !hasLater)
            return false;
        return true;
    }

    internal static bool IsHistoryOverlaySourceVisible(
        string? source,
        bool sessionBacked,
        bool allowUserBridges)
    {
        if (source == "queued-user-message") return false;
        if (!sessionBacked) return true;
        if (source?.StartsWith("event:", StringComparison.Ordinal) == true) return true;
        if (source == "nova-message") return true;
        return allowUserBridges && source == "user-message";
    }

    internal static HistoryOverlayDto[] ProjectHistoryOverlays(
        IReadOnlyList<DiscussionMessage> records,
        IReadOnlySet<string> canonicalUserUids,
        IReadOnlySet<string> canonicalAssistantUids,
        bool sessionBacked,
        bool allowUserBridges,
        IReadOnlyCollection<string>? heldUids = null)
    {
        var selected = new Dictionary<string, DiscussionMessage>(StringComparer.Ordinal);
        foreach (var message in records)
        {
            var source = message.Metadata["source"]?.GetValue<string>();
            if (!IsHistoryOverlaySourceVisible(source, sessionBacked, allowUserBridges))
                continue;

            var uid = message.Metadata["uid"]?.GetValue<string>();
            if (source == "user-message")
            {
                if (string.IsNullOrWhiteSpace(uid) || canonicalUserUids.Contains(uid))
                    continue;
            }
            else if (source == "nova-message"
                && !string.IsNullOrWhiteSpace(uid)
                && canonicalAssistantUids.Contains(uid))
            {
                continue;
            }

            // User and Nova bridge records are last-write-wins under their stable
            // UID. Ambient events remain distinct durable records.
            var key = source is "user-message" or "nova-message"
                && !string.IsNullOrWhiteSpace(uid)
                    ? $"{source}:{uid}"
                    : $"record:{message.Id}";
            if (!selected.TryGetValue(key, out var existing) || existing.Id < message.Id)
                selected[key] = message;
        }

        return selected.Values
            .OrderBy(message => message.CreatedAt)
            .ThenBy(message => message.Id)
            .Select(message =>
            {
                var source = message.Metadata["source"]?.GetValue<string>() ?? "";
                var timestamp = message.CreatedAt;
                if (source.StartsWith("event:", StringComparison.Ordinal)
                    && message.Metadata["timestamp"]?.GetValue<string>() is { } rawTimestamp
                    && DateTimeOffset.TryParse(rawTimestamp, out var eventTimestamp))
                    timestamp = eventTimestamp;
                return new HistoryOverlayDto(
                    message.Id.ToString(),
                    message.Metadata["uid"]?.GetValue<string>(),
                    message.Role,
                    source == "user-message"
                        ? MapUserMessageParts(message.Metadata["parts_json"]?.GetValue<string>(), message.Content)
                        : MapParts(message.Metadata["parts_json"]?.GetValue<string>(), message.Content),
                    timestamp.UtcDateTime.ToString("o"),
                    message.Metadata["sender_agent_id"]?.GetValue<string>(),
                    source,
                    EventSender.Read(message.Metadata)?.ToDto(),
                    // Held until its copy is in the transcript: then it joined a turn.
                    message.Metadata["uid"]?.GetValue<string>() is { } eventUid
                        && heldUids?.Contains(eventUid) == true
                        && !canonicalUserUids.Contains(eventUid) ? true : null);
            })
            .ToArray();
    }

    internal static object[] MapUserMessageParts(string? partsJson, string content)
    {
        if (string.IsNullOrEmpty(partsJson))
            return MapParts(null, content);

        var attachments = MapParts(partsJson, "");
        if (string.IsNullOrWhiteSpace(content))
            return attachments;

        return
        [
            new { type = (string?)"text", content = (string?)content, toolName = (string?)null, toolInput = (string?)null },
            .. attachments,
        ];
    }

    private static bool IsAcceptedUserMessageSource(string? source)
        => source is "user-message" or "queued-user-message";

    internal static bool IsVisibleSessionMessage(ConversationExporter.CollapsedMessage message)
        => message.EventType switch
        {
            // A silent settle is no message (the paged V2 path keeps its record; the client hides it).
            "text" => !string.IsNullOrWhiteSpace(message.Content) && !NovaNoReply.IsMarker(message.Content),
            "tool_use" => !string.IsNullOrWhiteSpace(message.ToolName),
            "tool_result" => !string.IsNullOrWhiteSpace(message.ToolResult)
                || !string.IsNullOrWhiteSpace(message.Content)
                || message.PayloadRef is not null,
            // The error a turn ended on, in the provider's words. Dropping it made a thread killed by
            // a usage limit read as two unanswered notes (2026-11-15, "You've hit your Fable limit").
            "error" => message.Role != "user" && !string.IsNullOrWhiteSpace(message.Content),
            _ => false,
        };

    internal static object[] MapSessionMessageParts(
        ConversationExporter.CollapsedMessage message,
        string content)
        => message.EventType switch
        {
            "tool_use" =>
            [
                new
                {
                    type = (string?)"tool_use",
                    content = (string?)"",
                    toolName = message.ToolName,
                    toolInput = message.ToolInput,
                    payloadRef = (JsonElement?)null,
                },
            ],
            "tool_result" =>
            [
                new
                {
                    type = (string?)"tool_result",
                    content = (string?)content,
                    toolName = message.ToolName,
                    toolInput = message.ToolInput,
                    payloadRef = message.PayloadRef,
                },
            ],
            "text" =>
            [
                new
                {
                    type = (string?)"text",
                    content = (string?)content,
                    toolName = (string?)null,
                    toolInput = (string?)null,
                    payloadRef = (JsonElement?)null,
                    phase = message.Phase,
                },
            ],
            "error" =>
            [
                new
                {
                    type = (string?)"error",
                    content = (string?)content,
                    toolName = (string?)null,
                    toolInput = (string?)null,
                    payloadRef = (JsonElement?)null,
                },
            ],
            _ => MapParts(null, content),
        };

    internal static HashSet<string> FindPendingUserMessageUids(
        IEnumerable<string?> sessionUserUids,
        IEnumerable<string?> persistedUserUids)
    {
        var mirrored = sessionUserUids
            .Where(uid => !string.IsNullOrWhiteSpace(uid))
            .Select(uid => uid!)
            .ToHashSet(StringComparer.Ordinal);

        return persistedUserUids
            .Where(uid => !string.IsNullOrWhiteSpace(uid))
            .Select(uid => uid!)
            .Where(uid => !mirrored.Contains(uid))
            .ToHashSet(StringComparer.Ordinal);
    }

    private static object[] MapParts(string? partsJson, string content)
    {
        if (!string.IsNullOrEmpty(partsJson))
        {
            try
            {
                return JsonSerializer.Deserialize<JsonElement[]>(partsJson)!
                    .Select(p =>
                    {
                        var type = p.TryGetProperty("type", out var t) ? t.GetString() : "text";

                        // Event metadata parts store their payload under source/data —
                        // reproject into the DTO shape so the client can read it.
                        if (type == "event_data")
                        {
                            return (object)new
                            {
                                type,
                                content = p.TryGetProperty("data", out var d) ? d.GetRawText() : "",
                                toolName = p.TryGetProperty("source", out var s) ? s.GetString() : null,
                                toolInput = (string?)null,
                            };
                        }

                        if (type == "image")
                        {
                            var url = p.TryGetProperty("url", out var u) ? u.GetString() : null;
                            var assetId = p.TryGetProperty("assetId", out var a) ? a.GetString() : null;
                            var base64 = p.TryGetProperty("base64", out var b) ? b.GetString() : null;
                            var mediaType = p.TryGetProperty("mediaType", out var mt) ? mt.GetString() : "image/png";

                            return (object)new
                            {
                                type,
                                url = url ?? (assetId != null ? $"/api/assets/{assetId}" : null),
                                base64,
                                mediaType,
                            };
                        }

                        if (type == "attachment")
                        {
                            return (object)new
                            {
                                type = "text",
                                content = "",
                                toolName = (string?)null,
                                toolInput = (string?)null,
                                attachments = new[]
                                {
                                    new
                                    {
                                        id = p.TryGetProperty("id", out var id) ? id.GetString() : null,
                                        kind = p.TryGetProperty("kind", out var kind) ? kind.GetString() : "file",
                                        name = p.TryGetProperty("name", out var name) ? name.GetString() : "attachment",
                                        mediaType = p.TryGetProperty("mediaType", out var mediaType) ? mediaType.GetString() : "application/octet-stream",
                                        size = p.TryGetProperty("size", out var size) ? size.GetInt64() : 0,
                                        sha256 = p.TryGetProperty("sha256", out var sha) ? sha.GetString() : null,
                                        downloadUrl = p.TryGetProperty("downloadUrl", out var download) ? download.GetString() : null,
                                    },
                                },
                            };
                        }

                        return (object)new
                        {
                            type,
                            content = p.TryGetProperty("content", out var c) ? c.GetString() : "",
                            toolName = p.TryGetProperty("toolName", out var tn) ? tn.GetString() : null,
                            toolInput = p.TryGetProperty("toolInput", out var ti) ? ti.GetString() : null,
                        };
                    })
                    .ToArray();
            }
            catch { /* fall through to the plain-text shape */ }
        }
        return [new { type = (string?)"text", content = (string?)content, toolName = (string?)null, toolInput = (string?)null }];
    }

}

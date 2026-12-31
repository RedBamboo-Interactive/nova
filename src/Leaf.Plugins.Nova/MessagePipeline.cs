using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

public sealed record SendMessageOutcome(
    bool Success, string? SessionId, string? ErrorCode, string? ErrorMessage,
    Dictionary<string, object?>? Metadata = null, string? MessageUid = null,
    string Disposition = "delivered", string? QueueItemId = null,
    JsonElement? Queue = null, JsonElement? Item = null)
{
    /// <summary>RedCompute's HTTP status when it was RedCompute that refused the message; null for Nova's own refusals.</summary>
    internal int? Status { get; init; }

    /// <summary>True when an earlier or concurrent send of this message took it, and announces it.</summary>
    internal bool Announced { get; init; }
}

public sealed class ImageAttachmentDto
{
    public string MediaType { get; set; } = "";
    public string Base64 { get; set; } = "";
}

public sealed class InputPartDto
{
    public string Type { get; set; } = "";
    public string? Text { get; set; }
    public string? AttachmentId { get; set; }
}

/// <summary>
/// The shared message-send pipeline: lazily creates the RedCompute session, replays
/// pending injected context, enriches the content with the cross-discussion
/// &lt;nova-context&gt; block, and delivers the message. Used by
/// POST /discussions/{id}/message and POST /ask.
/// </summary>
public sealed partial class MessagePipeline(
    DiscussionStore store,
    IDiscussions discussions,
    IEntityStore entities,
    IAssets assets,
    RedComputeClient redCompute,
    AgentDirectory agents,
    AgentWorkspaces workspaces,
    IAgentScratchSpace scratchSpace,
    ExtensionContributions extensions,
    ConversationUnread conversationUnread,
    ILogger<MessagePipeline> logger,
    AgentActivitySignals? activity = null,
    EventInjector? eventInjector = null,
    ExtensionReadinessContext? extensionReadiness = null,
    InstallationOwner? installationOwner = null,
    DiscussionSkillService? discussionSkills = null,
    CardStates? cards = null,
    VoiceSettingsStore? voiceSettings = null,
    DiscussionActivity? discussionActivity = null)
{
    private readonly InstallationOwner _installationOwner = installationOwner ?? new InstallationOwner(entities);
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    /// <param name="Status">RedCompute's HTTP status for a refusal it gave; null when it gave none.</param>
    internal sealed record SessionCreation(string? SessionId, string? ErrorCode = null, string? ErrorMessage = null, int? Status = null);

    private readonly ConcurrentDictionary<string, Task<SessionCreation>> _pendingSessions = new();

    /// <summary>The background session creation still running for a discussion, if any.</summary>
    internal Task<SessionCreation>? PendingSessionCreation(string discussionId)
        => _pendingSessions.GetValueOrDefault(discussionId);

    private Task<SessionCreation> StartOrJoinSessionCreation(
        string discussionId, Func<Task<SessionCreation>> start)
    {
        // Publish the task before starting side effects. ConcurrentDictionary value factories
        // can run more than once, and the winning request must supply the execution context.
        var completion = new TaskCompletionSource<SessionCreation>(TaskCreationOptions.RunContinuationsAsynchronously);
        var task = _pendingSessions.GetOrAdd(discussionId, completion.Task);
        if (ReferenceEquals(task, completion.Task))
            _ = CompleteSessionCreationAsync(discussionId, start, completion);
        return task;
    }

    private async Task CompleteSessionCreationAsync(string discussionId, Func<Task<SessionCreation>> start,
        TaskCompletionSource<SessionCreation> completion)
    {
        SessionCreation result;
        try { result = await start(); }
        catch (ComputeMaintenanceException ex)
        {
            logger.LogInformation(
                "Session start for discussion {DiscussionId} deferred: RedCompute is draining for an update",
                discussionId);
            result = new(null, ComputeMaintenanceException.ErrorCode, ex.Message);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Failed to create a session for discussion {DiscussionId}", discussionId);
            result = new(null, "redcompute_unavailable", "RedCompute could not be reached to start a session.");
        }
        _pendingSessions.TryRemove(discussionId, out _);
        completion.SetResult(result);
    }

    /// <summary>Kick off background session creation for a fresh discussion.</summary>
    public void BeginSessionCreation(DiscussionRead discussion, string? cause, string? callerSessionId = null,
        string? questionDiscussionId = null)
    {
        if (discussion.SessionId is not null) return;
        StartOrJoinSessionCreation(discussion.Id, () => Task.Run(async () =>
        {
            var current = await store.GetAsync(discussion.EntityId);
            if (current is null || !AllowsInitialStart(current)) return new SessionCreation(null);
            if (current.SessionId is { } existing) return new SessionCreation(existing);

            SessionCreation created;
            try
            {
                created = await CreateDiscussionSessionAsync(current, current.OwnerId, cause,
                    callerSessionId, questionDiscussionId: questionDiscussionId);
            }
            catch (Exception ex) when (ex is not ComputeMaintenanceException)
            {
                await store.TrySetStatusAsync(current.EntityId, DiscussionStatus.Stopped);
                throw;
            }
            if (created.SessionId is not { } sessionId)
            {
                await store.TrySetStatusAsync(current.EntityId, DiscussionStatus.Stopped);
                return created;
            }
            await store.PatchAsync(current.EntityId, new JsonObject { ["session_id"] = sessionId });
            // Events posted while the session was being created waited for it.
            await DeliverQueuedEventsAsync(current, CancellationToken.None, userSend: false);
            return created;
        }));
    }

    /// <summary>Start a session for the original Agent's already accepted creation brief.</summary>
    internal async Task<SessionCreation> ResumeAcceptedBriefAsync(DiscussionRead discussion,
        string agentId, string ownerId, string callerSessionId, string? questionDiscussionId, CancellationToken ct)
    {
        if (PendingSessionCreation(discussion.Id) is { } pending) return await pending;
        if (eventInjector is null || !await eventInjector.HasPendingAgentBriefAsync(discussion, agentId, ct))
            return new(null);

        return await StartOrJoinSessionCreation(discussion.Id, async () =>
        {
            var created = await DiscussionEntityGate.RunAsync(discussion.EntityId, async () =>
            {
                var current = await store.GetAsync(discussion.EntityId, ct);
                if (current is null || current.Status != DiscussionStatus.Idle || !AllowsInitialStart(current)
                    || !string.Equals(current.AgentId, agentId, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(current.OwnerId, ownerId, StringComparison.OrdinalIgnoreCase))
                    return new SessionCreation(null);
                if (current.SessionId is { } existing) return new SessionCreation(existing);
                if (!await eventInjector.HasPendingAgentBriefAsync(current, agentId, ct))
                    return new SessionCreation(null);

                // The existing entity gate orders this start and attachment against stop/archive.
                // Once Compute accepts the launch, finish attaching it even if the caller disconnects.
                ct.ThrowIfCancellationRequested();
                var result = await CreateDiscussionSessionAsync(current, ownerId, ComputeCauses.Agent,
                    callerSessionId, questionDiscussionId: questionDiscussionId,
                    entrypointRoute: "/api/apps/nova/discussions/{id}/resume");
                if (result.SessionId is { } id)
                    await entities.PatchAsync(current.EntityId, new JsonObject { ["session_id"] = id });
                return result;
            }, ct);
            if (created.SessionId is not null)
                await DeliverQueuedEventsAsync(discussion, CancellationToken.None, userSend: false);
            return created;
        });
    }

    private static bool AllowsInitialStart(DiscussionRead discussion)
        => discussion.Status is not DiscussionStatus.Stopped && !DiscussionStatus.IsClosed(discussion.Status)
            && !DiscussionApplicationOwner.IsForeign(discussion);

    private async Task<SessionCreation> CreateDiscussionSessionAsync(DiscussionRead discussion,
        string? ownerId, string? cause, string? callerSessionId, CancellationToken ct = default,
        string? questionDiscussionId = null, string entrypointRoute = "/api/apps/nova/discussions/{id}/messages",
        string? maxAccessLevel = null)
    {
        SessionCreateRefusal? refusal = null;
        var id = await TryCreateSessionAsync(discussion.AgentId, ownerId, discussion.QualityTier, discussion.Provider,
            ct, discussion.Id, entrypointRoute, confidential: discussion.Confidential,
            keepResident: KeepsSessionResident(discussion), cause: cause, unattended: StartsUnattended(discussion),
            callerSessionId: callerSessionId, runOnNodeId: discussion.RunOnNodeId, refused: value => refusal = value,
            questionDiscussionId: questionDiscussionId, maxAccessLevel: maxAccessLevel);
        return id is not null ? new(id) : refusal is not null ? new(null, refusal.Code, refusal.Describe(), refusal.Status)
            : new(null, "redcompute_unavailable", "RedCompute refused to create a session.");
    }

    /// <summary>
    /// LIVE and heartbeat are always-on presence sessions; RedCompute's idle parking must
    /// leave their provider process resident. Every other discussion keeps the default policy.
    /// </summary>
    internal static bool KeepsSessionResident(DiscussionRead discussion)
        => discussion.Type is "live" or HeartbeatService.DiscussionType;

    /// <summary>
    /// A heartbeat discussion is driven by its automation and has no composer: nobody is there to
    /// approve a tool call, so its session starts unattended (RedCompute denies permission asks at
    /// once instead of parking them). Every other discussion has a person and passes no level.
    /// </summary>
    internal static bool StartsUnattended(DiscussionRead discussion)
        => discussion.Type == HeartbeatService.DiscussionType;

    public async Task<string?> TryCreateSessionAsync(string? agentId, string? ownerId,
        string? qualityTierOverride = null, string? providerOverride = null, CancellationToken ct = default,
        string? discussionId = null, string entrypointRoute = "/api/apps/nova/discussions/{id}/messages",
        IReadOnlyList<ComputeContextReference>? additionalContext = null,
        string? correlationId = null, string? parentJobId = null,
        bool confidential = false, string? developerInstructions = null,
        string? modelOverride = null, string? effortOverride = null, bool keepResident = false,
        string? cause = null, bool unattended = false, string? maxAccessLevel = null,
        string? callerSessionId = null, bool deliveredAsOneMessage = false, string? runOnNodeId = null,
        Action<SessionCreateRefusal>? refused = null, string? questionDiscussionId = null)
    {
        var agent = agentId != null ? await agents.GetAgentAsync(agentId, ct) : null;
        if (agent == null)
        {
            logger.LogWarning("Session creation skipped: agent {AgentId} did not resolve",
                agentId ?? "(none)");
            return null;
        }
        var scratchKey = discussionId ?? parentJobId ?? Guid.NewGuid().ToString("N");
        var placement = ComputePlacement.ForAgent(agent.Id, agent.Name, scratchKey);
        if (runOnNodeId is not null && (placement is null || !ComputePlacement.IsText(runOnNodeId)))
        {
            refused?.Invoke(new SessionCreateRefusal(422, "invalid_placement", "The selected node or Agent placement is invalid."));
            return null;
        }

        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, ownerId, ct);
        var context = new List<ComputeContextReference>();
        if (discussionId != null) context.Add(new ComputeContextReference("discussion", discussionId));
        if (additionalContext != null) context.AddRange(additionalContext);
        // The session the caller runs in, from its verified token (never a request field), so RedCompute
        // starts this one at that session's level and cap and unattended, not at the policy default.
        if (!string.IsNullOrWhiteSpace(callerSessionId)
            && !context.Any(item => item.Kind == "session"))
            context.Add(new ComputeContextReference("session", callerSessionId));
        var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, beneficiary,
            entrypointRoute, context, correlationId: correlationId, parentJobId: parentJobId, ct: ct,
            cause: cause);
        var localPaths = runOnNodeId is null || await IsLocalRunOnNodeAsync(runOnNodeId, provenance, ct);
        var body = new Dictionary<string, object?>();
        if (localPaths)
        {
            var scratch = scratchSpace.PrepareExecution(agent.Name, scratchKey);
            var workspace = await workspaces.GetForSessionAsync(agent, scratch, ct);
            workspace.GenerateClaudeMd();
            body["projectPath"] = workspace.WorkspacePath;
            body["qualityTier"] = qualityTierOverride ?? agent.QualityTier;
            body["scratchDir"] = scratch.Path;
            body["addDirs"] = new[] { scratch.Path };
        }
        else
        {
            body["qualityTier"] = qualityTierOverride ?? agent.QualityTier;
        }
        var effectiveProvider = providerOverride ?? agent.Provider;
        if (effectiveProvider != null)
            body["provider"] = effectiveProvider;
        if (!string.IsNullOrWhiteSpace(modelOverride))
            body["model"] = modelOverride;
        if (!string.IsNullOrWhiteSpace(effortOverride))
            body["effort"] = effortOverride;
        body["confidential"] = confidential;
        if (keepResident)
            body["keepResident"] = true;
        if (!string.IsNullOrWhiteSpace(developerInstructions))
            body["developerInstructions"] = developerInstructions;
        // No accessLevel: RedCompute resolves it from RedLeaf's policy for this Agent. Callers only
        // say when nobody watches the session and, for exposed surfaces, the highest level it may reach.
        if (unattended)
            body["unattended"] = true;
        if (!string.IsNullOrWhiteSpace(maxAccessLevel))
            body["maxAccessLevel"] = maxAccessLevel;
        // The reply reaches its reader as one message (Discord): RedCompute launches the CLI without its
        // progress-line reminder, whose status sentence would open the public reply. An older RedCompute ignores it.
        if (deliveredAsOneMessage)
            body["deliveredAsOneMessage"] = true;
        // Signed admission decides whether the requested node can run the session.
        if (runOnNodeId is not null)
            placement = ComputePlacement.WithNode(placement, runOnNodeId);
        ComputePlacement.AddTo(body, placement);
        var (sessionId, refusal) = await redCompute.CreateSessionWithReasonAsync(body, provenance, ct);
        if (sessionId is null)
        {
            logger.LogWarning("RedCompute refused session creation for agent {AgentId} via {Provider}: {Reason}",
                agent.Id, effectiveProvider ?? "default", refusal?.ToString() ?? "no reason given");
            if (refusal is not null) refused?.Invoke(refusal);
        }
        else if (questionDiscussionId is not null)
        {
            var (_, questionUrl) = DelegateEndpoints.CallbackUrls(Uri.EscapeDataString(questionDiscussionId));
            if (!await redCompute.SubscribeToSessionQuestionsAsync(sessionId, questionUrl, provenance, ct))
                logger.LogWarning("Could not subscribe discussion {DiscussionId} to questions from session {SessionId}",
                    questionDiscussionId, sessionId);
        }
        return sessionId;
    }

    internal static readonly TimeSpan DefaultNodeListTimeout = TimeSpan.FromSeconds(3);
    internal TimeSpan NodeListTimeout { get; init; } = DefaultNodeListTimeout;

    private async Task<bool> IsLocalRunOnNodeAsync(string nodeId, ComputeProvenance provenance, CancellationToken ct)
    {
        using var bounded = CancellationTokenSource.CreateLinkedTokenSource(ct);
        bounded.CancelAfter(NodeListTimeout);
        try
        {
            return nodeId == await redCompute.ReadLocalNodeIdAsync(provenance, bounded.Token);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested
            && ex is HttpRequestException or IOException or System.Text.Json.JsonException or OperationCanceledException)
        {
            logger.LogDebug(ex, "Could not confirm whether Run on node {NodeId} is local", nodeId);
            return false;
        }
    }

    /// <param name="mayWait">
    /// Whether a person's first message may be saved and sent after an update RedCompute is draining for. A
    /// caller that waits for the turn itself, or speaks to a live call, passes false and gets the refusal.
    /// The message route decides it from the request's identity; without a decision it follows
    /// <paramref name="humanInitiated"/>.
    /// </param>
    public Task<SendMessageOutcome> SendAsync(
        DiscussionRead discussion, string? userId,
        string content, ImageAttachmentDto[]? images, ResolvedDevice device, string input,
        string? delivery = null, string? idempotencyKey = null, string? displayContent = null,
        string? requestedMessageUid = null,
        CancellationToken ct = default, bool humanInitiated = true, string? cause = null,
        string? callerSessionId = null, bool attendSession = false, bool dedicatedTurn = false,
        string? requiredSessionId = null, bool? mayWait = null, string? senderName = null,
        DateTimeOffset? notBefore = null, bool wakeSession = false)
        => SendCoreAsync(discussion, userId, content, images, null, device, input,
            delivery, idempotencyKey, displayContent, persistUserMessage: true,
            requestedMessageUid, ct, humanInitiated, cause, callerSessionId, attendSession, dedicatedTurn,
            requiredSessionId, mayWait ?? humanInitiated, senderName, notBefore: notBefore, wakeSession: wakeSession);

    /// <summary>
    /// Starts a real discussion turn while keeping its bootstrap instruction out of
    /// the user-facing transcript. RedCompute receives the full instruction, but its
    /// display content is blank and Nova's discussion stream does not persist a
    /// counterfeit user message.
    /// </summary>
    public Task<SendMessageOutcome> SendInternalAsync(
        DiscussionRead discussion, string? userId, string content,
        string idempotencyKey, string messageUid, CancellationToken ct = default)
        => SendCoreAsync(
            discussion,
            userId,
            content,
            images: null,
            inputParts: null,
            new ResolvedDevice { Name = "RedLeaf Setup", Type = "system", Platform = "RedLeaf" },
            input: "internal",
            delivery: null,
            idempotencyKey,
            displayContent: "",
            persistUserMessage: false,
            requestedMessageUid: messageUid,
            ct,
            humanInitiated: false,
            // Nova's own bootstrap turn: nobody typed it and no Agent decided to send it.
            cause: ComputeCauses.App);

    internal Task<SendMessageOutcome> SendVoiceWorkAsync(
        DiscussionRead discussion, string sessionId, string content, string messageUid, CancellationToken ct)
        => SendCoreAsync(discussion, discussion.OwnerId, content, images: null, inputParts: null,
            new ResolvedDevice { Name = "Leaf Voice", Type = "voice", Platform = "WebRTC" },
            input: "voice", delivery: null, idempotencyKey: messageUid, displayContent: "",
            persistUserMessage: false, requestedMessageUid: messageUid, ct, humanInitiated: true,
            dedicatedTurn: true, requiredSessionId: sessionId, wakeSession: true);

    internal Task<SendMessageOutcome> SendVoiceFollowAsync(
        DiscussionRead discussion, string sessionId, string content,
        string messageUid, CancellationToken ct)
        => SendCoreAsync(discussion, discussion.OwnerId, content, images: null, inputParts: null,
            new ResolvedDevice { Name = "Leaf Voice", Type = "voice", Platform = "WebRTC" },
            input: "internal", delivery: null, idempotencyKey: messageUid, displayContent: "",
            persistUserMessage: false, requestedMessageUid: messageUid, ct, humanInitiated: false,
            cause: ComputeCauses.App, dedicatedTurn: true, requiredSessionId: sessionId);

    public Task<SendMessageOutcome> SendInputAsync(
        DiscussionRead discussion, string? userId,
        InputPartDto[] parts, ResolvedDevice device, string input,
        string? delivery = null, string? idempotencyKey = null, string? displayContent = null,
        string? requestedMessageUid = null,
        CancellationToken ct = default, bool humanInitiated = true, string? cause = null,
        string? callerSessionId = null, bool attendSession = false, string? senderName = null,
        SentAttachmentDto[]? attachments = null, bool? mayWait = null, DateTimeOffset? notBefore = null)
    {
        var content = string.Join("\n", parts
            .Where(part => string.Equals(part.Type, "text", StringComparison.OrdinalIgnoreCase))
            .Select(part => part.Text ?? ""));
        return SendCoreAsync(discussion, userId, content, null, parts, device, input,
            delivery, idempotencyKey, displayContent, persistUserMessage: true,
            requestedMessageUid, ct, humanInitiated, cause, callerSessionId, attendSession,
            mayWait: mayWait ?? humanInitiated, senderName: senderName, attachments: attachments, notBefore: notBefore);
    }

    private async Task<SendMessageOutcome> SendCoreAsync(
        DiscussionRead discussion, string? userId,
        string content, ImageAttachmentDto[]? images, InputPartDto[]? inputParts,
        ResolvedDevice device, string input, string? delivery, string? idempotencyKey,
        string? displayContent, bool persistUserMessage, string? requestedMessageUid,
        CancellationToken ct = default, bool humanInitiated = true, string? cause = null,
        string? callerSessionId = null, bool attendSession = false, bool dedicatedTurn = false,
        string? requiredSessionId = null, bool mayWait = false, string? senderName = null,
        SentAttachmentDto[]? attachments = null, WaitingSend? waiting = null, DateTimeOffset? notBefore = null,
        bool wakeSession = false)
    {
        // Endpoint checks provide the immediate 409, while this authoritative
        // re-read protects every internal caller that sends by explicit record.
        var current = await store.GetAsync(discussion.EntityId, ct);
        if (current is null)
            return new(false, discussion.SessionId, "discussion_not_found", "The discussion no longer exists.");
        if (DiscussionMutationPolicy.RejectSend(current))
            return new(false, current.SessionId, "closed", "Archived discussions are read-only.");
        // The owner admits into its own session; Nova context must never reach it.
        if (DiscussionApplicationOwner.IsForeign(current))
            return new(false, current.SessionId, DiscussionApplicationOwner.ErrorCode,
                DiscussionApplicationOwner.Message(current));
        if (requiredSessionId is not null && current.SessionId != requiredSessionId)
            return new(false, current.SessionId, "session_changed", "The discussion's connected session changed.");
        discussion = current;

        // A person's own message can wait for an update instead of being refused: never an Agent's, an
        // automation's or a call's, and not in LIVE or Heartbeat, whose sessions have their own recovery.
        // One typed with nobody signed in never waits in a signed-in person's discussion: sent later, with
        // no request around it, it would be signed for them.
        WaitingSend? person = null;
        if (mayWait && waiting is null && eventInjector is not null && persistUserMessage
            && (humanInitiated || !IsPerson(discussion.OwnerId))
            && callerSessionId is null && requiredSessionId is null && !dedicatedTurn
            && current.Type != "live" && current.Type != HeartbeatService.DiscussionType)
        {
            requestedMessageUid = string.IsNullOrWhiteSpace(requestedMessageUid) ? Guid.NewGuid().ToString("N") : requestedMessageUid;
            person = new WaitingSend(content, displayContent, [], inputParts, attachments ?? [], device, input, delivery,
                string.IsNullOrWhiteSpace(idempotencyKey) ? $"q-{requestedMessageUid}" : idempotencyKey,
                requestedMessageUid, userId, senderName, cause, humanInitiated);
            if (await HoldBehindWaitingAsync(discussion, person, images, ct) is { } held) return held;
        }

        discussion = await conversationUnread.EnsureBaselineAsync(discussion, ct);
        var sessionId = discussion.SessionId;
        var sessionIsNew = false;
        var computeOwnerId = discussion.OwnerId;

        // A waiting message starts its own session first; this path only ever sends it.
        if (sessionId is null && waiting is not null)
            return new(false, null, "session_not_started", "The discussion has no session yet.");

        // A normal send can join a concurrent open or signed brief recovery.
        if (sessionId is null && PendingSessionCreation(discussion.Id) is { } pending)
            sessionId = (await pending).SessionId;

        if (sessionId is null)
        {
            var result = await StartOrJoinSessionCreation(discussion.Id, async () =>
            {
                var latest = await store.GetAsync(discussion.EntityId, ct);
                if (latest is null)
                    return new(null, "discussion_not_found", "The discussion no longer exists.");
                if (DiscussionMutationPolicy.RejectSend(latest))
                    return new(null, "closed", "Archived discussions are read-only.");
                if (DiscussionApplicationOwner.IsForeign(latest))
                    return new(null, DiscussionApplicationOwner.ErrorCode, DiscussionApplicationOwner.Message(latest));
                if (latest.SessionId is { } existing) return new(existing);

                var currentOwner = DiscussionOwnership.ResolveForSessionStart(
                    latest.OwnerId, userId, needsSession: true, await _installationOwner.ResolveAsync(ct));
                var created = await CreateDiscussionSessionAsync(latest, currentOwner, cause, callerSessionId, ct);
                if (created.SessionId is { } id)
                {
                    sessionIsNew = true;
                    var sessionPatch = new JsonObject { ["session_id"] = id };
                    if (!string.Equals(currentOwner, latest.OwnerId, StringComparison.Ordinal))
                        sessionPatch["owner_id"] = currentOwner;
                    await store.PatchAsync(latest.EntityId, sessionPatch, ct: ct);
                }
                return created;
            });

            sessionId = result.SessionId;
            if (sessionId is null && person is not null && result.ErrorCode == ComputeMaintenanceException.ErrorCode)
            {
                if (await StoreWaitingAsync(discussion.EntityId, person, images, refusedForUpdate: true, ct) is { } saved)
                    return saved;
                // Another request started the session meanwhile: nothing to wait for.
                sessionId = (await store.GetAsync(discussion.EntityId, ct))?.SessionId;
            }
            if (sessionId is null)
                return new(false, null, result.ErrorCode, result.ErrorMessage);
        }
        if (discussion.SessionId is null && await store.GetAsync(discussion.EntityId, ct) is { } attached)
            computeOwnerId = attached.OwnerId;

        // A person's message must not be admitted to a session that stopped for a reason RedCompute does
        // not resume from on its own: it would be accepted and queued behind a stop nothing lifts. Decided
        // from RedCompute's state now, never from the status Nova stores on the discussion: Nova writes that
        // when something reads the discussion, not when the session stops. One session read per person's send
        // (it also answers the attendance check below). The web client resumes before it sends, after which
        // RedCompute no longer reports the session stopped. Events, notes and heartbeats never come here.
        RedComputeClient.SessionLastTurn? sessionRead = null;
        // What a person says on a call has no client to resume for it: the send wakes the session itself.
        if (wakeSession && !sessionIsNew)
        {
            if (!await WakeSessionAsync(discussion with { SessionId = sessionId }, cause, ct))
                return new(false, sessionId, SessionWakeFailedCode, "I couldn't wake this session, so I can't answer you right now.");
        }
        else if (persistUserMessage && !sessionIsNew)
        {
            sessionRead = await redCompute.ProbeLastTurnAsync(sessionId, ct);
            if (RefuseStoppedSession(sessionId, sessionRead) is { } stopped) return stopped;
        }

        var agent = discussion.AgentId != null ? await agents.GetAgentAsync(discussion.AgentId, ct) : null;
        if (agent == null)
            return new(false, sessionId, "missing_agent", "The discussion has no linked Agent entity.");
        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, computeOwnerId, ct);
        var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, beneficiary,
            $"/api/apps/nova/discussions/{discussion.Id}/message",
            [new ComputeContextReference("discussion", discussion.Id),
             new ComputeContextReference("session", sessionId)], method: "POST", ct: ct, cause: cause);

        if (sessionIsNew) await ReplayNovaMessagesAsync(discussion.EntityId, sessionId, provenance, ct);

        // Events accepted before this message reach the session first: those posted before a
        // deferred discussion's first reply, or while its session was being created or reset.
        // A person talking outranks them: an event that fails now, or a drain still busy, never
        // holds this message back. That event stays queued and is retried after this turn.
        // A waiting message is sent by that drain, in its place in line.
        if (waiting is null) await DeliverQueuedEventsAsync(discussion, ct, userSend: true);

        var priorMessage = discussion.InjectedContext;
        var now = DateTime.UtcNow;
        var cutoff = now.AddDays(-2);

        // Unowned and local discussions belong to the installation owner, and a local-user sender
        // reaches that owner's, never another user's.
        var installationOwnerId = await _installationOwner.ResolveAsync(ct);
        var all = (await store.ListOpenAndRecentlyClosedAsync(cutoff, ct: ct))
            .Where(d => OwnerScope.CanAccess(d.OwnerId, userId, installationOwnerId))
            // A confidential discussion is isolated even from the owning Agent's
            // ambient context in other discussions. The Agent may read it only
            // while acting inside that discussion.
            .Where(d => !d.Confidential || d.Id == discussion.Id)
            .ToList();

        var ownDiscussions = discussion.AgentId != null
            ? all.Where(d => d.AgentId == discussion.AgentId).ToList()
            : all;

        List<DiscussionRead>? otherAgentDiscussions = null;
        if (discussion.AgentId != null)
        {
            otherAgentDiscussions = all
                .Where(d => d.AgentId != discussion.AgentId && !DiscussionStatus.IsClosed(d.Status))
                .Take(5)
                .ToList();
        }

        var agentName = discussion.AgentId != null
            ? await agents.GetAgentNameAsync(discussion.AgentId, ct)
            : null;

        var (currentOutfit, currentOutfitAsset) = await ResolveOutfitContextAsync(discussion.AgentId, ct);

        string? moodSummary = null;
        if (discussion.AgentId != null)
        {
            try
            {
                var workspace = await workspaces.GetAsync(discussion.AgentId, ct);
                var moodPath = Path.Combine(workspace.MemoryPath, "dreaming", "mood.md");
                if (File.Exists(moodPath))
                {
                    var lines = MoodLines.Parse(File.ReadAllLines(moodPath));
                    if (lines.Energy != null || lines.Vibe != null)
                        moodSummary = string.Join(", ", new[] { lines.Energy, lines.Vibe }.Where(s => s != null));
                }
            }
            catch { }
        }

        var extensionContexts = await extensions.CollectContextAsync(
            userId, discussion.AgentId, discussion.Id, "conversation", ct);

        // The LIVE timeline switch (the discussion's choice, else on for LIVE and Heartbeat): on, the
        // context carries the latest LIVE events; off, none. Decided here, so the stored snapshot,
        // and so every later delta, holds exactly that.
        var liveTimeline = LiveTimelineContext.IsOn(discussion);
        List<ContextSnapshot.LiveEventEntry>? liveEvents = null;
        var liveDiscussion = ownDiscussions.FirstOrDefault(d => d.Type == "live");
        if (liveDiscussion != null && liveTimeline)
        {
            var liveMessages = await discussions.GetMessagesAsync(liveDiscussion.EntityId, ct: ct);
            liveEvents = LiveTimelineContext.Select(liveMessages, liveTimeline);
        }

        var previousSnapshot = NovaContextBuilder.DeserializeSnapshot(discussion.LastContextJson);
        var fullContext = previousSnapshot == null || discussion.MessageCount == 0;

        // A Nova discussion is a private Leaf surface; external audiences never reach this builder.
        // Unknown readiness keeps what the delta last said rather than reading as a change.
        var extensionsAttention = extensionReadiness is null
            ? null
            : await extensionReadiness.GetAttentionAsync(ContextAudience.PrivateLeaf, ct);
        if (extensionsAttention is null && !fullContext)
            extensionsAttention = previousSnapshot!.ExtensionsAttention;

        var currentSnapshot = NovaContextBuilder.BuildSnapshot(
            ownDiscussions, otherAgentDiscussions, currentOutfit, currentOutfitAsset,
            mood: moodSummary,
            liveEvents: liveEvents,
            extensionContexts: extensionContexts,
            extensionsAttention: extensionsAttention,
            liveTimeline: liveTimeline,
            takenAt: now);

        var reactions = await GetReactionNotesAsync(discussion, ct);
        var cardNotes = await GetCardNotesAsync(discussion, reactions.Transcript, ct);

        // The uid goes into the context tag, so the agent can react to the message it answers.
        // RedCompute echoes a caller's uid, so the tag and the transcript record agree.
        requestedMessageUid ??= Guid.NewGuid().ToString("N");

        // Skills attached here on demand: written back into scratch if it was cleared, named on every turn.
        // MCP servers attached here are named the same way; RedLeaf's gateway serves their tools.
        // An Orchestrated discussion says so, so its Agent ends turns in a state its Heartbeat can pick up.
        var attachedSkillLines = discussionSkills is null
            ? null
            : (await discussionSkills.PrepareTurnAsync(discussion, ct)).Concat(DiscussionMcpService.ContextLines(discussion))
                .Concat(DiscussionOrchestration.ContextLines(discussion)).ToList();

        string contextBlock;
        if (fullContext)
            contextBlock = NovaContextBuilder.BuildFullContext(currentSnapshot, discussion.Id, now, device, input, agentName, reactions.Lines, discussion.Worktrees, requestedMessageUid, attachedSkillLines, cardNotes.Lines);
        else
            contextBlock = NovaContextBuilder.BuildDeltaContext(currentSnapshot, previousSnapshot!, discussion.Id, now, device, input, agentName, reactions.Lines, discussion.Worktrees, requestedMessageUid, attachedSkillLines, cardNotes.Lines);

        if (persistUserMessage)
        {
            var language = voiceSettings is null ? null
                : (await voiceSettings.ReadAsync(userId ?? discussion.OwnerId, ct)).Language;
            if (VoicePreferences.ReplyLanguageRule(language) is { } replyLanguage)
                contextBlock += $"\n<nova-reply-language>{replyLanguage}</nova-reply-language>\n";
        }

        var metadata = NovaContextBuilder.BuildMetadata(currentSnapshot, now, device, input, discussion.Id, agentName);

        var priorBlock = priorMessage != null
            ? $"\n<nova-prior-message role=\"assistant\">\n{priorMessage}\n</nova-prior-message>\n"
            : "";
        var scratch = scratchSpace.PrepareExecution(agentName ?? "Agent", discussion.Id);
        var enrichedContent = contextBlock + priorBlock + content;

        string? messageUid = null;
        var requestMetadata = new JsonObject
        {
            ["app"] = "nova", ["discussionId"] = discussion.Id, ["internalMessage"] = !persistUserMessage
        };
        if (dedicatedTurn) requestMetadata["dedicatedTurn"] = true;
        object requestBody;
        if (inputParts is { Length: > 0 })
        {
            var typedInput = new List<object>();
            var enriched = false;
            foreach (var part in inputParts)
            {
                if (string.Equals(part.Type, "text", StringComparison.OrdinalIgnoreCase))
                {
                    typedInput.Add(new { type = "text", text = enriched
                        ? part.Text ?? ""
                        : contextBlock + priorBlock + (part.Text ?? "") });
                    enriched = true;
                }
                else if (string.Equals(part.Type, "attachment", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(part.AttachmentId))
                {
                    typedInput.Add(new { type = "attachment", attachmentId = part.AttachmentId });
                }
            }
            if (!enriched)
                typedInput.Insert(0, new { type = "text", text = contextBlock + priorBlock });
            requestBody = new
            {
                input = typedInput,
                delivery,
                displayContent = displayContent ?? content,
                messageUid = requestedMessageUid,
                metadata = requestMetadata,
            };
        }
        else
        {
            requestBody = new
            {
                content = enrichedContent,
                images,
                delivery,
                displayContent = displayContent ?? content,
                messageUid = requestedMessageUid,
                metadata = requestMetadata,
            };
        }

        if (attendSession && !StartsUnattended(discussion)
            && (sessionRead is { Reachable: true } ? sessionRead.Unattended : (await redCompute.ProbeSessionAsync(sessionId, ct)).Unattended))
        {
            var attendance = await redCompute.MarkSessionAttendedAsync(sessionId, ct);
            if (!attendance.Success)
                return new(false, sessionId, attendance.ErrorCode ?? "attendance_failed",
                    attendance.ErrorMessage ?? "The session could not enable approvals. Please try sending again.");
        }

        if (requiredSessionId is not null
            && (await store.GetAsync(discussion.EntityId, ct))?.SessionId != requiredSessionId)
            return new(false, sessionId, "session_changed", "The discussion's connected session changed.");

        await DiscussionOrchestration.RegisterPromptAsync(redCompute, entities, discussion, sessionId, requestedMessageUid,
            fromPerson: humanInitiated, logger, ct);
        var sendResult = await redCompute.SendMessageDetailedAsync(
            sessionId, requestBody, provenance, ct,
            idempotencyKey: idempotencyKey);
        if (!sendResult.Success)
        {
            return new(false, sessionId,
                sendResult.ErrorCode ?? "redcompute_unavailable",
                sendResult.ErrorMessage ?? "RedCompute could not deliver the message to the session.")
            { Status = sendResult.StatusCode };
        }
        // RedCompute owns the message uid at ingestion, echoing the caller's stable
        // identity when supplied and minting one otherwise. Carry the accepted value
        // so Nova's bridge and the canonical transcript share one identity.
        if (sendResult.Payload is { ValueKind: JsonValueKind.Object } payload
            && payload.TryGetProperty("messageUid", out var muEl))
            messageUid = muEl.GetString();

        // Delivered or queued, the session now has work for this Agent.
        activity?.TurnAdmitted(discussion with { SessionId = sessionId }, humanInitiated);

        var disposition = "delivered";
        string? queueItemId = null;
        JsonElement? queue = null;
        JsonElement? item = null;
        if (sendResult.Payload is { ValueKind: JsonValueKind.Object } admission)
        {
            if (admission.TryGetProperty("disposition", out var dispositionElement)
                && dispositionElement.ValueKind == JsonValueKind.String)
                disposition = dispositionElement.GetString() ?? disposition;
            if (admission.TryGetProperty("queueItemId", out var queueItemElement)
                && queueItemElement.ValueKind == JsonValueKind.String)
                queueItemId = queueItemElement.GetString();
            if (admission.TryGetProperty("queue", out var queueElement))
                queue = queueElement.Clone();
            if (admission.TryGetProperty("item", out var itemElement))
                item = itemElement.Clone();
        }

        if (!persistUserMessage)
        {
            if (eventInjector is not null) await eventInjector.ReleaseHeldQuietlyAsync(discussion.EntityId, ct);
            return new(true, sessionId, null, null, metadata, messageUid,
                disposition, queueItemId, queue, item);
        }

        JsonElement[] claimedAttachments = [];
        if (sendResult.Payload is { ValueKind: JsonValueKind.Object } attachmentPayload
            && attachmentPayload.TryGetProperty("attachments", out var attachmentArray)
            && attachmentArray.ValueKind == JsonValueKind.Array)
            claimedAttachments = attachmentArray.EnumerateArray().Select(item => item.Clone()).ToArray();

        var hasImages = images is { Length: > 0 };
        var hasAttachments = claimedAttachments.Length > 0;
        var acceptedMessageUid = messageUid ?? Guid.NewGuid().ToString("N");
        bool recorded;
        var visibleContent = displayContent ?? content;
        // Exactly what the agent read ahead of this message, so Message Info can show it later.
        // last_context_json is overwritten every turn; this copy stays with its own message.
        var injectedContext = NovaMessageContext.ToRecord(metadata, contextBlock + priorBlock);
        var patch = new JsonObject
        {
            ["last_activity"] = new DateTimeOffset(now).ToString("O"),
            ["last_context_json"] = NovaContextBuilder.SerializeSnapshot(currentSnapshot),
        };
        if (discussion.InjectedContext != null)
            patch["injected_context"] = null;
        if (reactions.Through is { } noted)
            patch[ReactionCursor.DataKey] = noted.ToJson();
        if (cardNotes.Through is { } cardsNoted)
            patch[CardCursor.DataKey] = cardsNoted.ToJson();
        if (sessionIsNew)
            patch["session_id"] = sessionId;
        await store.PatchAsync(discussion.EntityId, patch, ct: ct);

        if (hasAttachments)
        {
            var parts = claimedAttachments.Select(attachment => new
            {
                type = "attachment",
                id = attachment.GetProperty("id").GetString(),
                kind = attachment.GetProperty("kind").GetString(),
                name = attachment.GetProperty("name").GetString(),
                mediaType = attachment.GetProperty("mediaType").GetString(),
                size = attachment.GetProperty("size").GetInt64(),
                sha256 = attachment.TryGetProperty("sha256", out var hash) ? hash.GetString() : null,
                downloadUrl = attachment.GetProperty("downloadUrl").GetString(),
            }).ToArray();

            recorded = await PersistUserMessageAsync(discussion.EntityId, visibleContent, new JsonObject
            {
                ["parts_json"] = JsonSerializer.Serialize(parts, JsonOptions),
                ["source"] = disposition == "delivered" ? "user-message" : "queued-user-message",
                ["uid"] = acceptedMessageUid,
                [NovaMessageContext.RecordKey] = injectedContext.DeepClone(),
            }, acceptedMessageUid, userId, idempotencyKey, notBefore, ct);
        }
        else if (hasImages)
        {
            var parts = new List<object>();
            // A message that waited stored its images then.
            foreach (var stored in waiting?.Images ?? [])
                parts.Add(new { type = "image", assetId = stored.AssetId, url = stored.Url, mediaType = stored.MediaType });
            foreach (var img in waiting is null ? images! : [])
            {
                var bytes = Convert.FromBase64String(img.Base64);
                using var ms = new MemoryStream(bytes);
                var asset = await assets.UploadAsync(ms, "image", img.MediaType, ct);
                parts.Add(new { type = "image", assetId = asset.AssetId, url = asset.Url, mediaType = img.MediaType });
            }

            recorded = await PersistUserMessageAsync(discussion.EntityId, visibleContent, new JsonObject
            {
                ["parts_json"] = JsonSerializer.Serialize(parts, JsonOptions),
                ["source"] = disposition == "delivered" ? "user-message" : "queued-user-message",
                ["uid"] = acceptedMessageUid,
                [NovaMessageContext.RecordKey] = injectedContext.DeepClone(),
            }, acceptedMessageUid, userId, idempotencyKey, notBefore, ct);
        }
        else
        {
            // Persist every durably accepted user message. Queued records stay hidden
            // until their stable uid appears in RedCompute's transcript; they retain
            // Nova's clean display text and attachment metadata for that later merge.
            recorded = await PersistUserMessageAsync(discussion.EntityId, visibleContent, new JsonObject
            {
                ["source"] = disposition == "delivered" ? "user-message" : "queued-user-message",
                ["uid"] = acceptedMessageUid,
                [NovaMessageContext.RecordKey] = injectedContext.DeepClone(),
            }, acceptedMessageUid, userId, idempotencyKey, notBefore, ct);
        }

        // Events their senders held for this session's next turn join the one this message starts.
        if (eventInjector is not null) await eventInjector.ReleaseHeldQuietlyAsync(discussion.EntityId, ct);
        return new(true, sessionId, null, null, metadata, acceptedMessageUid,
            disposition, queueItemId, queue, item)
        { Announced = !recorded };
    }

    /// <summary>
    /// Replays pending assistant messages (from nova-message on pre-created discussions) into a new
    /// session, so they appear as visible chat bubbles. Best effort: it never blocks the user's message.
    /// </summary>
    private async Task ReplayNovaMessagesAsync(Guid entityId, string sessionId, ComputeProvenance provenance, CancellationToken ct)
    {
        var existing = await discussions.GetMessagesAsync(entityId, ct: ct);
        foreach (var msg in existing.Where(m =>
            m.Role == "assistant" && m.Metadata["source"]?.GetValue<string>() == "nova-message"))
        {
            try
            {
                await redCompute.InjectAsync(sessionId, new
                {
                    role = "assistant",
                    content = msg.Content,
                    messageUid = msg.Metadata["uid"]?.GetValue<string>(),
                }, provenance, ct);
            }
            catch { }
        }
    }

    /// <summary>The answer a send gets when the session is stopped and only an explicit resume lifts it.</summary>
    internal const string SessionStoppedCode = "session_stopped";

    /// <summary>The answer a spoken turn gets when its stopped session could not be woken. Its message is said on the call.</summary>
    internal const string SessionWakeFailedCode = "session_wake_failed";

    /// <summary>
    /// Wakes a stopped session for the person on a call, whatever stopped it, as their typed message would. True
    /// when the session was not stopped or no longer is. A session that cannot be read is left to the send.
    /// </summary>
    internal async Task<bool> WakeSessionAsync(DiscussionRead discussion, string? cause, CancellationToken ct)
    {
        if (!await IsStoppedAsync()) return true;
        // RedCompute refuses to resume a session that something else woke since that read.
        if (!await ResumeForPersonAsync(discussion, cause, ct)) return !await IsStoppedAsync();
        await store.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Idle, ct);
        return true;

        async Task<bool> IsStoppedAsync()
            => (await redCompute.ProbeLastTurnAsync(discussion.SessionId!, ct)).Status is "Stopped" or "Error";
    }

    /// <summary>
    /// Null when the session can take the message (running, idle, stopped for a reason RedCompute resumes
    /// from on its own, or not readable: the old behaviour stands). Otherwise the refusal.
    /// A stop that lands between this read and RedCompute's admission is still admitted and queued: the answer
    /// is 202 queued with the queue's blockedReason naming the stop, as before this check existed.
    /// </summary>
    private static SendMessageOutcome? RefuseStoppedSession(string sessionId, RedComputeClient.SessionLastTurn probe)
    {
        if (!probe.Reachable || probe.Status != "Stopped" || string.IsNullOrWhiteSpace(probe.StopReason)
            || DiscussionStatus.IsResumedByRedComputeQueue(probe.StopReason))
            return null;

        return new(false, sessionId, SessionStoppedCode,
            $"{StoppedSessionSentence(probe.StopReason!, probe.Error)} Your message was not delivered."
            + (SendResumesStop(probe.StopReason!) ? " Send a message in the chat to continue the discussion." : ""));
    }

    /// <summary>
    /// Whether a person's next send can lift the stop. Not for a provider limit, a failed sign-in or a missing
    /// folder: resuming runs into the same wall (or cannot resume at all). An access-level stop does continue:
    /// the recorded level stands and the next launch applies it.
    /// </summary>
    internal static bool SendResumesStop(string stopReason)
        => stopReason is not ("usage_limit" or "authentication_failed" or "project_path_missing");

    /// <summary>
    /// A stop RedCompute does not resume from on its own, as a sentence a person can read (voice reads it
    /// aloud). A memory stop uses RedCompute's own sentence when its last turn failed on it, else says it
    /// plainly without the number.
    /// </summary>
    internal static string StoppedSessionSentence(string stopReason, string? turnError)
        => stopReason switch
        {
            DiscussionStatus.MemoryLimitStop when !string.IsNullOrWhiteSpace(turnError) => turnError.ReplaceLineEndings(" ").Trim(),
            DiscussionStatus.MemoryLimitStop => "This session used more memory than this server allows and was stopped.",
            "user_stopped" => "This session was stopped.",
            "usage_limit" => "This session stopped at its provider's usage limit.",
            "authentication_failed" => "This session stopped because its provider sign-in failed.",
            "project_path_missing" => "This session's working folder no longer exists.",
            "above_access_level" => "This session was stopped because it was running above the access level allowed here.",
            _ => "This session is stopped.",
        };

    private async Task<EventDrainResult?> DeliverQueuedEventsAsync(DiscussionRead discussion, CancellationToken ct,
        bool userSend)
    {
        if (eventInjector is null) return null;
        try
        {
            return await eventInjector.DeliverPendingAsync(discussion.EntityId, ct,
                userSend ? eventInjector.UserSendDrainWait : null);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Queued events for discussion {DiscussionId} could not be delivered", discussion.Id);
            return new(EventDrainStatus.Failed, 0, "event_delivery_failed", ex.Message);
        }
    }

    /// <summary>
    /// The answer for a message this discussion already took under the same key, or null. A client that never
    /// saw the first answer sends it again, however much later. RedCompute forgets a delivered key after a day
    /// and with the session, so Nova's own record decides, before anything is resumed, sent or announced.
    /// </summary>
    internal async Task<SendMessageOutcome?> FindSentAsync(DiscussionRead discussion, string? idempotencyKey,
        string visibleContent, DateTimeOffset? notBefore, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(idempotencyKey)
            || await store.FindMessageByKeyAsync(discussion.EntityId, UserMessageKey(idempotencyKey), notBefore, ct) is not { } sent
            || !string.Equals(sent.Content, visibleContent, StringComparison.Ordinal))
            return null;
        return new(true, discussion.SessionId, null, null, MessageUid: sent.Metadata["uid"]?.GetValue<string>(),
            Disposition: sent.Metadata["source"]?.GetValue<string>() == "user-message" ? "delivered" : "queued")
        { Announced = true };
    }

    private static string UserMessageKey(string keyOrUid) => $"message:{keyOrUid}";

    /// <summary>False when the discussion already holds this message.</summary>
    private Task<bool> PersistUserMessageAsync(Guid discussionEntityId, string content,
        JsonObject metadata, string messageUid, string? userId, string? idempotencyKey,
        DateTimeOffset? notBefore, CancellationToken ct)
    {
        var key = UserMessageKey(string.IsNullOrWhiteSpace(idempotencyKey) ? messageUid : idempotencyKey);
        return store.PostMessageIdempotentAsync(
            discussionEntityId, "user", content, metadata, key, userId, ct, notBefore);
    }

    public async Task<(string? Outfit, string? Asset)> ResolveOutfitContextAsync(string? agentId, CancellationToken ct = default)
    {
        if (agentId == null || !Guid.TryParse(agentId, out var agentGuid)) return (null, null);
        try
        {
            var agent = await entities.GetAsync(agentGuid, ct);
            if (agent == null) return (null, null);

            var outfitRef = agent.Data["outfit"]?.GetValue<string>();
            if (string.IsNullOrEmpty(outfitRef) || outfitRef.StartsWith('/') || !Guid.TryParse(outfitRef, out var outfitGuid))
                return (null, null);

            var outfit = await entities.GetAsync(outfitGuid, ct);
            if (outfit == null) return (null, null);

            var prompt = outfit.Data["prompt"]?.GetValue<string>();
            var asset = outfit.Data["asset"]?.GetValue<string>();
            var reasoning = outfit.Data["reasoning"]?.GetValue<string>();

            var text = $"You're wearing \"{outfit.Name}\" today ({prompt}).";
            if (reasoning != null) text += $" You chose it because: {reasoning}";
            string? assetUrl = null;
            if (asset != null)
            {
                assetUrl = asset.Contains("://") ? asset : $"http://127.0.0.1:18804{(asset.StartsWith('/') ? asset : "/api/assets/" + asset)}";
                text += $"\nSee it: {assetUrl}";
            }
            return (text, assetUrl);
        }
        catch
        {
            return (null, null);
        }
    }

    internal sealed record ReactionNotes(
        List<string> Lines, ReactionCursor? Through, List<ReactionEntry> Net, ReactionTranscript? Transcript)
    {
        public static ReactionNotes None(ReactionCursor? through) => new([], through, [], null);
    }

    /// <summary>
    /// The reaction changes the agent has not been told about, net of add/remove pairs, rendered
    /// for its context. The discussion's <see cref="ReactionCursor"/> marks what earlier contexts
    /// and reaction notes already carried; before the first one, reactions since the last activity.
    /// </summary>
    internal async Task<ReactionNotes> GetReactionNotesAsync(DiscussionRead discussion, CancellationToken ct)
    {
        var cursor = discussion.ReactionsNoted;
        try
        {
            var since = cursor?.At ?? new DateTimeOffset(DateTime.SpecifyKind(discussion.LastActivity, DateTimeKind.Utc));
            var records = await discussions.GetReactionsAsync(discussion.EntityId, since, 1000, ct);
            var entries = records.Select(ReactionEntry.Read)
                .Where(entry => entry.Id > (cursor?.Id ?? 0) && !string.IsNullOrWhiteSpace(entry.MessageKey))
                .ToList();
            if (entries.Count == 0) return ReactionNotes.None(cursor);

            var last = entries.MaxBy(entry => entry.Id)!;
            var through = new ReactionCursor(last.Id, last.At);
            var net = ReactionContext.Net(entries);
            if (net.Count == 0) return ReactionNotes.None(through);

            var transcript = await LoadReactionTranscriptAsync(
                discussion, net.Select(entry => entry.TargetUid).ToHashSet(StringComparer.Ordinal), ct);
            var ownerName = entries.LastOrDefault(entry => entry.ActorType == "user"
                && string.Equals(entry.ActorId, discussion.OwnerId, StringComparison.OrdinalIgnoreCase))?.ActorName;
            return new(net.Select(entry => ReactionContext.Line(entry, transcript, discussion.AgentId, ownerName)).ToList(),
                through, net, transcript);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Reaction context for discussion {DiscussionId} could not be read", discussion.Id);
            return ReactionNotes.None(cursor);
        }
    }

    internal sealed record CardNotes(List<string> Lines, CardCursor? Through)
    {
        public static CardNotes None(CardCursor? through) => new([], through);
    }

    /// <summary>
    /// The card values people changed since the last context, the latest per card, for the agent to
    /// read without anyone pressing Send. Folded into the next context only: a card change never starts
    /// a turn. Reuses the reaction transcript when that read already happened.
    /// </summary>
    internal async Task<CardNotes> GetCardNotesAsync(DiscussionRead discussion, ReactionTranscript? transcript, CancellationToken ct)
    {
        var cursor = discussion.CardsNoted;
        if (cards is null) return CardNotes.None(cursor);
        try
        {
            var since = new DateTimeOffset(DateTime.SpecifyKind(discussion.LastActivity, DateTimeKind.Utc));
            var (changed, through) = await cards.ChangedSinceAsync(discussion.Id, cursor, since, ct);
            if (changed.Count == 0) return CardNotes.None(through);
            transcript ??= await LoadReactionTranscriptAsync(discussion,
                changed.Select(card => card.TargetUid).ToHashSet(StringComparer.Ordinal), ct);
            return new(changed.Select(card => CardContext.Line(card, transcript)).ToList(), through);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Card context for discussion {DiscussionId} could not be read", discussion.Id);
            return CardNotes.None(cursor);
        }
    }

    /// <summary>
    /// What reactions can point at. The canonical transcript is read even when every target is in
    /// the discussion stream: whether a message is the agent's latest depends on its later replies.
    /// </summary>
    internal async Task<ReactionTranscript> LoadReactionTranscriptAsync(
        DiscussionRead discussion, IReadOnlySet<string> targetUids, CancellationToken ct)
    {
        var stream = await discussions.GetMessagesAsync(discussion.EntityId, ct: ct);
        if (string.IsNullOrWhiteSpace(discussion.SessionId))
            return ReactionTranscript.Build(stream, null, discussion.AgentId);

        const int tail = 500;
        var snapshot = await redCompute.GetSessionAsync(discussion.SessionId, ct, tail: tail);
        var transcript = ReactionTranscript.Build(stream, snapshot?.Messages, discussion.AgentId);
        if (snapshot?.Messages.Count == tail && targetUids.Any(uid => !transcript.Contains(uid)))
        {
            var full = await redCompute.GetSessionAsync(discussion.SessionId, ct);
            if (full is not null)
                transcript = ReactionTranscript.Build(stream, full.Messages, discussion.AgentId);
        }
        return transcript;
    }

    /// <summary>
    /// Delivers reaction lines as an internal input: a pure &lt;nova-context&gt; envelope (which Nova's
    /// chat view never shows), no Nova user-message record, never human-initiated. With
    /// <paramref name="steer"/> it folds into the running turn; otherwise it starts one. Advances the
    /// reaction cursor once RedCompute admitted it, so later contexts do not repeat these lines.
    /// </summary>
    internal async Task<SendMessageOutcome> SendReactionNoteAsync(
        DiscussionRead discussion, ReactionNotes notes, ResolvedDevice device, bool steer, CancellationToken ct)
    {
        var current = await store.GetAsync(discussion.EntityId, ct);
        if (current is null)
            return new(false, discussion.SessionId, "discussion_not_found", "The discussion no longer exists.");
        if (DiscussionMutationPolicy.RejectSend(current) || DiscussionApplicationOwner.IsForeign(current)
            || current.SessionId is null)
            return new(false, current.SessionId, "not_deliverable", "The discussion has no open Nova session.");
        if (notes.Lines.Count == 0 || notes.Through is null)
            return new(false, current.SessionId, "nothing_to_note", "No reaction change to deliver.");

        var agent = current.AgentId != null ? await agents.GetAgentAsync(current.AgentId, ct) : null;
        if (agent == null)
            return new(false, current.SessionId, "missing_agent", "The discussion has no linked Agent entity.");
        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, current.OwnerId, ct);
        var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, beneficiary,
            $"/api/apps/nova/discussions/{current.Id}/reactions",
            [new ComputeContextReference("discussion", current.Id),
             new ComputeContextReference("session", current.SessionId)], method: "POST", ct: ct);

        var content = NovaContextBuilder.BuildReactionNote(notes.Lines, DateTime.UtcNow, device,
            current.Id, agent.Name, steer);
        var messageUid = Guid.NewGuid().ToString("N");
        await DiscussionOrchestration.RegisterPromptAsync(redCompute, entities, current, current.SessionId, messageUid,
            fromPerson: false, logger, ct);
        var result = await redCompute.SendMessageDetailedAsync(current.SessionId, new
        {
            content,
            delivery = steer ? "steer-current" : null,
            // The transcript copy is the envelope itself, which the chat view drops.
            displayContent = content,
            messageUid,
            metadata = new { app = "nova", discussionId = current.Id, internalMessage = true, kind = "reaction-note" },
        }, provenance, ct, idempotencyKey: $"reaction-note:{current.Id}:{notes.Through.Id}");
        if (!result.Success)
            return new(false, current.SessionId, result.ErrorCode ?? "redcompute_unavailable",
                result.ErrorMessage ?? "RedCompute could not deliver the reaction note.");

        await store.PatchAsync(current.EntityId,
            new JsonObject { [ReactionCursor.DataKey] = notes.Through.ToJson() }, ct: ct);
        // A turn it starts is work for the Agent, but nobody is talking.
        if (!steer) activity?.TurnAdmitted(current, userFacing: false);
        return new(true, current.SessionId, null, null, MessageUid: messageUid);
    }
}

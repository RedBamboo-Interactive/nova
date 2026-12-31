using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>
/// A person's first message to a discussion without a session, sent while RedCompute drains for a planned
/// restart: saved, shown as waiting everywhere, and sent by itself once RedCompute takes new sessions.
/// It waits in the discussion's own event queue, so it keeps its place among events and briefs, and goes
/// out through <see cref="SendCoreAsync"/> under the key the person's client gave it. The session start is
/// guarded by <see cref="StartOrJoinSessionCreation"/> and the entity gate, the send by the drain lock and
/// RedCompute's admission key.
/// </summary>
public sealed partial class MessagePipeline
{
    internal const string MessageNotSavedCode = "message_not_saved";
    internal const string MessageCancelledCode = "message_cancelled";
    internal const string SenderNotSignedInCode = "sender_not_signed_in";
    private const string SenderNotSignedIn =
        "Not sent: this message was written without signing in, and the discussion now belongs to someone who is signed in. Cancel it and send it again.";

    /// <summary>The cap RedCompute gives a session started from this machine without a signed-in person.</summary>
    private const string UnsignedAccessCap = "ask";

    /// <summary>Lets the event queue hand waiting messages back to this pipeline (see <see cref="EventInjector.PersonMessages"/>).</summary>
    internal MessagePipeline ServeWaitingMessages()
    {
        if (eventInjector is not null) eventInjector.PersonMessages = DeliverWaitingMessageAsync;
        return this;
    }

    // ── Accepting ──────────────────────────────────────────────────

    /// <summary>
    /// Before a person's send: answers a resend of a message that waits or waited here, and keeps a new
    /// message behind one that still waits. Null when nothing waits, so the send goes on as usual.
    /// </summary>
    private async Task<SendMessageOutcome?> HoldBehindWaitingAsync(
        DiscussionRead discussion, WaitingSend send, ImageAttachmentDto[]? images, CancellationToken ct)
    {
        var entity = await entities.GetAsync(discussion.EntityId, ct);
        if (entity is null) return null;
        if (AnswerEnded(entity, send) is { } ended) return ended;
        if (!PendingEventDeliveries.HasPeople(PendingEventDeliveries.Read(entity.Data))) return null;

        // The update may be over already: what waited goes first, then this one.
        await DeliverWaitingAsync(discussion.EntityId, send.UserId, ct);
        if (await entities.GetAsync(discussion.EntityId, ct) is not { } left) return null;
        if (AnswerEnded(left, send) is { } sent) return sent;
        if (!PendingEventDeliveries.HasPeople(PendingEventDeliveries.Read(left.Data))) return null;
        return await StoreWaitingAsync(discussion.EntityId, send, images, refusedForUpdate: false, ct);
    }

    private static SendMessageOutcome? AnswerEnded(LeafEntity entity, WaitingSend send)
        => WaitingPersonMessages.Receipt(entity.Data, send.Key) switch
        {
            { State: WaitingPersonMessages.Cancelled } => new(false, DiscussionStore.Map(entity)?.SessionId, MessageCancelledCode,
                "This message was cancelled, so it was not sent. Send it again as a new message."),
            { } delivered => new(true, DiscussionStore.Map(entity)?.SessionId, null, null, MessageUid: delivered.Uid) { Announced = true },
            null => null,
        };

    /// <summary>
    /// Saves the message at the end of the discussion's queue and answers it as queued, once the write is
    /// durable. Null when it need not wait after all: a session appeared and nothing waits ahead of it. The
    /// same key saves one message. A failed write answers an error, so the client keeps its copy.
    /// </summary>
    private async Task<SendMessageOutcome?> StoreWaitingAsync(
        Guid entityId, WaitingSend send, ImageAttachmentDto[]? images, bool refusedForUpdate, CancellationToken ct)
    {
        DiscussionRead? saved = null;
        SendMessageOutcome? answer;
        try
        {
            send = send with { Images = await StoreImagesAsync(entityId, send.Key, images, ct) };
            answer = await DiscussionEntityGate.RunAsync<SendMessageOutcome?>(entityId, async () =>
            {
                var entity = await entities.GetAsync(entityId, ct);
                var current = entity is { TypeSlug: "discussion" } ? DiscussionStore.Map(entity) : null;
                if (current is null)
                    return new(false, null, "discussion_not_found", "The discussion no longer exists.");
                if (DiscussionMutationPolicy.RejectSend(current))
                    return new(false, current.SessionId, "closed", "Archived discussions are read-only.");
                if (DiscussionApplicationOwner.IsForeign(current))
                    return new(false, current.SessionId, DiscussionApplicationOwner.ErrorCode, DiscussionApplicationOwner.Message(current));
                if (AnswerEnded(entity!, send) is { } ended) return ended;

                var queue = PendingEventDeliveries.Read(entity!.Data);
                var known = queue.FirstOrDefault(item => item.Person is not null && item.AdmissionKey == send.Key);
                if (known is null)
                {
                    if (!PendingEventDeliveries.HasPeople(queue) && (current.SessionId is not null || !refusedForUpdate)) return null;
                    if (queue.Any(item => item.Uid == send.Uid))
                        return new(false, current.SessionId, "idempotency_conflict", "Another message already uses this message id.");
                }

                var records = known is null ? new Dictionary<string, DiscussionMessage>() : await eventInjector!.ReadQueuedRecordsAsync(entityId, [known], ct);
                if (known is not null && WaitingPersonMessages.Read(records.GetValueOrDefault(known.Uid)) is { } stored)
                {
                    if (stored.Content != send.Content || stored.VisibleText != send.VisibleText)
                        return new(false, current.SessionId, "idempotency_conflict", "This key was already used for another message.");
                    send = stored;
                }
                else
                {
                    // The place in line first, then what it says, in one gate section, as every queued event is
                    // written: a crash in between leaves an entry without a record, which a drain discards and
                    // a resend completes. Once started, the write finishes even if the caller disconnects.
                    ct.ThrowIfCancellationRequested();
                    if (known is null)
                    {
                        queue.Add(new(send.Uid, send.Key, Framed: false, ReplyToDiscussionId: null,
                            QueuedAt: eventInjector!.Clock(), Person: new PersonDeliveryState()));
                        var patch = PendingEventDeliveries.Patch(queue);
                        // The person writes to it, so an earlier stop is over, as with any send.
                        if (WaitingPersonMessages.StoppedByPerson(current))
                        {
                            patch["status"] = DiscussionStatus.Idle;
                            current = current with { Status = DiscussionStatus.Idle };
                        }
                        await entities.PatchAsync(entityId, patch, null, CancellationToken.None);
                    }
                    else send = send with { Uid = known.Uid };
                    try
                    {
                        await discussions.PostAsync(entityId, "user", send.VisibleText,
                            WaitingPersonMessages.ToRecord(send), send.UserId, CancellationToken.None);
                    }
                    catch
                    {
                        await RemoveEntryAsync(entityId, send.Uid);
                        throw;
                    }
                    saved = current;
                }

                var items = await ProjectWaitingAsync(entityId, current, queue, CancellationToken.None);
                var itemId = WaitingPersonMessages.ItemId(send.Uid);
                return new(true, current.SessionId, null, null, MessageUid: send.Uid, Disposition: "queued", QueueItemId: itemId,
                    Queue: Element(WaitingPersonMessages.Summary(items)),
                    Item: items.FirstOrDefault(item => item["id"]?.GetValue<string>() == itemId) is { } own ? Element(own) : null);
            }, ct);
        }
        catch (FormatException)
        {
            return new(false, null, "invalid_image", "An attached image could not be read.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "A message for discussion entity {EntityId} could not be saved during an update", entityId);
            return new(false, null, MessageNotSavedCode,
                "Not sent: Leaf could not save this message while an update is waiting. It is kept on this device. Retry in a moment.");
        }
        if (saved is not null)
        {
            logger.LogInformation("Saved a person's message for discussion {DiscussionId} until RedCompute's update is over", saved.Id);
            await eventInjector!.PublishWaitingMessageAsync(saved, send.Uid, "queued");
        }
        return answer;
    }

    /// <summary>Under the gate, best effort: takes back a place in line whose message could not be written.</summary>
    private async Task RemoveEntryAsync(Guid entityId, string uid)
    {
        try
        {
            if (await entities.GetAsync(entityId) is not { } entity) return;
            await entities.PatchAsync(entityId, PendingEventDeliveries.Patch(
                PendingEventDeliveries.Read(entity.Data).Where(item => item.Uid != uid).ToList()));
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "An unsaved message kept its place in discussion entity {EntityId}; a drain discards it", entityId);
        }
    }

    private async Task<WaitingImage[]> StoreImagesAsync(Guid entityId, string key, ImageAttachmentDto[]? images, CancellationToken ct)
    {
        var stored = new List<WaitingImage>();
        foreach (var image in images ?? [])
        {
            using var content = new MemoryStream(Convert.FromBase64String(image.Base64));
            // Stable per message, so a resend reuses the asset the first attempt stored.
            var asset = await assets.UploadIdempotentAsync(content, $"nova-waiting:{entityId:N}:{key}:{stored.Count}",
                "image", image.MediaType, ct);
            stored.Add(new(asset.AssetId, asset.Url, image.MediaType));
        }
        return stored.ToArray();
    }

    // ── Starting and sending ───────────────────────────────────────

    /// <summary>
    /// Every discussion with a waiting person's message gets its session and its messages, if RedCompute
    /// takes new sessions now. Run by <see cref="OrchestrationSweeper"/>, at Nova's start and then every
    /// 30 seconds, so nobody has to be there. The first refusal for an update ends the pass.
    /// </summary>
    public async Task DeliverWaitingMessagesAsync(CancellationToken ct)
    {
        if (eventInjector is null) return;
        var rows = await entities.QueryAsync(new EntityQuery
        {
            TypeSlug = "discussion",
            DataEquals = new Dictionary<string, object?>
            {
                ["app"] = "nova",
                [PendingEventDeliveries.PendingFlagKey] = true,
            },
            Limit = 500,
        }, ct);
        foreach (var row in rows)
        {
            ct.ThrowIfCancellationRequested();
            if (PendingEventDeliveries.NextPerson(PendingEventDeliveries.Read(row.Data)) is null
                || DiscussionStore.Map(row) is not { } discussion
                || (discussion.SessionId is null && !AllowsInitialStart(discussion))) continue;
            if (await DeliverWaitingAsync(row.Id, presentUserId: null, ct) == ComputeMaintenanceException.ErrorCode) return;
        }
    }

    /// <summary>
    /// Starts the discussion's session for its waiting message when it has none, then drains the queue in
    /// order. Never throws for one discussion's trouble; returns why the session could not start, if so.
    /// </summary>
    private async Task<string?> DeliverWaitingAsync(Guid entityId, string? presentUserId, CancellationToken ct)
    {
        try
        {
            if (eventInjector is null || await store.GetAsync(entityId, ct) is not { } current) return null;
            if (current.SessionId is null)
            {
                var started = await StartForWaitingAsync(current, presentUserId, ct);
                if (started.SessionId is null) return started.ErrorCode;
            }
            // A sweep never waits for a drain already running: that drain sends what waits.
            await eventInjector.DeliverPendingAsync(entityId, CancellationToken.None,
                presentUserId is null ? TimeSpan.Zero : eventInjector.UserSendDrainWait, presentUserId);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Waiting messages of discussion entity {EntityId} could not be sent yet", entityId);
        }
        return null;
    }

    /// <summary>
    /// The session for a waiting message, decided and attached under the entity gate like a recovered
    /// brief's: a stop, an archive or a cancel that came first wins, and nothing can start a second one.
    /// </summary>
    private async Task<SessionCreation> StartForWaitingAsync(DiscussionRead discussion, string? presentUserId, CancellationToken ct)
    {
        if (PendingSessionCreation(discussion.Id) is { } pending) return await pending;
        return await StartOrJoinSessionCreation(discussion.Id, async () =>
        {
            DiscussionRead? started = null;
            WaitingSend? first = null;
            string? failedUid = null;
            var attached = false;
            var created = await DiscussionEntityGate.RunAsync(discussion.EntityId, async () =>
            {
                var entity = await entities.GetAsync(discussion.EntityId, ct);
                var current = entity is { TypeSlug: "discussion" } ? DiscussionStore.Map(entity) : null;
                if (current is null || !AllowsInitialStart(current)) return new SessionCreation(null);
                if (current.SessionId is { } existing) return new SessionCreation(existing);
                var queue = PendingEventDeliveries.Read(entity!.Data);
                if (PendingEventDeliveries.NextPerson(queue) is not { } next) return new SessionCreation(null);
                var records = await eventInjector!.ReadQueuedRecordsAsync(current.EntityId, [next], ct);
                if (WaitingPersonMessages.Read(records.GetValueOrDefault(next.Uid)) is not { } send)
                {
                    // Its place was saved but not its words: the person was told it failed.
                    await RemoveEntryAsync(current.EntityId, next.Uid);
                    return new SessionCreation(null);
                }

                var owner = DiscussionOwnership.ResolveForSessionStart(
                    current.OwnerId, send.UserId, needsSession: true, await _installationOwner.ResolveAsync(ct));
                attached = IsPresent(owner, presentUserId);
                SessionCreation result;
                if (current.AgentId is null || await agents.GetAgentAsync(current.AgentId, ct) is null)
                    result = new(null, "missing_agent", "This discussion has no Agent, so its session cannot start.", 422);
                else if (OutranksSender(owner, send))
                    result = new(null, SenderNotSignedInCode, SenderNotSignedIn, 409);
                else
                {
                    ct.ThrowIfCancellationRequested();
                    result = await RunAsync(attached, () => CreateDiscussionSessionAsync(current, owner, send.Cause,
                        callerSessionId: null, CancellationToken.None,
                        maxAccessLevel: attached || IsPerson(owner) ? null : UnsignedAccessCap));
                }

                if (result.SessionId is { } id)
                {
                    var patch = new JsonObject { ["session_id"] = id };
                    if (!string.Equals(owner, current.OwnerId, StringComparison.Ordinal)) patch["owner_id"] = owner;
                    await entities.PatchAsync(current.EntityId, patch, null, CancellationToken.None);
                    started = current with { SessionId = id, OwnerId = owner };
                    first = send;
                }
                else if (!MayWorkLater(result.Status))
                {
                    await PatchPersonAsync(current.EntityId, next.Uid, _ => new PersonDeliveryState(PersonDeliveryState.Failed,
                        result.ErrorCode, result.ErrorMessage, Retryable: result.ErrorCode != SenderNotSignedInCode));
                    failedUid = next.Uid;
                }
                return result;
            }, ct);

            if (failedUid is not null)
            {
                logger.LogWarning("The session for a waiting message in discussion {DiscussionId} was refused: {Error}",
                    discussion.Id, created.ErrorCode);
                await eventInjector!.PublishWaitingMessageAsync(discussion, failedUid, "failed");
            }
            if (started is not null) await RunAsync(attached, () => ReplayOpeningAsync(started, first!.Cause));
            return created;
        });
    }

    /// <summary>What Nova said before the session existed joins it, as when a person's send starts one.</summary>
    private async Task<bool> ReplayOpeningAsync(DiscussionRead discussion, string? cause)
    {
        try
        {
            if (await agents.GetAgentAsync(discussion.AgentId!) is not { } agent) return false;
            var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, discussion.OwnerId);
            await ReplayNovaMessagesAsync(discussion.EntityId, discussion.SessionId!, await NovaComputeProvenance.CreateAsync(
                entities, agent, beneficiary, $"/api/apps/nova/discussions/{discussion.Id}/message",
                [new ComputeContextReference("discussion", discussion.Id),
                 new ComputeContextReference("session", discussion.SessionId!)], method: "POST", cause: cause), CancellationToken.None);
            return true;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Opening messages of discussion {DiscussionId} could not be replayed", discussion.Id);
            return false;
        }
    }

    /// <summary>
    /// The queue's turn for one waiting message, under the drain lock. Marking it as being sent happens
    /// under the entity gate, so a cancel either comes before it or is refused. A crash after that leaves
    /// the mark: the message is sent again under the same key, which RedCompute and Nova's own stream
    /// recognise.
    /// </summary>
    private async Task<PersonDelivery> DeliverWaitingMessageAsync(
        DiscussionRead current, PendingEventDelivery entry, DiscussionMessage record, string? presentUserId)
    {
        if (WaitingPersonMessages.Read(record) is not { } send)
        {
            await DiscussionEntityGate.RunAsync(current.EntityId, () => RemoveEntryAsync(current.EntityId, entry.Uid));
            return PersonDelivery.Settled;
        }

        PersonDelivery? refused = null;
        var outranked = false;
        await DiscussionEntityGate.RunAsync(current.EntityId, async () =>
        {
            var latest = await store.GetAsync(current.EntityId);
            if (latest is null || DiscussionStatus.IsClosed(latest.Status) || DiscussionApplicationOwner.IsForeign(latest))
                refused = PersonDelivery.Blocked;
            else if (OutranksSender(latest.OwnerId, send))
            {
                refused = PersonDelivery.Settled;
                outranked = await PatchPersonAsync(current.EntityId, entry.Uid, person => person.IsFailed ? null
                    : new PersonDeliveryState(PersonDeliveryState.Failed, SenderNotSignedInCode, SenderNotSignedIn, Retryable: false));
            }
            else if (!await PatchPersonAsync(current.EntityId, entry.Uid,
                person => person.IsFailed ? null : person with { State = PersonDeliveryState.Delivering }))
                refused = PersonDelivery.Settled;
        });
        if (outranked) await eventInjector!.PublishWaitingMessageAsync(current, entry.Uid, "failed");
        if (refused is { } answer) return answer;

        SendMessageOutcome outcome;
        try
        {
            outcome = await RunAsync<SendMessageOutcome>(IsPresent(current.OwnerId, presentUserId), async () =>
            {
                var (images, missing) = await ReadImagesAsync(send.Images);
                if (missing) return new(false, current.SessionId, "image_missing",
                    "An image in this message is no longer stored, so the message was not sent. Cancel it and send it again.");
                return await SendCoreAsync(current, send.UserId, send.Content, images, send.Input, send.Device,
                    send.InputMethod, send.Delivery, send.Key, send.DisplayContent, persistUserMessage: true, send.Uid,
                    CancellationToken.None, send.HumanInitiated, send.Cause, waiting: send);
            });
        }
        catch (AssetUnavailableException)
        {
            await ReleaseWaitingAsync(current.EntityId, entry.Uid);
            return PersonDelivery.Later;
        }
        catch (Exception ex)
        {
            // Nobody knows how far it got. It stays marked and is resent under the same key.
            logger.LogWarning(ex, "A waiting message in discussion {DiscussionId} was not confirmed; it is tried again", current.Id);
            return PersonDelivery.Later;
        }

        // A conflict on this message's own key means RedCompute already holds it.
        if (outcome.Success || outcome.ErrorCode == "idempotency_conflict")
        {
            await EndWaitingAsync(current.EntityId, entry, WaitingPersonMessages.Delivered, outcome.Success ? record.Id : null);
            var ran = outcome.Disposition == "delivered";
            await eventInjector!.PublishWaitingMessageAsync(current, entry.Uid, ran ? "delivered" : "queued");
            if (ran && discussionActivity is not null)
                _ = discussionActivity.OnUserMessage(current, string.IsNullOrWhiteSpace(send.Content)
                    ? send.Images.Length > 0 ? "[image]" : "[attachment]" : send.Content, send.SenderName, entry.Uid);
            return PersonDelivery.Delivered;
        }

        if (outcome.ErrorCode is "closed" or "discussion_not_found" or DiscussionApplicationOwner.ErrorCode)
        {
            await ReleaseWaitingAsync(current.EntityId, entry.Uid);
            return PersonDelivery.Blocked;
        }
        if (outcome.ErrorCode is "delivery_in_progress" || outcome.Status is 500 or 502 or 504)
        {
            // It may have arrived although the answer didn't: keep the mark, so it can't be cancelled meanwhile.
            logger.LogWarning("A waiting message in discussion {DiscussionId} was not confirmed ({Error}); it is tried again",
                current.Id, outcome.ErrorCode);
            return PersonDelivery.Later;
        }
        if (outcome.ErrorCode is ComputeMaintenanceException.ErrorCode or "session_not_started"
            || (outcome.Status is { } status && MayWorkLater(status)))
        {
            await ReleaseWaitingAsync(current.EntityId, entry.Uid);
            return PersonDelivery.Later;
        }

        // Refused: resending the same message cannot succeed on its own. It stays, readable, for its person.
        logger.LogWarning("A waiting message in discussion {DiscussionId} was refused: {Error}", current.Id, outcome.ErrorCode);
        var gone = outcome.ErrorCode is "attachment_expired" or "attachment_not_found" or "attachment_missing";
        await DiscussionEntityGate.RunAsync(current.EntityId, () => PatchPersonAsync(current.EntityId, entry.Uid, _ => new PersonDeliveryState(
            PersonDeliveryState.Failed, outcome.ErrorCode ?? "delivery_failed",
            gone ? "An attachment in this message expired while the message waited, so it was not sent. Cancel it, attach the file again and send it."
                : outcome.ErrorMessage ?? "RedCompute refused this message.",
            Retryable: !gone && outcome.ErrorCode != "image_missing")));
        await eventInjector!.PublishWaitingMessageAsync(current, entry.Uid, "failed");
        return PersonDelivery.Settled;
    }

    private async Task<(ImageAttachmentDto[]? Images, bool Missing)> ReadImagesAsync(WaitingImage[] stored)
    {
        if (stored.Length == 0) return (null, false);
        var images = new List<ImageAttachmentDto>();
        foreach (var image in stored)
        {
            if (await assets.ReadAsync(image.AssetId) is not { } file) return (null, true);
            // The asset store may have re-encoded it, so its own type counts.
            images.Add(new() { MediaType = file.ContentType, Base64 = Convert.ToBase64String(file.Bytes) });
        }
        return (images.ToArray(), false);
    }

    /// <summary>RedCompute was restarting, busy or not reachable: no verdict on the message itself.</summary>
    private static bool MayWorkLater(int? status) => status is null or 408 or 425 or 429 or 502 or 503 or 504;

    /// <summary>
    /// Whether this request is the owner's own, so RedCompute may see them present. Otherwise the work is
    /// signed for the owner with no request around it, the same way whoever's request or loop happens to run
    /// it, so a resend always comes from the same principal.
    /// </summary>
    private static bool IsPresent(string? ownerId, string? presentUserId)
        => IsPerson(ownerId) && string.Equals(ownerId, presentUserId, StringComparison.OrdinalIgnoreCase);

    /// <summary>The work is signed for the discussion's owner, so an unsigned page's message must not reach a person's.</summary>
    private static bool OutranksSender(string? ownerId, WaitingSend send) => !send.HumanInitiated && IsPerson(ownerId);

    private static bool IsPerson(string? ownerId)
        => !string.IsNullOrWhiteSpace(ownerId) && !OwnerScope.IsLocalUser(ownerId) && ownerId != "system";

    private static Task<T> RunAsync<T>(bool inRequest, Func<Task<T>> work)
    {
        if (inRequest) return work();
        if (ExecutionContext.IsFlowSuppressed()) return Task.Run(work);
        using (ExecutionContext.SuppressFlow()) return Task.Run(work);
    }

    // ── Queue state ────────────────────────────────────────────────

    /// <summary>Under the gate: changes one waiting message's state; false when it is gone or <paramref name="change"/> declines.</summary>
    private async Task<bool> PatchPersonAsync(Guid entityId, string uid, Func<PersonDeliveryState, PersonDeliveryState?> change)
    {
        if (await entities.GetAsync(entityId) is not { } entity) return false;
        var queue = PendingEventDeliveries.Read(entity.Data);
        var index = queue.FindIndex(item => item.Uid == uid && item.Person is not null);
        if (index < 0 || change(queue[index].Person!) is not { } next) return false;
        if (next == queue[index].Person) return true;
        queue[index] = queue[index] with { Person = next };
        await entities.PatchAsync(entityId, PendingEventDeliveries.Patch(queue));
        return true;
    }

    /// <summary>It certainly did not go out: it waits again, and can be cancelled again.</summary>
    private Task ReleaseWaitingAsync(Guid entityId, string uid)
        => DiscussionEntityGate.RunAsync(entityId, () => PatchPersonAsync(entityId, uid,
            person => person.IsFailed ? null : new PersonDeliveryState()));

    /// <summary>
    /// The message leaves the queue for good, with a receipt that answers a later resend. Its waiting copy
    /// leaves the stream too (<see cref="IDiscussions.MarkRolledBackAsync"/>), so only the delivered copy, or
    /// nothing, is left to read and count. Losing that last step hides nothing: every reader skips the copy.
    /// </summary>
    private Task EndWaitingAsync(Guid entityId, PendingEventDelivery entry, string state, long? recordId)
        => DiscussionEntityGate.RunAsync(entityId, () => EndWaitingInGateAsync(entityId, entry, state, recordId));

    private async Task EndWaitingInGateAsync(Guid entityId, PendingEventDelivery entry, string state, long? recordId)
    {
        if (await entities.GetAsync(entityId) is not { } entity) return;
        var patch = PendingEventDeliveries.Patch(PendingEventDeliveries.Read(entity.Data).Where(item => item.Uid != entry.Uid).ToList());
        patch[WaitingPersonMessages.ReceiptsKey] = WaitingPersonMessages.WithReceipts(entity.Data, [entry], state);
        await entities.PatchAsync(entityId, patch);
        if (recordId is not { } id) return;
        try { await discussions.MarkRolledBackAsync(entityId, [id], $"waiting-send:{entry.Uid}"); }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "The waiting copy of message {Uid} stays in the stream, hidden", entry.Uid);
        }
    }

    // ── What the queue routes ask ──────────────────────────────────

    internal sealed record WaitingReply(int Status, JsonObject Body);

    /// <summary>The discussion's waiting messages as queue items, in order; empty when none waits.</summary>
    internal async Task<IReadOnlyList<JsonObject>> ListWaitingAsync(Guid entityId, CancellationToken ct)
    {
        if (eventInjector is null || await entities.GetAsync(entityId, ct) is not { TypeSlug: "discussion" } entity
            || DiscussionStore.Map(entity) is not { } current || DiscussionStatus.IsClosed(current.Status)) return [];
        return await ProjectWaitingAsync(entityId, current, PendingEventDeliveries.Read(entity.Data), ct);
    }

    private async Task<IReadOnlyList<JsonObject>> ProjectWaitingAsync(
        Guid entityId, DiscussionRead current, IReadOnlyList<PendingEventDelivery> queue, CancellationToken ct)
    {
        var people = queue.Where(item => item.Person is not null).ToList();
        if (people.Count == 0) return [];
        var records = await eventInjector!.ReadQueuedRecordsAsync(entityId, people, ct);
        var items = new List<JsonObject>();
        foreach (var entry in people)
            if (WaitingPersonMessages.Read(records.GetValueOrDefault(entry.Uid)) is { } send)
                items.Add(WaitingPersonMessages.Item(entry, send, current, items.Count + 1));
        return items;
    }

    internal async Task<WaitingReply> ReadWaitingAsync(Guid entityId, string itemId, CancellationToken ct)
        => (await ListWaitingAsync(entityId, ct)).FirstOrDefault(item => item["id"]?.GetValue<string>() == itemId) is { } found
            ? new(200, found) : NotWaiting;

    private static WaitingReply NotWaiting => new(404, new JsonObject
    {
        ["error"] = "queue_item_not_found", ["message"] = "This message is no longer waiting.",
    });

    internal static WaitingReply RetryNeedsItsPerson => new(403, new JsonObject
    {
        ["error"] = "person_required", ["message"] = "Only a person can retry their own waiting message.",
    });

    /// <summary>
    /// Takes a waiting message back for good. Decided under the entity gate against a start or a send: either
    /// this comes first and it never runs, or it was already handed to RedCompute and the answer says so.
    /// </summary>
    internal async Task<WaitingReply> CancelWaitingAsync(Guid entityId, string itemId, CancellationToken ct)
    {
        if (eventInjector is null || WaitingPersonMessages.UidOf(itemId) is not { } uid) return NotWaiting;
        DiscussionRead? changed = null;
        var reply = await DiscussionEntityGate.RunAsync(entityId, async () =>
        {
            if (await entities.GetAsync(entityId, ct) is not { TypeSlug: "discussion" } entity
                || DiscussionStore.Map(entity) is not { } current) return NotWaiting;
            var entry = PendingEventDeliveries.Read(entity.Data).FirstOrDefault(item => item.Uid == uid && item.Person is not null);
            if (entry is null) return NotWaiting;
            if (entry.Person!.State == PersonDeliveryState.Delivering)
                return new WaitingReply(409, new JsonObject
                {
                    ["error"] = "delivery_in_progress",
                    ["message"] = "This message is already being sent, so it can't be cancelled.",
                });
            var record = (await eventInjector.ReadQueuedRecordsAsync(entityId, [entry], ct)).GetValueOrDefault(uid);
            await EndWaitingInGateAsync(entityId, entry, WaitingPersonMessages.Cancelled, record?.Id);
            changed = current;
            return new WaitingReply(200, WaitingPersonMessages.Read(record) is { } send
                ? WaitingPersonMessages.Item(send, current.SessionId, "cancelled", 1, DateTimeOffset.UtcNow.ToString("O"))
                : new JsonObject { ["id"] = itemId, ["state"] = "cancelled" });
        }, ct);
        if (changed is not null) await eventInjector.PublishWaitingMessageAsync(changed, uid, "cancelled");
        return reply;
    }

    /// <summary>
    /// A person asks again for a message that failed or was stopped: it goes in their own request, so a
    /// provider that needs its owner present sees them. The answer is where the message stands afterwards.
    /// A page with nobody signed in (<paramref name="signedIn"/> false) may retry only a message written that
    /// way, and never in a signed-in person's discussion.
    /// </summary>
    internal async Task<WaitingReply> RetryWaitingAsync(Guid entityId, string itemId, string? presentUserId, bool signedIn, CancellationToken ct)
    {
        if (eventInjector is null || WaitingPersonMessages.UidOf(itemId) is not { } uid) return NotWaiting;
        WaitingSend? send = null;
        DiscussionRead? current = null;
        var resume = false;
        var refusal = await DiscussionEntityGate.RunAsync<WaitingReply?>(entityId, async () =>
        {
            if (await entities.GetAsync(entityId, ct) is not { TypeSlug: "discussion" } entity
                || DiscussionStore.Map(entity) is not { } found) return NotWaiting;
            var queue = PendingEventDeliveries.Read(entity.Data);
            var index = queue.FindIndex(item => item.Uid == uid && item.Person is not null);
            if (index < 0) return NotWaiting;
            var person = queue[index].Person!;
            send = WaitingPersonMessages.Read((await eventInjector.ReadQueuedRecordsAsync(entityId, [queue[index]], ct)).GetValueOrDefault(uid));
            if (!signedIn && (send is not { HumanInitiated: false } || IsPerson(found.OwnerId))) return RetryNeedsItsPerson;
            if (person is { IsFailed: true, Retryable: false })
                return new WaitingReply(409, new JsonObject
                {
                    ["error"] = "not_retryable_state", ["message"] = person.ErrorMessage ?? "This message can't be retried.",
                });
            current = found;
            resume = person.ErrorCode == SessionStoppedCode;
            if (!person.IsFailed && !WaitingPersonMessages.StoppedByPerson(found)) return null;
            if (person.IsFailed) queue[index] = queue[index] with { Person = new PersonDeliveryState() };
            var patch = PendingEventDeliveries.Patch(queue);
            if (WaitingPersonMessages.StoppedByPerson(found)) patch["status"] = DiscussionStatus.Idle;
            await entities.PatchAsync(entityId, patch, null, ct);
            return null;
        }, ct);
        if (refusal is not null) return refusal;

        if (resume && current!.SessionId is not null) await ResumeForPersonAsync(current, send?.Cause, ct);
        await DeliverWaitingAsync(entityId, presentUserId, ct);
        await eventInjector.PublishWaitingMessageAsync(await store.GetAsync(entityId, ct) ?? current!, uid, "retried");

        var after = await ReadWaitingAsync(entityId, itemId, ct);
        if (after.Status == 200 || send is null) return after;
        var state = await entities.GetAsync(entityId, ct) is { } ended
            ? WaitingPersonMessages.Receipt(ended.Data, uid)?.State : null;
        return state is null ? after : new(200, WaitingPersonMessages.Item(send, (await store.GetAsync(entityId, ct))?.SessionId,
            state, 1, DateTimeOffset.UtcNow.ToString("O")));
    }

    /// <summary>
    /// Resumes a stopped session for the person's own input, as the composer does before it sends: their Retry of
    /// a message the stop refused, and what they say on a call. False when it was not resumed.
    /// </summary>
    private async Task<bool> ResumeForPersonAsync(DiscussionRead discussion, string? cause, CancellationToken ct)
    {
        try
        {
            if (discussion.AgentId is null || await agents.GetAgentAsync(discussion.AgentId, ct) is not { } agent) return false;
            var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, discussion.OwnerId, ct);
            return await redCompute.ResumeAndAwaitReadAsync(discussion.SessionId!, await NovaComputeProvenance.CreateAsync(
                entities, agent, beneficiary, $"/api/apps/nova/discussions/{discussion.Id}/resume",
                [new ComputeContextReference("discussion", discussion.Id),
                 new ComputeContextReference("session", discussion.SessionId!)], method: "POST", ct: ct, cause: cause), ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The send that follows says what is wrong, on the message itself.
            logger.LogWarning(ex, "The session of discussion {DiscussionId} could not be resumed for its person", discussion.Id);
            return false;
        }
    }

    private static JsonElement Element(JsonObject value) => JsonSerializer.SerializeToElement(value);
}

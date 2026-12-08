using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

internal static class ConversationRevision
{
    public static long Acknowledge(long currentRevision, long currentReadRevision, long throughRevision)
        => Math.Max(currentReadRevision, Math.Min(throughRevision, currentRevision));
}

/// <summary>
/// Converts provider-neutral, human-visible assistant turns into Nova's durable
/// conversation revision. Timeline events and proactive messages have separate
/// persistence paths and are deliberately excluded from transcript settlement.
/// </summary>
public sealed class ConversationUnread(
    DiscussionStore store,
    IDiscussions discussions,
    RedComputeClient redCompute,
    VoiceBackendForwarder? voiceForwarder = null)
{
    public Task<DiscussionRead> EnsureBaselineAsync(
        DiscussionRead discussion, CancellationToken ct = default)
        => discussion.LastProcessedSessionAssistantUid is not null
            ? Task.FromResult(discussion)
            : ReconcileAsync(discussion, ct);

    public Task<DiscussionRead> ReconcileSettledAsync(
        DiscussionRead discussion, CancellationToken ct = default)
        => ReconcileAsync(discussion, ct);

    private async Task<DiscussionRead> ReconcileAsync(
        DiscussionRead discussion, CancellationToken ct)
    {
        if (discussion.Type == HeartbeatService.DiscussionType)
            return discussion;

        if (discussion.SessionId is null)
            return await store.ReconcileConversationAsync(discussion.EntityId, null, ct)
                ?? discussion;

        SessionTranscriptPageResult compact;
        try
        {
            compact = await redCompute.GetTranscriptPageAsync(discussion.SessionId, 500, ct: ct, compact: true);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            return discussion;
        }
        if (compact.Value is { Session.Status: "Idle", Page.Projection: RedComputeClient.CompactProjection, Page.BoundaryComplete: true } page)
            return await ReconcileSettledPageAsync(discussion, page, ct);

        // Only route absence identifies a legacy service. A compact failure leaves
        // the current revision for a later settlement or successful page to update.
        if (compact.StatusCode is not (404 or 405) || RedComputeClient.ReadErrorCode(compact.Content) is not null)
            return discussion;

        var snapshot = await redCompute.GetSessionAsync(discussion.SessionId, ct);
        return snapshot?.Status == "Idle"
            ? await ReconcileSnapshotAsync(discussion, snapshot, complete: true, ct)
            : discussion;
    }

    internal Task<DiscussionRead> ReconcileSettledPageAsync(
        DiscussionRead discussion, SessionTranscriptPage page, CancellationToken ct)
    {
        if (discussion.Type == HeartbeatService.DiscussionType)
            return Task.FromResult(discussion);

        return ReconcileSnapshotAsync(discussion,
            new(page.Session.Status, page.Session.StopReason, page.Session.Title, page.Messages),
            complete: page.Page.Direction == "newest" && !page.Page.HasEarlier, ct,
            refreshVoiceContext: page.Page.Direction == "after");
    }

    private async Task<DiscussionRead> ReconcileSnapshotAsync(
        DiscussionRead discussion, SessionSnapshot snapshot, bool complete, CancellationToken ct,
        bool refreshVoiceContext = false)
    {
        // The same settled snapshot tells an open Natural Voice session what Nova said on
        // her own. Delivery never delays or fails this reconciliation.
        if (voiceForwarder is not null)
            _ = voiceForwarder.OnSettledAsync(discussion.Id, discussion.SessionId!, snapshot, CancellationToken.None,
                refreshVoiceContext ? token => ReadVoiceContextAsync(discussion.SessionId!, token) : null);

        var records = await discussions.GetMessagesAsync(discussion.EntityId, ct: ct);
        var latestUid = FindLatestAssistantUid(snapshot.Messages, DirectMessageUids(records));
        if (latestUid is null && !complete) return discussion;
        return await store.ReconcileConversationAsync(discussion.EntityId, latestUid, ct)
            ?? discussion;
    }

    private async Task<SessionSnapshot?> ReadVoiceContextAsync(string sessionId, CancellationToken ct)
    {
        // A cursor page can start at the assistant and omit the voice prompt
        // that owns its speech. Read the latest transcript with prompt context.
        var result = await redCompute.GetTranscriptPageAsync(sessionId, 500, ct: ct, compact: true);
        return result.Value is { Session.Status: "Idle", Page.Projection: RedComputeClient.CompactProjection, Page.BoundaryComplete: true } page
            ? new(page.Session.Status, page.Session.StopReason, page.Session.Title, page.Messages)
            : null;
    }

    internal static HashSet<string> DirectMessageUids(IEnumerable<DiscussionMessage> records)
        => records
            .Where(message => message.Role == "assistant"
                && message.Metadata["source"]?.GetValue<string>() == "nova-message")
            .Select(message => message.Metadata["uid"]?.GetValue<string>())
            .Where(uid => !string.IsNullOrWhiteSpace(uid))
            .Select(uid => uid!)
            .ToHashSet(StringComparer.Ordinal);

    internal static string? FindLatestAssistantUid(
        List<SessionMessage> rawMessages,
        IReadOnlySet<string> directMessageUids)
        => ConversationExporter.CollapseMessages(rawMessages)
            .Where(message => message.Role == "assistant"
                && message.EventType == "text"
                && !string.IsNullOrWhiteSpace(message.Content)
                // A silent settle shows nothing, so nothing is unread.
                && !NovaNoReply.IsMarker(message.Content)
                && !string.IsNullOrWhiteSpace(message.MessageUid)
                && !directMessageUids.Contains(message.MessageUid))
            .OrderBy(message => message.Timestamp)
            .Select(message => message.MessageUid)
            .LastOrDefault();
}

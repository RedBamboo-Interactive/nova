using System.Text.Json;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Leaf.Plugins.Nova.Endpoints;

public static partial class DiscussionEndpoints
{
    internal static async Task<IResult> GetHistoryPageAsync(
        string id, HttpContext ctx, DiscussionStore store, IDiscussions discussions,
        RedComputeClient redCompute, ConversationUnread conversationUnread, bool compact = false)
    {
        var discussion = await store.GetAsync(id, ctx.RequestAborted);
        if (discussion is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);

        var before = ctx.Request.Query["before"].FirstOrDefault();
        var after = ctx.Request.Query["after"].FirstOrDefault();
        var around = ctx.Request.Query["around"].FirstOrDefault();
        if (new[] { before, after, around }.Count(value => !string.IsNullOrWhiteSpace(value)) > 1)
            return HistoryError(400, "invalid_pagination", "before, after and around are mutually exclusive");
        // Only a transcript can place a message; what Nova stores beside it pages from the newest.
        if (!string.IsNullOrWhiteSpace(around) && discussion.SessionId is null)
            return HistoryError(404, "message_not_found", "The discussion has no transcript to open at a message");

        var limit = 500;
        var requestedLimit = ctx.Request.Query["limit"].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(requestedLimit))
        {
            if (!int.TryParse(requestedLimit, out limit))
                return HistoryError(400, "invalid_pagination", "limit must be an integer");
            limit = Math.Clamp(limit, 1, 500);
        }

        var projection = compact ? RedComputeClient.CompactProjection : null;
        var direction = !string.IsNullOrWhiteSpace(before)
            ? "before"
            : !string.IsNullOrWhiteSpace(after) ? "after"
            : !string.IsNullOrWhiteSpace(around) ? "around" : "newest";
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
                    edge,
                    projection);
            }
        }
        catch (HistoryPageCursorException ex)
        {
            return HistoryError(
                ex.Code == "invalid_cursor" ? 400 : 409,
                ex.Code,
                ex.Message);
        }

        using var deadline = compact ? CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted) : null;
        deadline?.CancelAfter(TimeSpan.FromSeconds(40));
        var ct = deadline?.Token ?? ctx.RequestAborted;
        for (;; limit = Math.Max(1, limit / 2))
        {
            try
            {
                return await ReadHistoryPageAsync(ctx, store, discussions, redCompute, conversationUnread,
                    discussion, cursor, direction, around, sessionlessEpoch, projection, limit, ct);
            }
            catch (HistoryOverlayPageTooLargeException ex)
            {
                if (!compact || limit == 1)
                    return HistoryError(413, "history_overlay_page_too_large", ex.Message);
            }
            catch (NotSupportedException ex)
            {
                return HistoryError(503, "history_paging_unavailable", ex.Message);
            }
            catch (OperationCanceledException) when (!ctx.RequestAborted.IsCancellationRequested && ct.IsCancellationRequested)
            {
                return HistoryError(503, "history_paging_unavailable", "The compact history read timed out");
            }
        }
    }

    private static async Task<IResult> ReadHistoryPageAsync(
        HttpContext ctx, DiscussionStore store, IDiscussions discussions, RedComputeClient redCompute,
        ConversationUnread conversationUnread, DiscussionRead discussion, HistoryPageCursor? cursor,
        string direction, string? around, string? sessionlessEpoch, string? projection, int limit, CancellationToken ct)
    {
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
                        ct,
                        compact: projection is not null,
                        around: direction == "around" ? around : null);
                }
                catch (Exception ex) when (!ctx.RequestAborted.IsCancellationRequested)
                {
                    return HistoryError(503, "redcompute_unavailable", ex.Message);
                }

                if (!result.Success)
                {
                    if (result.StatusCode == 200)
                        return HistoryError(502, "invalid_transcript_page", "RedCompute returned an invalid transcript page");

                    var upstreamError = RedComputeClient.ReadErrorCode(result.Content);
                    if (upstreamError == "transcript_cursor_stale")
                        return HistoryError(409, "history_cursor_stale", "The history cursor belongs to an earlier transcript epoch");
                    if (upstreamError == "transcript_cursor_mismatch")
                        return HistoryError(409, "history_cursor_mismatch", "The history cursor does not match this discussion");
                    if (projection is not null && result.StatusCode is 404 or 405 && upstreamError is null)
                        return CompactHistoryUnavailable();
                    return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
                }
                transcript = result.Value!;
                if (projection is not null && transcript.Page.Projection != projection)
                    return CompactHistoryUnavailable();
                // A RedCompute that doesn't know `around` ignores it and answers with the newest page.
                if (direction == "around" && transcript.Page.Direction != direction)
                    return HistoryError(503, "history_paging_unavailable", "RedCompute can't open a page at a message");
                if (projection is not null && !transcript.Page.BoundaryComplete)
                    return HistoryError(502, "invalid_transcript_page", "RedCompute returned an incomplete compact history page");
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
                        ct);
                    if (applied is not null)
                        discussion = discussion with { Status = applied };
                }
                if (transcript.Session.Status == "Idle" && projection is null)
                {
                    discussion = await conversationUnread.ReconcileSettledAsync(
                        discussion,
                        ct);
                }

                var titled = await store.TryApplySessionTitleAsync(
                    discussion.EntityId,
                    transcript.Session.Title,
                    ct, isPlaceholder: transcript.Session.HasPlaceholderTitle, expectedSessionId: discussion.SessionId);
                if (titled is not null)
                    discussion = titled;
            }
        }

        var epoch = transcript?.Page.Epoch ?? cursor?.Epoch ?? sessionlessEpoch!;
        var reading = direction == "around" || cursor is { Reading: true };
        var overlayPage = await ReadOverlayPageAsync(discussions, discussion, transcript, cursor, direction,
            limit, ct);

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
            // Away from the live end every message he sent has its canonical row, on this page or a later one.
            allowUserBridges: direction != "before" && !(reading && transcript is { Page.HasLater: true }),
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
            oldestOverlayAnchor,
            projection,
            reading));
        var newestCursor = newestBoundary is null
            || !ShouldEmitHistoryCursor(direction, HistoryPageCursorEdge.Newest, pageHasRecords, hasEarlier, hasLater)
            ? null : HistoryPageCursorCodec.Encode(new(
            discussion.Id,
            discussion.SessionId,
            epoch,
            HistoryPageCursorEdge.Newest,
            newestComputeCursor,
            newestBoundary,
            newestOverlayAnchor,
            projection,
            reading));

        object ResponseBody() => new
        {
            discussion = DiscussionStore.ToInfo(discussion),
            session = transcript?.Session,
            messages = canonicalMessages,
            overlays,
            // Additive: the stored context of each user message on this page, by its uid. The
            // canonical row stays RedCompute's; the client stamps this onto the same-uid block.
            messageContexts = NovaMessageContext.ForUserMessages(overlayPage.Messages),
            page = new HistoryPageMetadata(epoch, direction, oldestCursor, newestCursor, hasEarlier, hasLater,
                transcript?.Page.FromSequence, transcript?.Page.ThroughSequence,
                transcript?.Page.BoundaryComplete ?? true, projection),
        };

        if (projection is null) return Results.Ok(ResponseBody());

        var jsonOptions = ctx.RequestServices.GetRequiredService<IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions>>().Value.SerializerOptions;
        using var body = new CompactHistoryBuffer();
        JsonSerializer.Serialize(body, ResponseBody(), jsonOptions);
        if (direction != "before" && transcript is { Session.Status: "Idle", Page.HasLater: false })
        {
            var reconciled = await conversationUnread.ReconcileSettledPageAsync(discussion, transcript, ct);
            if (reconciled != discussion)
            {
                discussion = reconciled;
                body.SetLength(0);
                JsonSerializer.Serialize(body, ResponseBody(), jsonOptions);
            }
        }
        return Results.Bytes(body.ToArray(), "application/json");
    }

    private static IResult CompactHistoryUnavailable() =>
        HistoryError(503, "history_compact_unavailable", "RedCompute does not provide compact-v1 history");

    private sealed record HistoryPageMetadata(
        string Epoch, string Direction, string? OldestCursor, string? NewestCursor,
        bool HasEarlier, bool HasLater, long? FromSequence, long? ThroughSequence, bool BoundaryComplete,
        [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
        string? Projection);

    private sealed class CompactHistoryBuffer : MemoryStream
    {
        public override void Write(byte[] buffer, int offset, int count)
        {
            if (Position + count > RedComputeClient.CompactPageByteLimit)
                throw new HistoryOverlayPageTooLargeException("The composed history interval exceeds 16 MiB");
            base.Write(buffer, offset, count);
        }
    }
}

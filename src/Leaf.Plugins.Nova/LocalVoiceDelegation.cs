using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

internal sealed class LocalVoiceDelegation(RedComputeClient compute)
{
    internal sealed record Result(string? Content, IReadOnlyList<string> AssistantUids, bool Failed = false);

    // A settlement notification only wakes the reader. Both notification and recovery paths
    // verify the same durable queue receipt and checkpointed transcript.
    internal async Task<Result?> WaitAsync(string sessionId, string itemId, string promptUid,
        ComputeProvenance provenance, Task settled, TimeSpan timeout, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        var token = deadline.Token;
        Task? notification = settled;
        try
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                var result = await ReadAsync(sessionId, itemId, promptUid, provenance, token);
                if (result is not null) return result;
                // Wait for the prompt callback or periodically recover from a missed callback,
                // a queued input failure, or a transcript checkpoint still catching up.
                var retry = Task.Delay(TimeSpan.FromSeconds(2), token);
                if (notification is null) await retry;
                else if (await Task.WhenAny(retry, notification) == notification) notification = null;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
    }

    internal async Task<Result?> ReadAsync(string sessionId, string itemId, string promptUid,
        ComputeProvenance provenance, CancellationToken ct)
    {
        try
        {
            var receipt = await compute.ProxyInputQueueAsync(sessionId, HttpMethod.Get,
                $"/{Uri.EscapeDataString(itemId)}", provenance, ct);
            ct.ThrowIfCancellationRequested();
            if (receipt.StatusCode is 401 or 403 or 404) return new(null, [], Failed: true);
            if (receipt.StatusCode != 200) return null;
            using var document = JsonDocument.Parse(receipt.Content);
            var item = document.RootElement;
            if (Text(item, "id") != itemId || Text(item, "sessionId") != sessionId
                || Text(item, "messageUid") != promptUid)
                return new(null, [], Failed: true);

            var state = Text(item, "state");
            if (state is "cancelled" or "failed") return new(null, [], Failed: true);
            if (state != "delivered") return null;

            // Dedicated after-current delivery binds the queue's sole prompt as the turn ID.
            // Require both identities, including the delivered UID, before selecting output.
            var turnId = Text(item, "turnId");
            if (turnId != promptUid || Text(item, "deliveredMessageUid") != promptUid)
                return new(null, [], Failed: true);
            if (!item.TryGetProperty("turn", out var turn) || Text(turn, "endedAt") is null) return null;
            if (Text(turn, "turnId") != turnId)
                return new(null, [], Failed: true);
            var assistantUid = Text(turn, "assistantMessageUid");
            if (string.IsNullOrWhiteSpace(assistantUid) || assistantUid.StartsWith("voice:", StringComparison.Ordinal))
                return new(null, [], Failed: true);
            if (Text(turn, "outcome") != "completed") return new(null, [assistantUid], Failed: true);

            return await ReadTranscriptAsync(sessionId, promptUid, assistantUid, provenance, ct);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
        catch (Exception ex) when (ex is JsonException or HttpRequestException) { return null; }
    }

    private async Task<Result?> ReadTranscriptAsync(string sessionId, string promptUid, string assistantUid,
        ComputeProvenance provenance, CancellationToken ct)
    {
        var records = new SortedDictionary<long, SessionMessage>();
        string? before = null;
        string? epoch = null;
        while (true)
        {
            var response = await compute.GetTranscriptPageAsync(sessionId, 100, before: before,
                ct: ct, provenance: provenance, compact: true);
            if (response.Value is not { Page.Projection: RedComputeClient.CompactProjection,
                    Page.BoundaryComplete: true } page)
                return null;
            epoch ??= page.Page.Epoch;
            if (page.Page.Epoch != epoch) return null;

            var promptFound = false;
            foreach (var message in page.Messages)
            {
                if (message.Sequence is not { } sequence) continue;
                if (message.Role == "user" && message.EventType == "text" && message.MessageUid == promptUid)
                    promptFound = true;
                if (message.Role == "assistant" && message.MessageUid == assistantUid
                    && message.ParentToolUseId is null && (message.TurnId is null || message.TurnId == promptUid))
                    records.TryAdd(sequence, message);
            }
            if (promptFound) break;
            if (!page.Page.HasEarlier || page.Page.OldestCursor is not { } oldest || oldest == before)
                return new(null, [], Failed: true);
            before = oldest;
        }

        var text = records.Values.Where(message => message.EventType == "text"
            && !string.IsNullOrWhiteSpace(message.Content)).ToList();
        var finals = text.Where(message => VoiceSessionService.IsFinalPhase(message.Phase)).ToList();
        var chosen = finals.Count > 0 ? finals : text.Where(message => message.Phase is null).ToList();
        // The receipt can become visible before the final reaches the transcript mirror.
        if (chosen.Count == 0) return null;
        var content = NovaNoReply.WithoutTrailingMarker(string.Concat(chosen.Select(message => message.Content))).Trim();
        return new(content, [assistantUid], Failed: content.Length == 0);
    }

    private static string? Text(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var field)
            && field.ValueKind == JsonValueKind.String ? field.GetString() : null;
}

using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

internal sealed class LocalVoiceDelegation(RedComputeClient compute)
{
    internal sealed record Result(string? Content, IReadOnlyList<string> AssistantUids,
        bool Failed = false, bool OwnershipKnown = false);

    // A settlement notification only wakes the reader. Both notification and recovery paths
    // verify the same durable queue receipt. Compute owns final transcript selection.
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

    private async Task<Result?> ReadAsync(string sessionId, string itemId, string promptUid,
        ComputeProvenance provenance, CancellationToken ct)
    {
        try
        {
            var receipt = await compute.ProxyInputQueueAsync(sessionId, HttpMethod.Get,
                $"/{Uri.EscapeDataString(itemId)}?includeTurnResult=true", provenance, ct);
            ct.ThrowIfCancellationRequested();
            if (receipt.StatusCode is 401 or 403 or 404) return new(null, [], Failed: true);
            if (receipt.StatusCode != 200) return null;
            using var document = JsonDocument.Parse(receipt.Content);
            var item = document.RootElement;
            if (Text(item, "id") != itemId || Text(item, "sessionId") != sessionId
                || Text(item, "messageUid") != promptUid)
                return new(null, [], Failed: true);

            var queueState = Text(item, "state");
            var awaitingDelivery = queueState is "pending" or "delivering";
            if (!item.TryGetProperty("turnResult", out var result) || result.ValueKind != JsonValueKind.Object)
                return awaitingDelivery ? null : new(null, [], Failed: true);

            var turnId = Text(item, "turnId");
            var resultTurnId = Text(result, "turnId");
            if (turnId != resultTurnId) return new(null, [], Failed: true);

            var state = Text(result, "state");
            if (state == "pending" && (awaitingDelivery || queueState == "delivered")) return null;

            var assistantUids = ReadAssistantUids(result);
            if (assistantUids is null) return new(null, [], Failed: true);
            if (string.IsNullOrWhiteSpace(turnId))
                return new(null, [], Failed: true, OwnershipKnown: queueState is "cancelled" or "failed");
            if (state != "completed" || queueState != "delivered")
                return new(null, assistantUids, Failed: true,
                    OwnershipKnown: state is "interrupted" or "failed" || state == "unavailable" && assistantUids.Count > 0);
            var content = NovaNoReply.WithoutTrailingMarker(Text(result, "content") ?? "").Trim();
            if (assistantUids.Count == 0 || content.Length == 0)
                return new(null, assistantUids, Failed: true, OwnershipKnown: assistantUids.Count > 0);
            return new(content, assistantUids, OwnershipKnown: true);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
        catch (Exception ex) when (ex is JsonException or HttpRequestException) { return null; }
    }

    private static IReadOnlyList<string>? ReadAssistantUids(JsonElement result)
    {
        if (!result.TryGetProperty("messageUids", out var values) || values.ValueKind != JsonValueKind.Array)
            return null;
        var uids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var value in values.EnumerateArray())
        {
            if (value.ValueKind != JsonValueKind.String || value.GetString() is not { } uid
                || string.IsNullOrWhiteSpace(uid) || uid.StartsWith("voice:", StringComparison.Ordinal))
                return null;
            uids.Add(uid);
        }
        return uids.ToArray();
    }

    private static string? Text(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var field)
            && field.ValueKind == JsonValueKind.String ? field.GetString() : null;
}

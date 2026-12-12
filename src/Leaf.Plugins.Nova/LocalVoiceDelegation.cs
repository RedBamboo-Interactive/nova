using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

internal sealed class LocalVoiceDelegation(RedComputeClient compute)
{
    internal const string ProgressMarker = "<!--leaf-voice-progress-->";
    private static readonly TimeSpan ProgressDelay = TimeSpan.FromSeconds(5);

    internal sealed record Result(string? Content, IReadOnlyList<string> AssistantUids,
        bool Failed = false, bool OwnershipKnown = false, string? TurnId = null);

    // A settlement notification only wakes the reader. Both notification and recovery paths
    // verify the same durable queue receipt. Compute owns final transcript selection.
    internal async Task<Result?> WaitAsync(string sessionId, string itemId, string promptUid,
        ComputeProvenance provenance, Task settled, TimeSpan timeout, CancellationToken ct,
        Func<string, CancellationToken, Task>? onProgress = null, Action<string>? onTurnObserved = null,
        Func<string, CancellationToken, Task>? onActivity = null)
    {
        var seenSteps = new HashSet<long>();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        var token = deadline.Token;
        Task? notification = settled;
        var began = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                var (result, pendingTurn) = await ReadAsync(sessionId, itemId, promptUid, provenance, token);
                if ((result?.TurnId ?? pendingTurn) is { Length: > 0 } observedTurn)
                    onTurnObserved?.Invoke(observedTurn);
                if (result is not null) return result;
                bool wantsProgress = onProgress is not null && began.Elapsed >= ProgressDelay;
                if ((wantsProgress || onActivity is not null) && !settled.IsCompleted && pendingTurn == promptUid)
                {
                    var snapshot = await compute.GetSessionAsync(sessionId, token, tail: 64, provenance: provenance);
                    // Luna follows Sol's work as it unfolds: new steps of this exact turn, reported as activity.
                    if (onActivity is not null && SelectActivity(snapshot?.Messages ?? [], pendingTurn, seenSteps) is { } steps)
                    {
                        try { await onActivity(steps, token); }
                        catch (Exception ex) when (!token.IsCancellationRequested
                            && ex is HttpRequestException or OperationCanceledException) { }
                    }
                    var progress = wantsProgress ? SelectProgress(snapshot?.Messages ?? [], pendingTurn) : null;
                    if (progress is not null && !settled.IsCompleted)
                    {
                        try { await onProgress(progress, token); }
                        catch (Exception ex) when (!token.IsCancellationRequested
                            && ex is HttpRequestException or OperationCanceledException) { }
                        onProgress = null;
                    }
                }
                // Wait for the prompt callback or periodically recover from a missed callback,
                // a queued input failure, or a transcript checkpoint still catching up.
                var retry = Task.Delay(TimeSpan.FromSeconds(2), token);
                if (notification is null) await retry;
                else if (await Task.WhenAny(retry, notification) == notification) notification = null;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
    }

    private async Task<(Result? Result, string? PendingTurn)> ReadAsync(string sessionId, string itemId, string promptUid,
        ComputeProvenance provenance, CancellationToken ct)
    {
        try
        {
            var receipt = await compute.ProxyInputQueueAsync(sessionId, HttpMethod.Get,
                $"/{Uri.EscapeDataString(itemId)}?includeTurnResult=true", provenance, ct);
            ct.ThrowIfCancellationRequested();
            if (receipt.StatusCode is 401 or 403 or 404) return (new(null, [], Failed: true), null);
            if (receipt.StatusCode != 200) return default;
            using var document = JsonDocument.Parse(receipt.Content);
            var item = document.RootElement;
            if (Text(item, "id") != itemId || Text(item, "sessionId") != sessionId
                || Text(item, "messageUid") != promptUid)
                return (new(null, [], Failed: true), null);

            var queueState = Text(item, "state");
            var awaitingDelivery = queueState is "pending" or "delivering";
            if (!item.TryGetProperty("turnResult", out var result) || result.ValueKind != JsonValueKind.Object)
                return (awaitingDelivery ? null : new(null, [], Failed: true), null);

            var turnId = Text(item, "turnId");
            var resultTurnId = Text(result, "turnId");
            if (turnId != resultTurnId) return (new(null, [], Failed: true), null);

            var state = Text(result, "state");
            if (state == "pending" && (awaitingDelivery || queueState == "delivered"))
                return (null, queueState == "delivered" ? turnId : null);

            var assistantUids = ReadAssistantUids(result);
            if (assistantUids is null) return (new(null, [], Failed: true), null);
            if (string.IsNullOrWhiteSpace(turnId))
                return (new(null, [], Failed: true, OwnershipKnown: queueState is "cancelled" or "failed"), null);
            if (state != "completed" || queueState != "delivered")
                return (new(null, assistantUids, Failed: true,
                    OwnershipKnown: state is "interrupted" or "failed" || state == "unavailable" && assistantUids.Count > 0,
                    TurnId: turnId), null);
            var content = NovaNoReply.WithoutTrailingMarker(Text(result, "content") ?? "").Trim();
            if (assistantUids.Count == 0 || content.Length == 0)
                return (new(null, assistantUids, Failed: true, OwnershipKnown: assistantUids.Count > 0), null);
            return (new(content, assistantUids, OwnershipKnown: true, TurnId: turnId), null);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return default; }
        catch (Exception ex) when (ex is JsonException or HttpRequestException) { return default; }
    }

    private const int ActivityMaxChars = 240;
    private const int ActivitySummaryChars = 90;

    /// <summary>
    /// A compact, content-light line about Sol's newest tool steps in one exact turn: the tool and its declared
    /// purpose, never its raw input or output. Null when nothing new happened.
    /// </summary>
    internal static string? SelectActivity(IEnumerable<SessionMessage> transcript, string turnId, ISet<long> seen)
    {
        var steps = transcript.Where(message => message.TurnId == turnId && message.Role == "assistant"
                && message.ParentToolUseId is null && message.EventType == "tool_use" && seen.Add(message.Id))
            .OrderBy(message => message.Sequence ?? message.Id)
            .Select(DescribeStep)
            .OfType<string>()
            .ToArray();
        if (steps.Length == 0) return null;
        var line = string.Join("; then ", steps.TakeLast(3));
        return line.Length <= ActivityMaxChars ? line : line[..ActivityMaxChars];
    }

    private static string? DescribeStep(SessionMessage step)
    {
        var tool = step.ToolName?.Trim();
        if (string.IsNullOrEmpty(tool) || tool.Any(char.IsControl)) return null;
        var purpose = DeclaredPurpose(step.ToolInput);
        return purpose is null ? $"Sol is using {tool}" : $"Sol is using {tool}: {purpose}";
    }

    // Only a field a tool uses to state its own purpose. Commands, paths and payloads stay in the transcript.
    private static string? DeclaredPurpose(string? input)
    {
        if (string.IsNullOrWhiteSpace(input) || input[0] != '{') return null;
        try
        {
            using var json = JsonDocument.Parse(input);
            foreach (var name in (string[])["description", "query", "pattern", "prompt"])
                if (Text(json.RootElement, name)?.Trim() is { Length: > 0 } text)
                {
                    text = string.Join(' ', text.Split((char[])['\r', '\n', '\t'], StringSplitOptions.RemoveEmptyEntries));
                    if (text.Contains("://", StringComparison.Ordinal) || text.IndexOfAny(['<', '>', '`']) >= 0) return null;
                    return text.Length <= ActivitySummaryChars ? text : text[..ActivitySummaryChars].TrimEnd() + "…";
                }
        }
        catch (JsonException) { }
        return null;
    }

    internal static string? SelectProgress(IEnumerable<SessionMessage> transcript, string turnId)
    {
        var records = transcript.Where(message => message.TurnId == turnId && message.Role == "assistant"
                && message.ParentToolUseId is null && message.MessageUid is { Length: > 0 })
            .OrderBy(message => message.Sequence ?? message.Id)
            .ToArray();
        if (records.Any(message => message.EventType == "text" && message.Phase is "final_answer" or "final"))
            return null;

        var toolTurns = new HashSet<string>(StringComparer.Ordinal);
        foreach (var message in records)
        {
            if (message.EventType == "tool_result")
                toolTurns.Add(message.MessageUid!);
            if (message.EventType != "text" || message.Phase != "commentary"
                || !toolTurns.Contains(message.MessageUid!)
                || message.Content?.Trim() is not { } text || !text.EndsWith(ProgressMarker, StringComparison.Ordinal))
                continue;

            var note = text[..^ProgressMarker.Length].Trim();
            if (note.Length is > 0 and <= 180 && !note.Any(char.IsControl)
                && note.IndexOfAny(['<', '>', '[', ']', '`']) < 0 && !note.Contains("://", StringComparison.Ordinal))
                return note;
        }
        return null;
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

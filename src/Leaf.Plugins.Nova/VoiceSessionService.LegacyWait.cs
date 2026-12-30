using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed partial class VoiceSessionService
{
    /// <summary>RedCompute's queue receipt for the spoken prompt, reduced to what decides its turn.</summary>
    private sealed record LegacyReceipt(string QueueState, string? TurnId, bool Ended, string? Outcome);

    /// <summary>
    /// Result content for a turn that completed with nothing left to say after its spoken words. It ends the
    /// delegation on the call and is written nowhere else.
    /// </summary>
    internal const string NothingNewMarker = "<!--leaf-voice-nothing-new-->";

    /// <summary>
    /// Waits for the answer to a spoken request on providers without exact turn results (Claude).
    /// A spoken request is answered by the final of its own turn, whatever input joined that turn.
    /// RedCompute's queue receipt decides the turn: its turnId, and turn.endedAt / turn.outcome for
    /// whether it is over and how. A user row after the prompt belongs to the turn when its own queue
    /// receipt carries the same turnId (a steer-current note does); the first one that does not, or
    /// that cannot be shown to, ends the turn's rows. Without a usable receipt (older Compute, no
    /// provenance) the next user row is the boundary, as before.
    /// <paramref name="speak"/> receives the turn's own words written before a tool call as soon as they settle,
    /// once and in order. The result leaves out what it accepted; after a refusal the result is the whole answer.
    /// </summary>
    private async Task<DelegationResult?> WaitForAssistantResultAsync(string aiSessionId, string userMessageUid,
        string? queueItemId, ComputeProvenance? provenance, TimeSpan timeout, CancellationToken ct,
        Func<SessionMessage, CancellationToken, Task<bool>>? speak = null)
    {
        var spoken = new HashSet<long>();
        var deadline = DateTimeOffset.UtcNow + timeout;
        while (DateTimeOffset.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            var receipt = queueItemId is { Length: > 0 } && provenance is not null
                ? await ReadLegacyReceiptAsync(aiSessionId, queueItemId, userMessageUid, provenance, ct) : null;
            if (receipt is { QueueState: "cancelled" } || receipt is { Ended: true, Outcome: "interrupted" or "stopped" })
                return new(string.Empty, []); // cancelled work stays silent
            if (receipt is { QueueState: "failed" } || receipt is { Ended: true, Outcome: not "completed" })
                return null;

            var snapshot = await redCompute.GetSessionAsync(aiSessionId, ct, tail: 500);
            if (snapshot is not null)
            {
                var userIndex = snapshot.Messages.FindLastIndex(message => message.Role == "user"
                    && string.Equals(message.MessageUid, userMessageUid, StringComparison.Ordinal));
                if (userIndex >= 0)
                {
                    var response = await TurnRowsAsync(aiSessionId, snapshot.Messages.Skip(userIndex + 1).ToList(),
                        receipt?.TurnId, provenance, ct);
                    response = response.Where(message => message.Role == "assistant" && message.EventType == "text"
                        && message.ParentToolUseId is null && !string.IsNullOrWhiteSpace(message.Content)).ToList();
                    // Claude settles text as commentary when a tool call follows it.
                    foreach (var row in response.Where(message => message.Phase == "commentary" && !spoken.Contains(message.Id)))
                    {
                        if (speak is null) break;
                        if (await speak(row, ct)) spoken.Add(row.Id);
                        else speak = null;
                    }
                    var finals = response.Where(message => IsFinalPhase(message.Phase)).ToList();
                    // A turn the receipt shows over is answered by its final. Otherwise (no receipt, or
                    // no final yet) the session must be quiet before commentary is taken as the answer.
                    var turnOver = receipt is { Ended: true, Outcome: "completed" } && finals.Count > 0;
                    var quiet = snapshot.Status is "Idle" or "Stopped" or "Error";
                    if (response.Count > 0 && (turnOver || quiet))
                    {
                        var content = string.Concat((finals.Count > 0 ? finals : response)
                            .Where(message => !spoken.Contains(message.Id)).Select(message => message.Content));
                        if (spoken.Count > 0 && (content.Length == 0 || NovaNoReply.IsMarker(content)))
                        {
                            var completed = receipt is { Ended: true } || receipt is null && snapshot.Status == "Idle";
                            if (!completed)
                            {
                                await Task.Delay(500, ct);
                                continue;
                            }
                            content = NothingNewMarker;
                        }
                        return new(content,
                            response.Select(message => message.MessageUid).OfType<string>()
                                .Distinct(StringComparer.Ordinal).ToList());
                    }
                }
            }
            await Task.Delay(500, ct);
        }
        return null;
    }

    private async Task<LegacyReceipt?> ReadLegacyReceiptAsync(string aiSessionId, string queueItemId,
        string userMessageUid, ComputeProvenance provenance, CancellationToken ct)
    {
        try
        {
            var proxied = await redCompute.ProxyInputQueueAsync(aiSessionId, HttpMethod.Get,
                $"/{Uri.EscapeDataString(queueItemId)}", provenance, ct);
            if (proxied.StatusCode != 200) return null;
            using var document = JsonDocument.Parse(proxied.Content);
            var item = document.RootElement;
            if (ReceiptText(item, "id") != queueItemId || ReceiptText(item, "messageUid") != userMessageUid) return null;
            var state = ReceiptText(item, "state") ?? "";
            var turnId = ReceiptText(item, "turnId");
            if (state != "delivered" || string.IsNullOrWhiteSpace(turnId)
                || !item.TryGetProperty("turn", out var turn) || turn.ValueKind != JsonValueKind.Object
                || ReceiptText(turn, "turnId") != turnId)
                return new(state, null, false, null);
            return new(state, turnId, ReceiptText(turn, "endedAt") is { Length: > 0 }, ReceiptText(turn, "outcome"));
        }
        catch (Exception ex) when (ex is JsonException or HttpRequestException) { return null; }
    }

    /// <summary>
    /// The rows after the prompt that belong to the prompt's turn. Without the turn id, up to the next user row.
    /// </summary>
    private async Task<List<SessionMessage>> TurnRowsAsync(string aiSessionId, List<SessionMessage> after,
        string? turnId, ComputeProvenance? provenance, CancellationToken ct)
    {
        var rows = new List<SessionMessage>();
        Dictionary<string, string?>? turnsByUid = null;
        foreach (var message in after)
        {
            if (message.Role == "user")
            {
                if (turnId is null || provenance is null || message.MessageUid is not { Length: > 0 } uid) break;
                turnsByUid ??= await ReadQueueTurnsAsync(aiSessionId, provenance, ct);
                if (!turnsByUid.TryGetValue(uid, out var joined) || joined != turnId) break;
                continue; // a note that joined this turn is not part of the answer
            }
            rows.Add(message);
        }
        return rows;
    }

    private async Task<Dictionary<string, string?>> ReadQueueTurnsAsync(string aiSessionId,
        ComputeProvenance provenance, CancellationToken ct)
    {
        var turns = new Dictionary<string, string?>(StringComparer.Ordinal);
        try
        {
            var proxied = await redCompute.ProxyInputQueueAsync(aiSessionId, HttpMethod.Get,
                "?includeTerminal=true", provenance, ct);
            if (proxied.StatusCode != 200) return turns;
            using var document = JsonDocument.Parse(proxied.Content);
            if (!document.RootElement.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array)
                return turns;
            foreach (var item in items.EnumerateArray())
                if (ReceiptText(item, "messageUid") is { Length: > 0 } uid && ReceiptText(item, "state") == "delivered")
                    turns[uid] = ReceiptText(item, "turnId");
        }
        catch (Exception ex) when (ex is JsonException or HttpRequestException) { }
        return turns;
    }

    private static string? ReceiptText(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var field)
            && field.ValueKind == JsonValueKind.String ? field.GetString() : null;
}

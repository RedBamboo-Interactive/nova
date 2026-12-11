namespace Leaf.Plugins.Nova;

public sealed partial class VoiceSessionService
{
    private sealed record ActivityReceipt(string? TurnId = null, string State = "pending", string? Written = null);

    private sealed class DelegationActivity(string promptUid, DateTimeOffset timestamp)
    {
        private ActivityReceipt _receipt = new();
        public string PromptUid { get; } = promptUid;
        public DateTimeOffset Timestamp { get; } = timestamp;
        public ActivityReceipt Receipt => Volatile.Read(ref _receipt);
        public SemaphoreSlim ReadGate { get; } = new(1, 1);
        public Dictionary<long, SessionMessage> Records { get; } = [];
        public string? Before { get; set; }
        public string? Epoch { get; set; }
        public bool ScanningTerminal { get; set; }
        public bool Finished { get; set; }

        public void ObserveTurn(string turnId)
        {
            var receipt = Receipt;
            if (receipt.TurnId is null)
                Interlocked.CompareExchange(ref _receipt, receipt with { TurnId = turnId }, receipt);
        }

        public void Complete(string state, string? written = null)
        {
            var receipt = Receipt;
            if (receipt.State == "pending")
                Interlocked.CompareExchange(ref _receipt, receipt with { State = state, Written = written }, receipt);
        }
    }

    internal async Task<RedComputeClient.ProxyResult> GetActivityAsync(
        DiscussionRead discussion, string voiceSessionId, CancellationToken ct)
    {
        if (!_bindings.TryGetValue(voiceSessionId, out var binding) || !Owns(discussion, voiceSessionId)
            || binding.Retired.IsCancellationRequested || DiscussionApplicationOwner.IsForeign(discussion))
            return Json(404, new { error = "not_found" });

        Leaf.Sdk.Services.ComputeProvenance? provenance = null;
        var activities = new List<object>();
        foreach (var (id, activity) in binding.Activity.OrderBy(entry => entry.Value.Timestamp))
        {
            await activity.ReadGate.WaitAsync(ct);
            try
            {
                var receipt = activity.Receipt;
                if (receipt.TurnId is not null && !activity.Finished)
                {
                    provenance ??= await CreateProvenanceAsync(discussion,
                        "/api/apps/nova/discussions/" + Uri.EscapeDataString(discussion.Id)
                        + "/voice-sessions/" + Uri.EscapeDataString(voiceSessionId) + "/activity", ct, method: "GET");
                    if (provenance is null) return Json(403, new { error = "voice_activity_forbidden" });
                    await ReadVoiceActivityAsync(binding.AiSessionId, activity, receipt, provenance, ct);
                }

                activities.Add(new
                {
                    id,
                    timestamp = activity.Timestamp,
                    state = receipt.State,
                    complete = activity.Finished || (receipt.TurnId is null && receipt.State != "pending"),
                    written = receipt.Written,
                    records = activity.Records.Values
                        .OrderBy(record => record.Sequence ?? record.Id)
                        .ThenBy(record => record.Id)
                        .ToArray(),
                });
            }
            finally { activity.ReadGate.Release(); }
        }

        // The call can close or be replaced while a transcript-page read is in flight.
        if (binding.Retired.IsCancellationRequested || !Owns(discussion, voiceSessionId))
            return Json(404, new { error = "not_found" });
        return Json(200, new { supported = binding.UsesExactTurnResults, activities });
    }

    internal static bool IsVoiceActivityRecord(SessionMessage record, string turnId)
        => record.Id > 0 && record.TurnId == turnId && record.Role == "assistant"
            && record.EventType is "thinking" or "tool_use" or "tool_result";

    private async Task ReadVoiceActivityAsync(string sessionId, DelegationActivity activity,
        ActivityReceipt receipt, Leaf.Sdk.Services.ComputeProvenance provenance, CancellationToken ct)
    {
        if (activity.Before is null) activity.ScanningTerminal = receipt.State != "pending";

        // Walk back to the actual prompt, never to a neighboring turn or a similar caption.
        // Keep the cursor between requests for an unusually large turn.
        const int pagesPerRead = 2;
        for (var count = 0; count < pagesPerRead; count++)
        {
            var result = await redCompute.GetTranscriptPageAsync(sessionId, limit: 128, before: activity.Before,
                ct: ct, provenance: provenance, compact: true);
            if (result.StatusCode == 409 && activity.Before is not null)
            {
                activity.Before = null;
                return;
            }
            if (!result.Success || result.Value is not { } snapshot) return;
            if (activity.Epoch != snapshot.Page.Epoch)
            {
                activity.Records.Clear();
                activity.Epoch = snapshot.Page.Epoch;
            }

            foreach (var record in snapshot.Messages)
            {
                if (IsVoiceActivityRecord(record, receipt.TurnId!))
                    activity.Records[record.Id] = record;
            }
            var reachedPrompt = snapshot.Messages.Any(record => (record.Role == "user"
                && (record.MessageUid == activity.PromptUid || record.TurnId == receipt.TurnId))
                || record.RecordCreatedAt < activity.Timestamp);
            if (reachedPrompt || !snapshot.Page.HasEarlier || snapshot.Page.OldestCursor is null
                || snapshot.Page.OldestCursor == activity.Before)
            {
                activity.Before = null;
                activity.Finished = activity.ScanningTerminal;
                return;
            }

            activity.Before = snapshot.Page.OldestCursor;
        }
    }
}

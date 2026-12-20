using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Leaf.Plugins.Nova;

/// <summary>Continues a verified partial memory pass inside the same scheduled workflow attempt.</summary>
internal static class DreamingContinuation
{
    private const string StatePath = "memory/meta/dreaming-state.json";
    private const string CataloguePath = "memory/catalogue.md";

    internal sealed record Result(bool Success, string Summary, bool Checkpoint);

    public static async Task<RedComputeClient.ExecuteResult> RunAsync(
        AgentWorkspace workspace,
        string executionKey,
        Func<string, int, Task<RedComputeClient.ExecuteResult>> executePass,
        Func<string?, Result> parseResult,
        CancellationToken ct)
    {
        if (workspace.IsDisposable)
            throw new InvalidOperationException("Dreaming continuation requires a durable Agent workspace");

        DateTimeOffset? checkpointCutoff = null;
        for (var pass = 1; pass <= 2; pass++)
        {
            ct.ThrowIfCancellationRequested();
            var before = ReadObject(workspace, StatePath);
            var start = Cutoff(before);
            if (checkpointCutoff is { } expected && start != expected)
                throw new InvalidOperationException("Dreaming cutoff changed before the continuation pass");
            var receiptPath = $"memory/artifacts/{executionKey}/dreaming-pass-{pass}.json";
            var result = await executePass(PassPrompt(receiptPath, pass), pass);
            ct.ThrowIfCancellationRequested();
            if (!result.Success)
                throw new InvalidOperationException(result.Error ?? "Dreaming session failed");

            var outcome = parseResult(result.Text);
            if (!outcome.Success && !outcome.Checkpoint)
                throw new InvalidOperationException(outcome.Summary);
            if (outcome.Success && outcome.Checkpoint)
                throw new InvalidOperationException("Dreaming returned contradictory completion and checkpoint outcomes");

            var after = ReadObject(workspace, StatePath);
            var receipt = ReadObject(workspace, receiptPath);
            var end = VerifyReceipt(workspace, receipt, start);
            VerifyPreservedState(before, after);
            if (outcome.Success)
            {
                if (String(receipt, "kind") != "dreaming-coverage-receipt"
                    || String(receipt, "status") is not ("reviewed" or "reviewed_with_gaps")
                    || !Flag(receipt, "selectionComplete")
                    || Date(receipt, "plannerCanAdvanceTo") != end
                    || Cutoff(after) != end
                    || String(after, "lastCoverageReceipt") != receiptPath)
                    throw new InvalidOperationException("Dreaming completion failed coverage receipt and cutoff readback");
                VerifyDeferredBackfill(after, receipt);
                return result;
            }

            if (String(receipt, "kind") != "dreaming-partial-inventory-receipt"
                || String(receipt, "status") != "partial"
                || receipt["nova"] is not JsonArray
                || receipt["codeAndAssociatedProviders"] is not JsonArray
                || Cutoff(after) != start
                || String(after, "lastCoverageReceipt") != String(before, "lastCoverageReceipt")
                || !JsonNode.DeepEquals(after["lastDreamCompletedAt"], before["lastDreamCompletedAt"])
                || !JsonNode.DeepEquals(after["totalDreamCycles"], before["totalDreamCycles"])
                || !HasInventoryReceipt(after, receiptPath))
                throw new InvalidOperationException("Dreaming partial checkpoint failed readback");

            if (!HasNewReview(before, after, receipt, start, end, receiptPath))
                throw new InvalidOperationException("Dreaming stopped without a new durable review for the oldest interval");
            checkpointCutoff = start;
            if (pass == 2)
                throw new InvalidOperationException($"Dreaming saved a second checkpoint at {receiptPath}. "
                    + "Coverage is incomplete and the two-pass budget is exhausted.");
        }

        throw new InvalidOperationException("Dreaming did not produce a verified workflow outcome");
    }

    private static string PassPrompt(string receiptPath, int pass) => $"""
        MEMORY DREAMING WORKFLOW PASS {pass} OF 2
        Use the assigned Dreaming skill and start at the oldest contiguous cutoff. This pass may account
        for one half-open interval of at most 24 hours. Run its normal signed reads, confidentiality
        exclusions, backfill preservation, planner and catalogue checks.
        {(pass == 2 ? "Resume from the durable checkpoint produced by pass 1. Revalidate boundaries and reuse exact prior reviews." : "")}
        Use {receiptPath} for this pass's normal final coverage receipt or partial inventory receipt.
        Write the harvest and receipt and read them back before updating state. Record windowStart and
        windowEndExclusive, and include catalogueValidation with status "passed", validationErrors []
        and sha256 of the saved memory/catalogue.md. Include the harvest path and harvestSha256
        of the saved harvest.
        - For completed coverage use kind "dreaming-coverage-receipt", status "reviewed" or
          "reviewed_with_gaps", selectionComplete true and plannerCanAdvanceTo equal to the verified
          interval end. Include the documented gap receipt paths and deferred ranges when applicable.
          Read back lastDreamDate at that end and lastCoverageReceipt at this receipt.
        - For partial progress use kind "dreaming-partial-inventory-receipt" and status "partial".
          Include the inventory arrays nova (with id) and codeAndAssociatedProviders (with sessionId)
          for the planner. Include newly completed semantic ranges by source key in completedReviews.
          Checkpoint those same exact bounds, boundaries and reviewEvidence.receipt in
          retryWindow.reviewedRanges, using an array of exact ranges per source key.
          Point reviewEvidence.receipt at this receipt and append it to retryWindow.inventoryReceipts.
          Keep the prior cutoff, coverage receipt, completion date, cycle count and existing backfill.
        - A genuine failure or no new durable semantic review must stop. Keep completed work recorded.
        """;

    private static DateTimeOffset VerifyReceipt(
        AgentWorkspace workspace, JsonObject receipt, DateTimeOffset start)
    {
        var end = Date(receipt, "windowEndExclusive");
        if (Date(receipt, "windowStart") != start || end is null
            || end <= start || end - start > TimeSpan.FromDays(1)
            || receipt["catalogueValidation"] is not JsonObject validation
            || String(validation, "status") != "passed"
            || validation["validationErrors"] is not JsonArray { Count: 0 })
            throw new InvalidOperationException("Dreaming receipt failed interval or catalogue validation");

        VerifyDigest(workspace, CataloguePath, String(validation, "sha256"), "catalogue");
        const string harvestPrefix = "memory/dreaming/harvest/";
        if (String(receipt, "harvest") is not { } harvest
            || !harvest.StartsWith(harvestPrefix, StringComparison.Ordinal)
            || !harvest.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
            || harvest[harvestPrefix.Length..].IndexOfAny(['/', '\\', ':']) >= 0)
            throw new InvalidOperationException("Dreaming receipt has no valid harvest path");
        VerifyDigest(workspace, harvest, String(receipt, "harvestSha256"), "harvest");
        return end.Value;
    }

    private static void VerifyDigest(AgentWorkspace workspace, string path, string? expected, string artifact)
    {
        using var stream = File.OpenRead(Path.Combine(workspace.WorkspacePath, path));
        var digest = Convert.ToHexString(SHA256.HashData(stream));
        if (!string.Equals(digest, expected, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Dreaming {artifact} digest failed readback");
    }

    private static bool HasInventoryReceipt(JsonObject state, string path)
        => RetryWindow(state)?["inventoryReceipts"] is JsonArray receipts
            && receipts.Any(entry => entry is JsonValue value && value.TryGetValue<string>(out var saved)
                && saved == path);

    private static bool HasNewReview(JsonObject before, JsonObject after, JsonObject receipt,
        DateTimeOffset start, DateTimeOffset end, string path)
    {
        if (receipt["completedReviews"] is not JsonObject completed) return false;
        var previous = RetryWindow(before)?["reviewedRanges"] as JsonObject;
        var saved = RetryWindow(after)?["reviewedRanges"] as JsonObject;
        return completed.Any(entry => Reviews(entry.Value, start, end).Any(review =>
            String(review["reviewEvidence"] as JsonObject, "receipt") == path
            && String(review, "boundary") is { Length: > 0 } boundary
            && !Reviews(previous?[entry.Key], start, end).Any(existing => String(existing, "boundary") == boundary)
            && saved?[entry.Key] is JsonArray savedRanges
            && Reviews(savedRanges, start, end).Any(existing =>
                String(existing, "boundary") == boundary
                && String(existing["reviewEvidence"] as JsonObject, "receipt") == path)));
    }

    private static IEnumerable<JsonObject> Reviews(JsonNode? node, DateTimeOffset start, DateTimeOffset end)
    {
        IEnumerable<JsonObject> ranges = node switch
        {
            JsonArray list => list.OfType<JsonObject>(),
            JsonObject single => [single],
            _ => [],
        };
        return ranges.Where(range => Date(range, "windowStart") == start && Date(range, "windowEndExclusive") == end);
    }

    private static void VerifyPreservedState(JsonObject before, JsonObject after)
    {
        if (before["confidentialExcluded"] is JsonArray exclusions)
        {
            var current = after["confidentialExcluded"] as JsonArray ?? [];
            if (exclusions.Any(excluded => !current.Any(saved => JsonNode.DeepEquals(saved, excluded))))
                throw new InvalidOperationException("Dreaming readback found missing confidentiality exclusions");
        }

        if (Recovery(before)?["backfill"] is JsonObject previous)
            VerifyBackfill(after, previous);
    }

    private static void VerifyDeferredBackfill(JsonObject state, JsonObject receipt)
    {
        if (String(receipt, "status") == "reviewed_with_gaps"
            && receipt["gapReceipts"] is not JsonArray { Count: > 0 })
            throw new InvalidOperationException("Dreaming coverage with gaps requires documented gap receipts");
        if (receipt["deferred"] is JsonObject deferred)
            VerifyBackfill(state, deferred);
    }

    private static void VerifyBackfill(JsonObject state, JsonObject required)
    {
        var current = Recovery(state)?["backfill"] as JsonObject;
        if (required.Any(entry => current?.ContainsKey(entry.Key) != true))
            throw new InvalidOperationException("Dreaming readback found missing backfill entries");
    }

    private static JsonObject? Recovery(JsonObject state) => state["recoveryCheckpoint"] as JsonObject;
    private static JsonObject? RetryWindow(JsonObject state) => Recovery(state)?["retryWindow"] as JsonObject;
    private static JsonObject ReadObject(AgentWorkspace workspace, string path)
        => workspace.ReadFile(path) is { } contents && JsonNode.Parse(contents) is JsonObject value
            ? value
            : throw new InvalidOperationException($"Dreaming could not read {path}");
    private static DateTimeOffset Cutoff(JsonObject state)
        => Date(state, "lastDreamDate")
            ?? throw new InvalidOperationException("Dreaming state has no verified UTC cutoff");
    private static DateTimeOffset? Date(JsonObject json, string key)
        => DateTimeOffset.TryParse(String(json, key), CultureInfo.InvariantCulture,
            DateTimeStyles.None, out var value) ? value : null;
    private static bool Flag(JsonObject json, string key)
        => json[key] is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;
    private static string? String(JsonObject? json, string key)
        => json?[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}

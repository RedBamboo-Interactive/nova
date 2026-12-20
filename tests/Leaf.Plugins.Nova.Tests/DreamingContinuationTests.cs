using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class DreamingContinuationTests : IDisposable
{
    private const string Start = "2026-11-26T03:00:00Z";
    private const string End = "2026-11-27T03:00:00Z";
    private const string Checkpoint = "memory/artifacts/fixture/dreaming-pass-1.json";
    private const string Coverage = "memory/artifacts/fixture/dreaming-pass-2.json";
    private const string Prior = "memory/artifacts/prior/coverage.json";
    private const string StatePath = "memory/meta/dreaming-state.json";
    private const string Catalogue = "memory/catalogue.md";
    private const string Harvest = "memory/dreaming/harvest/2026-12-20.md";
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"nova-dreaming-tests-{Guid.NewGuid():N}");
    private readonly AgentWorkspace _workspace;

    public DreamingContinuationTests()
    {
        _workspace = new AgentWorkspace(_root);
        _workspace.WriteFile(Catalogue, "# Screened catalogue\n\nEligible source only.\n");
        _workspace.WriteFile(Harvest, "# Harvest\n\nSigned review fixture.\n");
        SaveState();
    }

    [Fact]
    public async Task FreshPartialContinuesOnlyAfterReadbackAndCompletesWithBackfill()
    {
        var passes = new List<int>();
        var result = await Run((prompt, pass) =>
        {
            passes.Add(pass);
            if (pass == 1)
            {
                Assert.Contains(Checkpoint, prompt);
                SaveReceipt(Checkpoint, partial: true);
                SaveState(reviewed: true);
                return Report("checkpoint");
            }
            Assert.Contains("Resume from the durable checkpoint", prompt);
            Assert.Equal(Start, ReadState()["lastDreamDate"]!.GetValue<string>());
            Assert.Equal(Prior, ReadState()["lastCoverageReceipt"]!.GetValue<string>());
            Assert.Contains("confidentiality", prompt);
            SaveReceipt(Coverage, partial: false);
            SaveState(reviewed: true, complete: true);
            return Report("complete");
        });

        Assert.Equal([1, 2], passes);
        Assert.Equal("complete", result.Text);
        Assert.Equal(End, ReadState()["lastDreamDate"]!.GetValue<string>());
        Assert.Equal(Coverage, ReadState()["lastCoverageReceipt"]!.GetValue<string>());
        Assert.Equal("deferred", ReadState()["recoveryCheckpoint"]!["backfill"]!["provider:old"]!.GetValue<string>());
        Assert.Contains("nova:confidential", ReadState()["confidentialExcluded"]!.ToJsonString());
    }

    [Fact]
    public async Task GenuineFailureDoesNotDispatchAnotherPass()
    {
        var calls = 0;
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, _) =>
        {
            calls++;
            return Report("history unavailable");
        }));

        Assert.Equal("history unavailable", failure.Message);
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task PartialThatOnlyRepeatsAKnownRangeStops()
    {
        SaveState(reviewed: true);
        var calls = 0;
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, _) =>
        {
            calls++;
            SaveReceipt(Checkpoint, partial: true);
            return Report("checkpoint");
        }));

        Assert.Contains("without a new durable review", failure.Message);
        Assert.Equal(1, calls);
        Assert.Equal(Start, ReadState()["lastDreamDate"]!.GetValue<string>());
    }

    [Fact]
    public async Task ASecondProductivePartialStopsAtThePassBudget()
    {
        var calls = 0;
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, pass) =>
        {
            calls++;
            var path = pass == 1 ? Checkpoint : Coverage;
            SaveReceipt(path, partial: true, source: $"nova:range-{pass}");
            SaveState(reviewed: true, secondPartial: pass == 2);
            return Report("checkpoint");
        }));

        Assert.Contains("two-pass budget is exhausted", failure.Message);
        Assert.Equal(2, calls);
        Assert.Equal(Start, ReadState()["lastDreamDate"]!.GetValue<string>());
    }

    [Fact]
    public async Task AClaimOfCompletionRequiresTheSavedCoverageCutoff()
    {
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, _) =>
        {
            SaveReceipt(Checkpoint, partial: false);
            return Report("complete");
        }));

        Assert.Contains("cutoff readback", failure.Message);
    }

    [Fact]
    public async Task DroppingOldBackfillStopsBeforeContinuation()
    {
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, _) =>
        {
            SaveReceipt(Checkpoint, partial: true);
            SaveState(reviewed: true, dropBackfill: true);
            return Report("checkpoint");
        }));

        Assert.Contains("missing backfill", failure.Message);
    }

    [Fact]
    public async Task ChangedCatalogueStopsBeforeContinuation()
    {
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => Run((_, _) =>
        {
            SaveReceipt(Checkpoint, partial: true);
            SaveState(reviewed: true);
            _workspace.WriteFile(Catalogue, "# Changed after validation\n");
            return Report("checkpoint");
        }));

        Assert.Contains("catalogue digest", failure.Message);
    }

    private Task<RedComputeClient.ExecuteResult> Run(Func<string, int, RedComputeClient.ExecuteResult> pass)
        => DreamingContinuation.RunAsync(_workspace, "fixture", (prompt, index) => Task.FromResult(pass(prompt, index)),
            text => new(text == "complete", text ?? "", text == "checkpoint"), CancellationToken.None);

    private static RedComputeClient.ExecuteResult Report(string text) => new(true, text, null, null, null);

    private void SaveState(bool reviewed = false, bool complete = false, bool secondPartial = false, bool dropBackfill = false)
    {
        var ranges = new JsonObject();
        var inventory = new JsonArray();
        if (reviewed)
        {
            ranges["nova:range-1"] = new JsonArray(Review(Checkpoint));
            inventory.Add(Checkpoint);
        }
        if (secondPartial)
        {
            ranges["nova:range-2"] = new JsonArray(Review(Coverage));
            inventory.Add(Coverage);
        }
        var state = new JsonObject
        {
            ["lastDreamDate"] = complete ? End : Start,
            ["lastCoverageReceipt"] = complete ? Coverage : Prior,
            ["lastDreamCompletedAt"] = complete ? End : Start,
            ["totalDreamCycles"] = complete ? 2 : 1,
            ["confidentialExcluded"] = new JsonArray("nova:confidential"),
            ["recoveryCheckpoint"] = new JsonObject
            {
                ["backfill"] = dropBackfill ? new JsonObject() : new JsonObject { ["provider:old"] = "deferred" },
                ["retryWindow"] = new JsonObject
                {
                    ["inventoryReceipts"] = inventory,
                    ["reviewedRanges"] = ranges,
                },
            },
        };
        _workspace.WriteFile(StatePath, state.ToJsonString());
    }

    private JsonObject ReadState() => JsonNode.Parse(_workspace.ReadFile(StatePath)!)!.AsObject();

    private void SaveReceipt(string path, bool partial, string source = "nova:range-1")
    {
        using var catalogue = File.OpenRead(Path.Combine(_root, Catalogue));
        using var harvest = File.OpenRead(Path.Combine(_root, Harvest));
        var receipt = new JsonObject
        {
            ["kind"] = partial ? "dreaming-partial-inventory-receipt" : "dreaming-coverage-receipt",
            ["status"] = partial ? "partial" : "reviewed_with_gaps",
            ["windowStart"] = Start,
            ["windowEndExclusive"] = End,
            ["selectionComplete"] = !partial,
            ["nova"] = new JsonArray(new JsonObject { ["id"] = source["nova:".Length..] }),
            ["codeAndAssociatedProviders"] = new JsonArray(),
            ["plannerCanAdvanceTo"] = partial ? null : End,
            ["catalogueValidation"] = new JsonObject
            {
                ["status"] = "passed",
                ["validationErrors"] = new JsonArray(),
                ["sha256"] = Convert.ToHexString(SHA256.HashData(catalogue)),
            },
            ["harvest"] = Harvest,
            ["harvestSha256"] = Convert.ToHexString(SHA256.HashData(harvest)),
            ["gapReceipts"] = new JsonArray("memory/artifacts/prior/gap.json"),
            ["deferred"] = new JsonObject { ["provider:old"] = "deferred" },
            ["completedReviews"] = new JsonObject { [source] = Review(path) },
        };
        _workspace.WriteFile(path, receipt.ToJsonString());
    }

    private static JsonObject Review(string receipt) => new()
    {
        ["windowStart"] = Start,
        ["windowEndExclusive"] = End,
        ["boundary"] = "exact reviewed range",
        ["reviewEvidence"] = new JsonObject { ["receipt"] = receipt },
    };

    public void Dispose() => Directory.Delete(_root, recursive: true);
}

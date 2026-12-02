using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 2026-12-02 (229b8874): on a small server RedCompute puts every agent session in a cgroup with a memory
/// ceiling. When the kernel kills the session's root, RedCompute stops it (Stopped, memory_limit), fails the
/// turn in flight with its own sentence, emits one error stream event with that sentence and does not resume
/// it on its own. Session 03c5355ab048 / discussion 46882cd1 on the lab server is the replayed sequence.
/// </summary>
public sealed partial class EventDeliveryQueueTests
{
    private const string MemorySentence = "This session used more memory than this server allows (1 GB) and was stopped.";

    private static string StoppedSessionSnapshot(string status = "Stopped", string? reason = "memory_limit",
        string outcome = "failed", string? error = MemorySentence, string turnId = "d24da65e861e46e68474c468baccd3d3",
        DateTimeOffset? endedAt = null)
        => new JsonObject
        {
            ["session"] = new JsonObject
            {
                ["id"] = "session-1", ["providerSessionId"] = "provider-1", ["status"] = status, ["workState"] = "idle", ["stopReason"] = reason,
                ["lastTurn"] = new JsonObject
                {
                    ["turnId"] = turnId, ["outcome"] = outcome,
                    ["endedAt"] = (endedAt ?? DateTimeOffset.UtcNow.AddSeconds(-10)).ToString("O"),
                    ["error"] = error, ["transient"] = false, ["errorKind"] = "other",
                },
            },
            ["messages"] = new JsonArray(),
        }.ToJsonString();

    // storedStatus is what Nova holds for the discussion. It is written when something reads the discussion
    // (list sync, history reads, the web's PUT /stopped), never at the stop itself, so a bare sender can find it
    // idle or thinking while RedCompute already reports the session stopped.
    private static async Task<World> StoppedForMemoryAsync(string status = "Stopped", string? reason = "memory_limit",
        string? error = MemorySentence, string storedStatus = DiscussionStatus.Stopped)
    {
        var world = new World("session-1");
        world.Gateway.ResumeSessionSnapshot = StoppedSessionSnapshot(status, reason, error: error);
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject
        {
            ["status"] = storedStatus,
            ["last_activity"] = DateTimeOffset.UtcNow.ToString("O"),
        });
        return world;
    }

    private static TransientTurnRecovery Recovery(World world)
        => new(world.Discussions, new RedComputeClient(world.Gateway), world.Injector, world.Live,
            NullLogger<TransientTurnRecovery>.Instance);

    [Fact]
    public async Task A_memory_stop_replayed_end_to_end_adds_nothing_to_the_discussion_and_never_wakes_the_session()
    {
        // The record sequence of the lab session: the person's turn, a tool call, then one error event with
        // RedCompute's sentence. The transcript carries the sentence as the turn's error: that is the reason
        // the person reads. Nova adds no second row for it; what to do next is the composer's placeholder.
        var error = new ConversationExporter.CollapsedMessage { Role = "assistant", EventType = "error", Content = MemorySentence };
        Assert.True(DiscussionEndpoints.IsVisibleSessionMessage(error));
        Assert.Contains("This session used more memory than this server allows (1 GB)",
            System.Text.Json.JsonSerializer.Serialize(DiscussionEndpoints.MapSessionMessageParts(error, MemorySentence)));

        using var w = await StoppedForMemoryAsync();
        var before = w.Stream.Snapshot().Count();

        // The recovery pass sees the stopped session every minute, and again after a restart.
        await Recovery(w).RunOnceAsync(default);
        await Recovery(w.Restart()).RunOnceAsync(default);

        Assert.Equal(before, w.Stream.Snapshot().Count());
        // Nothing reached the session either, so a stopped session stays stopped.
        Assert.Empty(w.Gateway.Messages);
        Assert.DoesNotContain(w.Gateway.Paths, path => path.Contains("/resume"));
        Assert.Empty(w.Queue());
        Assert.Equal(DiscussionStatus.Stopped, w.Discussion().Status);
    }
}

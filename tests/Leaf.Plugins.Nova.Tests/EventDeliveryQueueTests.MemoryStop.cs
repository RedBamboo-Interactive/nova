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
                ["id"] = "session-1", ["status"] = status, ["workState"] = "idle", ["stopReason"] = reason,
                ["lastTurn"] = new JsonObject
                {
                    ["turnId"] = turnId, ["outcome"] = outcome,
                    ["endedAt"] = (endedAt ?? DateTimeOffset.UtcNow.AddSeconds(-10)).ToString("O"),
                    ["error"] = error, ["transient"] = false, ["errorKind"] = "other",
                },
            },
            ["messages"] = new JsonArray(),
        }.ToJsonString();

    private static IEnumerable<DiscussionMessage> MemoryNotices(World world)
        => world.Stream.Snapshot().Where(r => r.Metadata["source"]?.GetValue<string>() == "event:memory-limit");

    private static async Task<World> StoppedForMemoryAsync(string status = "Stopped", string? reason = "memory_limit",
        string? error = MemorySentence)
    {
        var world = new World("session-1");
        world.Gateway.ResumeSessionSnapshot = StoppedSessionSnapshot(status, reason, error: error);
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject
        {
            ["status"] = DiscussionStatus.Stopped,
            ["last_activity"] = DateTimeOffset.UtcNow.ToString("O"),
        });
        return world;
    }

    private static TransientTurnRecovery Recovery(World world)
        => new(world.Discussions, new RedComputeClient(world.Gateway), world.Injector, world.Live,
            NullLogger<TransientTurnRecovery>.Instance);

    [Fact]
    public async Task A_memory_stop_replayed_end_to_end_tells_the_person_once_and_does_not_wake_the_session()
    {
        // The record sequence of the lab session: the person's turn, a tool call, then one error event
        // with RedCompute's sentence. The transcript already carries the sentence as the turn's error.
        var error = new ConversationExporter.CollapsedMessage { Role = "assistant", EventType = "error", Content = MemorySentence };
        Assert.True(DiscussionEndpoints.IsVisibleSessionMessage(error));
        Assert.Contains("This session used more memory than this server allows (1 GB)",
            System.Text.Json.JsonSerializer.Serialize(DiscussionEndpoints.MapSessionMessageParts(error, MemorySentence)));

        using var w = await StoppedForMemoryAsync();
        var recovery = Recovery(w);

        // The recovery pass sees it again every minute, and again after a restart: still one notice.
        await recovery.RunOnceAsync(default);
        await recovery.RunOnceAsync(default);
        await Recovery(w.Restart()).RunOnceAsync(default);

        var record = Assert.Single(MemoryNotices(w));
        Assert.Equal("system", record.Role);
        // Not the sentence again: the transcript already shows it as the turn's error.
        Assert.Equal("Stopped for memory. Send a message here to continue.", record.Content);
        Assert.DoesNotContain("1 GB", record.Content);
        // Display only: nothing reached the session, so a stopped session stays stopped.
        Assert.Empty(w.Gateway.Messages);
        Assert.DoesNotContain(w.Gateway.Paths, path => path.Contains("/resume"));
        Assert.Empty(w.Queue());

        // History hydration reads the stored record once; it never writes another.
        var overlays = DiscussionEndpoints.ProjectHistoryOverlays(w.Stream.Snapshot().ToList(),
            new HashSet<string>(), new HashSet<string>(), sessionBacked: true, allowUserBridges: false);
        var shown = Assert.Single(overlays.Where(o => o.Source == "event:memory-limit"));
        Assert.Contains(MemoryStopNotice.Text, System.Text.Json.JsonSerializer.Serialize(shown.Parts));
        Assert.Single(MemoryNotices(w));
    }
}

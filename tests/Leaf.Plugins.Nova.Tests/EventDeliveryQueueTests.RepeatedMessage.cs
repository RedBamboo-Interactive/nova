using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 2026-12-28 (582f3a8e): a phone kept a delivered message in its store and sent it again under the same key
/// a day later. Nova announced it as new, and only RedCompute's receipt, kept for 24 hours, had stopped a
/// second turn. Nova's own record of the message has no such limit.
/// </summary>
public sealed partial class EventDeliveryQueueTests
{
    private static async Task<World> AnsweredAsync()
    {
        var world = new World("session-1");
        world.Gateway.JudgesKeysByIntent = true;
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["owner_id"] = RecoveryOwner });
        world.Store.CreateDiscussion("Today", world.Store.AgentId.ToString(), new JsonObject
        {
            ["discussion_id"] = "live1234", ["app"] = "nova", ["type"] = "live", ["owner_id"] = RecoveryOwner,
        });
        var first = await SayAsync(world, world.Discussion(), NovaPageOf(RecoveryOwner, world.Discussion().Id));
        Assert.Equal(200, first.Status);
        Assert.False(IsRepeat(first.Body));
        Assert.Single(Announcements(world));
        await world.WaitUntilAsync(() => LiveNotes(world).Length == 1);
        Assert.Single(world.Gateway.Messages);
        return world;
    }

    private static bool IsRepeat(JsonElement body)
        => body.TryGetProperty("existing", out var existing) && existing.GetBoolean();

    /// <summary>What LIVE was told about: the event Heartbeat saw twice.</summary>
    private static DiscussionMessage[] LiveNotes(World world)
        => world.Stream.Snapshot().Where(r => r.DiscussionId != world.Entity.Id).ToArray();

    private static List<(string Name, JsonObject? Data)> Announcements(World world)
    {
        lock (world.Published) return world.Published.Where(e => e.Name == "discussion.user-message").ToList();
    }

    [Theory]
    [InlineData("receipt kept")]
    [InlineData("receipt gone")]
    [InlineData("nova restarted")]
    [InlineData("new session")]
    [InlineData("stopped")]
    [InlineData("archived")]
    [InlineData("update draining")]
    public async Task A_delivered_message_sent_again_starts_nothing_and_announces_nothing(string state)
    {
        using var world = await AnsweredAsync();
        using var restarted = state == "nova restarted" ? world.Restart() : null;
        var now = restarted ?? world;
        if (state != "receipt kept") world.Gateway.ForgetReceipts();
        switch (state)
        {
            case "new session": world.Store.SetSession("session-2"); break;
            case "stopped":
                world.Gateway.ResumeSessionSnapshot = StoppedSessionSnapshot(reason: "user_stopped", error: null);
                await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["status"] = DiscussionStatus.Stopped });
                break;
            case "archived":
                await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["status"] = DiscussionStatus.Archived });
                break;
            case "update draining": world.Gateway.MaintenanceDraining = true; break;
        }
        var before = now.Discussion();
        var requests = world.Gateway.Paths.Length;

        var again = await SayAsync(now, now.Discussion(), NovaPageOf(RecoveryOwner, before.Id));

        Assert.Single(world.Gateway.Messages); // no second turn
        await Task.Delay(50); // a LIVE note is posted without the request waiting for it
        Assert.Single(LiveNotes(world));
        Assert.Single(Announcements(world));
        if (restarted is not null) Assert.Empty(Announcements(restarted));
        Assert.Single(world.Stream.Snapshot(), r => r.DiscussionId == world.Entity.Id);
        Assert.Equal(requests, world.Gateway.Paths.Length); // RedCompute is not even asked
        Assert.Equal(before.Status, now.Discussion().Status);
        Assert.Equal(before.LastActivity, now.Discussion().LastActivity);
        Assert.Equal(200, again.Status);
        Assert.Equal("delivered", again.Body.GetProperty("disposition").GetString());
        Assert.Equal(FirstUid, again.Body.GetProperty("messageUid").GetString());
        Assert.True(IsRepeat(again.Body));
    }

    [Fact]
    public async Task A_repeat_is_recognised_behind_more_records_than_one_read_returns()
    {
        using var world = new World("session-1");
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["owner_id"] = RecoveryOwner });
        for (var i = 0; i < 1000; i++)
            await world.Stream.PostAsync(world.Entity.Id, "system", "note", new JsonObject { ["source"] = "event:insights" });
        var page = NovaPageOf(RecoveryOwner, world.Discussion().Id);
        await SayAsync(world, world.Discussion(), page);
        world.Gateway.ForgetReceipts();

        var again = await SayAsync(world, world.Discussion(), page);

        Assert.Single(world.Gateway.Messages);
        Assert.Equal(1001, world.Stream.Snapshot().Length);
        Assert.True(IsRepeat(again.Body));
    }

    /// <summary>A long discussion: written over the last days, nothing in the last hour.</summary>
    private static async Task<World> LongAsync(int records)
    {
        var world = new World("session-1");
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["owner_id"] = RecoveryOwner });
        for (var i = 0; i < records; i++)
        {
            world.Stream.WriteTime = DateTimeOffset.UtcNow.AddHours(-1).AddMinutes(i - records);
            await world.Stream.PostAsync(world.Entity.Id, "system", "note", new JsonObject { ["source"] = "event:insights" });
        }
        world.Stream.WriteTime = null;
        return world;
    }

    [Fact]
    public async Task A_message_sent_now_does_not_read_a_long_discussion()
    {
        using var world = await LongAsync(2500);
        world.Stream.RecordsRead = 0;

        var sent = await SayAsync(world, world.Discussion(), NovaPageOf(RecoveryOwner, world.Discussion().Id), age: TimeSpan.FromSeconds(1));

        Assert.Equal(200, sent.Status);
        Assert.False(IsRepeat(sent.Body));
        Assert.Single(world.Gateway.Messages);
        Assert.Equal(0, world.Stream.RecordsRead); // neither before the send nor when it is stored
    }

    [Theory]
    [InlineData(0)]
    [InlineData(2500)] // more than one read returns, all since the message
    public async Task A_repeat_from_yesterday_is_found_by_its_age(int since)
    {
        using var world = await LongAsync(1200);
        world.Gateway.JudgesKeysByIntent = true;
        var page = NovaPageOf(RecoveryOwner, world.Discussion().Id);
        world.Stream.WriteTime = DateTimeOffset.UtcNow.AddDays(-1);
        await SayAsync(world, world.Discussion(), page, age: TimeSpan.Zero);
        world.Stream.WriteTime = null;
        for (var i = 0; i < since; i++)
            await world.Stream.PostAsync(world.Entity.Id, "system", "note", new JsonObject { ["source"] = "event:insights" });
        world.Gateway.ForgetReceipts();

        // The phone's clock was put back by two minutes in between, so the age it reports is short.
        var again = await SayAsync(world, world.Discussion(), page, age: TimeSpan.FromDays(1) - TimeSpan.FromMinutes(2));

        Assert.True(IsRepeat(again.Body));
        Assert.Single(world.Gateway.Messages);
        Assert.Single(world.Stream.Snapshot(), r => r.Role == "user");
    }

    [Theory]
    [InlineData(null)]
    [InlineData(-1L)]
    [InlineData(long.MaxValue)]
    public void An_age_that_makes_no_sense_bounds_nothing(long? ageMs)
        => Assert.Null(DiscussionEndpoints.EarliestRecord(ageMs, DateTimeOffset.UtcNow));

    [Fact]
    public async Task Two_sends_of_one_message_in_flight_together_are_announced_once()
    {
        using var world = new World("session-1");
        world.Gateway.JudgesKeysByIntent = true;
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["owner_id"] = RecoveryOwner });
        world.Gateway.MessageGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var page = NovaPageOf(RecoveryOwner, world.Discussion().Id);

        var sends = new[] { SayAsync(world, world.Discussion(), page), SayAsync(world, world.Discussion(), page) };
        await world.WaitUntilAsync(() => world.Gateway.Paths.Count(path => path.EndsWith("/message")) == 2);
        world.Gateway.MessageGate.SetResult();
        var answers = await Task.WhenAll(sends);

        Assert.All(answers, answer => Assert.Equal(200, answer.Status));
        Assert.Single(world.Gateway.Messages);
        Assert.Single(Announcements(world));
        Assert.Single(answers, answer => IsRepeat(answer.Body));
    }

    [Fact]
    public async Task A_queued_message_sent_again_stays_one_queued_message()
    {
        using var world = new World("session-1");
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["owner_id"] = RecoveryOwner });
        world.Gateway.AdmitAsQueued = true;
        var page = NovaPageOf(RecoveryOwner, world.Discussion().Id);
        Assert.Equal(202, (await SayAsync(world, world.Discussion(), page)).Status);
        world.Gateway.ForgetReceipts();

        var again = await SayAsync(world, world.Discussion(), page);

        Assert.Equal(202, again.Status);
        Assert.Equal("queued", again.Body.GetProperty("disposition").GetString());
        Assert.Single(world.Gateway.Messages);
        Assert.Empty(Announcements(world));
        Assert.True(IsRepeat(again.Body));
    }

    [Fact]
    public async Task A_new_message_to_an_archived_discussion_is_still_refused()
    {
        using var world = await AnsweredAsync();
        await world.Discussions.PatchAsync(world.Entity.Id, new JsonObject { ["status"] = DiscussionStatus.Archived });

        var other = await SayAsync(world, world.Discussion(), NovaPageOf(RecoveryOwner, world.Discussion().Id), uid: "another");

        Assert.Equal(409, other.Status);
        Assert.Equal("closed", other.Body.GetProperty("error").GetString());
        Assert.Single(world.Gateway.Messages);
    }
}

using System.Text.Json;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// The deep session shadows a parallel-conversation call: it wakes on what the person says and on
// what the fast layer replies, steers new lines into its own running turn, and its note reaches the
// voice once as a hint.
public sealed partial class EventDeliveryQueueTests
{
    private const string TiredLine = "I am a bit tired tonight";

    private static Task HeardAsync(VoiceFixture fixture, string utteranceId, string content)
        => fixture.CallbackAsync("voice.speech.heard", new { utteranceId, content, offsetMs = 120 }, $"heard:{utteranceId}");

    private static Task DurableUserAsync(VoiceFixture fixture, string utteranceId, string content)
        => fixture.UtteranceAsync("user", content, $"voice:vs_1:{utteranceId}", $"user-{utteranceId}");

    private static Task FastReplyAsync(VoiceFixture fixture, string id, string content)
        => fixture.UtteranceAsync("assistant", content, $"voice:vs_1:{id}:assistant", $"reply-{id}");

    private static string FollowNumber(VoiceFixture fixture, int index)
        => fixture.Follows.ElementAt(index).Uid.Split(':')[2];

    private static JsonElement[] Updates(VoiceFixture fixture, string mode)
        => fixture.HistoryUpdates.Where(update => update.GetProperty("mode").GetString() == mode).ToArray();

    [Fact]
    public async Task A_heard_line_wakes_the_deep_session_at_once_and_is_not_counted_again_when_its_row_lands()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();

        await HeardAsync(fixture, "u1", TiredLine);
        // No coalescing delay: the follow is admitted well inside the old three seconds.
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        var first = fixture.Follows.Single();
        Assert.Contains("<voice-heard-now>", first.Content);
        Assert.Contains(TiredLine, first.Content);
        Assert.Matches(@"^voice-follow:vs_1:\d+$", first.Uid);

        await HeardAsync(fixture, "u1", TiredLine); // a repeated notification is not a second line
        fixture.SnapshotStatus = "Active";
        await DurableUserAsync(fixture, "u1", TiredLine);
        await FastReplyAsync(fixture, "r1", "Sounds like it has been a long year.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);

        var steer = fixture.Steers.Single();
        Assert.Contains("Sounds like it has been a long year.", steer.Content);
        Assert.DoesNotContain(TiredLine, steer.Content);
        Assert.Single(fixture.Follows);
    }

    [Fact]
    public async Task A_fast_reply_wakes_the_deep_session_at_once_and_a_busy_follow_turn_is_steered_not_restarted()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();

        await DurableUserAsync(fixture, "u1", TiredLine);
        await FastReplyAsync(fixture, "r1", "Long day?");
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        Assert.Contains("Long day?", fixture.Follows.Single().Content);
        Assert.DoesNotContain("<voice-heard-now>", fixture.Follows.Single().Content);

        fixture.SnapshotStatus = "Active";
        await DurableUserAsync(fixture, "u2", "What has it been?");
        await FastReplyAsync(fixture, "r2", "I do not know.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);

        var steer = fixture.Steers.Single();
        Assert.Equal(fixture.Follows.Single().Uid, steer.Expected);
        Assert.Contains("What has it been?", steer.Content);
        Assert.Contains("I do not know.", steer.Content);
        Assert.DoesNotContain("Long day?", steer.Content);
        Assert.Single(fixture.Follows);
    }

    [Fact]
    public async Task A_refused_steer_is_not_left_queued_and_the_lines_reach_the_next_follow_turn()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle", RefuseSteers = true };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", TiredLine);
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);

        fixture.SnapshotStatus = "Active";
        await FastReplyAsync(fixture, "r1", "Sounds like it has been a long year.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty && !fixture.SteerInterrupts.IsEmpty);
        Assert.Single(fixture.Follows); // nothing was sent while the turn ran

        // The running turn ends: the same lines are delivered, once, in a new turn.
        fixture.FollowReplies[FollowNumber(fixture, 0)] = "<nova-no-reply/>";
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 2);
        var second = fixture.Follows.ElementAt(1).Content;
        Assert.Contains("Sounds like it has been a long year.", second);
        Assert.DoesNotContain(TiredLine, second);
    }

    [Fact]
    public async Task A_merged_durable_row_does_not_repeat_the_heard_lines_it_contains()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", TiredLine);
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);

        fixture.SnapshotStatus = "Active";
        await DurableUserAsync(fixture, "u1-merged", $"{TiredLine}, honestly.");
        await FastReplyAsync(fixture, "r1", "Rest well.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);

        Assert.DoesNotContain("honestly", fixture.Steers.Single().Content);
        Assert.Contains("Rest well.", fixture.Steers.Single().Content);
    }

    [Fact]
    public async Task A_fast_reply_that_quotes_a_sent_heard_line_still_reaches_the_deep_session()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        const string said = "I was improving the water heater";
        await HeardAsync(fixture, "u1", said);
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);

        fixture.SnapshotStatus = "Active";
        await DurableUserAsync(fixture, "u1", said);
        await FastReplyAsync(fixture, "r1", $"You were improving the water heater, right? {said}.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);
        Assert.Contains("You were improving the water heater, right?", fixture.Steers.First().Content);

        // And it is not filtered out of later batches either.
        fixture.RefuseSteers = true;
        await FastReplyAsync(fixture, "r2", "A second reply.");
        fixture.FollowReplies[FollowNumber(fixture, 0)] = NovaNoReply.Marker;
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 2);
        Assert.Contains("A second reply.", fixture.Follows.ElementAt(1).Content);
    }

    [Fact]
    public async Task A_short_heard_line_is_not_reconciled_by_a_different_row_that_contains_it()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", "Yes.");
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);

        fixture.SnapshotStatus = "Active";
        await DurableUserAsync(fixture, "other", "Yes. I think we should move the meeting.");
        await FastReplyAsync(fixture, "r1", "Moving it sounds fine.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);

        Assert.Contains("move the meeting", fixture.Steers.Single().Content);
    }

    [Fact]
    public async Task A_labelled_heard_line_reconciles_with_its_merged_durable_row()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await fixture.CallbackAsync("voice.speech.heard",
            new { utteranceId = "u1", content = TiredLine, speaker = new { name = "Sam" } }, "heard:u1");
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        Assert.Contains("[Sam] " + TiredLine, fixture.Follows.Single().Content);

        fixture.SnapshotStatus = "Active";
        await fixture.UtteranceAsync("user", $"{TiredLine}, honestly.", "voice:vs_1:merged", "user-merged");
        // The room payload labels the durable row too.
        await FastReplyAsync(fixture, "r1", "Rest well.");
        await fixture.World.WaitUntilAsync(() => !fixture.Steers.IsEmpty);

        Assert.DoesNotContain("honestly", fixture.Steers.Single().Content);
    }

    [Fact]
    public async Task A_heard_notification_that_trails_its_durable_row_starts_nothing()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await DurableUserAsync(fixture, "u1", TiredLine);
        await HeardAsync(fixture, "u1", TiredLine);

        await Task.Delay(400);
        Assert.Empty(fixture.Follows);
    }

    [Fact]
    public async Task A_running_delegation_defers_conversation_lines_until_it_settles()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await fixture.DelegateAsync("a", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("a"));

        await HeardAsync(fixture, "u1", TiredLine);
        await Task.Delay(500);
        Assert.Empty(fixture.Follows);
        Assert.Empty(fixture.Steers); // never steered into the task's turn

        fixture.Settle("a", "assistant-a", content: "Settings verified.");
        fixture.Notify("a");
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        Assert.Contains(TiredLine, fixture.Follows.Single().Content);
    }

    [Fact]
    public async Task A_follow_reply_reaches_the_voice_once_as_a_hint_and_is_never_spoken()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", TiredLine);
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        var number = FollowNumber(fixture, 0);
        var followUid = fixture.Follows.Single().Uid;
        const string note = "He has had a heavy year: the move in March and the new job.";

        // The settled snapshot arrives before the follow's answer is claimed.
        fixture.Transcript =
        [
            Row(1, "user", "hidden prompt", followUid),
            Row(2, "assistant", note, $"reply-{number}", followUid, "final_answer"),
        ];
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);

        fixture.FollowReplies[number] = note;
        await fixture.World.WaitUntilAsync(() => !Updates(fixture, "hint").Length.Equals(0));
        await fixture.ReconcileAsync();
        await Task.Delay(200);

        var hint = Assert.Single(fixture.HistoryUpdates);
        Assert.Equal("hint", hint.GetProperty("mode").GetString());
        Assert.Equal($"hint:{followUid}", hint.GetProperty("updateId").GetString());
        Assert.Equal(note, hint.GetProperty("content").GetString());
    }

    [Fact]
    public async Task A_follow_that_answers_with_the_no_reply_marker_delivers_nothing()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", "Hello");
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        fixture.FollowReplies[FollowNumber(fixture, 0)] = NovaNoReply.Marker;
        fixture.Transcript = [Row(1, "assistant", "Nothing to add.", "reply-silent", fixture.Follows.Single().Uid, "final_answer")];
        await Task.Delay(1500);
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);
    }

    [Fact]
    public async Task Tool_steps_of_a_follow_turn_are_forwarded_as_activity()
    {
        using var fixture = new VoiceFixture(parallel: true) { SnapshotStatus = "Idle" };
        await fixture.StartAsync();
        await HeardAsync(fixture, "u1", TiredLine);
        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        var followUid = fixture.Follows.Single().Uid;

        fixture.Transcript =
        [
            new() { Id = 9, Sequence = 9, Role = "assistant", EventType = "tool_use", ToolName = "Read",
                ToolInput = "{\"description\":\"today's discussion\",\"file_path\":\"C:/secret/path\"}",
                TurnId = followUid, MessageUid = "tool-1", Timestamp = DateTime.UnixEpoch },
        ];
        await fixture.World.WaitUntilAsync(() => Updates(fixture, "activity").Length == 1);

        var activity = Updates(fixture, "activity").Single();
        Assert.Equal("Using Read: today's discussion", activity.GetProperty("content").GetString());
        Assert.StartsWith($"activity:{followUid}:", activity.GetProperty("updateId").GetString());
    }

    [Fact]
    public async Task Calls_without_a_parallel_fast_layer_keep_the_delayed_settled_follow()
    {
        using var fixture = new VoiceFixture { SnapshotStatus = "Idle" };
        await fixture.StartAsync();

        await HeardAsync(fixture, "u1", TiredLine); // advisory signal of a parallel call only
        await DurableUserAsync(fixture, "u1", TiredLine);
        await FastReplyAsync(fixture, "r1", "Long day?");
        await Task.Delay(1000);
        Assert.Empty(fixture.Follows); // still coalescing for three seconds

        await fixture.World.WaitUntilAsync(() => fixture.Follows.Count == 1);
        var content = fixture.Follows.Single().Content;
        Assert.DoesNotContain("<voice-heard-now>", content);
        Assert.Contains("Ordinary small talk requires no reply", content);
        Assert.Empty(fixture.Steers);
    }
}

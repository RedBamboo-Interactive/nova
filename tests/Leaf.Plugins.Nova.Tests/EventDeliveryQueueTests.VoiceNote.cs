using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// A spoken request is answered by the final of its own turn, whatever input joined that turn
// (Chat Stability Journal, 2026-12-29 · 9e079b64). Claude sessions: rows carry no turn id, so
// RedCompute's queue receipt decides which rows belong to the turn.
public sealed partial class EventDeliveryQueueTests
{
    private static SessionMessage Tool(long sequence, string uid)
        => new() { Id = sequence, Sequence = sequence, Role = "assistant", EventType = "tool_use", ToolName = "Bash",
            MessageUid = uid, Epoch = "test-epoch", Timestamp = DateTime.UnixEpoch.AddSeconds(sequence) };

    private static VoiceFixture LegacyVoice() => new(supportsExactTurnResults: false, supportsDelegationCancellation: false);

    private static async Task<VoiceFixture> StartLegacyAsync(string id)
    {
        var fixture = LegacyVoice();
        await fixture.StartAsync();
        await fixture.DelegateAsync(id, "Wake me in an hour");
        fixture.QueueTurns[Prompt(id)] = VoiceFixture.LegacyTurn(id);
        // First settled snapshot only sets the forwarder's baseline.
        fixture.Transcript = [Row(1, "user", "Wake me in an hour", Prompt(id))];
        await fixture.ReconcileAsync();
        return fixture;
    }

    [Fact]
    public async Task A_note_that_joined_the_voice_turn_does_not_hide_its_final()
    {
        using var fixture = await StartLegacyAsync("note");
        fixture.QueueTurns["note-1"] = VoiceFixture.LegacyTurn("note"); // steer-current: same turn
        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("note")),
            Tool(2, "turn-a"), Tool(3, "turn-a"),
            Row(4, "user", "Heartbeat note", "note-1"),
            Tool(5, "turn-a"), Tool(6, "turn-a"),
            Row(7, "assistant", "Done. I will wake you at 20:50.", "turn-a", phase: "final_answer"),
        ];
        // The turn is still running: nothing is said, and the forwarder leaves the turn to the delegation.
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);

        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await fixture.ReconcileAsync();
        await Task.Delay(700);
        Assert.Equal(("note", "commentary", "Done. I will wake you at 20:50."),
            Assert.Single(fixture.Updates, update => update.Kind == "commentary"));
        Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("result:"));
        Assert.Empty(fixture.HistoryUpdates); // the forwarder does not speak the answer a second time
    }

    [Fact]
    public async Task Without_a_note_the_final_is_spoken_once_as_before()
    {
        using var fixture = await StartLegacyAsync("plain");
        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("plain")),
            Tool(2, "turn-a"),
            Row(3, "assistant", "I'll check.", "turn-a", phase: "commentary"),
            Row(4, "assistant", "Done.", "turn-a", phase: "final_answer"),
        ];
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await fixture.ReconcileAsync();
        Assert.Equal(("plain", "commentary", "Done."), Assert.Single(fixture.Updates, update => update.Kind == "commentary"));
        Assert.Empty(fixture.HistoryUpdates);
    }

    [Fact]
    public async Task A_later_turns_final_is_never_the_answer()
    {
        using var fixture = await StartLegacyAsync("later");
        fixture.QueueTurns["typed"] = "another-turn"; // a separate input, its own turn
        fixture.LegacyTurnEnded = true;
        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("later")),
            Tool(2, "turn-a"),
            Row(3, "user", "Something typed later", "typed"),
            Row(4, "assistant", "The later turn's answer.", "turn-b", phase: "final_answer"),
        ];
        var reads = fixture.LegacyReceiptReads.Count;
        await fixture.World.WaitUntilAsync(() => fixture.LegacyReceiptReads.Count >= reads + 3);
        Assert.DoesNotContain(fixture.Updates, update => update.Kind is "commentary" or "failed");

        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("later")),
            Tool(2, "turn-a"),
            Row(3, "assistant", "Its own answer.", "turn-a", phase: "final_answer"),
            Row(4, "user", "Something typed later", "typed"),
            Row(5, "assistant", "The later turn's answer.", "turn-b", phase: "final_answer"),
        ];
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        Assert.Equal("Its own answer.", Assert.Single(fixture.Updates, update => update.Kind == "commentary").Content);
    }

    [Theory]
    [InlineData("interrupted", "delivered")]
    [InlineData("stopped", "delivered")]
    [InlineData("completed", "cancelled")]
    public async Task Cancelled_work_stays_silent(string outcome, string queueState)
    {
        using var fixture = await StartLegacyAsync("cancel");
        fixture.LegacyOutcome = outcome;
        fixture.LegacyQueueState = queueState;
        fixture.LegacyTurnEnded = true;
        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("cancel")),
            Row(2, "assistant", "Partial answer.", "turn-a", phase: "final_answer"),
        ];
        await fixture.World.WaitUntilAsync(() => !fixture.LegacyReceiptReads.IsEmpty);
        await Task.Delay(1200);
        Assert.DoesNotContain(fixture.Updates, update => update.Kind is "commentary" or "failed");
    }
}

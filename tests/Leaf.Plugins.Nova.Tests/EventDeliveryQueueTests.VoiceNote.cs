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

    // The incident's shape (session 80453662b4b9, sequences 2689-2844): rows carry no turn id, and a user
    // row ends the current assistant uid on Claude, so the final after the note has its own uid.
    private static SessionMessage[] NoteTurn(string id) =>
    [
        Row(1, "user", "Wake me in an hour", Prompt(id)),
        Tool(2, "uid-before-note"), Tool(3, "uid-before-note"),
        Row(4, "user", "Heartbeat note", "note-1"),
        Tool(5, "uid-after-note"), Tool(6, "uid-after-note"),
        Row(7, "assistant", "Done. I will wake you at 20:50.", "uid-after-note", phase: "final_answer"),
    ];

    private static int Spoken(VoiceFixture fixture)
        => fixture.Updates.Count(update => update.Kind == "commentary") + fixture.HistoryUpdates.Count(update =>
            update.GetProperty("mode").GetString() == "speak");

    [Fact]
    public async Task A_note_that_joined_the_voice_turn_does_not_hide_its_final()
    {
        using var fixture = await StartLegacyAsync("note");
        fixture.QueueTurns["note-1"] = VoiceFixture.LegacyTurn("note"); // steer-current: same turn
        fixture.Transcript = NoteTurn("note");
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await Task.Delay(700);
        Assert.Equal(("note", "commentary", "Done. I will wake you at 20:50."),
            Assert.Single(fixture.Updates, update => update.Kind == "commentary"));
        Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("result:"));
    }

    [Fact]
    public async Task The_forwarder_settling_first_does_not_speak_the_answer_the_delegation_will_give()
    {
        using var fixture = await StartLegacyAsync("first");
        fixture.QueueTurns["note-1"] = VoiceFixture.LegacyTurn("first");
        fixture.Transcript = NoteTurn("first");
        // Compute's session is Idle for the page the forwarder reads, but the delegation's receipt
        // does not show the turn over yet: the forwarder settles first.
        fixture.LegacyTurnEnded = false;
        await fixture.ReconcileAsync();
        await fixture.ReconcileAsync();
        Assert.Equal(0, Spoken(fixture));

        fixture.LegacyTurnEnded = true;
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await Task.Delay(700);
        await fixture.ReconcileAsync();
        Assert.Equal(1, Spoken(fixture));
        Assert.Equal("Done. I will wake you at 20:50.", Assert.Single(fixture.Updates, update => update.Kind == "commentary").Content);
    }

    [Fact]
    public async Task The_delegation_answering_first_leaves_nothing_for_the_forwarder_to_speak()
    {
        using var fixture = await StartLegacyAsync("second");
        fixture.QueueTurns["note-1"] = VoiceFixture.LegacyTurn("second");
        fixture.Transcript = NoteTurn("second");
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await Task.Delay(700);
        await fixture.ReconcileAsync();
        await fixture.ReconcileAsync();
        Assert.Equal(1, Spoken(fixture));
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

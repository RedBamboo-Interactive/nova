using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// On a Leaf Voice call whose session has no exact turn results (Claude), the session itself is the voice: what it
// writes before a tool call is sent as "spoken" as soon as it settles, and the result never repeats it.
public sealed partial class EventDeliveryQueueTests
{
    private static SessionMessage Said(long sequence, string content, string uid = "turn-a")
        => Row(sequence, "assistant", content, uid, phase: "commentary");

    private static SessionMessage Final(long sequence, string content, string uid = "turn-a")
        => Row(sequence, "assistant", content, uid, phase: "final_answer");

    private static (string Kind, string Content)[] Said(VoiceFixture fixture)
        => fixture.Updates.Where(update => update.Kind != "thinking").Select(update => (update.Kind, update.Content)).ToArray();

    private static async Task SettleAsync(VoiceFixture fixture, params SessionMessage[] rows)
    {
        fixture.Transcript = rows;
        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.UpdateAttempts.Any(id => id.StartsWith("result:")));
        // The settled forwarder, before and after the delegation is retired.
        await fixture.ReconcileAsync();
        await Task.Delay(700);
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);
        Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("result:"));
    }

    [Fact]
    public async Task Words_before_a_tool_are_spoken_while_the_turn_works_and_the_final_does_not_repeat_them()
    {
        using var fixture = await StartLegacyAsync("one");
        var prompt = Row(1, "user", "Wake me in an hour", Prompt("one"));
        fixture.Transcript = [prompt, Said(2, "[chuckles] Hang on, let me look."), Tool(3, "turn-a")];
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "spoken"));
        await Task.Delay(1200); // later polls see the same row
        Assert.Equal([("spoken", "[chuckles] Hang on, let me look.")], Said(fixture));
        Assert.Equal("spoken:vs_1:one:2", Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("spoken:")));

        await SettleAsync(fixture, [.. fixture.Transcript, Final(4, "Found it.")]);
        Assert.Equal([("spoken", "[chuckles] Hang on, let me look."), ("commentary", "Found it.")], Said(fixture));
        var (sent, displayed) = fixture.Admitted["one"];
        Assert.Contains("This is a live phone call.", sent);
        Assert.Equal("Wake me in an hour", displayed);
        Assert.DoesNotContain("live phone call", ConversationExporter.StripInjectedTags(sent));
    }

    [Fact]
    public async Task Two_interims_and_a_final_that_settle_together_are_sent_in_order()
    {
        using var fixture = await StartLegacyAsync("two");
        var subagent = Said(4, "Subagent text.");
        subagent.ParentToolUseId = "task-1";
        await SettleAsync(fixture, Row(1, "user", "Wake me in an hour", Prompt("two")),
            Said(2, "Let me see."), Tool(3, "turn-a"), subagent, Said(5, "Hm, one more."), Tool(6, "turn-a"), Final(7, "Done."));
        Assert.Equal([("spoken", "Let me see."), ("spoken", "Hm, one more."), ("commentary", "Done.")], Said(fixture));
    }

    [Fact]
    public async Task A_final_alone_is_one_unchanged_request()
    {
        using var fixture = await StartLegacyAsync("alone");
        await SettleAsync(fixture, Row(1, "user", "Wake me in an hour", Prompt("alone")), Final(2, "[quietly] Sure."));
        Assert.Equal([("commentary", "[quietly] Sure.")], Said(fixture));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_note_between_the_interim_and_the_final_repeats_nothing(bool forwarderFirst)
    {
        using var fixture = await StartLegacyAsync("joined");
        fixture.QueueTurns["note-1"] = VoiceFixture.LegacyTurn("joined");
        fixture.Transcript =
        [
            Row(1, "user", "Wake me in an hour", Prompt("joined")), Said(2, "One second.", "before"), Tool(3, "before"),
            Row(4, "user", "Heartbeat note", "note-1"), Said(5, "Nearly there.", "after"), Tool(6, "after"),
        ];
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Count(update => update.Kind == "spoken") == 2);
        fixture.LegacyTurnEnded = !forwarderFirst;
        fixture.Transcript = [.. fixture.Transcript, Final(7, "Done.", "after")];
        if (forwarderFirst)
        {
            await fixture.ReconcileAsync();
            Assert.Empty(fixture.HistoryUpdates);
            fixture.LegacyTurnEnded = true;
        }
        await SettleAsync(fixture, fixture.Transcript);
        Assert.Equal([("spoken", "One second."), ("spoken", "Nearly there."), ("commentary", "Done.")], Said(fixture));
    }

    [Theory]
    [InlineData("completed", true)]
    [InlineData("completed", false)]
    [InlineData("interrupted", true)]
    [InlineData("failed", true)]
    public async Task A_turn_that_ends_with_nothing_new_repeats_nothing(string outcome, bool silentMarker)
    {
        using var fixture = await StartLegacyAsync("nothing");
        fixture.Transcript = [Row(1, "user", "Wake me in an hour", Prompt("nothing")), Said(2, "Okay, on it."), Tool(3, "turn-a")];
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "spoken"));
        fixture.LegacyOutcome = outcome;
        if (silentMarker) fixture.Transcript = [.. fixture.Transcript, Final(4, NovaNoReply.Marker)];
        fixture.SnapshotStatus = "Idle";
        await Task.Delay(1500);
        await fixture.ReconcileAsync();

        Assert.Equal(("spoken", "Okay, on it."), Said(fixture)[0]);
        var rest = Said(fixture)[1..];
        if (outcome == "completed")
            Assert.Equal([("commentary", VoiceSessionService.NothingNewMarker)], rest);
        else if (outcome == "interrupted") Assert.Empty(rest);
        else Assert.Equal("failed", Assert.Single(rest).Kind);
        Assert.Empty(fixture.HistoryUpdates);
        Assert.DoesNotContain(fixture.World.Stream.Snapshot(), message => message.Content.Contains("leaf-voice-nothing-new"));
    }

    [Theory]
    [InlineData("interrupted", "delivered")]
    [InlineData("completed", "cancelled")]
    public async Task A_cancelled_turn_says_no_interim_words(string outcome, string queueState)
    {
        using var fixture = await StartLegacyAsync("stopped");
        (fixture.LegacyOutcome, fixture.LegacyQueueState, fixture.LegacyTurnEnded) = (outcome, queueState, true);
        fixture.Transcript = [Row(1, "user", "Wake me in an hour", Prompt("stopped")), Said(2, "Let me see."), Tool(3, "turn-a")];
        await Task.Delay(1500);
        Assert.Empty(Said(fixture));
    }

    [Fact]
    public async Task A_refused_interim_is_tried_once_and_the_result_is_the_whole_answer()
    {
        using var fixture = await StartLegacyAsync("refused");
        fixture.RefuseSpoken = true;
        await SettleAsync(fixture, Row(1, "user", "Wake me in an hour", Prompt("refused")),
            Said(2, "Let me see."), Tool(3, "turn-a"), Said(4, "One more."), Tool(5, "turn-a"), Final(6, "Done."));
        Assert.Equal([("commentary", "Done.")], Said(fixture));
        Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("spoken:"));
    }

    [Fact]
    public async Task Exact_turn_sessions_get_neither_the_instructions_nor_spoken_updates()
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("codex", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("codex"));
        Assert.DoesNotContain("voice-live-call", fixture.Admitted["codex"].Content);
        fixture.Transcript = [Row(1, "user", "Check my settings", Prompt("codex")), Said(2, "I'll check."), Final(3, "Verified.")];
        fixture.Settle("codex", "turn-a", content: "Verified.");
        fixture.Notify("codex");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        Assert.Equal([("commentary", "Verified.")], Said(fixture));
    }
}

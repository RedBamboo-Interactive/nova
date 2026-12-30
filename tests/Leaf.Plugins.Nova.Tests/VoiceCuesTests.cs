using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class VoiceCuesTests
{
    private const string Prompt = "voice:vs_1:deleg_1:user";

    [Theory]
    [InlineData("[chuckles] Okay, yeah.", "Okay, yeah.")]
    [InlineData("Well [sighs] okay [laughs].", "Well okay.")]
    [InlineData("[laughs] [clicks tongue] Right.\n\n[quietly] Yes.", "Right.\n\nYes.")]
    [InlineData("[rit doucement]\n\nD'accord.", "D'accord.")]
    [InlineData("[chuckles]", "")]
    [InlineData("See [the page](https://x.y) and [1] and [a, b].", "See [the page](https://x.y) and [1] and [a, b].")]
    [InlineData("- [x] done\n- [ ] open", "- [x] done\n- [ ] open")]
    [InlineData("Use `items[index]`.\n```\na[key] = 1\n```", "Use `items[index]`.\n```\na[key] = 1\n```")]
    public void Cues_are_removed_and_other_brackets_stay(string written, string shown)
        => Assert.Equal(shown, VoiceCues.Strip(written));

    [Fact]
    public void Only_voice_turns_lose_their_cues_and_the_record_keeps_them()
    {
        SessionMessage[] rows =
        [
            Row(1, "assistant", "[x] before", "text-1", "final_answer"),
            Row(2, "user", "Hi [there]", Prompt),
            Row(3, "assistant", "[sighs] One second.", "a", "commentary"),
            Row(4, "user", "<nova-event source=\"heartbeat\">Note</nova-event>", "note"),
            Row(5, "assistant", "[laughs] Done.", "b", "final_answer"),
            Row(6, "user", "<nova-event source=\"heartbeat\">Later</nova-event>", "note-2"),
            Row(7, "assistant", "[x] event turn", "c", "final_answer"),
            Row(8, "user", "Typed", "typed"),
            Row(9, "assistant", "[x] typed turn", "d", "final_answer"),
        ];
        Assert.Equal(["[x] before", "Hi [there]", "One second.", rows[3].Content, "Done.", rows[5].Content,
            "[x] event turn", "Typed", "[x] typed turn"], VoiceCues.HideInVoiceTurns(rows).Select(row => row.Content));
        Assert.Equal("[laughs] Done.", rows[4].Content);

        var history = VoiceSessionService.BuildInitialHistory(new("Idle", null, null, [.. rows]));
        Assert.Contains(history, turn => turn.Content == "Done.");
        Assert.Contains(history, turn => turn.Content == "[x] typed turn");
        Assert.Contains(ConversationExporter.CollapseMessages([.. rows]), row => row.Content == "One second.");
    }

    [Fact]
    public void A_reply_that_is_only_a_cue_is_nothing_unread()
        => Assert.Equal("a", ConversationUnread.FindLatestAssistantUid(
        [
            Row(1, "user", "Hi", Prompt), Row(2, "assistant", "Hello.", "a", "final_answer"),
            Row(3, "user", "Hm", "voice:vs_1:deleg_2:user"), Row(4, "assistant", "[chuckles]", "b", "final_answer"),
        ], new HashSet<string>()));

    private static SessionMessage Row(long sequence, string role, string content, string uid, string? phase = null)
        => new() { Id = sequence, Sequence = sequence, Role = role, EventType = "text", Content = content, MessageUid = uid,
            Phase = phase, Epoch = "e", Timestamp = DateTime.UnixEpoch.AddSeconds(sequence) };
}

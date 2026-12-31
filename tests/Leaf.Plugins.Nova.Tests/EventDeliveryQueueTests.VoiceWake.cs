using System.Text.Json.Nodes;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// A voice call on a discussion whose session is stopped: the call wakes it as it opens, a question wakes it when it
// stopped since, and a session that cannot be woken is said out loud (Chat Stability Journal, 2026-12-31 · 3ddc068c).
public sealed partial class EventDeliveryQueueTests
{
    private const string CannotWake = "I couldn't wake this session, so I can't answer you right now.";

    // How a call reaches its session: Codex (exact results), Codex beside a fast layer, and Claude.
    public enum CallKind { Exact, Parallel, Legacy }

    private static VoiceFixture CallOn(CallKind kind, string status, string? stopReason)
    {
        var exact = kind != CallKind.Legacy;
        return new VoiceFixture(supportsExactTurnResults: exact, supportsDelegationCancellation: exact,
            parallel: kind == CallKind.Parallel) { SnapshotStatus = status, SnapshotStopReason = stopReason };
    }

    // The work of a parallel call is an internal input, which is a send of its own in Nova.
    private static Task AskAsync(VoiceFixture fixture, CallKind kind, string id)
        => kind == CallKind.Parallel
            ? fixture.CallbackAsync("voice.delegation.created",
                new { delegationId = id, content = "What time is it?", utteranceId = $"utt-{id}" }, $"start-{id}")
            : fixture.DelegateAsync(id, "What time is it?");

    private static Task AdmittedAsync(VoiceFixture fixture, string id)
        => fixture.World.WaitUntilAsync(() => fixture.Admitted.ContainsKey(id));

    [Theory]
    [InlineData(CallKind.Exact, "user_stopped")]
    [InlineData(CallKind.Parallel, "user_stopped")]
    [InlineData(CallKind.Legacy, "user_stopped")]
    [InlineData(CallKind.Legacy, "idle_timeout")]
    public async Task A_call_on_a_stopped_session_wakes_it_as_it_opens(CallKind kind, string stopReason)
    {
        using var fixture = CallOn(kind, "Stopped", stopReason);
        await fixture.World.Discussions.PatchAsync(fixture.World.Entity.Id, new JsonObject { ["status"] = DiscussionStatus.Stopped });

        await fixture.StartAsync();
        await fixture.World.WaitUntilAsync(() => fixture.Resumes == 1 && fixture.World.Discussion().Status == DiscussionStatus.Idle);
        Assert.Empty(fixture.Admitted); // nobody has asked anything yet

        await AskAsync(fixture, kind, "one");
        await AdmittedAsync(fixture, "one");
        Assert.Equal(1, fixture.Resumes);
        Assert.DoesNotContain(fixture.Updates, update => update.Content == CannotWake);
    }

    [Fact]
    public async Task A_question_asked_while_the_session_wakes_waits_for_it_and_is_answered()
    {
        using var fixture = CallOn(CallKind.Legacy, "Stopped", "user_stopped");
        fixture.ResumeGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        await fixture.StartAsync(); // the call connects without waiting for the session
        await AskAsync(fixture, CallKind.Legacy, "one");
        await Task.Delay(200);
        Assert.Empty(fixture.Admitted);

        fixture.ResumeGate.SetResult();
        await AdmittedAsync(fixture, "one");
        Assert.Equal(1, fixture.Resumes);
        await SettleAsync(fixture, Row(1, "user", "What time is it?", Prompt("one")), Final(2, "Half past seven."));
        Assert.Equal([("commentary", "Half past seven.")], Said(fixture));
    }

    [Theory]
    [InlineData(CallKind.Exact)]
    [InlineData(CallKind.Parallel)]
    [InlineData(CallKind.Legacy)]
    public async Task A_running_session_is_never_resumed_and_one_that_stops_during_the_call_is_woken_by_the_next_question(CallKind kind)
    {
        using var fixture = CallOn(kind, "Idle", null);
        await fixture.StartAsync();
        await AskAsync(fixture, kind, "one");
        await AdmittedAsync(fixture, "one");
        Assert.Equal(0, fixture.Resumes);

        fixture.SnapshotStopReason = "user_stopped";
        fixture.SnapshotStatus = "Stopped";
        await AskAsync(fixture, kind, "two");
        await AdmittedAsync(fixture, "two");
        Assert.Equal(1, fixture.Resumes);
    }

    [Theory]
    [InlineData(CallKind.Exact)]
    [InlineData(CallKind.Parallel)]
    [InlineData(CallKind.Legacy)]
    public async Task A_session_that_cannot_be_woken_is_said_on_the_call_and_the_next_question_tries_again(CallKind kind)
    {
        using var fixture = CallOn(kind, "Stopped", "project_path_missing");
        fixture.RefuseResume = true;
        await fixture.StartAsync();
        await AskAsync(fixture, kind, "one");
        await fixture.World.WaitUntilAsync(() => !fixture.Updates.IsEmpty);
        // "commentary" is spoken. "failed" would only show a notice.
        Assert.Equal(("one", "commentary", CannotWake), Assert.Single(fixture.Updates));
        Assert.Empty(fixture.Admitted);

        fixture.RefuseResume = false;
        await AskAsync(fixture, kind, "two");
        await AdmittedAsync(fixture, "two");
    }

    [Fact]
    public async Task A_resume_refused_because_something_else_woke_the_session_is_not_a_failure()
    {
        using var fixture = CallOn(CallKind.Legacy, "Idle", null);
        await fixture.StartAsync();
        fixture.SnapshotStatus = "Stopped";
        fixture.RefuseResume = true;
        fixture.ResumeGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        await AskAsync(fixture, CallKind.Legacy, "one");
        await fixture.World.WaitUntilAsync(() => fixture.Resumes == 1);
        fixture.SnapshotStatus = "Idle";
        fixture.ResumeGate.SetResult();
        await AdmittedAsync(fixture, "one");
        Assert.DoesNotContain(fixture.Updates, update => update.Content == CannotWake);
    }
}

using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 2026-12-02 (229b8874): what a person's message does to a discussion whose session the kernel stopped for
/// memory (or that was stopped by the person), when it is sent without a resume before it. Helpers are in
/// <c>EventDeliveryQueueTests.MemoryStop.cs</c>.
/// </summary>
public sealed partial class EventDeliveryQueueTests
{
    // 2026-12-02: a bare POST /message to the stopped discussion (no resume before it) was answered 202
    // "queued" and no reply ever came. RedCompute admits unconditionally and delivers only to a session it
    // can resume on its own; Nova now says so instead.
    [Fact]
    public async Task A_bare_message_to_a_session_stopped_for_memory_is_refused_and_says_why_in_the_discussion()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.AdmitAsQueued = true; // what RedCompute would have answered: accepted, queued

        var outcome = await w.SendAsync("Are you still there?");

        Assert.False(outcome.Success);
        Assert.Equal(MessagePipeline.SessionStoppedCode, outcome.ErrorCode);
        Assert.Contains(MemorySentence, outcome.ErrorMessage);
        Assert.Contains("Your message was not delivered. Send a message in the chat to continue the discussion.", outcome.ErrorMessage);
        Assert.DoesNotContain("esume", outcome.ErrorMessage); // there is no resume control to point at
        // Nothing was admitted, no message of the person's is left looking sent, nothing resumed.
        Assert.Empty(w.Gateway.Messages);
        Assert.DoesNotContain(w.Gateway.Paths, path => path.Contains("/resume"));
        Assert.DoesNotContain(w.Stream.Snapshot(), r => r.Metadata["source"]?.GetValue<string>() is "user-message" or "queued-user-message");
        // A second refused send says the same and still writes nothing into the discussion.
        var again = await w.SendAsync("Hello?");
        Assert.Equal(MessagePipeline.SessionStoppedCode, again.ErrorCode);
        Assert.Empty(w.Gateway.Messages);
        Assert.Equal(DiscussionStatus.Stopped, w.Discussion().Status);
    }

    [Fact]
    public async Task A_bare_message_to_a_user_stopped_session_is_refused_without_a_memory_notice()
    {
        using var w = await StoppedForMemoryAsync(reason: "user_stopped", error: null);
        w.Gateway.AdmitAsQueued = true;

        var outcome = await w.SendAsync("Hello");

        // Was 202 queued: the widened refusal covers every stop RedCompute does not resume from on its own.
        Assert.False(outcome.Success);
        Assert.Equal(MessagePipeline.SessionStoppedCode, outcome.ErrorCode);
        Assert.Contains("This session was stopped.", outcome.ErrorMessage);
        Assert.Empty(w.Gateway.Messages);
    }

    // 2026-12-02 (small server): Nova stores "stopped" on a discussion when something reads it, not when the
    // session stops. A bare sender, or a page that missed the stop, finds it idle or thinking while RedCompute
    // already reports the session Stopped. The refusal follows RedCompute's state at send time.
    [Theory]
    [InlineData("idle", "memory_limit")]
    [InlineData("thinking", "memory_limit")]
    [InlineData("idle", "user_stopped")]
    [InlineData("thinking", "user_stopped")]
    public async Task A_bare_message_is_refused_whatever_Nova_holds_for_the_discussion(string storedStatus, string reason)
    {
        using var w = await StoppedForMemoryAsync(reason: reason, storedStatus: storedStatus);
        w.Gateway.AdmitAsQueued = true;
        Assert.Equal(storedStatus, w.Discussion().Status);

        var outcome = await w.SendAsync("Are you still there?");

        Assert.False(outcome.Success);
        Assert.Equal(MessagePipeline.SessionStoppedCode, outcome.ErrorCode);
        Assert.Empty(w.Gateway.Messages); // not admitted, so not queued
        Assert.DoesNotContain(w.Stream.Snapshot(), r => r.Metadata["source"]?.GetValue<string>() is "user-message" or "queued-user-message");
        Assert.DoesNotContain(w.Gateway.Paths, path => path.Contains("/resume"));
    }

    [Fact]
    public async Task A_memory_stop_whose_last_turn_completed_says_so_in_a_sentence_without_the_number()
    {
        using var w = await StoppedForMemoryAsync(error: null, storedStatus: DiscussionStatus.Idle);

        var outcome = await w.SendAsync("Hello");

        Assert.Equal("This session used more memory than this server allows and was stopped. "
            + "Your message was not delivered. Send a message in the chat to continue the discussion.", outcome.ErrorMessage);
    }

    [Theory]
    [InlineData("memory_limit", "This session used more memory than this server allows and was stopped.")]
    [InlineData("user_stopped", "This session was stopped.")]
    [InlineData("usage_limit", "This session stopped at its provider's usage limit.")]
    [InlineData("authentication_failed", "This session stopped because its provider sign-in failed.")]
    [InlineData("project_path_missing", "This session's working folder no longer exists.")]
    [InlineData("above_access_level", "This session was stopped because it was running above the access level allowed here.")]
    [InlineData("something_new", "This session is stopped.")]
    public void Every_stop_RedCompute_does_not_resume_reads_as_a_sentence(string reason, string expected)
        => Assert.Equal(expected, MessagePipeline.StoppedSessionSentence(reason, null));

    [Fact]
    public void A_memory_stop_with_a_turn_error_uses_RedComputes_own_sentence()
        => Assert.Equal(MemorySentence, MessagePipeline.StoppedSessionSentence("memory_limit", $"  {MemorySentence}\n"));

    [Fact]
    public async Task A_session_with_no_stop_reason_keeps_the_old_path()
    {
        using var w = await StoppedForMemoryAsync(reason: null, error: null);

        var outcome = await w.SendAsync("Hello");

        Assert.True(outcome.Success);
        Assert.Single(w.Gateway.Messages);
    }

    [Fact]
    public async Task An_unreachable_RedCompute_keeps_the_old_path()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.ResumeSessionSnapshot = null; // the status read finds nothing to refuse on

        var outcome = await w.SendAsync("Hello");

        Assert.True(outcome.Success);
        Assert.Single(w.Gateway.Messages);
    }

    // The Discord path resumes in RedCompute first and never touches Nova's discussion status, which can
    // still read stopped while the session runs: the session decides, not Nova's copy.
    [Fact]
    public async Task A_discussion_Nova_shows_stopped_whose_session_a_resume_lifted_is_sent_to_normally()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.ResumeSessionSnapshot = StoppedSessionSnapshot("Idle", null, "completed", null);
        Assert.Equal(DiscussionStatus.Stopped, w.Discussion().Status);

        var outcome = await w.SendAsync("Carry on");

        Assert.True(outcome.Success);
        Assert.EndsWith("Carry on", Assert.Single(w.Gateway.Messages).Text);
    }

    [Fact]
    public async Task The_send_after_the_resume_goes_through_as_it_always_did()
    {
        using var w = await StoppedForMemoryAsync();
        // What POST /discussions/{id}/resume leaves behind: the session idle again, the discussion idle.
        w.Gateway.ResumeSessionSnapshot = StoppedSessionSnapshot("Idle", null, "completed", null);
        await w.Discussions.PatchAsync(w.Entity.Id, new JsonObject { ["status"] = DiscussionStatus.Idle });

        var outcome = await w.SendAsync("Carry on");

        Assert.True(outcome.Success);
        Assert.Equal("delivered", outcome.Disposition);
        Assert.EndsWith("Carry on", Assert.Single(w.Gateway.Messages).Text);
    }

    [Theory]
    [InlineData("idle_timeout")]
    [InlineData("idle_ttl_expired")]
    [InlineData("maintenance_restart")]
    [InlineData("orphaned_on_restart")]
    // RedCompute's SessionStopReasons.IsAutoResumable includes it (a tools change stops sessions this way);
    // Nova's four-reason IsAutoResumableStop does not, and must not decide the refusal.
    [InlineData("native_mcp_policy_changed")]
    public async Task A_stop_RedCompute_resumes_from_on_its_own_still_takes_a_bare_message(string reason)
    {
        using var w = await StoppedForMemoryAsync(reason: reason, error: null);

        var outcome = await w.SendAsync("Hello");

        Assert.True(outcome.Success);
        Assert.Single(w.Gateway.Messages);
    }

    // A send resumes a memory stop or a person's stop; it cannot lift a provider limit, a failed sign-in, a
    // missing folder or an access level, so the message does not advise it.
    [Theory]
    [InlineData("memory_limit", true)]
    [InlineData("user_stopped", true)]
    [InlineData("something_new", true)]
    [InlineData("usage_limit", false)]
    [InlineData("authentication_failed", false)]
    [InlineData("project_path_missing", false)]
    [InlineData("above_access_level", true)]
    public async Task The_refusal_advises_sending_again_only_where_a_send_resumes_the_stop(string reason, bool advises)
    {
        using var w = await StoppedForMemoryAsync(reason: reason, error: null, storedStatus: DiscussionStatus.Idle);
        w.Gateway.AdmitAsQueued = true;

        var outcome = await w.SendAsync("Hello");

        Assert.False(outcome.Success);
        Assert.Equal(MessagePipeline.SessionStoppedCode, outcome.ErrorCode);
        var sentence = MessagePipeline.StoppedSessionSentence(reason, null);
        Assert.Equal(advises
            ? $"{sentence} Your message was not delivered. Send a message in the chat to continue the discussion."
            : $"{sentence} Your message was not delivered.", outcome.ErrorMessage);
        Assert.Empty(w.Gateway.Messages);
    }

    // 2026-12-02 (small server, second pass): RedCompute's session read lags its own resume by 60-250 ms, so the
    // send the composer makes right after POST /discussions/{id}/resume met the old memory stop and was refused.
    // These go through the real resume route, then send at once.
    private static async Task<(int Status, JsonElement Body)> ResumeRouteAsync(World w, TimeSpan bound)
    {
        var result = await DiscussionEndpoints.ResumeDiscussionAsync(w.Discussion().Id, ContextOf(RecoveryCaller(w)),
            w.Discussions, new RedComputeClient(w.Gateway) { ResumeReadBound = bound }, w.Agents, w.Store, w.Pipeline);
        return (((IStatusCodeHttpResult)result).StatusCode ?? 200,
            JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value));
    }

    [Fact]
    public async Task A_send_right_after_a_resume_is_admitted_while_the_session_read_still_lags_the_resume()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.ResumeReadLag = TimeSpan.FromMilliseconds(250);
        w.Gateway.AfterResumeSnapshot = StoppedSessionSnapshot("Idle", null, "completed", null);

        var resumed = await ResumeRouteAsync(w, TimeSpan.FromSeconds(2));
        var outcome = await w.SendAsync("First message after the resume");

        Assert.Equal(200, resumed.Status);
        Assert.True(outcome.Success, outcome.ErrorMessage);
        Assert.EndsWith("First message after the resume", Assert.Single(w.Gateway.Messages).Text);
    }

    [Fact]
    public async Task When_the_session_read_never_flips_within_the_bound_the_resume_still_answers_and_the_send_is_refused()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.ResumeReadLag = TimeSpan.FromHours(1);
        w.Gateway.AfterResumeSnapshot = StoppedSessionSnapshot("Idle", null, "completed", null);
        w.Gateway.AdmitAsQueued = true;

        var resumed = await ResumeRouteAsync(w, TimeSpan.FromMilliseconds(300));
        var outcome = await w.SendAsync("Too early");

        Assert.Equal(200, resumed.Status);
        Assert.False(outcome.Success);
        Assert.Equal(MessagePipeline.SessionStoppedCode, outcome.ErrorCode);
        Assert.Empty(w.Gateway.Messages);
    }

    [Fact]
    public async Task A_session_read_that_is_already_current_adds_one_read_and_no_wait_to_the_resume()
    {
        using var w = await StoppedForMemoryAsync();
        w.Gateway.ResumeReadLag = TimeSpan.Zero;
        w.Gateway.AfterResumeSnapshot = StoppedSessionSnapshot("Idle", null, "completed", null);
        var reads = w.Gateway.SessionReads;

        var clock = System.Diagnostics.Stopwatch.StartNew();
        var resumed = await ResumeRouteAsync(w, TimeSpan.FromSeconds(2));
        clock.Stop();

        Assert.Equal(200, resumed.Status);
        // The route's own existence probe, then the one read the wait makes: no poll interval was slept.
        Assert.Equal(2, w.Gateway.SessionReads - reads);
        Assert.True(clock.Elapsed < RedComputeClient.ResumeReadPoll * 10, $"resume took {clock.Elapsed}");
    }

    [Fact]
    public async Task An_injected_event_never_revives_a_session_stopped_for_memory()
    {
        using var w = await StoppedForMemoryAsync();

        await w.Injector.InjectAsync(w.Discussion(), "An automation tick", null, "automation");
        // Nova asked RedCompute to resume nothing, and the discussion is still the grey stopped one.
        Assert.DoesNotContain(w.Gateway.Paths, path => path.Contains("/resume"));
        Assert.Equal(DiscussionStatus.Stopped, w.Discussion().Status);
    }
}

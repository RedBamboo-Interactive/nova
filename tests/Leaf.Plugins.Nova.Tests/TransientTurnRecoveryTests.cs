using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using LastTurn = Leaf.Plugins.Nova.RedComputeClient.SessionLastTurn;
using Verdict = Leaf.Plugins.Nova.TransientTurnVerdict;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 2026-11-14: a DNS outage. LIVE (1b98ac8a, session 3bd8d51a7d2c) and two orchestrators' own turns
/// ended failed with "Can't reach the API server ... (ENOTFOUND)" once the CLI's retry gave up, and
/// sat idle for three hours until Laurent typed "You got interrupted, continue".
/// </summary>
public sealed class TransientTurnRecoveryTests
{
    private const string Enotfound = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
    private static readonly DateTimeOffset FailedAt = new(2026, 11, 14, 7, 3, 43, TimeSpan.Zero);

    // ---- The decision table ----

    [Fact]
    public void A_transient_failure_waits_for_its_backoff_then_wakes_as_attempt_one()
    {
        var notYet = Qualify(now: FailedAt.AddSeconds(30));
        Assert.Equal(Verdict.NotYet, notYet.Verdict);
        Assert.Equal(FailedAt + TransientTurnRecoveryPolicy.Delays[0], notYet.DueAt);

        var wake = Qualify(now: FailedAt + TransientTurnRecoveryPolicy.Delays[0]);
        Assert.Equal(Verdict.Wake, wake.Verdict);
        Assert.Equal(1, wake.Attempt);
    }

    [Theory]
    [InlineData("completed", true, "Idle")]
    [InlineData("interrupted", true, "Idle")]
    [InlineData("failed", false, "Idle")]   // a refusal, a usage limit: RedCompute says not transient
    [InlineData("failed", true, "Active")]  // something already runs
    [InlineData("failed", true, "Stopped")] // stopped by someone
    public void Nothing_but_an_idle_transient_failure_is_retried(string outcome, bool transient, string status)
        => Assert.Equal(Verdict.None, Qualify(probe: Probe(outcome: outcome, transient: transient, status: status)).Verdict);

    [Fact]
    public void Idle_parking_does_not_cancel_the_retry()
        => Assert.Equal(Verdict.Wake, Qualify(probe: Probe(status: "Stopped", stopReason: "idle_timeout")).Verdict);

    [Theory]
    [InlineData("heartbeat")]
    public void Heartbeat_runs_again_on_its_own_and_is_left_alone(string type)
        => Assert.Equal(Verdict.None, Qualify(discussion: Discussion(type: type)).Verdict);

    [Theory]
    [InlineData(DiscussionStatus.Archived)]
    [InlineData(DiscussionStatus.Archiving)]
    public void A_closed_discussion_never_wakes(string status)
        => Assert.Equal(Verdict.None, Qualify(discussion: Discussion(status: status)).Verdict);

    [Fact]
    public void A_failure_older_than_the_window_is_left_alone()
        => Assert.Equal(Verdict.None, Qualify(now: FailedAt + TransientTurnRecoveryPolicy.Window + TimeSpan.FromSeconds(1)).Verdict);

    [Fact]
    public void The_same_failed_turn_is_never_handled_twice()
        => Assert.Equal(Verdict.None, Qualify(previous: Record("t1", 1, FailedAt.AddMinutes(1))).Verdict);

    [Fact]
    public void The_woken_turn_failing_again_continues_the_count_until_the_retries_run_out()
    {
        var wokenAt = FailedAt.AddMinutes(1);
        var again = Probe(turnId: "t2", endedAt: wokenAt.AddMinutes(4));
        var second = Qualify(probe: again, previous: Record("t1", 1, wokenAt), now: wokenAt.AddMinutes(4) + TransientTurnRecoveryPolicy.Delays[1]);
        Assert.Equal(Verdict.Wake, second.Verdict);
        Assert.Equal(2, second.Attempt);

        var last = TransientTurnRecoveryPolicy.Delays.Length;
        Assert.Equal(Verdict.Exhausted,
            Qualify(probe: again, previous: Record("t1", last, wokenAt), now: wokenAt.AddHours(1)).Verdict);
    }

    [Fact]
    public void A_new_failure_long_after_the_last_wake_starts_the_count_over()
    {
        var wokenAt = FailedAt.AddMinutes(1);
        var later = Probe(turnId: "t9", endedAt: wokenAt + TransientTurnRecoveryPolicy.ChainGap + TimeSpan.FromMinutes(5));
        var decision = Qualify(probe: later, previous: Record("t1", 5, wokenAt), now: later.EndedAt!.Value.AddMinutes(1));
        Assert.Equal(Verdict.Wake, decision.Verdict);
        Assert.Equal(1, decision.Attempt);
    }

    [Fact]
    public void The_wake_says_what_failed_and_what_to_do()
    {
        var content = TransientTurnRecoveryPolicy.Content(FailedAt, Enotfound, 2);
        Assert.StartsWith("Your last turn failed at 08:03 Zurich time (07:03:43Z) on a transient network or provider error: API Error", content);
        Assert.Contains("ENOTFOUND", content);
        Assert.Contains("redo only what didn't finish", content);
        Assert.Contains("Automatic retry 2 of 6.", content);
    }

    // ---- The loop ----

    [Fact]
    public async Task LIVE_is_woken_once_per_failed_turn_and_an_exhausted_chat_tells_its_owner_once()
    {
        var now = FailedAt + TransientTurnRecoveryPolicy.Delays[0];
        var live = Discussion(id: "1b98ac8a", sessionId: "3bd8d51a7d2c", type: "live");
        var chat = Discussion(id: "6a6be852", sessionId: "069f571f36a9");
        var quiet = Discussion(id: "quiet", sessionId: "s-quiet");
        var port = new FakePort([live, chat, quiet]);
        port.Probes["3bd8d51a7d2c"] = Probe(turnId: "live-1");
        port.Probes["069f571f36a9"] = Probe(turnId: "chat-1");
        port.Probes["s-quiet"] = Probe(outcome: "completed", transient: false);
        var recovery = new TransientTurnRecovery(port, NullLogger.Instance, () => now);

        Assert.Equal(2, await recovery.RunOnceAsync(default));
        Assert.Equal(["1b98ac8a", "6a6be852"], port.Wakes.Select(w => w.DiscussionId).Order());
        var wake = port.Wakes.Single(w => w.DiscussionId == "1b98ac8a");
        Assert.Equal("transient-retry:1b98ac8a:3bd8d51a7d2c:live-1", wake.Key);
        Assert.Equal(1, wake.Metadata.GetProperty("attempt").GetInt32());
        Assert.Equal(Enotfound, wake.Metadata.GetProperty("error").GetString());

        // The next pass, or a restarted Nova, wakes nothing more for the same turns.
        Assert.Equal(0, await recovery.RunOnceAsync(default));
        Assert.Equal(2, port.Wakes.Count);

        // The chat keeps failing until the budget is spent: its owner hears it once, in LIVE.
        port.Records[chat.EntityId] = Record("chat-5", TransientTurnRecoveryPolicy.Delays.Length, now);
        port.Probes["069f571f36a9"] = Probe(turnId: "chat-6", endedAt: now.AddMinutes(4));
        now = now.AddMinutes(30);
        Assert.Equal(0, await recovery.RunOnceAsync(default));
        Assert.Equal(0, await recovery.RunOnceAsync(default));
        var notice = Assert.Single(port.Notices);
        Assert.Equal("6a6be852", notice.DiscussionId);
        Assert.Contains("6 automatic retries didn't get through", notice.Content);
        Assert.Equal(2, port.Wakes.Count);
    }

    // ---- The stored last-turn error: the row's red "Turn failed" ----

    [Fact]
    public async Task The_pass_stores_a_failed_turn_once_and_clears_it_when_a_later_turn_did_not_fail()
    {
        var now = FailedAt + TransientTurnRecoveryPolicy.Delays[0];
        var broken = Discussion(id: "broken", sessionId: "s-broken");
        var healed = Discussion(id: "healed", sessionId: "s-healed") with { LastTurnError = new("t0", "old", null, FailedAt) };
        var stopped = Discussion(id: "stopped", sessionId: "s-stopped") with { LastTurnError = new("t0", "old", null, FailedAt) };
        var same = Discussion(id: "same", sessionId: "s-same") with { LastTurnError = new("t5", Enotfound, null, FailedAt) };
        var quiet = Discussion(id: "quiet", sessionId: "s-quiet");
        var port = new FakePort([broken, healed, stopped, same, quiet]);
        port.Probes["s-broken"] = Probe(turnId: "t1", transient: false);
        port.Probes["s-healed"] = Probe(outcome: "completed", transient: false, turnId: "t1");
        port.Probes["s-stopped"] = Probe(outcome: "interrupted", transient: false, turnId: "t1"); // a person's Stop
        port.Probes["s-same"] = Probe(turnId: "t5", transient: false);                            // already stored
        port.Probes["s-quiet"] = Probe(outcome: "completed", transient: false, turnId: "t1");     // nothing stored, nothing to clear
        await new TransientTurnRecovery(port, NullLogger.Instance, () => now).RunOnceAsync(default);
        Assert.Equal([("broken", "t1", "failed"), ("healed", "t1", "completed"), ("stopped", "t1", "interrupted")],
            port.Recorded.OrderBy(r => r.DiscussionId).ToArray());
    }

    [Fact]
    public void The_stored_error_is_a_short_single_line_reason_that_round_trips()
    {
        var at = FailedAt;
        var error = LastTurnError.From("t1", "  Can't reach the\nAPI server\t(ENOTFOUND)  " + new string('x', 400), "transient", at);
        Assert.StartsWith("Can't reach the API server (ENOTFOUND)", error.Reason);
        Assert.Equal(LastTurnError.ReasonMax, error.Reason.Length);
        Assert.DoesNotContain(error.Reason, char.IsControl);
        Assert.Equal("The turn ended in an error", LastTurnError.From("t2", null, " ", at).Reason);
        Assert.Null(LastTurnError.From("t2", null, " ", at).Kind);
        var data = new JsonObject { [LastTurnError.DataKey] = error.ToJson() };
        Assert.Equal(error, LastTurnError.Read(data));
        Assert.Null(LastTurnError.Read(new JsonObject()));
        Assert.Null(LastTurnError.Read(new JsonObject { [LastTurnError.DataKey] = new JsonObject { ["turnId"] = "t", ["reason"] = "", ["at"] = at.ToString("O") } }));
    }

    // ---- Provider limits (2026-11-15: "You've hit your Fable limit") ----

    [Fact]
    public async Task A_usage_limit_is_never_retried_and_LIVE_hears_one_line_for_every_thread_it_stops()
    {
        var now = FailedAt.AddMinutes(1);
        var nature = Discussion(id: "6a6be852", sessionId: "069f571f36a9") with { Title = "Nature Environment AAA Visual Uplift" };
        var songes = Discussion(id: "917b2dfe", sessionId: "49d71f1e105a");
        var heartbeat = Discussion(id: "d36e66e6", sessionId: "313db7ee006a", type: HeartbeatService.DiscussionType);
        var secret = Discussion(id: "secret", sessionId: "s-secret") with { Confidential = true, Title = "Do not name me" };
        var port = new FakePort([nature, songes, heartbeat, secret]);
        foreach (var session in new[] { "069f571f36a9", "49d71f1e105a", "313db7ee006a", "s-secret" })
            port.Probes[session] = LimitProbe(endedAt: FailedAt);
        var recovery = new TransientTurnRecovery(port, NullLogger.Instance, () => now);

        Assert.Equal(0, await recovery.RunOnceAsync(default));
        Assert.Empty(port.Wakes);
        Assert.Empty(port.Notices);
        // Every thread it stopped reports it, including Heartbeat, under one episode key: LiveEvents says it once.
        Assert.Equal(4, port.LimitNotices.Count);
        Assert.Single(port.LimitNotices.Select(n => n.Key).Distinct());
        var nat = port.LimitNotices.Single(n => n.DiscussionId == "6a6be852").Content;
        Assert.StartsWith("Provider usage limit hit at 08:03 Zurich time (\"Nature Environment AAA Visual Uplift\" stopped on it): ", nat);
        Assert.Contains("You've hit your Fable limit · resets Nov 20, 9pm (Europe/Zurich).", nat);
        Assert.DoesNotContain("Do not name me", port.LimitNotices.Single(n => n.DiscussionId == "secret").Content);

        // Still never retried: the ladder's first step has long passed.
        now = FailedAt + TransientTurnRecoveryPolicy.Delays[2];
        Assert.Equal(0, await recovery.RunOnceAsync(default));
        Assert.Empty(port.Wakes);
    }

    [Fact]
    public async Task An_older_RedCompute_without_an_error_kind_is_read_from_the_stop_reason()
    {
        var port = new FakePort([Discussion()]);
        port.Probes["49d71f1e105a"] = LimitProbe(endedAt: FailedAt, kind: null, stopReason: "usage_limit");
        await new TransientTurnRecovery(port, NullLogger.Instance, () => FailedAt.AddMinutes(1)).RunOnceAsync(default);
        Assert.Single(port.LimitNotices);
    }

    [Fact]
    public async Task A_limit_older_than_the_window_or_an_ordinary_failure_says_nothing()
    {
        var port = new FakePort([Discussion(), Discussion(id: "other", sessionId: "s-other")]);
        port.Probes["49d71f1e105a"] = LimitProbe(endedAt: FailedAt);
        port.Probes["s-other"] = new LastTurn(true, "Idle", null, "t9", "failed", FailedAt, "Prompt is too long", false, "other");
        var now = FailedAt + TransientTurnRecoveryPolicy.Window + TimeSpan.FromMinutes(1);
        await new TransientTurnRecovery(port, NullLogger.Instance, () => now).RunOnceAsync(default);
        Assert.Empty(port.LimitNotices);
        await new TransientTurnRecovery(port, NullLogger.Instance, () => FailedAt.AddMinutes(1)).RunOnceAsync(default);
        Assert.Equal(["917b2dfe"], port.LimitNotices.Select(n => n.DiscussionId));
    }

    [Theory]
    [InlineData(2, 0)]
    [InlineData(3, 1)]
    [InlineData(5, 1)]
    public async Task Several_discussions_stopped_by_one_error_are_one_line_in_LIVE(int stopped, int lines)
    {
        var port = new FakePort([.. Enumerable.Range(0, stopped).Select(i =>
            Discussion(id: $"d{i}", sessionId: $"s{i}") with { Title = $"Thread {i}", Confidential = i == 0 })]);
        for (var i = 0; i < stopped; i++)
            port.Probes[$"s{i}"] = Refused(FailedAt.AddMinutes(i), $"req_0{i}5d2f8a9b1c4e7f");
        var now = FailedAt.AddMinutes(10);
        var recovery = new TransientTurnRecovery(port, NullLogger.Instance, () => now);

        Assert.Equal(0, await recovery.RunOnceAsync(default));
        Assert.Equal(lines, port.LimitNotices.Count);
        if (lines == 0) return;
        var line = port.LimitNotices[0].Content;
        Assert.StartsWith($"{stopped} discussions stopped on the same error since 08:03 Zurich time: The model", line);
        Assert.Contains("\"Thread 1\"", line);
        Assert.DoesNotContain("Thread 0", line); // Confidential: counted, never named.

        // Every later pass carries the same key, so LIVE keeps one line however many threads join.
        now = FailedAt.AddMinutes(20);
        await recovery.RunOnceAsync(default);
        Assert.Single(port.LimitNotices.Select(notice => notice.Key).Distinct());
    }

    [Fact]
    public async Task Different_errors_different_people_and_old_failures_are_not_one_cause()
    {
        var port = new FakePort([.. Enumerable.Range(0, 7).Select(i =>
            Discussion(id: $"d{i}", sessionId: $"s{i}") with { OwnerId = i is 2 or 3 ? "owner-2" : "owner-1" })]);
        for (var i = 0; i < 4; i++) port.Probes[$"s{i}"] = Refused(FailedAt, "");
        port.Probes["s4"] = Refused(FailedAt, "") with { Error = "Prompt is too long" };
        port.Probes["s5"] = Refused(FailedAt - TransientTurnRecoveryPolicy.Window, "");
        port.Probes["s6"] = Probe();
        await new TransientTurnRecovery(port, NullLogger.Instance, () => FailedAt.AddSeconds(30)).RunOnceAsync(default);
        Assert.Empty(port.LimitNotices);
    }

    // ---- helpers ----

    private static LastTurn Refused(DateTimeOffset endedAt, string requestId)
        => new(true, "Idle", null, "refused-turn", "failed", endedAt,
            $"The model is not supported for this account {requestId}", false, "other");

    private const string FableLimit = "You've hit your Fable limit · resets Nov 20, 9pm (Europe/Zurich). Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";

    private static LastTurn LimitProbe(DateTimeOffset endedAt, string? kind = "usage_limit", string? stopReason = null)
        => new(true, "Idle", stopReason, "limit-turn", "failed", endedAt, FableLimit, false, kind);

    private static TransientTurnRecoveryPolicy.Decision Qualify(DiscussionRead? discussion = null, LastTurn? probe = null,
        JsonNode? previous = null, DateTimeOffset? now = null)
        => TransientTurnRecoveryPolicy.Qualify(discussion ?? Discussion(), probe ?? Probe(), previous,
            now ?? FailedAt + TransientTurnRecoveryPolicy.Delays[0]);

    private static LastTurn Probe(string outcome = "failed", bool transient = true, string status = "Idle",
        string? stopReason = null, string turnId = "t1", DateTimeOffset? endedAt = null)
        => new(true, status, stopReason, turnId, outcome, endedAt ?? FailedAt, outcome == "failed" ? Enotfound : null, transient);

    private static DiscussionRead Discussion(string id = "917b2dfe", string sessionId = "49d71f1e105a",
        string status = DiscussionStatus.Idle, string type = "chat")
        => new(id, "Songes Carmin UI design system audit", sessionId, status, FailedAt.UtcDateTime.AddHours(-3),
            FailedAt.UtcDateTime, 15, null, "owner-1", Guid.NewGuid(), "nova-agent", type);

    private static JsonObject Record(string turnId, int attempt, DateTimeOffset at)
        => new() { ["turnId"] = turnId, ["attempt"] = attempt, ["at"] = at.ToString("O"), ["state"] = "woken" };

    private sealed record Sent(string DiscussionId, string Content, JsonElement Metadata, string Key);

    private sealed class FakePort(IReadOnlyList<DiscussionRead> discussions) : ITransientTurnRecoveryPort
    {
        public Dictionary<string, LastTurn> Probes { get; } = [];
        public Dictionary<Guid, JsonNode?> Records { get; } = [];
        public List<Sent> Wakes { get; } = [];
        public List<Sent> Notices { get; } = [];
        public List<Sent> LimitNotices { get; } = [];

        public Task<IReadOnlyList<DiscussionRead>> ListOpenAsync(CancellationToken ct) => Task.FromResult(discussions);

        public Task<LastTurn> ProbeAsync(string sessionId, CancellationToken ct)
            => Task.FromResult(Probes.TryGetValue(sessionId, out var p) ? p : new LastTurn(false, null));

        // Mirrors DiscussionStore.TryClaimTransientRetryAsync.
        public Task<TransientTurnRecoveryPolicy.Decision?> TryClaimAsync(DiscussionRead discussion, LastTurn probe,
            DateTimeOffset now, CancellationToken ct)
        {
            var decision = TransientTurnRecoveryPolicy.Qualify(discussion, probe, Records.GetValueOrDefault(discussion.EntityId), now);
            if (decision.Verdict is Verdict.Wake or Verdict.Exhausted)
                Records[discussion.EntityId] = new JsonObject
                {
                    ["turnId"] = probe.TurnId, ["attempt"] = decision.Attempt, ["at"] = now.ToString("O"),
                    ["state"] = decision.Verdict == Verdict.Wake ? "woken" : "exhausted",
                };
            return Task.FromResult<TransientTurnRecoveryPolicy.Decision?>(decision);
        }

        public List<(string DiscussionId, string TurnId, string Outcome)> Recorded { get; } = [];

        public Task<bool> RecordTurnOutcomeAsync(DiscussionRead discussion, LastTurn probe, CancellationToken ct)
        {
            Recorded.Add((discussion.Id, probe.TurnId!, probe.Outcome!));
            return Task.FromResult(true);
        }

        public Task<bool> WakeAsync(DiscussionRead discussion, string content, JsonElement metadata, string key, CancellationToken ct)
        {
            Wakes.Add(new(discussion.Id, content, metadata, key));
            return Task.FromResult(true);
        }

        public Task NotifyOwnerAsync(DiscussionRead discussion, string content, string key, CancellationToken ct)
        {
            Notices.Add(new(discussion.Id, content, default, key));
            return Task.CompletedTask;
        }

        public Task NotifyProviderLimitAsync(DiscussionRead discussion, string content, string episodeKey, CancellationToken ct)
        {
            LimitNotices.Add(new(discussion.Id, content, default, episodeKey));
            return Task.CompletedTask;
        }
    }
}

using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// An Orchestrated discussion's settled turn arms a quiet window; when it ends and the session is idle, its Agent's
// Heartbeat is told, and that hand-off ends in exactly one decision: continue, wait on something driven, or settle.
// No open-ended watch: a Heartbeat turn with no decision is retried once and then settles it; a wait wakes on the
// events of what it waits on, with one 24-hour safety net; an ongoing discussion with nothing armed is repaired.
public sealed class DiscussionOrchestrationTests
{
    private sealed class Clock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static LeafEntity Heartbeat(Guid agentId)
        => CallbackDeliveryTests.Entity("discussion", DiscussionStore.Slug("heartbeat"), new()
        {
            ["discussion_id"] = "heartbeat", ["app"] = "nova", ["type"] = "heartbeat", ["status"] = "idle",
            ["agent"] = agentId.ToString(), ["session_id"] = "heartbeat-session", ["owner_id"] = "test-owner",
        });

    /// <summary>Another discussion of the same person, Orchestrated: something the target can wait on.</summary>
    private static LeafEntity Other(Guid agentId)
        => CallbackDeliveryTests.Entity("discussion", DiscussionStore.Slug("other"), new()
        {
            ["discussion_id"] = "other", ["app"] = "nova", ["type"] = "chat", ["status"] = "idle", ["title"] = "Launch plan",
            ["agent"] = agentId.ToString(), ["session_id"] = "other-session", ["owner_id"] = "test-owner",
            ["last_activity"] = "2026-11-23T20:00:00Z",
        });

    private sealed class Harness : IDisposable
    {
        public CallbackDeliveryTests.Fixture F { get; }
        public Guid HeartbeatId { get; }
        public Guid OtherId { get; }
        public Clock Clock { get; } = new(new DateTimeOffset(2026, 11, 24, 20, 0, 0, TimeSpan.Zero));
        public OrchestrationSweeper Sweeper { get; }

        public Harness(bool heartbeat = true, bool orchestrated = true)
        {
            LeafEntity? hb = null, other = null;
            F = new CallbackDeliveryTests.Fixture(agentEntities: agent => heartbeat ? [hb = Heartbeat(agent), other = Other(agent)] : [other = Other(agent)]);
            HeartbeatId = hb?.Id ?? Guid.Empty;
            OtherId = other!.Id;
            if (orchestrated)
                Assert.NotNull(F.Store.SetOrchestratedAsync(F.Target.Id, true).GetAwaiter().GetResult());
            Sweeper = new OrchestrationSweeper(F.Store, F.Entities, F.Injector, new RedComputeClient(F.Gateway), clock: Clock);
        }

        public IEnumerable<DiscussionMessage> HeartbeatMessages => F.Records.Where(m => m.DiscussionId == HeartbeatId);
        public OrchestrationState State => OrchestrationState.Read(F.TargetData);
        public async Task<OrchestrationState> StateOf(string id) => (await F.Store.GetAsync(id))!.Orchestration ?? OrchestrationState.Empty;

        public async Task<int> Settled(string? turnId = "turn-1", string status = "Idle", int? pendingInputs = null,
            string? turnOutcome = "completed", int? backgroundTasksRunning = null, string? outcome = null, string discussionId = "target")
        {
            var body = new JsonObject
            {
                ["sessionId"] = $"{discussionId}-session", ["status"] = status, ["callbackId"] = "orch-prompt-1",
                ["promptMessageUid"] = "prompt-1", ["turnId"] = turnId, ["turnOutcome"] = turnOutcome,
            };
            if (pendingInputs is not null) body["pendingInputs"] = pendingInputs;
            if (backgroundTasksRunning is not null) body["backgroundTasksRunning"] = backgroundTasksRunning;
            if (outcome is not null) body["outcome"] = outcome;
            // The route's branch is covered below; here the clock is what the test controls.
            var parsed = JsonDocument.Parse(body.ToJsonString()).RootElement;
            var result = await DiscussionOrchestration.HandleCallbackAsync(parsed, discussionId, F.Store, F.Entities, Clock, default);
            return ((IStatusCodeHttpResult)result).StatusCode ?? 200;
        }

        /// <summary>The Heartbeat's turn carrying hand-off <paramref name="key"/> ended.</summary>
        public async Task HeartbeatTurnEnded(string key, string status = "Idle", int? backgroundTasksRunning = null, string? outcome = null)
        {
            var body = new JsonObject
            {
                ["sessionId"] = "heartbeat-session", ["status"] = status, ["callbackId"] = DiscussionOrchestration.DecisionCallbackPrefix + key,
                ["promptMessageUid"] = key, ["turnId"] = "hb-turn",
            };
            if (backgroundTasksRunning is not null) body["backgroundTasksRunning"] = backgroundTasksRunning;
            if (outcome is not null) body["outcome"] = outcome;
            var parsed = JsonDocument.Parse(body.ToJsonString()).RootElement;
            Assert.Equal(200, ((IStatusCodeHttpResult)await DiscussionOrchestration.HandleDecisionCallbackAsync(parsed, "target", key,
                F.Store, F.Entities, Clock, default)).StatusCode ?? 200);
        }

        /// <summary>Hands the target over once (a settled turn, its window over) and returns the pending hand-off's key.</summary>
        public async Task<string> HandedOverAsync()
        {
            await Settled();
            Clock.Now += DiscussionOrchestration.QuietWindow;
            Assert.Equal(1, await Sweeper.SweepAsync());
            return State.HandOffKey!;
        }

        /// <summary>Marks the other discussion Orchestrated, armed far ahead so these sweeps leave it alone.</summary>
        public async Task OrchestrateOther()
        {
            Assert.NotNull(await F.Store.SetOrchestratedAsync(OtherId, true));
            await DiscussionOrchestration.UpdateAsync(F.Entities, OtherId, _ => new(Clock.Now + TimeSpan.FromDays(30), "other-armed", 0), default);
        }

        /// <summary>The target waits on <paramref name="target"/>, as a wait decision leaves it.</summary>
        public Task Waits(string target) => DiscussionOrchestration.UpdateAsync(F.Entities, F.Target.Id, s => s.Unsettled() with
        {
            WaitingOn = target, WaitingSince = Clock.Now,
            DueAt = Clock.Now + DiscussionOrchestration.SafetyNet, TurnKey = DiscussionOrchestration.WaitPrefix + target,
        }, default);

        public void Dispose() => F.Dispose();
    }

    [Fact]
    public async Task A_settled_turn_arms_a_three_minute_window_and_tells_nobody_yet()
    {
        using var h = new Harness();

        Assert.Equal(200, await h.Settled());

        Assert.Equal(h.Clock.Now + TimeSpan.FromMinutes(3), h.State.DueAt);
        Assert.Equal("turn-1", h.State.TurnKey);
        Assert.Empty(h.F.Records);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
    }

    [Fact]
    public async Task When_the_window_ends_the_Heartbeat_is_told_once_and_asked_for_one_decision()
    {
        using var h = new Harness();
        await h.Settled();
        h.Clock.Now += TimeSpan.FromMinutes(3);

        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Equal(0, await h.Sweeper.SweepAsync());

        var note = Assert.Single(h.HeartbeatMessages).Content;
        Assert.Contains("type=\"orchestrated-idle\"", note);
        Assert.Contains("discussion=\"target\"", note);
        Assert.Contains("attempt=\"1\"", note);
        Assert.Contains("heartbeat-orchestration Skill", note);
        Assert.Contains("Hand-off 1 since its person last wrote there", note);
        Assert.Contains("PUT /api/apps/nova/discussions/target/orchestration/decision", note);
        Assert.Contains("continue (message, nextStep), wait (on, nextStep) or settle", note);
        Assert.DoesNotContain("leave it", note, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("orchestration/settle", note);
        Assert.Empty(h.F.TargetMessages);
        Assert.Empty(h.F.LiveMessages);

        // It now waits for that decision, and only for it.
        var key = h.State.HandOffKey;
        Assert.NotNull(key);
        Assert.Equal((1, 1), (h.State.Chain, h.State.HandOffAttempt));
        Assert.Equal(DiscussionOrchestration.DecisionPrefix + key, h.State.TurnKey);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.DecisionDeadline, h.State.DueAt);
    }

    [Fact]
    public async Task The_Heartbeat_turn_carrying_the_note_gets_its_own_callback_registered_first()
    {
        using var h = new Harness();
        var key = await h.HandedOverAsync();

        var (path, body) = Assert.Single(h.F.Gateway.Callbacks, c => c.Path.Contains("/sessions/heartbeat-session/"));
        Assert.EndsWith("/ai-session/sessions/heartbeat-session/callback", path);
        Assert.Equal(DiscussionOrchestration.DecisionCallbackPrefix + key, body.GetProperty("callbackId").GetString());
        Assert.Equal(key, body.GetProperty("promptMessageUid").GetString());
        Assert.EndsWith($"session-complete?discussionId=target&orchestrationDecision={key}", body.GetProperty("url").GetString());
        // That uid is the note's own: the injector derives it from the hand-off's idempotency key.
        Assert.Contains(h.F.Gateway.Bodies, sent => sent.Contains($"\"messageUid\":\"{key}\""));
    }

    [Fact]
    public async Task There_is_no_open_ended_watch_nothing_is_handed_over_again_while_the_decision_is_awaited()
    {
        using var h = new Harness();
        await h.HandedOverAsync();

        foreach (var minutes in new[] { 6, 12, 24, 48, 60, 90 })
        {
            h.Clock.Now += TimeSpan.FromMinutes(minutes) / 4;
            Assert.Equal(0, await h.Sweeper.SweepAsync());
        }
        Assert.Single(h.HeartbeatMessages);
        Assert.DoesNotContain(typeof(DiscussionOrchestration).GetMembers(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static),
            m => m.Name is "IsWatch" or "Watching" or "RevisitWindow" or "WatchRunningTurnAsync" or "Window");
    }

    [Fact]
    public async Task A_Heartbeat_turn_that_ends_with_no_decision_is_retried_once_then_settles_it()
    {
        using var h = new Harness();
        var key = await h.HandedOverAsync();

        // The Heartbeat's turn ended and recorded nothing: once more, after a short delay.
        await h.HeartbeatTurnEnded(key);
        Assert.Equal(DiscussionOrchestration.RetryPrefix + key, h.State.TurnKey);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.RetryDelay, h.State.DueAt);
        Assert.False(h.State.IsSettled);
        await h.HeartbeatTurnEnded(key);   // reported again: nothing more
        Assert.Equal(DiscussionOrchestration.RetryPrefix + key, h.State.TurnKey);

        h.Clock.Now += DiscussionOrchestration.RetryDelay;
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        var notes = h.HeartbeatMessages.Select(m => m.Content).ToList();
        Assert.Equal(2, notes.Count);
        Assert.Contains("attempt=\"2\"", notes[1]);
        Assert.Contains("is handed to you again: your last hand-off of it ended without a decision", notes[1]);
        Assert.Contains("Without one now, it settles as needing its person.", notes[1]);
        Assert.Contains("Hand-off 1 since its person last wrote there", notes[1]);   // the same hand-off, again
        var second = h.State.HandOffKey!;
        Assert.NotEqual(key, second);
        Assert.Equal(2, h.State.HandOffAttempt);

        // The first turn's late report changes nothing; the second's settles it.
        await h.HeartbeatTurnEnded(key);
        Assert.Equal(DiscussionOrchestration.DecisionPrefix + second, h.State.TurnKey);
        await h.HeartbeatTurnEnded(second);
        Assert.Equal(DiscussionOrchestration.NoDecisionPrefix + second, h.State.TurnKey);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Equal((OrchestrationState.NoDecision, DiscussionOrchestration.ByNova), (h.State.Settled, h.State.SettledBy));
        Assert.Null(h.State.DueAt);

        // Settled: nothing more, however long.
        h.Clock.Now += TimeSpan.FromDays(2);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Equal(2, h.HeartbeatMessages.Count());
    }

    [Theory]
    [InlineData("Idle", 1, null)]      // its background work runs on: the turn is not over
    [InlineData("Stopped", null, "paused")]
    public async Task A_Heartbeat_turn_that_is_not_over_yet_is_not_a_missing_decision(string status, int? background, string? outcome)
    {
        using var h = new Harness();
        var key = await h.HandedOverAsync();

        await h.HeartbeatTurnEnded(key, status, background, outcome);

        Assert.Equal(DiscussionOrchestration.DecisionPrefix + key, h.State.TurnKey);
    }

    [Fact]
    public async Task A_Heartbeat_that_never_reports_its_turn_has_a_deadline_then_the_same_retry_and_settle()
    {
        using var h = new Harness();
        await h.HandedOverAsync();

        h.Clock.Now += DiscussionOrchestration.DecisionDeadline;
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.StartsWith(DiscussionOrchestration.RetryPrefix, h.State.TurnKey);
        h.Clock.Now += DiscussionOrchestration.RetryDelay;
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Equal(2, h.State.HandOffAttempt);
        h.Clock.Now += DiscussionOrchestration.DecisionDeadline;
        Assert.Equal(0, await h.Sweeper.SweepAsync());   // no decision again: settle on the next sweep
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Equal(OrchestrationState.NoDecision, h.State.Settled);
        Assert.Equal(2, h.HeartbeatMessages.Count());
    }

    [Fact]
    public async Task A_decision_that_sends_the_next_step_resolves_the_hand_off_before_its_turn_reports()
    {
        using var h = new Harness();
        var key = await h.HandedOverAsync();
        var discussion = (await h.F.Store.GetAsync("target"))!;

        // continue: the next step reaches the discussion as a prompt.
        await DiscussionOrchestration.RegisterPromptAsync(new RedComputeClient(h.F.Gateway), h.F.Entities, discussion, "target-session",
            "step-uid", fromPerson: false, null, default);
        Assert.Equal((null, null, 0), (h.State.HandOffKey, h.State.DueAt, h.State.HandOffAttempt));
        Assert.Equal(1, h.State.Chain);

        await h.HeartbeatTurnEnded(key);
        Assert.Null(h.State.DueAt);
        await h.Settled("turn-2");
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.QuietWindow, h.State.DueAt);
    }

    // ── 578b9fde: ongoing, idle, nothing armed ──

    [Fact]
    public async Task Regression_578b9fde_a_turn_ending_with_background_work_running_still_arms_a_later_look()
    {
        using var h = new Harness();

        Assert.Equal(200, await h.Settled(backgroundTasksRunning: 2));

        // RedCompute calls back again only for a turn that work wakes, which may never come: arm it anyway.
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.BackgroundWindow, h.State.DueAt);
        Assert.Equal(DiscussionOrchestration.BackgroundPrefix + "turn-1", h.State.TurnKey);
        h.Clock.Now += TimeSpan.FromMinutes(29);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        h.Clock.Now += TimeSpan.FromMinutes(1);
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("went idle 30 minutes ago with background work still reported running", Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task Regression_578b9fde_an_idle_ongoing_discussion_with_nothing_armed_is_repaired_on_a_sweep()
    {
        using var h = new Harness();
        // As 578b9fde was found: ongoing, chain 7, dueAt and turn null, nothing armed.
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(null, null, 7), default);

        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.RepairGrace, h.State.DueAt);
        Assert.StartsWith(DiscussionOrchestration.RepairPrefix, h.State.TurnKey);
        Assert.Equal(7, h.State.Chain);

        h.Clock.Now += DiscussionOrchestration.RepairGrace;
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        var note = Assert.Single(h.HeartbeatMessages).Content;
        Assert.Contains("is idle with nothing armed to pick it up", note);
        Assert.Contains("Hand-off 8 since its person last wrote there", note);
        Assert.NotNull(h.State.HandOffKey);
    }

    [Fact]
    public async Task Regression_578b9fde_the_repair_runs_at_startup_before_the_first_interval()
    {
        using var h = new Harness();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(null, null, 7), default);
        using var stop = new CancellationTokenSource();

        var run = h.Sweeper.RunAsync(stop.Token);
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
        while (h.State.DueAt is null && DateTime.UtcNow < deadline) await Task.Delay(20);
        stop.Cancel();
        await run;

        Assert.StartsWith(DiscussionOrchestration.RepairPrefix, h.State.TurnKey);
    }

    [Theory]
    [InlineData("Stopped", "idle_timeout", " (its session is stopped: idle_timeout)")]   // parked: it resumes on the next message (f6b13418, ad7278d0)
    [InlineData("Stopped", "idle_ttl_expired", " (its session is stopped: idle_ttl_expired)")]
    [InlineData("Stopped", "user_stopped", " (its session is stopped: user_stopped)")]
    [InlineData(null, null, " (its session is gone)")]
    public async Task A_session_that_is_not_running_is_handed_over_not_postponed(string? status, string? stopReason, string suffix)
    {
        using var h = new Harness();
        await h.Settled();
        h.Clock.Now += DiscussionOrchestration.QuietWindow;
        h.F.Gateway.SessionStatus = status;
        h.F.Gateway.SessionStopReason = stopReason;

        Assert.Equal(1, await h.Sweeper.SweepAsync());

        Assert.Contains($"went idle{suffix}.", Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task A_session_working_again_is_looked_at_later_then_handed_over_once_idle()
    {
        using var h = new Harness();
        await h.Settled();
        h.Clock.Now += TimeSpan.FromMinutes(5);
        h.F.Gateway.SessionStatus = "Active";

        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Empty(h.F.Records);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.RepairGrace, h.State.DueAt);

        h.Clock.Now += DiscussionOrchestration.RepairGrace;
        h.F.Gateway.SessionStatus = "Idle";
        Assert.Equal(1, await h.Sweeper.SweepAsync());
    }

    [Fact]
    public async Task Marking_it_mid_turn_hands_it_over_once_that_turn_is_done()
    {
        using var h = new Harness(orchestrated: false);
        await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, true);   // mid-turn: its prompt has no idle callback
        h.F.Gateway.SessionStatus = "Active";

        await h.Sweeper.SweepAsync();
        h.Clock.Now += DiscussionOrchestration.RepairGrace;
        Assert.Equal(0, await h.Sweeper.SweepAsync());

        h.Clock.Now += DiscussionOrchestration.RepairGrace;
        h.F.Gateway.SessionStatus = "Idle";
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("Hand-off 1 since its person last wrote there", Assert.Single(h.HeartbeatMessages).Content);
    }

    // ── wait on a driven X: woken by X's own events ──

    [Fact]
    public async Task A_wait_is_not_polled_and_its_turn_settling_wakes_it()
    {
        using var h = new Harness();
        await h.OrchestrateOther();
        await h.Waits("discussion:other");
        for (var i = 0; i < 6; i++)
        {
            h.Clock.Now += TimeSpan.FromHours(1);
            Assert.Equal(0, await h.Sweeper.SweepAsync());
        }
        Assert.Empty(h.HeartbeatMessages);

        // X's own turn settled (its orchestration callback): the one waiting on it moves on.
        await h.Settled("other-turn", discussionId: "other");
        Assert.Equal((null, null), (h.State.WaitingOn, h.State.WaitingSince));
        Assert.Equal("wake:turn:discussion:other", h.State.TurnKey);
        Assert.Equal(h.Clock.Now, h.State.DueAt);

        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("can move on: discussion [other] \"Launch plan\", which it waits on, finished a turn",
            Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task X_settling_its_orchestration_wakes_the_discussion_waiting_on_it()
    {
        using var h = new Harness();
        await h.OrchestrateOther();
        await h.Waits("discussion:other");
        var other = (await h.F.Store.GetAsync("other"))!;

        await DiscussionOrchestration.SettleAsync(h.F.Entities, other, OrchestrationState.Complete, "agent:nova", h.Clock.Now, null, default, h.F.Store);

        Assert.Equal("wake:settled:discussion:other", h.State.TurnKey);
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("which it waits on, settled", Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task X_closing_wakes_the_discussion_waiting_on_it()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");
        await h.F.Store.PatchAsync(h.OtherId, new JsonObject { ["status"] = DiscussionStatus.Archived });

        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("which it waits on, was closed", Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task The_delegation_it_waits_on_completing_wakes_it()
    {
        using var h = new Harness();
        await h.OrchestrateOther();
        // The other discussion waits on a delegated session; that session's completion is reported to the target.
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.OtherId, s => s.Unsettled() with
        {
            WaitingOn = "delegation:delegated-session", WaitingSince = h.Clock.Now,
            DueAt = h.Clock.Now + DiscussionOrchestration.SafetyNet, TurnKey = "wait:delegation:delegated-session",
        }, default);

        Assert.Equal(200, await h.F.Complete("cb-1", deliveredMessageUid: "d1", turnId: "w1", turnOutcome: "completed"));

        var other = await h.StateOf("other");
        Assert.Null(other.WaitingOn);
        Assert.Equal("wake:completed:delegation:delegated-session", other.TurnKey);
    }

    [Fact]
    public async Task A_delegation_turn_that_only_paused_or_left_background_work_wakes_nothing()
    {
        using var h = new Harness();
        await h.OrchestrateOther();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.OtherId, s => s.Unsettled() with
        {
            WaitingOn = "delegation:delegated-session", WaitingSince = h.Clock.Now,
            DueAt = h.Clock.Now + DiscussionOrchestration.SafetyNet, TurnKey = "wait:delegation:delegated-session",
        }, default);

        await h.F.Complete("cb-1", deliveredMessageUid: "d1", backgroundTasksRunning: 1, workState: "background", turnId: "w1");

        Assert.Equal("delegation:delegated-session", (await h.StateOf("other")).WaitingOn);
    }

    [Fact]
    public async Task The_24_hour_safety_net_hands_a_wait_back_once_when_X_has_not_changed()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");   // Launch plan last changed on the 23rd, a day before

        h.Clock.Now += DiscussionOrchestration.SafetyNet - TimeSpan.FromMinutes(1);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        h.Clock.Now += TimeSpan.FromMinutes(1);
        Assert.Equal(1, await h.Sweeper.SweepAsync());

        var note = Assert.Single(h.HeartbeatMessages).Content;
        Assert.Contains("has waited 24 hours on discussion [other] \"Launch plan\" with no change there", note);
        Assert.Null(h.State.WaitingOn);
        Assert.NotNull(h.State.HandOffKey);   // once: now it waits for a decision, not for another day
        h.Clock.Now += TimeSpan.FromHours(1);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
    }

    [Fact]
    public async Task The_safety_net_counts_from_X_s_last_change()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");
        var changed = h.Clock.Now + TimeSpan.FromHours(20);
        await h.F.Store.PatchAsync(h.OtherId, new JsonObject { ["last_activity"] = changed.UtcDateTime.ToString("O") });

        h.Clock.Now += DiscussionOrchestration.SafetyNet;
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Equal(changed + DiscussionOrchestration.SafetyNet, h.State.DueAt);
        Assert.Equal("discussion:other", h.State.WaitingOn);
        Assert.Empty(h.HeartbeatMessages);
    }

    [Fact]
    public async Task A_prompt_reaching_a_waiting_discussion_resolves_its_wait()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");
        var discussion = (await h.F.Store.GetAsync("target"))!;

        await DiscussionOrchestration.RegisterPromptAsync(new RedComputeClient(h.F.Gateway), h.F.Entities, discussion, "target-session",
            "person-uid", fromPerson: true, null, default);

        Assert.Equal((null, null, null), (h.State.WaitingOn, h.State.DueAt, h.State.TurnKey));
    }

    // ── the turn's own callback ──

    [Fact]
    public async Task New_input_cancels_the_window_and_a_persons_message_resets_the_count()
    {
        using var h = new Harness();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(h.Clock.Now, "turn-9", 7), default);
        var discussion = (await h.F.Store.GetAsync("target"))!;
        var client = new RedComputeClient(h.F.Gateway);

        await DiscussionOrchestration.RegisterPromptAsync(client, h.F.Entities, discussion, "s", "uid-a", fromPerson: false, null, default);
        Assert.Equal((null, 7), (h.State.DueAt, h.State.Chain));

        await DiscussionOrchestration.RegisterPromptAsync(client, h.F.Entities, discussion, "s", "uid-b", fromPerson: true, null, default);
        Assert.Equal(0, h.State.Chain);
    }

    [Fact]
    public async Task The_same_turn_reported_again_keeps_its_deadline()
    {
        using var h = new Harness();
        await h.Settled("turn-1");
        var first = h.State.DueAt;
        h.Clock.Now += TimeSpan.FromMinutes(2);

        await h.Settled("turn-1");

        Assert.Equal(first, h.State.DueAt);
    }

    [Fact]
    public async Task Every_turn_waits_the_same_quiet_window_however_many_hand_offs()
    {
        using var h = new Harness();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(null, null, 40), default);

        await h.Settled();

        Assert.Equal(h.Clock.Now + DiscussionOrchestration.QuietWindow, h.State.DueAt);
    }

    [Theory]
    [InlineData(2, "completed", null, "Idle")]        // more input queued: not idle yet
    [InlineData(null, "interrupted", null, "Idle")]   // someone stopped it
    [InlineData(null, "stopped", null, "Idle")]
    [InlineData(null, "completed", "paused", "Idle")]
    [InlineData(null, "completed", null, "Stopped")]  // the session itself stopped
    public async Task Only_a_turn_that_settled_with_nothing_queued_arms_from_its_callback(
        int? pending, string turnOutcome, string? outcome, string status)
    {
        using var h = new Harness();

        Assert.Equal(200, await h.Settled(pendingInputs: pending, turnOutcome: turnOutcome, outcome: outcome, status: status));

        Assert.Null(h.State.DueAt);
    }

    [Fact]
    public async Task A_failed_turn_is_still_handed_over_and_says_so()
    {
        using var h = new Harness();
        await h.Settled(turnOutcome: "failed");
        h.Clock.Now += TimeSpan.FromMinutes(3);

        await h.Sweeper.SweepAsync();

        Assert.Contains("Its last turn failed.", Assert.Single(h.HeartbeatMessages).Content);
    }

    [Fact]
    public async Task A_discussion_no_longer_orchestrated_is_left_alone()
    {
        using var h = new Harness(orchestrated: false);

        await h.Settled();
        await h.Sweeper.SweepAsync();

        Assert.Null(h.State.DueAt);
    }

    [Fact]
    public async Task Clearing_the_mark_drops_the_armed_state()
    {
        using var h = new Harness();
        await h.Settled();

        await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, false);

        Assert.Equal(OrchestrationState.Empty, h.State);
    }

    [Fact]
    public async Task Without_an_open_Heartbeat_nothing_is_sent_and_it_is_looked_at_again_later()
    {
        using var h = new Harness(heartbeat: false);
        await h.Settled();
        h.Clock.Now += TimeSpan.FromMinutes(3);

        Assert.Equal(0, await h.Sweeper.SweepAsync());

        Assert.Empty(h.F.Records);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.RepairGrace, h.State.DueAt);
    }

    [Fact]
    public async Task Marking_it_on_while_idle_hands_it_over_at_once()
    {
        using var h = new Harness(orchestrated: false);
        var discussion = (await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, true))!;

        await DiscussionOrchestration.HandOffNowAsync(h.F.Store, h.F.Entities, h.F.Injector, discussion, default, h.Clock,
            new RedComputeClient(h.F.Gateway));

        Assert.Contains("was just marked Orchestrated", Assert.Single(h.HeartbeatMessages).Content);
        Assert.Equal(1, h.State.Chain);
        Assert.NotNull(h.State.HandOffKey);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.DecisionDeadline, h.State.DueAt);
        Assert.Contains(h.F.Gateway.Callbacks, c => c.Body.GetProperty("callbackId").GetString() == DiscussionOrchestration.DecisionCallbackPrefix + h.State.HandOffKey);
    }

    [Theory]
    [InlineData(true, null)]
    [InlineData(false, DiscussionOrchestration.NoHeartbeat)]
    public async Task An_Agent_without_an_open_Heartbeat_cannot_orchestrate(bool heartbeat, string? refusal)
    {
        using var h = new Harness(heartbeat: heartbeat, orchestrated: false);

        var discussion = (await h.F.Store.GetAsync("target"))!;

        Assert.Equal(refusal, await DiscussionOrchestration.RefusalAsync(h.F.Store, discussion, default));
    }

    [Fact]
    public void Live_Heartbeat_and_confidential_discussions_cannot_be_orchestrated()
    {
        var chat = Chat();
        Assert.Null(DiscussionOrchestration.Refusal(chat));
        Assert.NotNull(DiscussionOrchestration.Refusal(chat with { Type = "live" }));
        Assert.NotNull(DiscussionOrchestration.Refusal(chat with { Type = "heartbeat" }));
        Assert.NotNull(DiscussionOrchestration.Refusal(chat with { Confidential = true }));
        Assert.NotNull(DiscussionOrchestration.Refusal(chat with { AgentId = null }));
    }

    [Fact]
    public void Only_an_active_orchestrated_discussion_carries_the_context_line()
    {
        Assert.Empty(DiscussionOrchestration.ContextLines(Chat()));
        Assert.Single(DiscussionOrchestration.ContextLines(Chat() with { Orchestrated = true }));
        Assert.Empty(DiscussionOrchestration.ContextLines(Chat() with { Orchestrated = true, Status = DiscussionStatus.Archiving }));
    }

    [Fact]
    public async Task The_mark_and_its_mechanics_reach_the_wire_and_nothing_the_summary_says()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");

        var read = (await h.F.Store.GetAsync("target"))!;
        Assert.True(read.Orchestrated);
        var info = JsonSerializer.SerializeToElement(DiscussionStore.ToInfo(read));
        Assert.True(info.GetProperty("orchestrated").GetBoolean());
        var orchestration = info.GetProperty("orchestration");
        Assert.Equal(["state", "dueAt", "chain", "settledReason", "settledBy", "settledAt"],
            orchestration.EnumerateObject().Select(p => p.Name).ToArray());
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.SafetyNet, orchestration.GetProperty("dueAt").GetDateTimeOffset());
        Assert.Equal("ongoing", orchestration.GetProperty("state").GetString());
        Assert.Equal(JsonValueKind.Null, orchestration.GetProperty("settledReason").ValueKind);
    }

    private static async Task<DiscussionRead> SettleAsync(Harness h, string reason = OrchestrationState.Complete, string by = "summary")
    {
        var discussion = (await h.F.Store.GetAsync("target"))!;
        Assert.NotNull(await DiscussionOrchestration.SettleAsync(h.F.Entities, discussion, reason, by, h.Clock.Now, null, default));
        return (await h.F.Store.GetAsync("target"))!;
    }

    [Theory]
    [InlineData(true)]    // the person writes
    [InlineData(false)]   // a note reaches it (an Agent's, the Heartbeat's)
    public async Task New_input_unsettles_it_and_its_turn_arms_as_usual(bool fromPerson)
    {
        using var h = new Harness();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(null, null, 4), default);
        var discussion = await SettleAsync(h, OrchestrationState.NeedsYou);
        Assert.True(h.State.IsSettled);

        await DiscussionOrchestration.RegisterPromptAsync(new RedComputeClient(h.F.Gateway), h.F.Entities, discussion, "s", "uid-in",
            fromPerson, null, default);

        Assert.False(h.State.IsSettled);
        Assert.Equal((null, null), (h.State.SettledBy, h.State.SettledAt));
        Assert.Equal(fromPerson ? 0 : 4, h.State.Chain);   // only the person resets the count
        await h.Settled("turn-2");
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.QuietWindow, h.State.DueAt);
        h.Clock.Now = h.State.DueAt!.Value;
        Assert.Equal(1, await h.Sweeper.SweepAsync());
    }

    [Fact]
    public async Task Settled_it_is_never_repaired_and_its_turns_end_without_a_hand_off()
    {
        using var h = new Harness();
        await h.Settled();
        await SettleAsync(h, OrchestrationState.NoDecision, DiscussionOrchestration.ByNova);
        Assert.Null(h.State.DueAt);

        // A turn settled while it was parked (the one that was already running) leaves it parked.
        Assert.Equal(200, await h.Settled("turn-2"));
        Assert.Null(h.State.DueAt);
        Assert.Equal(OrchestrationState.NoDecision, h.State.Settled);

        h.Clock.Now += TimeSpan.FromDays(1);
        Assert.Equal(0, await h.Sweeper.SweepAsync());
        Assert.Null(h.State.DueAt);
        Assert.Empty(h.HeartbeatMessages);
    }

    [Fact]
    public async Task A_state_an_older_build_stored_reads_as_mechanics_only()
    {
        using var h = new Harness();
        var due = h.Clock.Now;
        // The open-ended watch and the Heartbeat's own note are gone: a watch reads as an ordinary due arm.
        await h.F.Store.PatchAsync(h.F.Target.Id, new JsonObject
        {
            ["orchestration"] = new JsonObject { ["dueAt"] = due.ToString("O"), ["turn"] = "watch:3:2", ["chain"] = 3, ["revisits"] = 2 },
        });
        var old = h.State;
        Assert.False(old.IsSettled);
        Assert.Equal((due, "watch:3:2", 3, null), (old.DueAt, old.TurnKey, old.Chain, old.HandOffKey));
        Assert.Equal(1, await h.Sweeper.SweepAsync());
        Assert.Contains("went idle", Assert.Single(h.HeartbeatMessages).Content);

        var settledBefore = OrchestrationState.Read(new JsonObject
        {
            ["orchestration"] = new JsonObject { ["chain"] = 2, ["settled"] = "heartbeat", ["settledBy"] = "agent:nova", ["settledNote"] = "Shipped." },
        });
        Assert.Equal((OrchestrationState.ByHeartbeat, "agent:nova"), (settledBefore.Settled, settledBefore.SettledBy));
        Assert.DoesNotContain("settledNote", settledBefore.ToJson().Select(p => p.Key));

        // Nor does a value this build does not know settle it.
        Assert.False(OrchestrationState.Read(new JsonObject
        {
            ["orchestration"] = new JsonObject { ["dueAt"] = null, ["chain"] = 0, ["settled"] = "maybe" },
        }).IsSettled);
    }

    [Fact]
    public async Task A_state_lives_on_the_entity_and_survives_a_restart()
    {
        using var h = new Harness();
        await h.Waits("discussion:other");

        // A new process: a fresh store and sweeper over the same entities.
        var discussions = CallbackDeliveryTests.Proxy.Create<IDiscussions>((method, _) => throw new NotSupportedException(method));
        var store = new DiscussionStore(h.F.Entities, discussions, null);
        var read = (await store.GetAsync("target"))!;

        Assert.Equal("discussion:other", read.Orchestration!.WaitingOn);
        Assert.Equal(h.Clock.Now, read.Orchestration.WaitingSince);
        Assert.Equal(h.Clock.Now + DiscussionOrchestration.SafetyNet, read.Orchestration.DueAt);
        var sweeper = new OrchestrationSweeper(store, h.F.Entities, h.F.Injector, new RedComputeClient(h.F.Gateway), clock: h.Clock);
        h.Clock.Now += TimeSpan.FromHours(2);
        Assert.Equal(0, await sweeper.SweepAsync());
        Assert.Empty(h.HeartbeatMessages);
    }

    [Fact]
    public async Task Turning_the_mark_on_again_takes_it_from_there()
    {
        using var h = new Harness();
        var discussion = await SettleAsync(h);

        await DiscussionOrchestration.HandOffNowAsync(h.F.Store, h.F.Entities, h.F.Injector, discussion, default, h.Clock);

        Assert.False(h.State.IsSettled);
        Assert.Single(h.HeartbeatMessages);
    }

    [Fact]
    public async Task Only_an_Orchestrated_discussion_settles_and_settling_twice_changes_nothing()
    {
        using var h = new Harness();
        var first = await SettleAsync(h);
        var at = h.State.SettledAt;
        h.Clock.Now += TimeSpan.FromMinutes(5);
        Assert.NotNull(await DiscussionOrchestration.SettleAsync(h.F.Entities, first, OrchestrationState.Complete, "summary", h.Clock.Now, null, default));
        Assert.Equal(at, h.State.SettledAt);

        Assert.Null(await DiscussionOrchestration.SettleAsync(h.F.Entities, first with { Orchestrated = false },
            OrchestrationState.Complete, "summary", h.Clock.Now, null, default));
        Assert.Null(await DiscussionOrchestration.SettleAsync(h.F.Entities, first, "whenever", "summary", h.Clock.Now, null, default));
    }

    [Fact]
    public async Task Each_prompt_registers_its_own_durable_idle_callback()
    {
        using var h = new Harness();
        var requests = new List<(string Url, string Body)>();
        var client = new RedComputeClient(CallbackDeliveryTests.Proxy.Create<IComputeGateway>((_, args) =>
        {
            var request = (HttpRequestMessage)args[0]!;
            requests.Add((request.RequestUri!.ToString(), request.Content!.ReadAsStringAsync().GetAwaiter().GetResult()));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));
        }));
        var discussion = (await h.F.Store.GetAsync("target"))!;

        await DiscussionOrchestration.RegisterPromptAsync(client, h.F.Entities, discussion with { Orchestrated = false }, "s1", "uid-1", false, null, default);
        Assert.Empty(requests);

        await DiscussionOrchestration.RegisterPromptAsync(client, h.F.Entities, discussion, "s1", "uid-1", false, null, default);

        var (url, body) = Assert.Single(requests);
        Assert.EndsWith("/ai-session/sessions/s1/callback", url);
        using var json = JsonDocument.Parse(body);
        Assert.Equal("orch-uid-1", json.RootElement.GetProperty("callbackId").GetString());
        Assert.Equal("uid-1", json.RootElement.GetProperty("promptMessageUid").GetString());
        Assert.EndsWith("callbacks/session-complete?discussionId=target&orchestrated=1", json.RootElement.GetProperty("url").GetString());
    }

    private static HttpContext CallbackContext(string query, string body)
    {
        var ctx = new DefaultHttpContext();
        ctx.Connection.RemoteIpAddress = IPAddress.Loopback;
        ctx.Request.QueryString = new(query);
        ctx.Request.ContentType = "application/json";
        ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
        return ctx;
    }

    [Fact]
    public async Task The_session_complete_route_branches_on_the_orchestrated_flag()
    {
        using var h = new Harness();
        var ctx = CallbackContext("?discussionId=target&orchestrated=1",
            """{"sessionId":"target-session","status":"Idle","callbackId":"orch-p","promptMessageUid":"p","turnId":"t"}""");

        var result = await CallbackEndpoints.HandleSessionCompleteAsync(ctx, h.F.Store, h.F.Injector, h.F.Live);

        Assert.Equal(200, ((IStatusCodeHttpResult)result).StatusCode ?? 200);
        Assert.NotNull(h.State.DueAt);
        Assert.Empty(h.F.Records); // no delegation event in the discussion, no LIVE line
    }

    [Fact]
    public async Task The_session_complete_route_branches_on_the_decision_flag()
    {
        using var h = new Harness();
        var key = await h.HandedOverAsync();
        var records = h.F.Records.Count;
        var ctx = CallbackContext($"?discussionId=target&orchestrationDecision={key}",
            $$"""{"sessionId":"heartbeat-session","status":"Idle","callbackId":"orchdec-{{key}}","promptMessageUid":"{{key}}","turnId":"hb"}""");

        var result = await CallbackEndpoints.HandleSessionCompleteAsync(ctx, h.F.Store, h.F.Injector, h.F.Live);

        Assert.Equal(200, ((IStatusCodeHttpResult)result).StatusCode ?? 200);
        Assert.Equal(DiscussionOrchestration.RetryPrefix + key, h.State.TurnKey);
        Assert.Equal(records, h.F.Records.Count);   // no delegation event anywhere
    }

    private static DiscussionRead Chat() => new("c1", "A chat", "s1", DiscussionStatus.Idle,
        DateTime.UtcNow, DateTime.UtcNow, 0, null, "owner", Guid.NewGuid(), "agent-1");
}

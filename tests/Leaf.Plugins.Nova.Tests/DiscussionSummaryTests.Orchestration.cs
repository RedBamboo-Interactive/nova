using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// An Orchestrated discussion has one status record with two authors: the Fast summarizer after its turns, and its
// Heartbeat's decision, which is that summary (source agent), written in the same patch as the orchestration state.
// It settles when its current summary is complete or needs its person, and every decision carries a concrete line.
public sealed partial class DiscussionSummaryTests
{
    private static readonly SummaryText Complete = Waiting with { Status = "complete", NextStep = null };
    private static readonly SummaryText NeedsYouText = Waiting with
    {
        Status = "needs_you", WaitingOn = SummaryText.You, UserAction = "Approve the lab booking",
    };

    private static LeafEntity OrbitB(string owner, string status = "idle") => CallbackDeliveryTests.Entity("discussion", DiscussionStore.Slug("orbit-b"), new()
    {
        ["discussion_id"] = "orbit-b", ["app"] = "nova", ["type"] = "chat", ["status"] = status, ["title"] = "Orbit B",
        ["agent"] = Guid.NewGuid().ToString(), ["session_id"] = "b-session", ["owner_id"] = owner,
        ["last_activity"] = "2026-11-27T21:00:00Z",
    });

    private static async Task<Harness> OrchestratedAsync(Func<string, IEnumerable<LeafEntity>>? more = null)
    {
        var h = new Harness(heartbeat: true, more);
        Assert.NotNull(await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, true));
        await h.Summaries.SetDefaultAsync(h.Owner, true, default);
        return h;
    }

    /// <summary>Stores a current summary as generation would have, without the save path's own settling.</summary>
    private static async Task StoreSummaryAsync(Harness h, SummaryText text)
    {
        var d = await h.ReadAsync();
        var summary = new DiscussionSummary("stored", text, "fast", h.Clock.Now, h.F.AgentId.ToString(), d.SessionId!, d.LastActivity);
        await h.F.Store.PatchAsync(h.F.Target.Id, new JsonObject
        {
            [DiscussionSummary.DataKey] = JsonSerializer.SerializeToNode(summary, DiscussionSummary.Json),
        });
    }

    private static async Task ArmAsync(Harness h)
        => await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id, _ => new(h.Clock.Now, "turn-1", 0), default);

    private static OrchestrationSweeper Sweeper(Harness h) => new(h.F.Store, h.F.Entities, h.F.Injector,
        new RedComputeClient(h.F.Gateway), clock: h.Clock, summaries: h.Summaries, events: h.Events);

    private static OrchestrationState State(Harness h) => OrchestrationState.Read(h.F.TargetData);
    private static IEnumerable<DiscussionMessage> HeartbeatNotes(Harness h) => h.F.Records.Where(m => m.DiscussionId != h.F.Target.Id);

    private static Task<IResult> DecideAsync(Harness h, OrchestrationDecisionRequest request, HttpContext? ctx = null,
        DelegationActivity? delegations = null)
        => h.ReadAsync().ContinueWith(d => OrchestrationDecisions.DecideAsync(d.Result, request, ctx ?? h.Agent(h.F.AgentId),
            h.F.Store, h.F.Injector, h.Summaries, new RedComputeClient(h.F.Gateway), delegations, h.Clock)).Unwrap();

    private static int Code(IResult result) => ((IStatusCodeHttpResult)result).StatusCode ?? 200;

    private static JsonElement Body(IResult result)
        => JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value, DiscussionSummary.Json);

    /// <summary>The target's last patch wrote the summary and the orchestration state together.</summary>
    private static void WroteTogether(Harness h)
    {
        var last = h.F.Patches.Last(p => p.Entity == h.F.Target.Id);
        Assert.Contains(DiscussionSummary.DataKey, last.Keys);
        Assert.Contains(OrchestrationState.DataKey, last.Keys);
    }

    private static readonly OrchestrationDecisionRequest Done = new("settle", "Migration shipped",
        "You have the new schema live on production; the old tables are dropped.", Outcome: "done");

    [Theory]
    [InlineData("complete")]
    [InlineData("needs_you")]
    public async Task A_complete_or_needs_you_summary_settles_it_instead_of_handing_it_over(string status)
    {
        using var h = await OrchestratedAsync();
        await StoreSummaryAsync(h, status == "complete" ? Complete : NeedsYouText);
        await ArmAsync(h);
        var sweeper = Sweeper(h);

        Assert.Equal(0, await sweeper.SweepAsync());

        var state = State(h);
        Assert.Equal((status, DiscussionSummaries.SettledBySummary), (state.Settled, state.SettledBy));
        Assert.Equal((null, null), (state.DueAt, state.TurnKey));
        Assert.Empty(HeartbeatNotes(h));
        Assert.Contains(h.Events.Invalidations, e => e["change"]?.GetValue<string>() == "orchestration");

        // Hours later: still parked, nothing repaired, no hand-off.
        h.Clock.Now += TimeSpan.FromHours(5);
        Assert.Equal(0, await sweeper.SweepAsync());
        Assert.Empty(HeartbeatNotes(h));
        Assert.Null(State(h).DueAt);
    }

    [Fact]
    public async Task A_waiting_summary_keeps_it_ongoing_and_handed_over_for_a_decision()
    {
        using var h = await OrchestratedAsync();
        await StoreSummaryAsync(h, Waiting);
        await ArmAsync(h);

        Assert.Equal(1, await Sweeper(h).SweepAsync());

        Assert.False(State(h).IsSettled);
        Assert.Contains("orchestrated-idle", Assert.Single(HeartbeatNotes(h)).Content);
        Assert.NotNull(State(h).HandOffKey);
    }

    [Theory]
    [InlineData("complete")]
    [InlineData("needs_you")]
    public async Task Saving_a_complete_or_needs_you_summary_settles_it_at_once(string status)
    {
        using var h = await OrchestratedAsync();
        await ArmAsync(h);
        var d = await h.ReadAsync();

        var (code, _) = await h.Summaries.AuthorAsync(d, h.Agent(h.F.AgentId), DiscussionSummaries.Version(d),
            status == "complete" ? Complete : NeedsYouText);

        Assert.Equal(200, code);
        Assert.Equal(status, State(h).Settled);
        Assert.Null(State(h).DueAt);
        Assert.Equal(0, await Sweeper(h).SweepAsync());
        Assert.Empty(HeartbeatNotes(h));
    }

    [Fact]
    public void Settling_follows_the_summary_as_the_owner_sees_it()
    {
        static string? Reason(DiscussionRead d, Func<string, DiscussionRead?>? lookup = null)
            => DiscussionSummaries.SettlingReason(d, DiscussionSummaries.View(d, true, lookup));
        var needsYou = new SummaryText("needs_you", "Launch approval", "Ready to launch.", null, "Approve the Sandbox launch", SummaryText.You);
        var waitingOnB = new SummaryText("waiting", "Waiting on B", "B must finish first.", null, null, "discussion:b");

        Assert.Equal("complete", Reason(Discussion("a", Complete)));
        Assert.Equal("needs_you", Reason(Discussion("a", needsYou)));
        Assert.Null(Reason(Discussion("a", Waiting)));
        Assert.Null(Reason(Discussion("a", Complete, stale: true)));                 // stale: a newer turn decides
        Assert.Null(Reason(Discussion("a", Complete, status: "thinking")));          // running: not settled
        Assert.Null(Reason(Discussion("a", Complete) with { SessionId = "other" })); // another session's summary
        Assert.Null(DiscussionSummaries.SettlingReason(Discussion("a", Complete), DiscussionSummaries.View(Discussion("a", Complete), false)));

        // Waiting on a discussion of the same owner that needs them resolves to needs_you, and settles.
        var b = Discussion("b", needsYou);
        Assert.Equal("needs_you", Reason(Discussion("a", waitingOnB), id => id == "b" ? b : null));
        Assert.Null(Reason(Discussion("a", waitingOnB), id => id == "b" ? Discussion("b", Waiting) : null));
    }

    [Fact]
    public async Task A_summary_saved_on_the_awaited_discussion_settles_the_one_waiting_on_it()
    {
        // The target waits on Orbit B, another discussion of the same owner.
        using var h = await OrchestratedAsync(owner => [OrbitB(owner)]);
        await StoreSummaryAsync(h, new SummaryText("waiting", "Waiting on Orbit B", "Orbit B must land first.", null, null, "discussion:orbit-b"));
        await ArmAsync(h);
        Assert.False(State(h).IsSettled);

        // Orbit B now needs its person: the target, waiting on it, needs them too, and settles straight away.
        var b = (await h.F.Store.GetAsync("orbit-b"))!;
        var (code, _) = await h.Summaries.AuthorAsync(b, h.Person(), DiscussionSummaries.Version(b), NeedsYouText);

        Assert.Equal(200, code);
        Assert.Equal((OrchestrationState.NeedsYou, DiscussionSummaries.SettledBySummary), (State(h).Settled, State(h).SettledBy));
        Assert.Null(State(h).DueAt);
        Assert.Equal(0, await Sweeper(h).SweepAsync());
        Assert.Empty(HeartbeatNotes(h));
    }

    // ── the decision is the summary ──

    [Fact]
    public async Task Continue_sends_the_step_and_its_summary_says_in_progress_with_that_step()
    {
        using var h = await OrchestratedAsync();
        await ArmAsync(h);
        Assert.Equal(1, await Sweeper(h).SweepAsync());
        Assert.NotNull(State(h).HandOffKey);

        var result = await DecideAsync(h, new("continue", "Migrating staging", "You have the schema change written; it now runs on staging.",
            NextStep: "Run the migration on staging and report the row counts", Message: "Run the migration on staging, then report the row counts per table."));

        Assert.Equal(200, Code(result));
        Assert.Contains(h.F.TargetMessages, m => m.Content.Contains("Run the migration on staging, then report the row counts per table."));
        var summary = (await h.ReadAsync()).AutoSummary!;
        Assert.Equal(("agent", h.F.AgentId.ToString()), (summary.Source, summary.UpdatedBy));
        Assert.Equal(new SummaryText("in_progress", "Migrating staging", "You have the schema change written; it now runs on staging.",
            "Run the migration on staging and report the row counts", null), summary.Text);
        Assert.Equal((null, 0, false), (State(h).HandOffKey, State(h).HandOffAttempt, State(h).IsSettled));
        Assert.Equal("continue", Body(result).GetProperty("decision").GetString());
    }

    [Fact]
    public async Task Wait_on_a_driven_discussion_records_it_with_its_summary_in_one_write()
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner)]);
        Assert.NotNull(await h.F.Store.SetOrchestratedAsync((await h.F.Store.GetAsync("orbit-b"))!.EntityId, true));

        var result = await DecideAsync(h, new("wait", "Waits on Orbit B", "You get the release notes once Orbit B ships the build.",
            NextStep: "Orbit B must ship build 1.4; the release notes need its changelog", On: "discussion:orbit-b"));

        Assert.Equal(200, Code(result));
        WroteTogether(h);
        var summary = (await h.ReadAsync()).AutoSummary!;
        Assert.Equal(("agent", "waiting", "discussion:orbit-b"), (summary.Source, summary.Text.Status, summary.Text.WaitingOn));
        Assert.Equal("Orbit B must ship build 1.4; the release notes need its changelog", summary.Text.NextStep);
        var state = State(h);
        Assert.Equal(("discussion:orbit-b", h.Clock.Now, h.Clock.Now + DiscussionOrchestration.SafetyNet),
            (state.WaitingOn, state.WaitingSince, state.DueAt));
        Assert.False(state.IsSettled);
    }

    [Fact]
    public async Task Wait_on_a_running_discussion_with_Auto_summary_is_accepted_and_its_next_fast_summary_wakes_it()
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner, status: "thinking")]);
        h.F.Gateway.SessionStatuses["b-session"] = "Active";
        Assert.Equal(200, Code(await DecideAsync(h, new("wait", "Waits on Orbit B", "You get the report once Orbit B's benchmark ends.",
            NextStep: "Orbit B must finish the benchmark run; the report quotes its numbers", On: "discussion:orbit-b"))));
        Assert.Equal("discussion:orbit-b", State(h).WaitingOn);

        // Orbit B's turn settles and the Fast summarizer writes it up: that wakes the target.
        var b = (await h.F.Store.GetAsync("orbit-b"))!;
        // (This harness's Compute answers for one session, so Orbit B takes it.)
        await h.F.Store.PatchAsync(b.EntityId, new JsonObject { ["agent"] = h.F.AgentId.ToString(), ["status"] = "idle", ["session_id"] = "target-session" });
        h.Clock.Now = h.Compute.EndedAt.AddMinutes(3);
        await h.Summaries.SweepAsync([(await h.F.Store.GetAsync("orbit-b"))!], default);
        Assert.Equal("fast", (await h.F.Store.GetAsync("orbit-b"))!.AutoSummary?.Source);

        Assert.Null(State(h).WaitingOn);
        Assert.Equal("wake:turn:discussion:orbit-b", State(h).TurnKey);
        Assert.Equal(h.Clock.Now, State(h).DueAt);
    }

    [Fact]
    public async Task Wait_on_a_running_discussion_stored_with_the_retired_opt_out_is_accepted()
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner, status: "thinking")]);
        h.F.Gateway.SessionStatuses["b-session"] = "Active";
        await h.F.Store.PatchAsync((await h.F.Store.GetAsync("orbit-b"))!.EntityId, new JsonObject { ["auto_summary_override"] = false });

        Assert.Equal(200, Code(await DecideAsync(h, new("wait", "Waits on Orbit B", "You get the report once Orbit B's benchmark ends.",
            NextStep: "Orbit B must finish the benchmark run; the report quotes its numbers", On: "discussion:orbit-b"))));
        Assert.Equal("discussion:orbit-b", State(h).WaitingOn);
    }

    [Theory]
    [InlineData("discussion:orbit-b", "idle", "is not driven")]                    // idle and not Orchestrated
    [InlineData("discussion:orbit-b", "running-no-summary", "gets no summaries")] // nothing would report its turn
    [InlineData("discussion:target", "idle", "cannot wait on itself")]
    [InlineData("discussion:nowhere", "idle", "not one of its person's open discussions")]
    [InlineData("discussion:orbit-b", "waits-on-target", "already waits on this one")]
    [InlineData("delegation:worker-9", "idle", "not a delegation of this discussion that is still running")]
    public async Task Wait_is_refused_when_what_it_waits_on_is_not_driven(string on, string orbit, string why)
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner)]);
        var b = (await h.F.Store.GetAsync("orbit-b"))!;
        if (orbit == "running-no-summary")
        {
            h.F.Gateway.SessionStatuses["b-session"] = "Active";
            await h.F.Store.PatchAsync(b.EntityId, new JsonObject { ["confidential"] = true });
        }
        if (orbit == "waits-on-target")
        {
            await h.F.Store.SetOrchestratedAsync(b.EntityId, true);
            await DiscussionOrchestration.UpdateAsync(h.F.Entities, b.EntityId, s => s with
            {
                WaitingOn = "discussion:target", WaitingSince = h.Clock.Now, DueAt = h.Clock.Now + TimeSpan.FromDays(1), TurnKey = "wait:discussion:target",
            }, default);
        }
        var noLinks = CallbackDeliveryTests.Proxy.Create<IDiscussions>((_, _) => Task.FromResult<IReadOnlyList<DiscussionMessage>>([]));
        var delegations = new DelegationActivity(noLinks, new RedComputeClient(h.Compute), h.F.Entities);
        var before = State(h);
        var patches = h.F.Patches.Count(p => p.Entity == h.F.Target.Id);

        var result = await DecideAsync(h, new("wait", "Waits", "You get it once the other work lands.",
            NextStep: "It must deliver the signed build; the release needs it", On: on), delegations: delegations);

        Assert.Equal(409, Code(result));
        var body = Body(result);
        Assert.Equal("wait_target_not_driven", body.GetProperty("error").GetString());
        Assert.Contains(why, body.GetProperty("message").GetString());
        Assert.Equal(before, State(h));
        Assert.Equal(patches, h.F.Patches.Count(p => p.Entity == h.F.Target.Id));
    }

    [Fact]
    public async Task Settle_done_writes_complete_with_what_was_achieved_and_settles_in_one_write()
    {
        using var h = await OrchestratedAsync();
        await ArmAsync(h);

        Assert.Equal(200, Code(await DecideAsync(h, Done)));

        WroteTogether(h);
        var summary = (await h.ReadAsync()).AutoSummary!;
        Assert.Equal(("agent", "complete", "You have the new schema live on production; the old tables are dropped."),
            (summary.Source, summary.Text.Status, summary.Text.Overview));
        var state = State(h);
        Assert.Equal((OrchestrationState.Complete, $"agent:{h.F.AgentId}", h.Clock.Now), (state.Settled, state.SettledBy, state.SettledAt));
        Assert.Null(state.DueAt);
        Assert.Contains(h.Events.Invalidations, e => e["change"]?.GetValue<string>() == "orchestration");
        Assert.Contains(h.Events.Invalidations, e => e["change"]?.GetValue<string>() == "summary");
        h.Clock.Now += TimeSpan.FromHours(3);
        Assert.Equal(0, await Sweeper(h).SweepAsync());
        Assert.Empty(HeartbeatNotes(h));
    }

    [Fact]
    public async Task Settle_needs_you_shows_its_person_the_exact_action_and_where()
    {
        using var h = await OrchestratedAsync();
        await ArmAsync(h);

        Assert.Equal(200, Code(await DecideAsync(h, new("settle", "Merge waits on you", "You have PR 42 green and reviewed; only the merge is left.",
            UserAction: "Approve and merge PR 42 in GitHub", Outcome: "needs_you"))));

        WroteTogether(h);
        var d = await h.ReadAsync();
        var view = DiscussionSummaries.View(d, true);
        Assert.False(view.Stale);
        Assert.Equal(("needs_you", "Approve and merge PR 42 in GitHub", SummaryText.You),
            (view.Summary!.Text.Status, view.Summary.Text.UserAction, view.Summary.Text.WaitingOn));
        Assert.Equal((OrchestrationState.NeedsYou, $"agent:{h.F.AgentId}"), (State(h).Settled, State(h).SettledBy));
        // The wire carries the mechanics; the words are the summary's alone.
        var info = JsonSerializer.SerializeToElement(DiscussionStore.ToInfo(d)).GetProperty("orchestration");
        Assert.Equal("needs_you", info.GetProperty("settledReason").GetString());
        Assert.False(info.TryGetProperty("settledNote", out _));
        Assert.DoesNotContain("PR 42", info.GetRawText());
    }

    [Fact]
    public async Task The_owner_may_decide_too_and_it_records_them()
    {
        using var h = await OrchestratedAsync();

        Assert.Equal(200, Code(await DecideAsync(h, Done, h.Person())));

        Assert.Equal($"person:{h.Owner}", State(h).SettledBy);
        Assert.Equal(("agent", h.Owner), ((await h.ReadAsync()).AutoSummary!.Source, (await h.ReadAsync()).AutoSummary!.UpdatedBy));
    }

    // ── one concrete line per decision ──

    [Theory]
    [InlineData("Nothing to do")]
    [InlineData("nothing to do for now.")]
    [InlineData("Still waiting")]
    [InlineData("Still waiting on the build")]
    [InlineData("No change")]
    [InlineData("No changes yet")]
    [InlineData("Monitoring")]
    [InlineData("Keep monitoring it")]
    [InlineData("Wait and see")]
    [InlineData("n/a")]
    [InlineData("none")]
    [InlineData("TBD")]
    [InlineData("Rien à faire")]
    [InlineData("Toujours en attente")]
    [InlineData("Aucun changement pour l'instant")]
    [InlineData("En surveillance")]
    public void A_vague_line_is_vague(string line) => Assert.True(OrchestrationDecisions.IsVague(line));

    [Theory]
    [InlineData("Run the migration on staging and report the row counts")]
    [InlineData("Merge PR 42")]
    [InlineData("Waiting for PR 42's CI to pass before merging it")]
    [InlineData("Orbit B must ship build 1.4; the release notes need its changelog")]
    [InlineData("Approuvez la fusion de la PR 42 dans GitHub")]
    [InlineData("Nothing blocks the merge of PR 42 now: merge it")]
    public void A_concrete_line_is_not(string line) => Assert.False(OrchestrationDecisions.IsVague(line));

    [Theory]
    [InlineData("continue", "nextStep")]
    [InlineData("wait", "nextStep")]
    [InlineData("needs_you", "userAction")]
    [InlineData("done", "overview")]
    public async Task A_decision_with_a_vague_line_is_refused_and_writes_nothing(string decision, string field)
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner)]);
        await h.F.Store.SetOrchestratedAsync((await h.F.Store.GetAsync("orbit-b"))!.EntityId, true);
        await ArmAsync(h);
        var before = State(h);
        OrchestrationDecisionRequest request = decision switch
        {
            "continue" => new("continue", "Next", "You have it ready to go on.", NextStep: "Nothing to do", Message: "Carry on."),
            "wait" => new("wait", "Waits", "You get it once Orbit B lands.", NextStep: "Still waiting", On: "discussion:orbit-b"),
            "needs_you" => new("settle", "Needs you", "You have it blocked.", UserAction: "Monitoring", Outcome: "needs_you"),
            _ => new("settle", "Done", "No change", Outcome: "done"),
        };

        var result = await DecideAsync(h, request);

        Assert.Equal(400, Code(result));
        var body = Body(result);
        Assert.Equal(("vague_line", field), (body.GetProperty("error").GetString(), body.GetProperty("field").GetString()));
        Assert.Equal(before, State(h));
        Assert.Null((await h.ReadAsync()).AutoSummary);
        Assert.Empty(h.F.TargetMessages);
    }

    [Fact]
    public async Task Every_decision_needs_its_line_a_label_and_an_overview()
    {
        using var h = await OrchestratedAsync();
        const string label = "Next", overview = "You have it ready to go on.";
        foreach (var request in new OrchestrationDecisionRequest[]
        {
            new("continue", label, overview, Message: "Carry on with the tests."),                      // no nextStep
            new("continue", label, overview, NextStep: "Run the integration tests on CI"),              // no message
            new("wait", label, overview, On: "discussion:orbit-b"),                                     // no nextStep
            new("wait", label, overview, NextStep: "Orbit B must ship build 1.4 for the notes"),        // no on
            new("wait", label, overview, NextStep: "Orbit B must ship build 1.4 for the notes", On: "orbit-b"),
            new("settle", label, overview, Outcome: "needs_you"),                                       // no userAction
            new("settle", label, overview),                                                             // no outcome
            new("leave", label, overview),
            new("settle", null, overview, Outcome: "done"),
            new("settle", label, null, Outcome: "done"),
            new("settle", new string('x', 65), overview, Outcome: "done"),
            new("settle", label, "two\nlines of overview that say it", Outcome: "done"),
        })
            Assert.Equal(400, Code(await DecideAsync(h, request)));
        Assert.Null((await h.ReadAsync()).AutoSummary);
        Assert.False(State(h).IsSettled);
    }

    [Fact]
    public async Task Only_the_owner_or_its_Agent_decides_and_only_while_Orchestrated()
    {
        using var h = await OrchestratedAsync();
        var before = State(h);
        foreach (var foreign in new[] { h.Person(Guid.NewGuid().ToString()), h.Agent(Guid.NewGuid()) })
            Assert.Equal(403, Code(await DecideAsync(h, Done, foreign)));
        Assert.Equal(before, State(h));

        await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, false);
        Assert.Equal(409, Code(await DecideAsync(h, Done)));
        Assert.Null((await h.ReadAsync()).AutoSummary);
    }

    // ── two authors ──

    [Theory]
    [InlineData("settle")]
    [InlineData("wait")]
    public async Task The_Fast_summarizer_does_not_overwrite_the_decision_of_the_turn_it_describes(string decision)
    {
        using var h = await OrchestratedAsync(owner => [OrbitB(owner)]);
        await h.F.Store.SetOrchestratedAsync((await h.F.Store.GetAsync("orbit-b"))!.EntityId, true);
        Assert.Equal(200, Code(await DecideAsync(h, decision == "settle" ? Done
            : new("wait", "Waits on Orbit B", "You get the notes once Orbit B ships.", NextStep: "Orbit B must ship build 1.4 for the notes", On: "discussion:orbit-b"))));
        var decided = (await h.ReadAsync()).AutoSummary!;

        // The turn the Heartbeat decided on ended before the decision: the Fast summary of it changes nothing.
        Assert.True(decided.UpdatedAt >= h.Compute.EndedAt);
        await h.SweepAsync();
        h.Clock.Now += TimeSpan.FromMinutes(40);
        await h.SweepAsync();

        Assert.Equal(0, h.Compute.Generations);
        Assert.Equal(decided, (await h.ReadAsync()).AutoSummary);
    }

    [Fact]
    public async Task Across_continue_and_its_turn_the_Fast_summary_takes_over_then_the_next_decision_again()
    {
        using var h = await OrchestratedAsync();
        Assert.Equal(200, Code(await DecideAsync(h, new("continue", "Migrating staging", "You have the change running on staging.",
            NextStep: "Run the migration on staging and report the row counts", Message: "Run the migration on staging."))));
        Assert.Equal("agent", (await h.ReadAsync()).AutoSummary!.Source);

        // That step's turn runs and settles: newer activity, so the Fast summary of that turn replaces the decision.
        await h.F.Store.PatchAsync(h.F.Target.Id, new JsonObject { ["last_activity"] = "2026-11-27T21:06:00Z" });
        h.Clock.Now = DateTimeOffset.Parse("2026-11-27T21:10:00Z");
        await h.SweepAsync();
        Assert.Equal(("fast", Waiting), ((await h.ReadAsync()).AutoSummary!.Source, (await h.ReadAsync()).AutoSummary!.Text));

        // The next hand-off's decision is the summary again.
        Assert.Equal(200, Code(await DecideAsync(h, Done)));
        Assert.Equal(("agent", "complete"), ((await h.ReadAsync()).AutoSummary!.Source, (await h.ReadAsync()).AutoSummary!.Text.Status));
    }

    [Fact]
    public async Task Once_not_Orchestrated_a_persons_message_and_a_new_turn_let_the_Fast_summary_take_over()
    {
        using var h = await OrchestratedAsync();
        Assert.Equal(200, Code(await DecideAsync(h, Done)));
        await h.F.Store.SetOrchestratedAsync(h.F.Target.Id, false);
        await h.SweepAsync();
        Assert.Equal("agent", (await h.ReadAsync()).AutoSummary!.Source);   // nothing newer yet

        await h.F.Store.PatchAsync(h.F.Target.Id, new JsonObject { ["last_activity"] = "2026-11-27T21:06:00Z" });
        h.Clock.Now = DateTimeOffset.Parse("2026-11-27T21:10:00Z");
        await h.SweepAsync();

        Assert.Equal("fast", (await h.ReadAsync()).AutoSummary!.Source);
    }

    [Fact]
    public async Task With_Auto_summary_off_an_Orchestrated_discussion_still_shows_its_decisions()
    {
        using var h = await OrchestratedAsync();
        await h.Summaries.SetDefaultAsync(h.Owner, false, default);

        Assert.Equal(200, Code(await DecideAsync(h, Done)));

        var view = await h.Summaries.ViewAsync(await h.ReadAsync(), default);
        Assert.True(view.Enabled);
        Assert.Equal("complete", view.Summary!.Text.Status);
    }

    [Fact]
    public async Task No_decision_twice_settles_it_with_a_summary_that_tells_its_person_what_to_do()
    {
        using var h = await OrchestratedAsync();
        await DiscussionOrchestration.UpdateAsync(h.F.Entities, h.F.Target.Id,
            _ => new(h.Clock.Now, DiscussionOrchestration.NoDecisionPrefix + "k2", 3, HandOffKey: "k2", HandOffAttempt: 2), default);

        Assert.Equal(0, await Sweeper(h).SweepAsync());

        WroteTogether(h);
        var state = State(h);
        Assert.Equal((OrchestrationState.NoDecision, DiscussionOrchestration.ByNova), (state.Settled, state.SettledBy));
        var view = DiscussionSummaries.View(await h.ReadAsync(), true);
        Assert.Equal(("agent", "needs_you", "Heartbeat gave no decision", "Tell it what to do next, or close it, in this discussion"),
            (view.Summary!.Source, view.Summary.Text.Status, view.Summary.Text.Label, view.Summary.Text.UserAction));
        Assert.False(view.Stale);
    }

    [Fact]
    public void The_no_decision_summary_speaks_its_persons_language()
    {
        var french = Discussion("a", null, title: "Préparer la migration de la base pour le client et vérifier les données");
        var text = DiscussionSummaries.NoDecisionSummary(french);
        Assert.Equal("Dites-lui quoi faire ensuite, ou fermez-la, dans cette discussion", text.UserAction);
        Assert.True(text.IsValid);
        Assert.True(DiscussionSummaries.NoDecisionSummary(Discussion("a", null, title: "Ship the release")).IsValid);
    }
}

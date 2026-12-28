using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed partial class EventDeliveryQueueTests
{
    private const string RecoveryOwner = "owner-of-brief";

    private static ClaimsPrincipal RecoveryCaller(World world, string session = "opening-source-session")
        => Signed("agent", AgentOf(world), sub: RecoveryOwner, sessionId: session);

    private static async Task<(int Status, JsonElement Body)> ResumeAsync(
        World world, DiscussionRead discussion, ClaimsPrincipal caller)
    {
        var result = await DiscussionEndpoints.ResumeDiscussionAsync(discussion.Id, ContextOf(caller),
            world.Discussions, new RedComputeClient(world.Gateway), world.Agents, world.Store, world.Pipeline);
        return (((IStatusCodeHttpResult)result).StatusCode ?? 200,
            JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value));
    }

    private static async Task<(DiscussionRead Discussion, string BriefUid)> OpenDuringDrainAsync(World world)
    {
        world.Gateway.MaintenanceDraining = true;
        var created = await OpenAsync(world, RecoveryCaller(world), Brief("maintenance-brief"));
        Assert.Equal(200, created.Status);
        var brief = created.Body.GetProperty("brief");
        Assert.Equal("queued", brief.GetProperty("delivery").GetString());
        var discussion = Opened(world, created.Body)!;
        await world.WaitUntilAsync(() => world.Pipeline.PendingSessionCreation(discussion.Id) is null);

        Assert.Equal(1, world.Gateway.SessionsRequested);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Null((await world.Discussions.GetAsync(discussion.EntityId))!.SessionId);
        Assert.Equal(DiscussionStatus.Idle, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);
        var record = Assert.Single(world.EventRecords());
        var uid = brief.GetProperty("messageUid").GetString()!;
        Assert.Equal(uid, record.Metadata["uid"]!.GetValue<string>());
        Assert.Equal(AgentOf(world), EventSender.Read(record.Metadata)?.AgentId);
        Assert.Equal(uid, Assert.Single(PendingEventDeliveries.Read(world.Store.Get(discussion.EntityId).Data)).Uid);
        Assert.Empty(world.Gateway.Messages);
        return (discussion, uid);
    }

    [Fact]
    public async Task A_drain_leaves_one_durable_brief_and_concurrent_signed_resumes_start_it_once_in_order()
    {
        using var world = new World(null);
        var (discussion, uid) = await OpenDuringDrainAsync(world);
        using var restarted = world.Restart();
        var refused = await ResumeAsync(restarted, discussion, RecoveryCaller(restarted));
        Assert.Equal(503, refused.Status);
        Assert.Equal("maintenance_draining", refused.Body.GetProperty("error").GetString());
        Assert.Contains("brief is saved", refused.Body.GetProperty("message").GetString());
        Assert.Equal(0, world.Gateway.SessionsCreated);

        world.Gateway.MaintenanceDraining = false;
        await restarted.Injector.DeliverAllPendingAsync(default);
        var eventResult = await DiscussionEndpoints.PostEventAsync(discussion.Id,
            new DiscussionEventRequest { Content = "Next in order.", Delivery = "steer-current" },
            ContextOf(RecoveryCaller(restarted)), restarted.Discussions, restarted.Agents, restarted.Injector, restarted.Pipeline);
        Assert.Equal(202, ((IStatusCodeHttpResult)eventResult).StatusCode);
        Assert.Equal(2, world.Gateway.SessionsRequested);
        Assert.Empty(world.Gateway.Messages);

        var block = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        world.Gateway.CreationGate = block;
        world.Gateway.MessageGate = sending;
        var first = ResumeAsync(restarted, discussion, RecoveryCaller(restarted, "current-signed-session"));
        var second = ResumeAsync(restarted, discussion, RecoveryCaller(restarted, "other-signed-session"));
        var duplicate = OpenAsync(restarted, RecoveryCaller(restarted),
            new CreateDiscussionRequest { IdempotencyKey = "maintenance-brief", Brief = "Replacement must not be used." });
        block.SetResult();
        await world.WaitUntilAsync(() => world.Store.Get(discussion.EntityId).Data["session_id"] is not null);
        try
        {
            // A fresh reader sees the attachment while the existing drain is still in flight.
            // Compute's read mirror is deliberately unavailable until after this assertion.
            var late = await ResumeAsync(restarted, discussion, RecoveryCaller(restarted, "another-current-session"));
            Assert.True(late.Body.GetProperty("initialized").GetBoolean());
            Assert.Equal("session-3", late.Body.GetProperty("sessionId").GetString());
        }
        finally { sending.SetResult(); }
        var receipts = await Task.WhenAll(first, second, duplicate);

        Assert.All(receipts, receipt => Assert.Equal(200, receipt.Status));
        var id = receipts[0].Body.GetProperty("sessionId").GetString();
        Assert.NotNull(id);
        Assert.Equal(id, receipts[1].Body.GetProperty("sessionId").GetString());
        Assert.Equal(id, (await restarted.Discussions.GetAsync(discussion.EntityId))!.SessionId);
        var start = Assert.Single(world.Gateway.SessionStarts);
        Assert.Equal(RecoveryOwner, start.OnBehalfOf.Id);
        Assert.Equal(AgentOf(world), start.Actor.EntityId);
        Assert.Equal("agent", start.Cause);
        // Either resume may get there first; the start carries the one that did.
        Assert.Contains(Assert.Single(start.Context, item => item.Kind == "session").Id,
            new[] { "current-signed-session", "other-signed-session" });

        Assert.Equal(3, world.Gateway.SessionsRequested);
        Assert.Equal(["Please build the thing.", "Next in order."], world.Gateway.Messages.Select(message => message.Text));
        Assert.All(world.Gateway.Messages, message => Assert.Equal(id, message.Session));
        Assert.Equal(uid, world.Gateway.Messages[0].MessageUid);
        Assert.Contains($"from-agent-id=\"{AgentOf(world)}\"", world.Gateway.Messages[0].Content);
        Assert.Empty(PendingEventDeliveries.Read(world.Store.Get(discussion.EntityId).Data));
        Assert.Single(world.EventRecords(), record => record.Metadata["uid"]?.GetValue<string>() == uid);
    }

    [Fact]
    public async Task A_keyed_create_retry_after_maintenance_keeps_the_accepted_brief()
    {
        using var world = new World(null);
        var (discussion, uid) = await OpenDuringDrainAsync(world);
        world.Gateway.MaintenanceDraining = false;
        using var restarted = world.Restart();

        var replay = await OpenAsync(restarted, RecoveryCaller(restarted), Brief("maintenance-brief"));
        Assert.Equal(200, replay.Status);
        Assert.Equal(discussion.Id, replay.Body.GetProperty("id").GetString());
        await restarted.WaitUntilAsync(() => restarted.Pipeline.PendingSessionCreation(discussion.Id) is null);
        Assert.Single(world.Gateway.SessionStarts);
        Assert.Equal(uid, Assert.Single(world.Gateway.Messages).MessageUid);
        Assert.Single(world.EventRecords());
    }

    [Fact]
    public async Task Only_the_original_signed_agent_with_a_current_session_and_matching_owner_can_wake_the_brief()
    {
        using var world = new World(null);
        var (discussion, _) = await OpenDuringDrainAsync(world);
        world.Gateway.MaintenanceDraining = false;

        var differentOwner = Signed("agent", AgentOf(world), sub: "other-owner", sessionId: "foreign-session");
        var readDenied = await ResumeAsync(world, discussion, differentOwner);
        Assert.Equal(403, readDenied.Status);
        foreach (var caller in new[]
        {
            Signed("agent", "other-agent", sub: RecoveryOwner, sessionId: "other-session"),
            Signed("agent", AgentOf(world), sub: RecoveryOwner),
            Signed("app", "nova", sub: RecoveryOwner, sessionId: "browser-session"),
            Person(RecoveryOwner),
        })
        {
            var response = await ResumeAsync(world, discussion, caller);
            Assert.Equal(200, response.Status);
            Assert.False(response.Body.GetProperty("initialized").GetBoolean());
        }
        Assert.Equal(1, world.Gateway.SessionsRequested);
        Assert.Empty(world.Gateway.Messages);
    }

    [Theory]
    [InlineData(DiscussionStatus.Stopped, 200)]
    [InlineData(DiscussionStatus.Archiving, 409)]
    [InlineData(DiscussionStatus.Archived, 409)]
    public async Task An_explicit_stop_or_archive_cannot_be_rearmed_by_brief_recovery(string status, int response)
    {
        using var world = new World(null);
        var (discussion, _) = await OpenDuringDrainAsync(world);
        await world.Discussions.TrySetStatusAsync(discussion.EntityId, status);
        world.Gateway.MaintenanceDraining = false;
        await world.Injector.DeliverAllPendingAsync(default);

        Assert.Equal(response, (await ResumeAsync(world, discussion, RecoveryCaller(world))).Status);
        await OpenAsync(world, RecoveryCaller(world), Brief("maintenance-brief"));
        await world.WaitUntilAsync(() => world.Pipeline.PendingSessionCreation(discussion.Id) is null);
        Assert.Equal(status, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);
        Assert.Equal(1, world.Gateway.SessionsRequested);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task Deferred_blank_and_refused_human_first_send_do_not_wake_on_signed_resume()
    {
        using var world = new World(null);
        var created = await OpenAsync(world, RecoveryCaller(world), new CreateDiscussionRequest { DeferSession = true });
        var discussion = Opened(world, created.Body)!;
        var caller = RecoveryCaller(world);
        Assert.False((await ResumeAsync(world, discussion, caller)).Body.GetProperty("initialized").GetBoolean());
        Assert.Equal(0, world.Gateway.SessionsRequested);

        world.Gateway.MaintenanceDraining = true;
        var device = new ResolvedDevice { Name = "local", Type = "desktop", Platform = "test" };
        var result = await world.Pipeline.SendAsync(discussion, RecoveryOwner, "Human first send", null, device,
            "text", idempotencyKey: "same-user-input", requestedMessageUid: "same-user-input");
        Assert.True(result.Success);
        Assert.Equal("queued", result.Disposition);
        Assert.True(WaitingPersonMessages.IsWaiting(Assert.Single(world.Stream.Snapshot())));
        world.Gateway.MaintenanceDraining = false;

        Assert.False((await ResumeAsync(world, discussion, caller)).Body.GetProperty("initialized").GetBoolean());
        Assert.Equal(1, world.Gateway.SessionsRequested);
        var retry = await world.Pipeline.SendAsync(discussion, RecoveryOwner, "Human first send", null, device,
            "text", idempotencyKey: "same-user-input", requestedMessageUid: "same-user-input");
        Assert.True(retry.Success);
        Assert.Single(world.Gateway.SessionStarts);
        Assert.Equal("same-user-input", Assert.Single(world.Gateway.Messages).MessageUid);
        Assert.Single(world.Stream.Snapshot());
    }

    [Fact]
    public async Task An_expired_brief_cannot_start_a_session()
    {
        using var world = new World(null);
        var (discussion, _) = await OpenDuringDrainAsync(world);
        world.Gateway.MaintenanceDraining = false;
        world.Injector.Clock = () => DateTimeOffset.UtcNow.AddDays(1);

        var resume = await ResumeAsync(world, discussion, RecoveryCaller(world));
        Assert.False(resume.Body.GetProperty("initialized").GetBoolean());
        Assert.Empty(world.Gateway.SessionStarts);
    }

    [Fact]
    public async Task A_queued_marker_without_its_brief_record_cannot_start_a_session()
    {
        using var world = new World(null);
        var created = await OpenAsync(world, RecoveryCaller(world), new CreateDiscussionRequest { DeferSession = true });
        var discussion = Opened(world, created.Body)!;
        var key = PendingEventDeliveries.AdmissionKey($"event-request:discussion-brief:{discussion.Id}");
        await world.Store.PatchAsync(discussion.EntityId, PendingEventDeliveries.Patch([new("missing", key, false, null)]));

        var resume = await ResumeAsync(world, discussion, RecoveryCaller(world));
        Assert.False(resume.Body.GetProperty("initialized").GetBoolean());
        Assert.Equal(0, world.Gateway.SessionsRequested);
    }

    [Fact]
    public async Task A_signed_event_cannot_claim_the_creation_brief_origin()
    {
        using var world = new World(null);
        var caller = RecoveryCaller(world);
        var created = await OpenAsync(world, caller, new CreateDiscussionRequest { DeferSession = true });
        var discussion = Opened(world, created.Body)!;
        var key = EventInjector.CreationBriefKey(discussion.Id);
        var reserved = await DiscussionEndpoints.PostEventAsync(discussion.Id,
            new DiscussionEventRequest { Content = "A note", IdempotencyKey = key },
            ContextOf(caller), world.Discussions, world.Agents, world.Injector, world.Pipeline);
        Assert.Equal(400, ((IStatusCodeHttpResult)reserved).StatusCode);
        Assert.Empty(world.EventRecords());

        // Older ordinary events could share the key. A durable signed sender or a nested
        // metadata field does not establish that the create route accepted the event.
        using var metadata = JsonDocument.Parse("""{"creation_brief":true}""");
        var sender = await EventSender.ResolveAsync(caller, world.Discussions, discussion, default);
        await world.Injector.InjectEventAsync(discussion, "A legacy note", null, EventSender.DefaultSource,
            null, null, metadata.RootElement, RecoveryOwner, key, default, sender);
        Assert.False((await ResumeAsync(world, discussion, caller)).Body.GetProperty("initialized").GetBoolean());
        Assert.Equal(0, world.Gateway.SessionsRequested);
        Assert.Single(world.EventRecords());
    }

    [Fact]
    public async Task Resume_on_an_existing_provider_thread_keeps_its_session()
    {
        using var world = new World("session-1");
        world.Gateway.ResumeSessionSnapshot = """{"session":{"providerSessionId":"existing-thread","status":"Stopped"}}""";
        var discussion = world.Discussion();
        var result = await ResumeAsync(world, discussion, Person());

        Assert.Equal(200, result.Status);
        Assert.True(result.Body.GetProperty("initialized").GetBoolean());
        Assert.Equal("session-1", result.Body.GetProperty("sessionId").GetString());
        Assert.Contains("/ai-session/sessions/session-1/resume", world.Gateway.Paths);
        Assert.Equal(0, world.Gateway.SessionsRequested);
        Assert.Empty(world.Gateway.Messages);
    }
}

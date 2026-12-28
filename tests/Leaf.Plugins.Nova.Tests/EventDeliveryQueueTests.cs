using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 258167da: an event accepted by POST /discussions/{id}/event reaches the discussion's session
/// exactly once, in order with its other inputs, also when the session is still being created,
/// deferred, or was interrupted by a restart.
/// </summary>
public sealed partial class EventDeliveryQueueTests
{
    [Fact]
    public async Task A_person_typing_and_an_event_in_the_same_discussion_do_not_look_alike()
    {
        using var w = new World(sessionId: null);

        // The person's message creates the session.
        var sent = await w.Pipeline.SendAsync(w.Discussion(), "owner-1", "Hello", null,
            new ResolvedDevice { Name = "test", Type = "desktop", Platform = "test" }, "typed",
            cause: ComputeCauses.Beneficiary);
        Assert.True(sent.Success);
        Assert.Equal(ComputeCauses.Beneficiary, w.Gateway.CauseOf("/ai-session/sessions"));
        Assert.Equal(ComputeCauses.Beneficiary, w.Gateway.LastMessageCause);

        // An automation's event and an Agent's event in that same discussion are neither of them the person.
        Assert.True(await w.Injector.InjectAsync(w.Discussion(), "An event", null, "automation"));
        Assert.Equal(ComputeCauses.App, w.Gateway.LastMessageCause);
        Assert.True(await w.Injector.InjectAsync(w.Discussion(), "A callback", null, "delegation",
            senderAgentId: w.Discussion().AgentId));
        Assert.Equal(ComputeCauses.Agent, w.Gateway.LastMessageCause);
    }

    [Fact]
    public async Task A_session_nobody_typed_into_never_records_a_person()
    {
        // Created by an Agent's own request.
        using var byAgent = new World(sessionId: null);
        byAgent.Pipeline.BeginSessionCreation(byAgent.Discussion(), ComputeCauses.Agent);
        await byAgent.WaitUntilAsync(() => byAgent.Gateway.SessionsCreated == 1);
        Assert.Equal(ComputeCauses.Agent, byAgent.Gateway.CauseOf("/ai-session/sessions"));

        // Nova's own bootstrap turn.
        using var internalTurn = new World(sessionId: null);
        await internalTurn.Pipeline.SendInternalAsync(internalTurn.Discussion(), "owner-1", "Introduce yourself",
            "bootstrap-1", "bootstrap-uid");
        Assert.Equal(ComputeCauses.App, internalTurn.Gateway.CauseOf("/ai-session/sessions"));

        // A door that does not know records nothing rather than guessing.
        using var unknown = new World(sessionId: null);
        await unknown.SendAsync("From a door that cannot tell");
        Assert.Null(unknown.Gateway.CauseOf("/ai-session/sessions"));
    }

    [Fact]
    public async Task Event_posted_while_the_session_is_being_created_is_delivered_once_after_it_exists()
    {
        using var w = new World(sessionId: null);
        w.Gateway.CreationGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // The repro: create (which starts the session in the background), then the event at once.
        w.Pipeline.BeginSessionCreation(w.Discussion(), null);
        var posting = w.PostEventAsync("Hello from the race repro");

        await w.WaitUntilAsync(() => w.Queue().Count == 1);
        Assert.Empty(w.Gateway.Messages);
        // A callback reaching the same discussion meanwhile queues behind it, not dropped.
        Assert.False(await w.Injector.InjectAsync(w.Discussion(), "Second event", null, "callback"));
        Assert.Equal(2, w.Queue().Count);

        w.Gateway.CreationGate.SetResult();
        var (status, body) = await posting;

        Assert.Equal(200, status);
        Assert.True(body.GetProperty("success").GetBoolean());
        Assert.Equal("delivered", body.GetProperty("delivery").GetString());
        Assert.Equal(1, w.Gateway.SessionsCreated);
        Assert.Equal(new[] { "Hello from the race repro", "Second event" }, w.Gateway.Messages.Select(m => m.Text));
        Assert.All(w.Gateway.Messages, m => Assert.Equal("session-1", m.Session));
        Assert.Equal(body.GetProperty("messageUid").GetString(), w.Gateway.Messages[0].MessageUid);
        Assert.Equal(w.EventRecords().Select(r => r.Metadata["uid"]!.GetValue<string>()),
            w.Gateway.Messages.Select(m => m.MessageUid));
        Assert.Empty(w.Queue());
        Assert.Equal("session-1", w.Discussion().SessionId);

        // Nothing re-injects them: a later drain and the first user message add only that message.
        await w.Injector.DeliverPendingAsync(w.Entity.Id);
        Assert.True((await w.SendAsync("first reply")).Success);
        Assert.Equal(3, w.Gateway.Messages.Count);
        Assert.Contains("first reply", w.Gateway.Messages[2].Text);
    }

    [Fact]
    public async Task Deferred_discussion_delivers_queued_events_ahead_of_the_first_user_message_in_order()
    {
        using var w = new World(sessionId: null);

        var first = await w.PostEventAsync("Story: first event");
        var second = await w.PostEventAsync("Story: second event");

        foreach (var (status, body) in new[] { first, second })
        {
            Assert.Equal(202, status);
            Assert.True(body.GetProperty("success").GetBoolean());
            Assert.Equal("queued", body.GetProperty("delivery").GetString());
        }
        // An event never forces the deferred session into existence.
        Assert.Equal(0, w.Gateway.SessionsCreated);
        Assert.Empty(w.Gateway.Messages);
        Assert.Equal(2, w.Queue().Count);
        Assert.True(w.Entity.Data[PendingEventDeliveries.PendingFlagKey]!.GetValue<bool>());

        var sent = await w.SendAsync("hello Nova");

        Assert.True(sent.Success, sent.ErrorMessage);
        Assert.Equal(1, w.Gateway.SessionsCreated);
        Assert.Equal(3, w.Gateway.Messages.Count);
        Assert.Equal("Story: first event", w.Gateway.Messages[0].Text);
        Assert.Equal("Story: second event", w.Gateway.Messages[1].Text);
        Assert.Contains("hello Nova", w.Gateway.Messages[2].Text);
        Assert.Equal(first.Body.GetProperty("messageUid").GetString(), w.Gateway.Messages[0].MessageUid);
        Assert.Equal(second.Body.GetProperty("messageUid").GetString(), w.Gateway.Messages[1].MessageUid);
        Assert.Empty(w.Queue());
        Assert.False(w.Entity.Data[PendingEventDeliveries.PendingFlagKey]!.GetValue<bool>());

        // The next message does not deliver them again.
        Assert.True((await w.SendAsync("again")).Success);
        Assert.Equal(4, w.Gateway.Messages.Count);
    }

    [Fact]
    public async Task Restart_while_queued_delivers_after_restart_once()
    {
        using var w = new World(sessionId: null);
        var (status, _) = await w.PostEventAsync("Queued before the restart");
        Assert.Equal(202, status);
        // The session was created and recorded, then the process died before its drain ran.
        w.Store.SetSession("session-7");

        using var restarted = w.Restart();
        await restarted.Injector.DeliverAllPendingAsync(CancellationToken.None);

        var delivered = Assert.Single(w.Gateway.Messages);
        Assert.Equal("session-7", delivered.Session);
        Assert.Equal("Queued before the restart", delivered.Text);
        Assert.Empty(restarted.Queue());

        // A second sweep (another restart) finds nothing to deliver.
        using var again = restarted.Restart();
        await again.Injector.DeliverAllPendingAsync(CancellationToken.None);
        Assert.Single(w.Gateway.Messages);
    }

    [Fact]
    public async Task Restart_while_queued_without_a_session_keeps_the_event_for_the_first_message()
    {
        using var w = new World(sessionId: null);
        Assert.Equal(202, (await w.PostEventAsync("Queued, deferred, restarted")).Status);

        using var restarted = w.Restart();
        await restarted.Injector.DeliverAllPendingAsync(CancellationToken.None);
        Assert.Empty(w.Gateway.Messages);
        Assert.Equal(0, w.Gateway.SessionsCreated);

        Assert.True((await restarted.SendAsync("hi")).Success);
        Assert.Equal("Queued, deferred, restarted", w.Gateway.Messages[0].Text);
        Assert.Contains("hi", w.Gateway.Messages[1].Text);
        Assert.Equal(2, w.Gateway.Messages.Count);
    }

    [Fact]
    public async Task An_event_admitted_before_its_acknowledgement_was_lost_is_not_reinjected_on_drain()
    {
        using var w = new World(sessionId: null);
        Assert.Equal(202, (await w.PostEventAsync("Admitted, reply lost")).Status);
        w.Store.SetSession("session-3");
        w.Gateway.FailNextMessages = 1;
        w.Gateway.AdmitBeforeFailure = true;

        var interrupted = await w.Injector.DeliverPendingAsync(w.Entity.Id);
        Assert.Equal(EventDrainStatus.Failed, interrupted.Status);
        Assert.Single(w.Queue()); // RedCompute holds it, but Nova could not know.

        using var restarted = w.Restart();
        await restarted.Injector.DeliverAllPendingAsync(CancellationToken.None);

        Assert.Single(w.Gateway.Messages);
        Assert.Equal(2, w.Gateway.Attempts.Count);
        Assert.NotNull(w.Gateway.Attempts[0].Key);
        Assert.Equal(w.Gateway.Attempts[0].Key, w.Gateway.Attempts[1].Key);
        Assert.Empty(restarted.Queue());
    }

    [Fact]
    public async Task An_event_delivered_directly_is_never_queued_or_drained_again()
    {
        using var w = new World(sessionId: "session-live");
        var (status, body) = await w.PostEventAsync("Straight in");

        Assert.Equal(200, status);
        Assert.Equal("delivered", body.GetProperty("delivery").GetString());
        Assert.Empty(w.Queue());
        await w.Injector.DeliverPendingAsync(w.Entity.Id);
        using var restarted = w.Restart();
        await restarted.Injector.DeliverAllPendingAsync(CancellationToken.None);
        Assert.True((await restarted.SendAsync("next")).Success);

        Assert.Equal(2, w.Gateway.Messages.Count);
        Assert.Equal("Straight in", w.Gateway.Messages[0].Text);
        Assert.Contains("next", w.Gateway.Messages[1].Text);
    }

    [Fact]
    public async Task A_later_event_waits_behind_earlier_queued_ones_instead_of_overtaking_them()
    {
        using var w = new World(sessionId: null);
        Assert.Equal(202, (await w.PostEventAsync("older")).Status);
        // The session appears (e.g. a voice call created it); the next event drains in order.
        w.Store.SetSession("session-5");

        var (status, _) = await w.PostEventAsync("newer");

        Assert.Equal(200, status);
        Assert.Equal(new[] { "older", "newer" }, w.Gateway.Messages.Select(m => m.Text));
        Assert.Empty(w.Queue());
    }

    [Fact]
    public async Task Undelivered_event_is_not_reported_as_success_and_a_keyed_retry_delivers_once()
    {
        using var w = new World(sessionId: "session-live");
        w.Gateway.FailNextMessages = 1;
        w.Gateway.AdmitBeforeFailure = true;

        var (failedStatus, failed) = await w.PostEventAsync("Retry me", idempotencyKey: "story-42");
        Assert.Equal(502, failedStatus);
        Assert.False(failed.GetProperty("success").GetBoolean());
        Assert.True(failed.GetProperty("retryable").GetBoolean());

        var (retryStatus, retried) = await w.PostEventAsync("Retry me", idempotencyKey: "story-42");
        Assert.Equal(200, retryStatus);
        Assert.Equal(failed.GetProperty("messageUid").GetString(), retried.GetProperty("messageUid").GetString());
        Assert.Single(w.EventRecords());
        Assert.Single(w.Gateway.Messages);
        Assert.Equal(w.Gateway.Attempts[0].Key, w.Gateway.Attempts[1].Key);
    }

    [Fact]
    public async Task Refused_event_is_reported_as_undeliverable()
    {
        using var w = new World(sessionId: "session-live");
        w.Gateway.RefuseMessages = true;

        var (status, body) = await w.PostEventAsync("Too much");

        Assert.Equal(422, status);
        Assert.False(body.GetProperty("success").GetBoolean());
        Assert.False(body.GetProperty("retryable").GetBoolean());
    }

    [Fact]
    public async Task Refused_queued_event_leaves_the_queue_and_does_not_block_the_first_message()
    {
        using var w = new World(sessionId: null);
        var (_, queued) = await w.PostEventAsync("Refused later");
        w.Gateway.RefuseMessages = true;
        w.Gateway.RefuseOnlyEvents = true;

        Assert.True((await w.SendAsync("hello")).Success);

        Assert.Empty(w.Queue());
        var state = await w.Injector.QueuedStateAsync(w.Entity.Id, queued.GetProperty("messageUid").GetString()!);
        Assert.Equal(EventDelivery.Undeliverable, state.Delivery);
        Assert.Contains("hello", Assert.Single(w.Gateway.Messages).Text);
        var notice = Assert.Single(w.Notices("event-undeliverable"));
        Assert.Equal("system", notice.Role);
        Assert.Contains("refused", notice.Content);
    }

    [Fact]
    public async Task An_event_stuck_at_502_does_not_block_a_user_message_and_is_retried_afterwards()
    {
        using var w = new World(sessionId: null);
        Assert.Equal(202, (await w.PostEventAsync("Stuck at 502")).Status);
        w.Store.SetSession("session-2");
        w.Gateway.FailEvents = true;
        w.Injector.RetryBackoff = _ => TimeSpan.FromMilliseconds(300);

        var sent = await w.SendAsync("Laurent first");

        Assert.True(sent.Success, sent.ErrorMessage);
        Assert.Contains("Laurent first", Assert.Single(w.Gateway.Messages).Text);
        Assert.Equal(1, Assert.Single(w.Queue()).Attempts);

        w.Gateway.FailEvents = false;
        await w.WaitUntilAsync(() => w.Queue().Count == 0);

        Assert.Equal(2, w.Gateway.Messages.Count);
        Assert.Equal("Stuck at 502", w.Gateway.Messages[1].Text);
        Assert.Empty(w.Notices("event-undeliverable"));
        // The discussion keeps the event where it was posted, ahead of the message that overtook it.
        var stream = w.Stream.Snapshot();
        Assert.True(stream.Single(r => r.Content == "Stuck at 502").Id < stream.Single(r => r.Content == "Laurent first").Id);
    }

    [Fact]
    public async Task An_event_still_failing_after_five_attempts_is_dropped_and_the_discussion_says_so()
    {
        using var w = new World(sessionId: null);
        var (_, queued) = await w.PostEventAsync("Never arrives");
        w.Store.SetSession("session-2");
        w.Gateway.FailEvents = true;
        w.Injector.RetryBackoff = _ => TimeSpan.FromMilliseconds(10);

        Assert.True((await w.SendAsync("hello")).Success);
        await w.WaitUntilAsync(() => w.Queue().Count == 0);

        Assert.Equal(5, w.Gateway.Attempts.Count(attempt => attempt.Key is not null));
        var notice = Assert.Single(w.Notices("event-undeliverable"));
        Assert.Equal("system", notice.Role);
        Assert.Contains("after 5 attempts", notice.Content);
        var state = await w.Injector.QueuedStateAsync(w.Entity.Id, queued.GetProperty("messageUid").GetString()!);
        Assert.Equal(EventDelivery.Undeliverable, state.Delivery);
        Assert.Contains("hello", Assert.Single(w.Gateway.Messages).Text);
    }

    [Fact]
    public async Task A_full_queue_drops_its_oldest_events_and_counts_them_in_the_discussion()
    {
        using var w = new World(sessionId: null);
        for (var i = 1; i <= 53; i++)
            Assert.Equal(202, (await w.PostEventAsync($"event {i}")).Status);

        var posted = w.PostedEvents().Select(r => r.Metadata["uid"]!.GetValue<string>()).ToList();
        Assert.Equal(posted.Skip(3), w.Queue().Select(entry => entry.Uid));
        // Told once that dropping started, not once per dropped event.
        Assert.Contains("at most 50", Assert.Single(w.Notices("event-queue-dropping")).Content);

        Assert.True((await w.SendAsync("hello")).Success);

        var summary = Assert.Single(w.Notices("event-queue-dropped"));
        Assert.Contains("3 events for Nova were dropped", summary.Content);
        Assert.Contains("3 over the limit of 50", summary.Content);
        Assert.Equal(51, w.Gateway.Messages.Count);
        Assert.Equal("event 4", w.Gateway.Messages[0].Text);
        Assert.Contains("hello", w.Gateway.Messages[50].Text);
        Assert.Equal(EventDelivery.Undeliverable, (await w.Injector.QueuedStateAsync(w.Entity.Id, posted[0])).Delivery);
        Assert.Null(w.Entity.Data[PendingEventDeliveries.DropsKey]);

        // The count was shown; the next message does not repeat it.
        Assert.True((await w.SendAsync("again")).Success);
        Assert.Single(w.Notices("event-queue-dropped"));
    }

    [Fact]
    public async Task Live_keeps_a_smaller_queue_and_display_only_events_never_enter_it()
    {
        using var w = new World(sessionId: null, type: "live");
        for (var i = 1; i <= 22; i++)
            Assert.Equal(202, (await w.PostEventAsync($"automation outcome {i}")).Status);
        Assert.Equal(200, (await w.PostEventAsync("Presence: arrived home", type: "system")).Status);

        Assert.Equal(20, w.Queue().Count);
        Assert.Equal(EventQueuePolicy.Live, EventQueuePolicy.For(w.Discussion()));
        Assert.Contains("at most 20, for up to 2 h", Assert.Single(w.Notices("event-queue-dropping")).Content);

        Assert.True((await w.SendAsync("hi")).Success);
        Assert.Equal("automation outcome 3", w.Gateway.Messages[0].Text);
        // 20 queued events, then the message; the presence note reaches Nova only in that message's LIVE context digest.
        Assert.Equal(21, w.Gateway.Messages.Count);
        Assert.DoesNotContain(w.Gateway.Messages.Take(20), m => m.Text.Contains("Presence"));
        Assert.Contains("Presence: arrived home", w.Gateway.Messages[20].Text);
        Assert.Contains("2 over the limit of 20", Assert.Single(w.Notices("event-queue-dropped")).Content);
    }

    [Fact]
    public async Task Events_older_than_the_queue_age_expire_and_are_counted_in_the_discussion()
    {
        using var w = new World(sessionId: null);
        var start = DateTimeOffset.UtcNow;
        var now = start;
        w.Injector.Clock = () => now;
        Assert.Equal(202, (await w.PostEventAsync("stale")).Status);
        now = start.AddHours(5);
        Assert.Equal(202, (await w.PostEventAsync("recent")).Status);
        now = start.AddHours(6).AddMinutes(1);

        // Expiry is noticed on the next write while the session is still missing...
        Assert.Equal(202, (await w.PostEventAsync("fresh")).Status);
        Assert.Equal(2, w.Queue().Count);
        Assert.Contains("1 so far", Assert.Single(w.Notices("event-queue-dropping")).Content);

        // ...and counted when it starts. Expired events are never delivered.
        now = start.AddHours(11).AddMinutes(30);
        Assert.True((await w.SendAsync("hello")).Success);

        Assert.Equal("fresh", w.Gateway.Messages[0].Text);
        Assert.Contains("hello", w.Gateway.Messages[1].Text);
        Assert.Equal(2, w.Gateway.Messages.Count);
        var summary = Assert.Single(w.Notices("event-queue-dropped"));
        Assert.Contains("2 events for Nova were dropped", summary.Content);
        Assert.Contains("2 older than 6 h", summary.Content);
    }

    [Fact]
    public async Task Assistant_typed_event_is_queued_and_delivered_like_any_other()
    {
        using var w = new World(sessionId: null);
        Assert.Equal(202, (await w.PostEventAsync("Posted as the assistant", type: "assistant")).Status);

        Assert.True((await w.SendAsync("hi")).Success);

        Assert.Equal("Posted as the assistant", w.Gateway.Messages[0].Text);
        Assert.Equal(2, w.Gateway.Messages.Count);
        Assert.Empty(w.Queue());
    }

    [Fact]
    public async Task System_events_stay_display_only()
    {
        using var w = new World(sessionId: null);
        var (status, body) = await w.PostEventAsync("Timeline note", type: "system");

        Assert.Equal(200, status);
        Assert.Equal("recorded", body.GetProperty("delivery").GetString());
        Assert.Empty(w.Queue());
        Assert.True((await w.SendAsync("hi")).Success);
        Assert.Single(w.Gateway.Messages);
    }

    [Fact]
    public async Task Concurrent_sends_during_session_creation_share_the_one_session()
    {
        using var w = new World(sessionId: null);
        w.Gateway.CreationGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        w.Pipeline.BeginSessionCreation(w.Discussion(), null);

        var sends = new[] { w.SendAsync("one"), w.SendAsync("two") };
        await w.WaitUntilAsync(() => w.Gateway.SessionsRequested >= 1);
        w.Gateway.CreationGate.SetResult();
        var results = await Task.WhenAll(sends);

        Assert.All(results, r => Assert.True(r.Success, r.ErrorMessage));
        Assert.Equal(1, w.Gateway.SessionsCreated);
        Assert.All(w.Gateway.Messages, m => Assert.Equal("session-1", m.Session));
    }

    private sealed class World : IDisposable
    {
        private readonly AgentDirectory agents;
        private readonly string scratch;
        private readonly bool ownsScratch;

        public EntityStore Store { get; }
        public MessageStream Stream { get; }
        public Gateway Gateway { get; }
        public DiscussionStore Discussions { get; }
        public EventInjector Injector { get; }
        public MessagePipeline Pipeline { get; }
        public AgentDirectory Agents => agents;
        public LiveEvents Live { get; }
        public IPluginEvents Events { get; }
        public List<(string Name, JsonObject? Data)> Published { get; } = [];
        public LeafEntity Entity => Store.Get(Store.DiscussionId);

        public AssetShelf Assets { get; }

        public World(string? sessionId, string type = "chat")
            : this(EntityStore.Create(sessionId, type), new MessageStream(), new Gateway(), null, new AssetShelf()) { }

        private World(EntityStore store, MessageStream stream, Gateway gateway, string? sharedScratch, AssetShelf assets)
        {
            Store = store;
            Stream = stream;
            Gateway = gateway;
            Assets = assets;
            ownsScratch = sharedScratch is null;
            scratch = sharedScratch ?? Path.Combine(Path.GetTempPath(), $"nova-event-queue-test-{Guid.NewGuid():N}");
            Directory.CreateDirectory(scratch);
            stream.CreateDiscussion = store.CreateDiscussion;
            var events = CallbackDeliveryTests.Proxy.Create<IPluginEvents>((method, args) =>
            {
                if (method == "Subscribe") return new Noop();
                if (method == "PublishAsync" && args?[0] is string name)
                    lock (Published) Published.Add((name, args[1] as JsonObject));
                return Task.CompletedTask;
            });
            Events = events;
            agents = new AgentDirectory(store, events) { NovaAgentId = store.AgentId.ToString() };
            var client = new RedComputeClient(gateway);
            Discussions = new DiscussionStore(store, stream);
            var unread = new ConversationUnread(Discussions, stream, client);
            // Scheduled retries stay out of the way unless a test asks for them.
            Injector = new EventInjector(stream, events, client, agents, store, unread)
            {
                RetryBackoff = _ => TimeSpan.FromHours(1),
            };
            var extensions = CallbackDeliveryTests.Proxy.Create<IPluginExtensions>((method, _) => method switch
            {
                "CollectContextAsync" => Task.FromResult<IReadOnlyList<PluginContextFragment>>([]),
                _ => new Noop(),
            });
            Pipeline = new MessagePipeline(Discussions, stream, store, assets, client, agents,
                new AgentWorkspaces(agents, new NoWorkspace()), new Scratch(scratch),
                new ExtensionContributions(extensions, Live = new LiveEvents(Discussions, Injector, agents)),
                unread, NullLogger<MessagePipeline>.Instance, eventInjector: Injector).ServeWaitingMessages();
        }

        /// <summary>A new process over the same durable state: no in-memory queue, locks or pending creations.</summary>
        public World Restart() => new(Store, Stream, Gateway, scratch, Assets);

        public DiscussionRead Discussion() => DiscussionStore.Map(Entity)!;

        public List<PendingEventDelivery> Queue() => PendingEventDeliveries.Read(Entity.Data);

        public IEnumerable<DiscussionMessage> PostedEvents()
            => Stream.Snapshot().Where(r => r.Metadata["source"]?.GetValue<string>() == "event:insights");

        /// <summary>Display-only queue notices of one kind (event-queue-dropping, -dropped, event-undeliverable).</summary>
        public IEnumerable<DiscussionMessage> Notices(string kind)
            => Stream.Snapshot().Where(r => r.Metadata["source"]?.GetValue<string>() == "event:event-queue"
                && JsonNode.Parse(r.Metadata["parts_json"]!.GetValue<string>())!.AsArray()
                    .Any(part => part?["data"]?["kind"]?.GetValue<string>() == kind));

        public IEnumerable<DiscussionMessage> EventRecords()
            => Stream.Snapshot().Where(r => r.Metadata["source"]?.GetValue<string>()?.StartsWith("event:") == true
                && r.Metadata["source"]?.GetValue<string>() != $"event:{SentNote.Source}");

        public async Task<(int Status, JsonElement Body)> PostEventAsync(string content, string? type = null, string? idempotencyKey = null,
            string? delivery = null)
        {
            var ctx = new DefaultHttpContext();
            ctx.Connection.RemoteIpAddress = IPAddress.Loopback;
            var result = await DiscussionEndpoints.PostEventAsync(Discussion().Id,
                new DiscussionEventRequest { Content = content, Type = type, Source = "insights", IdempotencyKey = idempotencyKey, Delivery = delivery },
                ctx, Discussions, agents, Injector, Pipeline);
            return (((IStatusCodeHttpResult)result).StatusCode ?? 200,
                JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value, JsonSerializerOptions.Web));
        }

        public Task<SendMessageOutcome> SendAsync(string content)
            => Pipeline.SendAsync(Discussion(), null, content, null,
                new ResolvedDevice { Name = "test", Type = "desktop", Platform = "test" }, "text");

        public async Task WaitUntilAsync(Func<bool> condition)
        {
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (!condition())
            {
                if (DateTime.UtcNow > deadline) throw new TimeoutException("Condition not reached");
                await Task.Delay(10);
            }
        }

        public void Dispose()
        {
            agents.Dispose();
            if (ownsScratch)
                try { Directory.Delete(scratch, recursive: true); } catch { }
        }
    }

    /// <summary>The kernel entity store: shallow patches, top-level JSON equality filters.</summary>
    private sealed class EntityStore : IEntityStore
    {
        private readonly List<LeafEntity> entities;
        public Guid AgentId { get; }
        public Guid DiscussionId { get; }

        private EntityStore(List<LeafEntity> entities, Guid agentId, Guid discussionId)
        {
            this.entities = entities;
            AgentId = agentId;
            DiscussionId = discussionId;
        }

        public static EntityStore Create(string? sessionId, string type = "chat")
        {
            var agent = New("agent", "nova", new JsonObject());
            var discussion = New("discussion", DiscussionStore.Slug("race1234"), new JsonObject
            {
                ["discussion_id"] = "race1234", ["app"] = "nova", ["type"] = type, ["status"] = "idle",
                ["agent"] = agent.Id.ToString(), ["owner_id"] = "local-user", ["session_id"] = sessionId,
                ["conversation_revision"] = 0, ["read_conversation_revision"] = 0,
                ["last_processed_session_assistant_uid"] = "",
            });
            return new([agent, discussion, New("plugin", NovaAppPlugin.PluginId, new JsonObject())], agent.Id, discussion.Id);
        }

        public LeafEntity Get(Guid id) { lock (entities) return entities.Single(e => e.Id == id); }

        public Guid CreateUser()
        {
            var entity = New("user", Guid.NewGuid().ToString("N"), new JsonObject());
            lock (entities) entities.Add(entity);
            return entity.Id;
        }

        public LeafEntity CreateDiscussion(string? title, string? agent, JsonObject? data)
        {
            var values = data ?? new JsonObject();
            values["agent"] = agent;
            values["status"] ??= "idle";
            var entity = New("discussion", DiscussionStore.Slug(values["discussion_id"]!.GetValue<string>()), values)
                with { Name = title ?? $"Discussion {values["discussion_id"]}" };
            lock (entities) entities.Add(entity);
            return entity;
        }

        public void SetSession(string sessionId) => PatchAsync(DiscussionId, new JsonObject { ["session_id"] = sessionId }).Wait();

        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default)
        { lock (entities) return Task.FromResult(entities.FirstOrDefault(e => e.Id == id)); }

        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default)
        { lock (entities) return Task.FromResult(entities.FirstOrDefault(e => e.Slug == slug)); }

        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default)
        {
            lock (entities)
            {
                IEnumerable<LeafEntity> rows = entities.Where(e => e.TypeSlug == query.TypeSlug);
                foreach (var (key, value) in query.DataEquals ?? new Dictionary<string, object?>())
                    rows = rows.Where(e => JsonNode.DeepEquals(e.Data[key], JsonSerializer.SerializeToNode(value)));
                if (query.OrderById) rows = rows.OrderBy(e => e.Id);
                if (query.AfterId is { } after) rows = rows.Where(e => e.Id.CompareTo(after) > 0);
                return Task.FromResult<IReadOnlyList<LeafEntity>>(rows.Skip(query.Offset).Take(query.Limit).ToList());
            }
        }

        public Task<LeafEntity> PatchAsync(Guid id, JsonObject dataPatch, string? name = null, CancellationToken ct = default)
        {
            lock (entities)
            {
                var index = entities.FindIndex(e => e.Id == id);
                var data = entities[index].Data.DeepClone().AsObject();
                foreach (var (key, value) in dataPatch) data[key] = value?.DeepClone();
                entities[index] = entities[index] with { Data = data, Name = name ?? entities[index].Name, UpdatedAt = DateTimeOffset.UtcNow };
                return Task.FromResult(entities[index]);
            }
        }

        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteAsync(Guid id, CancellationToken ct = default) => throw new NotSupportedException();

        private static LeafEntity New(string type, string slug, JsonObject data)
            => new(Guid.NewGuid(), type, slug, slug, data, DateTimeOffset.UtcNow, DateTimeOffset.UtcNow, "test");
    }

    private sealed class MessageStream : IDiscussions
    {
        private readonly List<DiscussionMessage> records = [];
        private long lastId;
        /// <summary>The kernel refuses every write until cleared.</summary>
        public bool FailPosts { get; set; }
        /// <summary>When the next records are written, if not now.</summary>
        public DateTimeOffset? WriteTime { get; set; }
        /// <summary>How many records readers were handed.</summary>
        public int RecordsRead;

        /// <summary>What readers see: records marked as rolled back are gone.</summary>
        public DiscussionMessage[] Snapshot() { lock (records) return records.ToArray(); }

        public Task PostAsync(Guid discussionId, string role, string content, JsonObject? metadata = null, string? userId = null, CancellationToken ct = default)
        {
            if (FailPosts) throw new IOException("Simulated full disk");
            lock (records) records.Add(new(++lastId, discussionId, role, content, metadata ?? new JsonObject(), WriteTime ?? DateTimeOffset.UtcNow));
            return Task.CompletedTask;
        }

        public Task<int> MarkRolledBackAsync(Guid discussionId, IReadOnlyCollection<long> recordIds, string rollbackId, CancellationToken ct = default)
        {
            lock (records) return Task.FromResult(records.RemoveAll(r => r.DiscussionId == discussionId && recordIds.Contains(r.Id)));
        }

        public async Task<IReadOnlyList<DiscussionMessage>> GetMessagesAsync(Guid discussionId, int limit = 1000, long afterId = 0, CancellationToken ct = default)
        {
            await Task.Yield();
            lock (records)
                return Read(records.Where(r => r.DiscussionId == discussionId && r.Id > afterId).OrderBy(r => r.Id).Take(limit));
        }

        /// <summary>As the kernel: the newest records in the bounds, handed over oldest first.</summary>
        public async Task<DiscussionMessagePage> GetMessagePageAsync(Guid discussionId, DiscussionMessagePageRequest request, CancellationToken ct = default)
        {
            Assert.Null(request.AfterId);
            Assert.Null(request.ToExclusive);
            await Task.Yield();
            lock (records)
            {
                var rows = records.Where(r => r.DiscussionId == discussionId
                    && (request.BeforeId is not { } before || r.Id < before)
                    && (request.FromInclusive is not { } from || r.CreatedAt > from.CreatedAt
                        || r.CreatedAt == from.CreatedAt && r.Id >= from.Id)).OrderBy(r => r.Id).ToArray();
                var page = Read(rows.TakeLast(request.Limit));
                return new(page, rows.Length > page.Length, false, page.FirstOrDefault()?.Id, page.LastOrDefault()?.Id);
            }
        }

        private DiscussionMessage[] Read(IEnumerable<DiscussionMessage> rows)
        {
            var read = rows.ToArray();
            Interlocked.Add(ref RecordsRead, read.Length);
            return read;
        }

        public Task<IReadOnlyList<LeafRecord>> GetReactionsAsync(Guid discussionId, DateTimeOffset? since = null, int limit = 1000, CancellationToken ct = default)
            => Task.FromResult<IReadOnlyList<LeafRecord>>([]);
        public Func<string?, string?, JsonObject?, LeafEntity>? CreateDiscussion { get; set; }
        public Task<LeafEntity> CreateAsync(string? title, string? agentSlugOrId = null, JsonObject? data = null, CancellationToken ct = default)
            => Task.FromResult((CreateDiscussion ?? throw new NotSupportedException())(title, agentSlugOrId, data));
        public Task<IReadOnlyList<DiscussionMessage>> SearchMessagesAsync(string query, int limit = 1000, CancellationToken ct = default) => throw new NotSupportedException();
        public Task ClearMessagesAsync(Guid discussionId, CancellationToken ct = default) => throw new NotSupportedException();
        public Task SetReactionAsync(Guid discussionId, ReactionChange change, CancellationToken ct = default) => throw new NotSupportedException();
        public IDisposable Subscribe(Guid discussionId, Func<DiscussionMessage, Task> onMessage) => new Noop();
    }

    /// <summary>The kernel's asset store: the same stable key stores one asset.</summary>
    private sealed class AssetShelf : IAssets
    {
        private readonly Dictionary<string, AssetFile> files = [];
        private readonly Dictionary<string, string> stable = [];
        public int Count { get { lock (files) return files.Count; } }
        public string GetUrl(string assetId) => $"/assets/{assetId}";
        public void Clear() { lock (files) files.Clear(); }

        public async Task<AssetRef> UploadAsync(Stream content, string fileName, string? contentType = null, CancellationToken ct = default)
        {
            using var copy = new MemoryStream();
            await content.CopyToAsync(copy, ct);
            var id = Guid.NewGuid().ToString("N");
            lock (files) files[id] = new(copy.ToArray(), contentType ?? "application/octet-stream");
            return new(id, $"/assets/{id}");
        }

        public async Task<AssetRef> UploadIdempotentAsync(Stream content, string stableKey, string fileName, string? contentType = null, CancellationToken ct = default)
        {
            lock (files) if (stable.TryGetValue(stableKey, out var known)) return new(known, $"/assets/{known}");
            var asset = await UploadAsync(content, fileName, contentType, ct);
            lock (files) stable[stableKey] = asset.AssetId;
            return asset;
        }

        public Task<AssetRef> UploadScratchAsync(Stream content, string fileName, string? contentType = null, CancellationToken ct = default)
            => throw new NotSupportedException();

        public Task<AssetFile?> ReadAsync(string assetId, CancellationToken ct = default)
        { lock (files) return Task.FromResult(files.GetValueOrDefault(assetId)); }
    }

    /// <summary>RedCompute's session API: durable admission deduplicated by X-Idempotency-Key.</summary>
    private sealed class Gateway : IComputeGateway
    {
        private readonly Dictionary<string, string> admittedKeys = [];
        /// <summary>RedCompute deletes a delivered message's receipt after 24 hours.</summary>
        public void ForgetReceipts() { lock (Messages) admittedKeys.Clear(); }
        public TaskCompletionSource? CreationGate { get; set; }
        public TaskCompletionSource? MessageGate { get; set; }
        public bool MaintenanceDraining { get; set; }
        public string? ResumeSessionSnapshot { get; set; }
        public List<ComputeProvenance> SessionStarts { get; } = [];
        public int SessionsRequested;
        public int SessionsCreated;
        public int FailNextMessages { get; set; }
        public bool AdmitBeforeFailure { get; set; }
        public bool RefuseMessages { get; set; }
        public bool RefuseOnlyEvents { get; set; }
        /// <summary>As the real RedCompute: a repeated key is judged by what the person sent, not by the context
        /// Nova wrapped around it, which is new each time.</summary>
        public bool JudgesKeysByIntent { get; set; }
        /// <summary>RedCompute's admission to a session that is not running: durably queued, not delivered (202).</summary>
        public bool AdmitAsQueued { get; set; }
        /// <summary>RedCompute's session read lags its own resume: it keeps the old snapshot for this long after
        /// a successful POST .../resume, then serves <see cref="AfterResumeSnapshot"/>.</summary>
        public TimeSpan? ResumeReadLag { get; set; }
        public string? AfterResumeSnapshot { get; set; }
        private DateTimeOffset? resumedAt;
        public int SessionReads;
        /// <summary>Every event send fails as unreachable (502) until cleared; user messages pass.</summary>
        public bool FailEvents { get; set; }
        public List<Admitted> Messages { get; } = [];
        public List<(string Session, string? Key)> Attempts { get; } = [];
        private readonly List<(string Path, string? Cause)> causes = [];
        public string? CauseOf(string path) { lock (causes) return causes.Single(c => c.Path == path).Cause; }
        private readonly List<(string Path, string[] Sessions)> sessionContexts = [];
        /// <summary>The <c>session</c> context references the (single) request to the path carried.</summary>
        public string[] SessionContextOf(string path) { lock (causes) return sessionContexts.Single(c => c.Path == path).Sessions; }
        public string[] Paths { get { lock (causes) return causes.Select(c => c.Path).ToArray(); } }
        public string? LastMessageCause { get { lock (causes) return causes.Last(c => c.Path.EndsWith("/message")).Cause; } }

        /// <summary>The queue item RedCompute answers an admission with, as raw JSON.</summary>
        public string? AdmissionItem { get; set; }
        public Func<HttpRequestMessage, ComputeProvenance?, CancellationToken, Task<HttpResponseMessage?>>? HandleRequest { get; set; }

        public sealed record Admitted(string Session, string Text, string? MessageUid, string? Key,
            string? Content = null, string? Metadata = null, string? Delivery = null, bool? WaitForDelivery = null);

        public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            var path = request.RequestUri!.OriginalString;
            lock (causes)
            {
                causes.Add((path, provenance?.Cause));
                sessionContexts.Add((path, provenance?.Context.Where(c => c.Kind == "session")
                    .Select(c => c.Id ?? "").ToArray() ?? []));
            }
            if (HandleRequest is { } handle && await handle(request, provenance, ct) is { } response)
                return response;
            if (request.Method == HttpMethod.Post && path == "/ai-session/sessions")
            {
                var number = Interlocked.Increment(ref SessionsRequested);
                if (MaintenanceDraining)
                    return Json(HttpStatusCode.ServiceUnavailable, """{"error":"maintenance_draining"}""");
                if (CreationGate is { } gate) await gate.Task;
                lock (SessionStarts) SessionStarts.Add(provenance!);
                Interlocked.Increment(ref SessionsCreated);
                return Json(HttpStatusCode.OK, $$"""{"id":"session-{{number}}"}""");
            }
            if (request.Method == HttpMethod.Post && path.EndsWith("/message", StringComparison.Ordinal))
            {
                Assert.NotNull(provenance);
                if (MessageGate is { } messageGate) await messageGate.Task;
                var session = path.Split('/')[3];
                var key = request.Headers.TryGetValues("X-Idempotency-Key", out var values) ? values.Single() : null;
                var raw = await request.Content!.ReadAsStringAsync(ct);
                using var body = JsonDocument.Parse(raw);
                var intent = JudgesKeysByIntent && body.RootElement.TryGetProperty("displayContent", out var display)
                    ? display.GetString() ?? "" : raw;
                var content = body.RootElement.TryGetProperty("content", out var sentText) ? sentText.GetString()! : "";
                var isEvent = content.StartsWith("<nova-event", StringComparison.Ordinal);
                var text = isEvent ? content.Split('\n')[1] : content;
                var uid = body.RootElement.TryGetProperty("messageUid", out var u) && u.ValueKind == JsonValueKind.String ? u.GetString() : null;
                lock (Messages)
                {
                    Attempts.Add((session, key));
                    if (RefuseMessages && (isEvent || !RefuseOnlyEvents))
                        return Json(HttpStatusCode.UnprocessableEntity, """{"error":"content_too_large","message":"refused"}""");
                    if (FailEvents && isEvent) throw new HttpRequestException("Simulated unreachable session for events");
                    var fail = FailNextMessages > 0;
                    if (fail) FailNextMessages--;
                    if (!fail || AdmitBeforeFailure)
                    {
                        if (key is not null && admittedKeys.TryGetValue(key, out var original))
                        {
                            if (original != intent) return Json(HttpStatusCode.Conflict, """{"error":"idempotency_conflict"}""");
                        }
                        else
                        {
                            if (key is not null) admittedKeys.Add(key, intent);
                            Messages.Add(new(session, text, uid, key, content,
                                body.RootElement.TryGetProperty("metadata", out var sent) ? sent.GetRawText() : null,
                                body.RootElement.TryGetProperty("delivery", out var policy) ? policy.GetString() : null,
                                body.RootElement.TryGetProperty("waitForDelivery", out var wait) ? wait.GetBoolean() : null));
                        }
                    }
                    if (fail) throw new HttpRequestException("Simulated lost acknowledgement");
                }
                if (AdmitAsQueued)
                    return Json(HttpStatusCode.Accepted, $$"""{"accepted":true,"disposition":"queued","queueItemId":"q_1","messageUid":"{{uid ?? Guid.NewGuid().ToString("N")}}"}""");
                return Json(HttpStatusCode.OK, $$"""{"disposition":"delivered","messageUid":"{{uid ?? Guid.NewGuid().ToString("N")}}"{{(AdmissionItem is null ? "" : $",\"item\":{AdmissionItem}")}}}""");
            }
            if (request.Method == HttpMethod.Post)
            {
                if (path.EndsWith("/resume", StringComparison.Ordinal)) resumedAt = DateTimeOffset.UtcNow;
                return Json(HttpStatusCode.OK, "{}");
            }
            if (request.Method == HttpMethod.Get && ResumeSessionSnapshot is { } snapshot
                && path.StartsWith("/ai-session/sessions/", StringComparison.Ordinal))
            {
                Interlocked.Increment(ref SessionReads);
                if (resumedAt is { } at && ResumeReadLag is { } lag && AfterResumeSnapshot is { } after
                    && DateTimeOffset.UtcNow - at >= lag)
                    return Json(HttpStatusCode.OK, after);
                return Json(HttpStatusCode.OK, snapshot);
            }
            return Json(HttpStatusCode.NotFound, """{"error":"not_found"}""");
        }

        private static HttpResponseMessage Json(HttpStatusCode status, string body)
            => new(status) { Content = new StringContent(body) };
    }

    private sealed class NoWorkspace : IAgentWorkspacePathResolver
    {
        public Task<string?> ResolveAsync(Guid agentId, CancellationToken ct = default) => Task.FromResult<string?>(null);
    }

    private sealed class Scratch(string path) : IAgentScratchSpace
    {
        public AgentScratchAllocation PrepareExecution(string owner, string executionKey) => new(path, new Dictionary<string, string>());
    }

    private sealed class Noop : IDisposable { public void Dispose() { } }
}

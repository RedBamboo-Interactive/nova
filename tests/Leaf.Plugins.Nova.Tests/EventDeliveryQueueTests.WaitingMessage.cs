using System.Net;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// 27 December 2026, discussion 582f3a8e: created at 21:34:01 and written to at 21:34:51, both while
/// RedCompute was draining for an update. The message was refused and nothing brought it back. It is now
/// saved, shown as waiting, and starts the session by itself after the restart, exactly once.
/// </summary>
public sealed partial class EventDeliveryQueueTests
{
    private const string FirstUid = "11111111111111111111111111111111";
    private const string SecondUid = "22222222222222222222222222222222";
    private const string ThirdUid = "33333333333333333333333333333333";
    private const string FirstText = "Hello before the restart";

    private static readonly ResolvedDevice Phone = new() { Name = "phone", Type = "mobile", Platform = "test" };

    private static Task<SendMessageOutcome> WriteAsync(World world, DiscussionRead discussion, string text = FirstText,
        string uid = FirstUid, ImageAttachmentDto[]? images = null)
        => world.Pipeline.SendAsync(discussion, RecoveryOwner, text, images, Phone, "voice", "after-current",
            idempotencyKey: $"q-{uid}", displayContent: text, requestedMessageUid: uid, cause: ComputeCauses.Beneficiary);

    /// <summary>What <see cref="OrchestrationSweeper"/> runs at Nova's start and every 30 seconds.</summary>
    private static Task PassAsync(World world) => world.Pipeline.DeliverWaitingMessagesAsync(default);

    /// <summary>A discussion a person opened during the drain: its background session start was refused.</summary>
    private static async Task<DiscussionRead> OpenedDuringDrainAsync(World world)
    {
        world.Gateway.MaintenanceDraining = true;
        var created = await OpenAsync(world, Person(RecoveryOwner), new CreateDiscussionRequest());
        Assert.Equal(200, created.Status);
        var discussion = Opened(world, created.Body)!;
        await world.WaitUntilAsync(() => world.Pipeline.PendingSessionCreation(discussion.Id) is null);
        Assert.Equal(RecoveryOwner, discussion.OwnerId);
        Assert.Equal(1, world.Gateway.SessionsRequested);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        return discussion;
    }

    private static async Task<DiscussionRead> WaitingAsync(World world)
    {
        var discussion = await OpenedDuringDrainAsync(world);
        var sent = await WriteAsync(world, discussion);
        Assert.True(sent.Success, sent.ErrorMessage);
        Assert.Equal("queued", sent.Disposition);
        return discussion;
    }

    private static List<PendingEventDelivery> QueueOf(World world, DiscussionRead discussion)
        => PendingEventDeliveries.Read(world.Store.Get(discussion.EntityId).Data);

    private static (int Status, JsonElement Body) Answer(IResult result)
        => (((IStatusCodeHttpResult)result).StatusCode ?? 200,
            JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value));

    private static async Task<(int Status, JsonElement Body)> ListAsync(World world, DiscussionRead discussion, ClaimsPrincipal? user = null)
        => Answer(await DiscussionEndpoints.ListInputQueueAsync(discussion.Id, ContextOf(user ?? Person(RecoveryOwner)),
            world.Discussions, new RedComputeClient(world.Gateway), world.Pipeline));

    private static async Task<(int Status, JsonElement Body)> ItemAsync(World world, DiscussionRead discussion,
        DiscussionEndpoints.WaitingAction action, string uid = FirstUid, ClaimsPrincipal? user = null)
        => Answer((await DiscussionEndpoints.WaitingItemAsync(discussion.Id, WaitingPersonMessages.ItemId(uid), action,
            ContextOf(user ?? Person(RecoveryOwner)), world.Discussions, world.Pipeline))!);

    /// <summary>The one waiting message, with or without a session (the list route then also asks RedCompute).</summary>
    private static async Task<JsonElement> OnlyItemAsync(World world, DiscussionRead discussion)
        => JsonSerializer.SerializeToElement(Assert.Single(await world.Pipeline.ListWaitingAsync(discussion.EntityId, default)));

    /// <summary>The bodies of every POST whose path ends like this, as sent.</summary>
    private static List<string> Capture(World world, string pathEnd)
    {
        var bodies = new List<string>();
        world.Gateway.HandleRequest = async (request, _, ct) =>
        {
            if (request.Method != HttpMethod.Post || !request.RequestUri!.OriginalString.EndsWith(pathEnd, StringComparison.Ordinal))
                return null;
            var body = await request.Content!.ReadAsStringAsync(ct);
            lock (bodies) bodies.Add(body);
            return null;
        };
        return bodies;
    }

    private static void Refuse(World world, string pathEnd, HttpStatusCode status, string body)
        => world.Gateway.HandleRequest = (request, _, _) => Task.FromResult<HttpResponseMessage?>(
            request.Method == HttpMethod.Post && request.RequestUri!.OriginalString.EndsWith(pathEnd, StringComparison.Ordinal)
                ? new HttpResponseMessage(status) { Content = new StringContent(body) } : null);

    [Fact]
    public async Task A_first_message_sent_during_the_drain_starts_its_session_once_after_the_restart()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);

        var sent = await WriteAsync(world, discussion);
        Assert.True(sent.Success, sent.ErrorMessage);
        Assert.Equal("queued", sent.Disposition);
        Assert.Equal(FirstUid, sent.MessageUid);
        Assert.Equal($"wait-{FirstUid}", sent.QueueItemId);
        Assert.Null(sent.SessionId);
        Assert.Equal("maintenance_drain", sent.Queue!.Value.GetProperty("blockedReason").GetString());
        Assert.Equal($"q-{FirstUid}", sent.Item!.Value.GetProperty("clientId").GetString());
        Assert.Equal("pending", sent.Item.Value.GetProperty("state").GetString());

        // Still draining: it keeps waiting, and the discussion is neither working nor stopped.
        await PassAsync(world);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Equal(DiscussionStatus.Idle, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);
        Assert.Equal(FirstText, (await OnlyItemAsync(world, discussion)).GetProperty("displayContent").GetString());

        // RedCompute is back, Nova restarted, nobody has Leaf open.
        world.Gateway.MaintenanceDraining = false;
        using var restarted = world.Restart();
        await PassAsync(restarted);
        await PassAsync(restarted);

        var start = Assert.Single(world.Gateway.SessionStarts);
        Assert.Equal(RecoveryOwner, start.OnBehalfOf.Id);
        Assert.Equal(ComputeCauses.Beneficiary, start.Cause);
        var message = Assert.Single(world.Gateway.Messages);
        Assert.Equal(FirstUid, message.MessageUid);
        Assert.Equal($"q-{FirstUid}", message.Key);
        Assert.Equal("after-current", message.Delivery);
        Assert.EndsWith(FirstText, message.Content);
        Assert.DoesNotContain("<nova-event", message.Content);
        Assert.Contains(FirstUid, message.Content);
        Assert.Equal(message.Session, (await restarted.Discussions.GetAsync(discussion.EntityId))!.SessionId);
        Assert.Empty(QueueOf(world, discussion));

        // The one record left is the delivered message, in the shape any sent message has.
        var record = Assert.Single(world.Stream.Snapshot());
        Assert.False(WaitingPersonMessages.IsWaiting(record));
        Assert.Equal("user-message", record.Metadata["source"]!.GetValue<string>());
        Assert.Equal(FirstUid, record.Metadata["uid"]!.GetValue<string>());

        // Every open window hears about both changes, and never the text.
        Assert.Equal("queued", Assert.Single(QueueEvents(world))["transition"]!.GetValue<string>());
        Assert.Equal("delivered", Assert.Single(QueueEvents(restarted))["transition"]!.GetValue<string>());
        Assert.All(QueueEvents(world).Concat(QueueEvents(restarted)),
            data => Assert.Equal(discussion.Id, data["discussionId"]!.GetValue<string>()));
        Assert.DoesNotContain(world.Published.Concat(restarted.Published), e => e.Data?.ToJsonString().Contains(FirstText) == true);
    }

    /// <summary>
    /// The identity a signed-in person's Nova page sends with: the claims RedLeaf signs for it
    /// (<c>/api/auth/execution-token</c>). Not a bare user: an app execution whose beneficiary is the person.
    /// </summary>
    private static ClaimsPrincipal NovaPageOf(string userId, string discussionId)
        => PageOf(userId, new JsonObject { ["kind"] = "user", ["id"] = userId, ["name"] = "A person" }, discussionId);

    /// <summary>The same page on the server's own computer with nobody signed in: RedLeaf signs it for the system.</summary>
    private static ClaimsPrincipal UnsignedPage(string discussionId, string app = "nova")
        => PageOf("local-user", new JsonObject
        {
            ["kind"] = "system", ["reason"] = "Browser work requested through the loopback LocalDefault identity",
        }, discussionId, app);

    private static ClaimsPrincipal PageOf(string subject, JsonObject beneficiary, string discussionId, string app = "nova") => new(new ClaimsIdentity(
    [
        new Claim("sub", subject),
        new Claim("email", "person@example.com"),
        new Claim("roles", "[\"admin\"]"),
        new Claim("token_use", "execution"),
        new Claim("client_id", app),
        new Claim("name", "A person"),
        new Claim("execution_identity", new JsonObject
        {
            ["schemaVersion"] = 1,
            ["executionId"] = "5b0f6d1e-0c53-4c0e-9a53-6f3f0f0f7a11",
            ["app"] = new JsonObject { ["id"] = app, ["name"] = app },
            ["actor"] = new JsonObject { ["kind"] = "app", ["id"] = app, ["name"] = app },
            ["beneficiary"] = beneficiary,
            ["context"] = new JsonArray(new JsonObject { ["kind"] = "browser", ["route"] = $"/apps/{app}/chat/{discussionId}" }),
        }.ToJsonString()),
    ], "Bearer"));

    /// <summary>Through the message route, as the caller's identity makes it.</summary>
    private static async Task<(int Status, JsonElement Body)> SayAsync(World world, DiscussionRead discussion, ClaimsPrincipal caller,
        string uid = FirstUid, string? userAgent = null, TimeSpan? age = null)
    {
        var request = ContextOf(caller);
        if (userAgent is not null) request.Request.Headers.UserAgent = userAgent;
        request.Request.Headers["X-Idempotency-Key"] = $"q-{uid}";
        return Answer(await DiscussionEndpoints.SendMessageAsync(discussion.Id,
            new DiscussionMessageRequest { Content = FirstText, DisplayContent = FirstText, MessageUid = uid, AgeMs = (long?)age?.TotalMilliseconds },
            request, world.Discussions, world.Pipeline, new DeviceResolver(), world.Live, new DiscussionActivity(world.Live), world.Events));
    }

    [Theory]
    [InlineData("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36", "Windows computer")]
    [InlineData("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36", "Android phone")]
    public async Task A_signed_in_page_has_its_first_message_saved_and_sent_once(string userAgent, string device)
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        // The page opens the discussion and writes to it, both during the drain, as on 27 December.
        var opened = await OpenAsync(world, NovaPageOf(RecoveryOwner, "new"), new CreateDiscussionRequest());
        Assert.Equal(200, opened.Status);
        var discussion = Opened(world, opened.Body)!;
        await world.WaitUntilAsync(() => world.Pipeline.PendingSessionCreation(discussion.Id) is null);
        Assert.Equal(RecoveryOwner, discussion.OwnerId);

        var sent = await SayAsync(world, discussion, NovaPageOf(RecoveryOwner, discussion.Id), userAgent: userAgent);

        Assert.Equal(202, sent.Status);
        Assert.Equal("queued", sent.Body.GetProperty("disposition").GetString());
        Assert.Equal(JsonValueKind.Null, sent.Body.GetProperty("sessionId").ValueKind);
        Assert.Equal("maintenance_drain", sent.Body.GetProperty("queue").GetProperty("blockedReason").GetString());
        Assert.Equal(0, world.Gateway.SessionsCreated);

        world.Gateway.MaintenanceDraining = false;
        using var restarted = world.Restart();
        await PassAsync(restarted);
        await PassAsync(restarted);

        Assert.Equal(RecoveryOwner, Assert.Single(world.Gateway.SessionStarts).OnBehalfOf.Id);
        var message = Assert.Single(world.Gateway.Messages);
        Assert.Equal(FirstUid, message.MessageUid);
        Assert.Equal($"q-{FirstUid}", message.Key);
        Assert.EndsWith(FirstText, message.Content);
        Assert.Contains(device, message.Content);
        Assert.Empty(QueueOf(world, discussion));
    }

    [Fact]
    public async Task An_unsigned_page_has_its_first_message_saved_and_sent_once_as_nobody_signed_in()
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        var opened = await OpenAsync(world, UnsignedPage("new"), new CreateDiscussionRequest());
        Assert.Equal(200, opened.Status);
        var discussion = Opened(world, opened.Body)!;
        await world.WaitUntilAsync(() => world.Pipeline.PendingSessionCreation(discussion.Id) is null);
        Assert.Equal("local-user", discussion.OwnerId);

        var page = UnsignedPage(discussion.Id);
        Assert.False(DiscussionAccessPolicy.IsHumanInitiated(page));
        var sent = await SayAsync(world, discussion, page);
        Assert.Equal(202, sent.Status);
        Assert.Equal("maintenance_drain", sent.Body.GetProperty("queue").GetProperty("blockedReason").GetString());
        Assert.False(WaitingPersonMessages.Read(Assert.Single(world.Stream.Snapshot()))!.HumanInitiated);

        world.Gateway.MaintenanceDraining = false;
        var starts = Capture(world, "/ai-session/sessions");
        using var restarted = world.Restart();
        await PassAsync(restarted);
        await PassAsync(restarted);

        // The start a page without a sign-in gets: for the system, never for a person, and capped.
        using var start = JsonDocument.Parse(Assert.Single(starts));
        Assert.Equal("ask", start.RootElement.GetProperty("maxAccessLevel").GetString());
        var beneficiary = Assert.Single(world.Gateway.SessionStarts).OnBehalfOf;
        Assert.Equal("system", beneficiary.Kind);
        Assert.Null(beneficiary.Id);
        var message = Assert.Single(world.Gateway.Messages);
        Assert.Equal(FirstUid, message.MessageUid);
        Assert.Equal($"q-{FirstUid}", message.Key);
        Assert.Equal("local-user", (await restarted.Discussions.GetAsync(discussion.EntityId))!.OwnerId);
        Assert.Empty(QueueOf(world, discussion));
    }

    /// <summary>In a local discussion all of these may write to, so only who they are decides it.</summary>
    [Theory]
    [InlineData("script")]
    [InlineData("service")]
    [InlineData("system")]
    [InlineData("other-app")]
    [InlineData("nobody")]
    public async Task A_script_a_service_and_another_apps_unsigned_page_are_refused(string sender)
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        var discussion = world.Discussion();
        var caller = sender switch
        {
            "script" => new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "local-user"), new Claim("roles", "[\"admin\"]")], "LocalDefault")),
            "service" => Person("service:redcompute"),
            "system" => Person("system"),
            "other-app" => UnsignedPage(discussion.Id, "codered"),
            _ => new ClaimsPrincipal(new ClaimsIdentity()),
        };

        Assert.False(DiscussionAccessPolicy.MayKeepMessage(caller, discussion.Id));
        var refused = await SayAsync(world, discussion, caller);
        Assert.Equal(503, refused.Status);
        Assert.Equal("maintenance_draining", refused.Body.GetProperty("error").GetString());
        Assert.Empty(world.Queue());
        Assert.Empty(world.Stream.Snapshot());

        world.Gateway.MaintenanceDraining = false;
        await PassAsync(world);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task An_unsigned_message_is_not_kept_in_a_signed_in_persons_discussion()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);

        await AssertRefusedAsBeforeAsync(world, await world.Pipeline.SendAsync(discussion, "local-user", FirstText, null, Phone, "text",
            humanInitiated: false, mayWait: true));
        Assert.Empty(QueueOf(world, discussion));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_unsigned_message_never_goes_out_as_the_person_who_took_the_discussion_over(bool hasSession)
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        var discussion = world.Discussion();
        Assert.Equal(202, (await SayAsync(world, discussion, UnsignedPage(discussion.Id))).Status);
        world.Gateway.MaintenanceDraining = false;
        await world.Store.PatchAsync(discussion.EntityId, new JsonObject
        {
            ["owner_id"] = RecoveryOwner, ["session_id"] = hasSession ? "their-session" : null,
        });

        await PassAsync(world);
        await PassAsync(world);

        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
        var state = Assert.Single(QueueOf(world, discussion)).Person!;
        Assert.True(state.IsFailed);
        Assert.False(state.Retryable);
        Assert.Equal(MessagePipeline.SenderNotSignedInCode, state.ErrorCode);
        Assert.Equal(FirstText, (await OnlyItemAsync(world, discussion)).GetProperty("displayContent").GetString());
        Assert.Equal(200, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel)).Status);
        Assert.Empty(QueueOf(world, discussion));
    }

    private static async Task AssertRetryRefusedAsync(World world, DiscussionRead discussion, ClaimsPrincipal caller)
    {
        var refused = await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry, user: caller);
        Assert.Equal(403, refused.Status);
        Assert.Equal("person_required", refused.Body.GetProperty("error").GetString());
        Assert.Equal("failed", (await OnlyItemAsync(world, discussion)).GetProperty("state").GetString());
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task An_unsigned_page_retries_its_own_failed_message_and_a_script_a_service_or_an_agent_cannot()
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        var discussion = world.Discussion();
        var page = UnsignedPage(discussion.Id);
        Assert.Equal(202, (await SayAsync(world, discussion, page)).Status);
        world.Gateway.MaintenanceDraining = false;
        Refuse(world, "/ai-session/sessions", HttpStatusCode.Forbidden, """{"error":"refused","message":"Refused for now."}""");
        await PassAsync(world);
        Assert.True((await OnlyItemAsync(world, discussion)).GetProperty("error").GetProperty("retryable").GetBoolean());

        var starts = Capture(world, "/ai-session/sessions");
        foreach (var caller in new[]
        {
            new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "local-user"), new Claim("roles", "[\"admin\"]")], "LocalDefault")),
            Person("service:redcompute"),
            SignedAgent(world),
            UnsignedPage(discussion.Id, "codered"),
        })
            await AssertRetryRefusedAsync(world, discussion, caller);
        Assert.Empty(starts);

        var retried = await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry, user: page);
        await PassAsync(world);

        Assert.Equal(200, retried.Status);
        Assert.Equal("delivered", retried.Body.GetProperty("state").GetString());
        Assert.Equal(FirstUid, Assert.Single(world.Gateway.Messages).MessageUid);
        using var start = JsonDocument.Parse(Assert.Single(starts));
        Assert.Equal("ask", start.RootElement.GetProperty("maxAccessLevel").GetString());
        Assert.Equal("local-user", (await world.Discussions.GetAsync(discussion.EntityId))!.OwnerId);
        Assert.Empty(QueueOf(world, discussion));
    }

    [Fact]
    public async Task An_unsigned_page_cannot_retry_a_signed_in_persons_message()
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        // A local discussion, so the page may read it, and a person who signed in wrote the message.
        var discussion = world.Discussion();
        Assert.Equal("queued", (await WriteAsync(world, discussion)).Disposition);
        await world.Discussions.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Stopped);
        world.Gateway.MaintenanceDraining = false;

        await AssertRetryRefusedAsync(world, discussion, UnsignedPage(discussion.Id));

        Assert.Equal(DiscussionStatus.Stopped, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);
        Assert.Equal(0, world.Gateway.SessionsCreated);
    }

    [Fact]
    public async Task An_unsigned_page_cannot_retry_in_a_discussion_a_person_took_over()
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        var discussion = world.Discussion();
        Assert.Equal(202, (await SayAsync(world, discussion, UnsignedPage(discussion.Id))).Status);
        world.Gateway.MaintenanceDraining = false;
        await world.Store.PatchAsync(discussion.EntityId, new JsonObject
        {
            ["owner_id"] = RecoveryOwner, ["status"] = DiscussionStatus.Stopped,
        });

        // Below the route: on the installation owner's computer the page may read their discussion.
        var refused = await world.Pipeline.RetryWaitingAsync(discussion.EntityId, WaitingPersonMessages.ItemId(FirstUid),
            "local-user", signedIn: false, default);

        Assert.Equal(403, refused.Status);
        Assert.Equal(DiscussionStatus.Stopped, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task A_message_saved_before_the_sender_was_recorded_is_a_signed_in_persons()
    {
        using var world = new World(null);
        await WaitingAsync(world);
        var record = Assert.Single(world.Stream.Snapshot());
        Assert.True(record.Metadata[WaitingPersonMessages.RecordKey]!.AsObject().Remove("humanInitiated"));
        Assert.True(WaitingPersonMessages.Read(record)!.HumanInitiated);
    }

    private static List<JsonObject> QueueEvents(World world)
        => world.Published.Where(e => e.Name == "session.input-queue.updated").Select(e => e.Data!).ToList();

    [Fact]
    public async Task The_sweeper_loop_delivers_it_from_its_first_pass()
    {
        using var world = new World(null);
        await WaitingAsync(world);
        world.Gateway.MaintenanceDraining = false;
        using var restarted = world.Restart();
        using var stop = new CancellationTokenSource();
        var sweeper = new OrchestrationSweeper(restarted.Discussions, restarted.Store, restarted.Injector,
            new RedComputeClient(world.Gateway), waitingMessages: restarted.Pipeline.DeliverWaitingMessagesAsync);

        var running = sweeper.RunAsync(stop.Token);
        await world.WaitUntilAsync(() => world.Gateway.Messages.Count == 1);
        await stop.CancelAsync();
        await running;

        Assert.Equal(1, world.Gateway.SessionsCreated);
        Assert.Equal(TimeSpan.FromSeconds(30), OrchestrationSweeper.Interval);
    }

    [Fact]
    public async Task Images_wait_in_the_asset_store_and_go_out_with_the_message()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);
        var image = new ImageAttachmentDto { MediaType = "image/png", Base64 = "AQID" };

        Assert.True((await WriteAsync(world, discussion, images: [image])).Success);
        Assert.True((await WriteAsync(world, discussion, images: [image])).Success);

        Assert.Equal(1, world.Assets.Count);
        Assert.DoesNotContain("AQID", world.Store.Get(discussion.EntityId).Data.ToJsonString());
        Assert.DoesNotContain("AQID", Assert.Single(world.Stream.Snapshot()).Metadata.ToJsonString());
        var shown = Assert.Single((await OnlyItemAsync(world, discussion)).GetProperty("attachments").EnumerateArray());
        Assert.Equal("image", shown.GetProperty("kind").GetString());

        world.Gateway.MaintenanceDraining = false;
        var bodies = Capture(world, "/message");
        await PassAsync(world);

        Assert.Contains("AQID", Assert.Single(bodies));
        var parts = Assert.Single(world.Stream.Snapshot()).Metadata["parts_json"]!.GetValue<string>();
        Assert.Contains(shown.GetProperty("id").GetString()!, parts);
        Assert.Equal(1, world.Assets.Count);
    }

    [Fact]
    public async Task An_image_that_is_gone_fails_visibly()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);
        await WriteAsync(world, discussion, images: [new ImageAttachmentDto { MediaType = "image/png", Base64 = "AQID" }]);
        world.Assets.Clear();
        world.Gateway.MaintenanceDraining = false;

        await PassAsync(world);

        var item = await OnlyItemAsync(world, discussion);
        Assert.Equal("failed", item.GetProperty("state").GetString());
        Assert.False(item.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.Empty(world.Gateway.Messages);
    }

    private static async Task<DiscussionRead> WaitingWithFilesAsync(World world)
    {
        var discussion = await OpenedDuringDrainAsync(world);
        var sent = await world.Pipeline.SendInputAsync(discussion, RecoveryOwner,
            [
                new InputPartDto { Type = "attachment", AttachmentId = "att_b" },
                new InputPartDto { Type = "text", Text = FirstText },
                new InputPartDto { Type = "attachment", AttachmentId = "att_a" },
            ],
            Phone, "typed", idempotencyKey: $"q-{FirstUid}", displayContent: FirstText, requestedMessageUid: FirstUid,
            cause: ComputeCauses.Beneficiary, attachments:
            [
                new SentAttachmentDto { Id = "att_a", Kind = "file", Name = "a.pdf", MediaType = "application/pdf", Size = 3 },
                new SentAttachmentDto { Id = "att_b", Kind = "file", Name = "b.pdf", MediaType = "application/pdf", Size = 4 },
            ]);
        Assert.Equal("queued", sent.Disposition);
        return discussion;
    }

    [Fact]
    public async Task Uploaded_attachments_keep_their_order_and_names()
    {
        using var world = new World(null);
        var discussion = await WaitingWithFilesAsync(world);
        Assert.Equal(["b.pdf", "a.pdf"], (await OnlyItemAsync(world, discussion)).GetProperty("attachments").EnumerateArray()
            .Select(item => item.GetProperty("name").GetString()!));

        world.Gateway.MaintenanceDraining = false;
        var bodies = Capture(world, "/message");
        await PassAsync(world);

        using var body = JsonDocument.Parse(Assert.Single(bodies));
        var input = body.RootElement.GetProperty("input").EnumerateArray().ToArray();
        Assert.Equal(["attachment", "text", "attachment"], input.Select(part => part.GetProperty("type").GetString()!));
        Assert.Equal("att_b", input[0].GetProperty("attachmentId").GetString());
        Assert.EndsWith(FirstText, input[1].GetProperty("text").GetString());
        Assert.Equal("att_a", input[2].GetProperty("attachmentId").GetString());
    }

    [Fact]
    public async Task An_expired_attachment_is_a_readable_failure_that_only_cancel_ends()
    {
        using var world = new World(null);
        var discussion = await WaitingWithFilesAsync(world);
        world.Gateway.MaintenanceDraining = false;
        Refuse(world, "/message", HttpStatusCode.UnprocessableEntity, """{"error":"attachment_expired","message":"expired"}""");

        await PassAsync(world);

        var item = await OnlyItemAsync(world, discussion);
        Assert.Equal("failed", item.GetProperty("state").GetString());
        Assert.Equal(FirstText, item.GetProperty("displayContent").GetString());
        Assert.Contains("expired", item.GetProperty("error").GetProperty("message").GetString());
        Assert.False(item.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.Equal(409, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry)).Status);
        Assert.Equal(200, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel)).Status);
        Assert.Empty(await world.Pipeline.ListWaitingAsync(discussion.EntityId, default));
        Assert.Empty(world.Stream.Snapshot());
    }

    [Fact]
    public async Task The_same_key_is_one_message_during_and_after_the_drain()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);

        foreach (var outcome in await Task.WhenAll(WriteAsync(world, discussion), WriteAsync(world, discussion)))
        {
            Assert.Equal("queued", outcome.Disposition);
            Assert.Equal(FirstUid, outcome.MessageUid);
        }
        Assert.Single(QueueOf(world, discussion));
        Assert.Single(world.Stream.Snapshot());
        Assert.Equal("idempotency_conflict", (await WriteAsync(world, discussion, "Something else")).ErrorCode);

        world.Gateway.MaintenanceDraining = false;
        // The client retries before any loop ran: its own request starts the session.
        var retried = await WriteAsync(world, discussion);
        Assert.True(retried.Success, retried.ErrorMessage);
        Assert.Equal("delivered", retried.Disposition);
        Assert.Equal(FirstUid, retried.MessageUid);
        var late = await WriteAsync(world, discussion);
        Assert.True(late.Success, late.ErrorMessage);
        Assert.Equal(FirstUid, late.MessageUid);

        Assert.Equal(1, world.Gateway.SessionsCreated);
        Assert.Equal($"q-{FirstUid}", Assert.Single(world.Gateway.Attempts).Key);
        Assert.Single(world.Stream.Snapshot());
    }

    [Fact]
    public async Task The_loop_racing_a_new_message_starts_one_session_and_keeps_the_order()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        world.Gateway.MaintenanceDraining = false;
        world.Gateway.CreationGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var loop = PassAsync(world);
        var fresh = WriteAsync(world, discussion, "Sent after the update", SecondUid);
        var retry = WriteAsync(world, discussion);
        await world.WaitUntilAsync(() => world.Gateway.SessionsRequested >= 3);
        world.Gateway.CreationGate.SetResult();
        await Task.WhenAll(loop, fresh, retry);
        await PassAsync(world);

        Assert.True((await fresh).Success);
        Assert.True((await retry).Success);
        Assert.Equal(1, world.Gateway.SessionsCreated);
        Assert.Equal([FirstUid, SecondUid], world.Gateway.Messages.Select(message => message.MessageUid!));
        Assert.Equal(2, world.Stream.Snapshot().Length);
        Assert.Empty(QueueOf(world, discussion));
    }

    [Fact]
    public async Task A_brief_and_every_message_arrive_in_the_order_they_were_accepted()
    {
        using var world = new World(null);
        var (discussion, brief) = await OpenDuringDrainAsync(world);
        Assert.Equal("queued", (await WriteAsync(world, discussion)).Disposition);
        Assert.Equal("queued", (await WriteAsync(world, discussion, "And this", SecondUid)).Disposition);
        world.Gateway.MaintenanceDraining = false;

        // Sent after the update, before the loop came by.
        var third = await WriteAsync(world, discussion, "And now this", ThirdUid);

        Assert.True(third.Success, third.ErrorMessage);
        Assert.Equal("delivered", third.Disposition);
        Assert.Equal([brief, FirstUid, SecondUid, ThirdUid], world.Gateway.Messages.Select(message => message.MessageUid!));
        Assert.StartsWith("<nova-event", world.Gateway.Messages[0].Content);
        Assert.Equal(1, world.Gateway.SessionsCreated);
    }

    [Fact]
    public async Task Neither_age_nor_a_full_event_queue_nor_failed_attempts_drop_a_waiting_message()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        for (var index = 0; index < EventQueuePolicy.Default.MaxQueued + 3; index++)
            await world.Injector.InjectEventAsync(discussion, $"event {index}", null, "insights", null, null, null,
                RecoveryOwner, $"event-{index}");
        world.Injector.Clock = () => DateTimeOffset.UtcNow.AddDays(30);
        world.Gateway.MaintenanceDraining = false;
        world.Gateway.JudgesKeysByIntent = true;
        world.Gateway.FailNextMessages = 12;

        for (var pass = 0; pass < 13; pass++) await PassAsync(world);

        Assert.Single(world.Gateway.Messages, message => message.MessageUid == FirstUid);
        Assert.DoesNotContain(QueueOf(world, discussion), entry => entry.Person is not null);
        Assert.Equal(1, world.Gateway.SessionsCreated);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_crash_after_the_session_started_sends_the_message_once_under_the_same_key(bool arrived)
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        world.Gateway.MaintenanceDraining = false;
        world.Gateway.JudgesKeysByIntent = true;
        world.Gateway.FailNextMessages = 1;
        world.Gateway.AdmitBeforeFailure = arrived;

        await PassAsync(world);
        // Nobody can say whether it arrived, so it can't be cancelled now.
        Assert.Equal(PersonDeliveryState.Delivering, Assert.Single(QueueOf(world, discussion)).Person!.State);
        Assert.Equal(409, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel)).Status);

        using var restarted = world.Restart();
        await PassAsync(restarted);

        Assert.Equal(1, world.Gateway.SessionsCreated);
        Assert.Equal(FirstUid, Assert.Single(world.Gateway.Messages).MessageUid);
        Assert.Equal(2, world.Gateway.Attempts.Count(attempt => attempt.Key == $"q-{FirstUid}"));
        Assert.Empty(QueueOf(world, discussion));
        Assert.Equal("user-message", Assert.Single(world.Stream.Snapshot()).Metadata["source"]!.GetValue<string>());
    }

    [Fact]
    public async Task Cancel_removes_it_for_good()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);

        var cancelled = await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel);
        Assert.Equal(200, cancelled.Status);
        Assert.Equal("cancelled", cancelled.Body.GetProperty("state").GetString());
        Assert.Equal(404, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel)).Status);
        Assert.Equal(0, (await ListAsync(world, discussion)).Body.GetProperty("queue").GetProperty("depth").GetInt32());
        Assert.Empty(world.Stream.Snapshot());

        world.Gateway.MaintenanceDraining = false;
        await PassAsync(world);
        // A window that did not hear about the cancel resends the same message.
        Assert.Equal(MessagePipeline.MessageCancelledCode, (await WriteAsync(world, discussion)).ErrorCode);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task A_cancel_racing_the_start_either_wins_or_says_it_came_too_late()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        world.Gateway.MaintenanceDraining = false;
        world.Gateway.CreationGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var loop = PassAsync(world);
        await world.WaitUntilAsync(() => world.Gateway.SessionsRequested >= 3);
        var cancel = ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Cancel);
        world.Gateway.CreationGate.SetResult();
        await loop;
        var status = (await cancel).Status;
        await PassAsync(world);

        // 409 while it is being sent, 404 once it was: only a 200 promises that it never runs.
        Assert.True(status is 200 or 404 or 409, $"cancel answered {status}");
        Assert.Equal(status == 200 ? 0 : 1, world.Gateway.Messages.Count);
        Assert.Empty(QueueOf(world, discussion));
    }

    [Fact]
    public async Task A_stop_holds_it_until_the_person_retries()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        await world.Discussions.TrySetStatusAsync(discussion.EntityId, DiscussionStatus.Stopped);
        world.Gateway.MaintenanceDraining = false;

        await PassAsync(world);
        Assert.Equal(0, world.Gateway.SessionsCreated);
        var item = await OnlyItemAsync(world, discussion);
        Assert.Equal("failed", item.GetProperty("state").GetString());
        Assert.Contains("stopped", item.GetProperty("error").GetProperty("message").GetString());

        var retried = await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry);
        Assert.Equal(200, retried.Status);
        Assert.Equal("delivered", retried.Body.GetProperty("state").GetString());
        Assert.Equal(FirstUid, Assert.Single(world.Gateway.Messages).MessageUid);
    }

    [Theory]
    [InlineData(DiscussionStatus.Archiving)]
    [InlineData(DiscussionStatus.Archived)]
    public async Task An_archive_ends_it_even_if_the_discussion_is_reopened(string status)
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        await world.Discussions.TrySetStatusAsync(discussion.EntityId, status);
        world.Gateway.MaintenanceDraining = false;
        await PassAsync(world);

        await world.Store.PatchAsync(discussion.EntityId, new JsonObject { ["status"] = DiscussionStatus.Idle });
        await PassAsync(world);

        Assert.Empty(QueueOf(world, discussion));
        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task A_discussion_another_application_took_over_is_never_started()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        await world.Store.PatchAsync(discussion.EntityId, new JsonObject { ["owner_plugin"] = Guid.NewGuid().ToString() });
        world.Gateway.MaintenanceDraining = false;

        await PassAsync(world);

        Assert.Equal(0, world.Gateway.SessionsCreated);
        Assert.Empty(world.Gateway.Messages);
    }

    [Fact]
    public async Task A_provider_that_needs_its_person_fails_it_readably_and_their_retry_sends_it()
    {
        using var world = new World(null);
        var discussion = await WaitingAsync(world);
        world.Gateway.MaintenanceDraining = false;
        Refuse(world, "/ai-session/sessions", HttpStatusCode.Forbidden,
            """{"error":"person_required","message":"This provider needs its owner present."}""");

        await PassAsync(world);
        var asked = world.Gateway.Paths.Length;
        await PassAsync(world);
        Assert.Equal(asked, world.Gateway.Paths.Length);
        var item = await OnlyItemAsync(world, discussion);
        Assert.Equal("failed", item.GetProperty("state").GetString());
        Assert.Equal(FirstText, item.GetProperty("displayContent").GetString());
        Assert.Contains("needs its owner present", item.GetProperty("error").GetProperty("message").GetString());
        Assert.Equal(DiscussionStatus.Idle, (await world.Discussions.GetAsync(discussion.EntityId))!.Status);

        // A later message waits behind it: what the person wrote first still comes first.
        Assert.Equal("failed_head", (await WriteAsync(world, discussion, "And this", SecondUid)).Queue!.Value
            .GetProperty("blockedReason").GetString());

        world.Gateway.HandleRequest = null;
        Assert.Equal(403, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry, user: RecoveryCaller(world))).Status);
        Assert.Empty(world.Gateway.Messages);
        Assert.Equal(200, (await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Retry)).Status);
        Assert.Equal([FirstUid, SecondUid], world.Gateway.Messages.Select(message => message.MessageUid!));
    }

    [Fact]
    public async Task A_confidential_discussion_keeps_its_session_confidential_and_announces_no_detail()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);
        await world.Store.PatchAsync(discussion.EntityId, new JsonObject { ["confidential"] = true });
        world.Published.Clear();
        Assert.True((await WriteAsync(world, (await world.Discussions.GetAsync(discussion.EntityId))!)).Success);
        world.Gateway.MaintenanceDraining = false;
        var bodies = Capture(world, "/ai-session/sessions");

        await PassAsync(world);

        using var body = JsonDocument.Parse(Assert.Single(bodies));
        Assert.True(body.RootElement.GetProperty("confidential").GetBoolean());
        Assert.Single(world.Gateway.Messages);
        Assert.DoesNotContain(world.Published, e => e.Name is "session.input-queue.updated" or "discussion.user-message");
        Assert.Equal(2, world.Published.Count(e => e.Name == "discussion.changed" && e.Data?["change"]?.GetValue<string>() == "input-queue"));
        Assert.DoesNotContain(world.Published, e => e.Data?.ToJsonString() is { } data
            && (data.Contains(FirstUid) || data.Contains(FirstText)));
    }

    [Fact]
    public async Task A_start_with_nobody_signed_in_keeps_the_access_a_local_start_gets()
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        Assert.Equal("queued", (await world.SendAsync("Local")).Disposition);
        world.Gateway.MaintenanceDraining = false;
        var bodies = Capture(world, "/ai-session/sessions");

        await PassAsync(world);

        using var body = JsonDocument.Parse(Assert.Single(bodies));
        Assert.Equal("ask", body.RootElement.GetProperty("maxAccessLevel").GetString());
        Assert.Single(world.Gateway.Messages);
    }

    private static async Task AssertRefusedAsBeforeAsync(World world, SendMessageOutcome outcome, string code = "maintenance_draining")
    {
        Assert.False(outcome.Success);
        Assert.Equal(code, outcome.ErrorCode);
        Assert.Empty(world.Queue());
        Assert.Empty(world.Stream.Snapshot());
        world.Gateway.MaintenanceDraining = false;
        await PassAsync(world);
        Assert.Equal(0, world.Gateway.SessionsCreated);
    }

    [Theory]
    [InlineData("automation")]
    [InlineData("agent")]
    [InlineData("dedicated")]
    [InlineData("waits")]
    public async Task Agents_automations_and_callers_that_wait_for_the_turn_are_refused_as_before(string sender)
    {
        using var world = new World(null);
        world.Gateway.MaintenanceDraining = true;
        await AssertRefusedAsBeforeAsync(world, await world.Pipeline.SendAsync(world.Discussion(), null, "x", null, Phone, "text",
            humanInitiated: sender != "automation", callerSessionId: sender == "agent" ? "agent-session" : null,
            dedicatedTurn: sender == "dedicated", mayWait: sender == "waits" ? false : null));
    }

    [Theory]
    [InlineData("live")]
    [InlineData(HeartbeatService.DiscussionType)]
    public async Task Live_and_heartbeat_are_refused_as_before(string type)
    {
        using var world = new World(null, type);
        world.Gateway.MaintenanceDraining = true;
        await AssertRefusedAsBeforeAsync(world, await world.SendAsync("x"));
    }

    [Fact]
    public async Task Any_other_refusal_is_answered_as_before()
    {
        using var world = new World(null);
        Refuse(world, "/ai-session/sessions", HttpStatusCode.ServiceUnavailable, """{"error":"provider_unavailable","message":"no"}""");
        await AssertRefusedAsBeforeAsync(world, await world.SendAsync("x"), "provider_unavailable");
    }

    [Fact]
    public async Task A_message_that_cannot_be_saved_is_an_error_and_leaves_nothing_behind()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);
        world.Stream.FailPosts = true;

        var failed = await WriteAsync(world, discussion);
        Assert.False(failed.Success);
        Assert.Equal(MessagePipeline.MessageNotSavedCode, failed.ErrorCode);
        Assert.Empty(QueueOf(world, discussion));

        world.Stream.FailPosts = false;
        Assert.Equal("queued", (await WriteAsync(world, discussion)).Disposition);
        Assert.Single(QueueOf(world, discussion));
    }

    [Fact]
    public async Task The_queue_routes_work_without_a_session_for_those_who_may_read_the_discussion()
    {
        using var world = new World(null);
        var discussion = await OpenedDuringDrainAsync(world);
        var empty = await ListAsync(world, discussion);
        Assert.Equal(200, empty.Status);
        Assert.Equal(0, empty.Body.GetProperty("items").GetArrayLength());
        Assert.Equal("empty", empty.Body.GetProperty("queue").GetProperty("state").GetString());
        await WriteAsync(world, discussion);

        var listed = await ListAsync(world, discussion);
        Assert.Equal(1, listed.Body.GetProperty("items").GetArrayLength());
        Assert.Equal("waiting_for_session", listed.Body.GetProperty("queue").GetProperty("state").GetString());
        var item = await ItemAsync(world, discussion, DiscussionEndpoints.WaitingAction.Read);
        Assert.Equal(200, item.Status);
        Assert.Equal(FirstText, item.Body.GetProperty("displayContent").GetString());

        var stranger = Signed("agent", AgentOf(world), sub: "other-owner", sessionId: "foreign-session");
        Assert.Equal(403, (await ListAsync(world, discussion, stranger)).Status);
        foreach (var action in Enum.GetValues<DiscussionEndpoints.WaitingAction>())
            Assert.Equal(403, (await ItemAsync(world, discussion, action, user: stranger)).Status);
        Assert.Single(QueueOf(world, discussion));

        // RedCompute's own items are not Nova's to answer.
        Assert.Null(await DiscussionEndpoints.WaitingItemAsync(discussion.Id, "q_1", DiscussionEndpoints.WaitingAction.Cancel,
            ContextOf(Person(RecoveryOwner)), world.Discussions, world.Pipeline));
    }

    [Fact]
    public void With_a_session_waiting_messages_come_before_redcomputes_queue_and_never_twice()
    {
        static JsonObject Item(string id, string key) => new() { ["id"] = id, ["clientId"] = key, ["state"] = "pending" };
        static JsonObject Theirs() => new()
        {
            ["items"] = new JsonArray(Item("q_1", "q-one")), ["queue"] = new JsonObject { ["depth"] = 1, ["state"] = "ready" },
        };

        var merged = DiscussionEndpoints.MergeWaiting(Theirs(), [Item("wait-two", "q-two")]);
        Assert.Equal(["wait-two", "q_1"], merged["items"]!.AsArray().Select(item => item!["id"]!.GetValue<string>()));
        Assert.Equal(2, merged["queue"]!["depth"]!.GetValue<int>());

        // RedCompute already took it and Nova's entry is about to go.
        var handedOver = DiscussionEndpoints.MergeWaiting(Theirs(), [Item("wait-one", "q-one")]);
        Assert.Equal(["q_1"], handedOver["items"]!.AsArray().Select(item => item!["id"]!.GetValue<string>()));
        Assert.Equal("ready", handedOver["queue"]!["state"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_waiting_message_is_not_shared_as_a_delivered_one()
    {
        using var world = new World(null);
        await WaitingAsync(world);
        var enricher = new NovaShareEnricher(null!, null!, new RedComputeClient(world.Gateway), null!, world.Assets);

        Assert.Empty(await enricher.ProjectMessagesAsync(world.Stream.Snapshot(), null, "Nova", default));

        world.Gateway.MaintenanceDraining = false;
        await PassAsync(world);
        Assert.Single(await enricher.ProjectMessagesAsync(world.Stream.Snapshot(), null, "Nova", default));
    }
}

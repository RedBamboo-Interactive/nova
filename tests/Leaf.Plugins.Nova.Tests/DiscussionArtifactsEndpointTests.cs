using System.Net;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// <c>GET /discussions/{id}/artifacts</c> is a thin authorized proxy of RedCompute's derived
/// artifact list: same access as history-page, an empty page before a session exists, assistant
/// image targets moved to the discussion's output proxy, and every refusal kept as a refusal.
/// </summary>
public sealed class DiscussionArtifactsEndpointTests
{
    private const string Owner = "user-owner";
    private const string Agent = "agent-nova";
    private const string DiscussionId = "abcd1234";
    private const string SessionId = "session-1";

    [Fact]
    public async Task CompactTurnKeepsAll205PairsAtLimitOne()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        var records = new JsonArray();
        for (var index = 0; index < 205; index++)
        {
            var callId = $"write-{index}";
            var id = 2 * index + 1;
            records.Add(CompactRow(id, "tool_use", callId));
            records.Add(CompactRow(id + 1, "tool_result", callId));
        }
        var final = CompactRow(411, "text", "final");
        final["content"] = "Final reply exactly once.";
        final["phase"] = "final_answer";
        records.Add(final);
        fixture.Gateway.Respond(200, new JsonObject
        {
            ["session"] = new JsonObject { ["id"] = SessionId },
            ["messages"] = records,
            ["page"] = new JsonObject
            {
                ["epoch"] = "epoch/opaque+value", ["projection"] = "compact-v1", ["direction"] = "newest",
                ["boundaryComplete"] = true, ["fromSequence"] = 1, ["throughSequence"] = 411,
            },
        }.ToJsonString());

        var response = await fixture.GetCompactHistoryAsync(Human(Owner), "?limit=1");
        Assert.Equal(200, response.Status);
        Assert.True(System.Text.Encoding.UTF8.GetByteCount(response.Body) < 512 * 1024);
        var page = JsonNode.Parse(response.Body)!;
        var visible = page["messages"]!.AsArray();
        Assert.Equal(411, visible.Count);
        for (var index = 0; index < 205; index++)
        {
            var call = visible[2 * index]!;
            var result = visible[2 * index + 1]!;
            Assert.Equal(call["messageId"]!.GetValue<string>(), result["messageId"]!.GetValue<string>());
            Assert.Equal(call["id"]!.GetValue<long>(), call["toolInputRef"]!["recordId"]!.GetValue<long>());
            Assert.Equal(result["id"]!.GetValue<long>(), result["toolResultRef"]!["recordId"]!.GetValue<long>());
            Assert.Null(call["toolInput"]);
            Assert.Null(result["toolResult"]);
        }
        Assert.Equal("Final reply exactly once.", visible[^1]!["content"]!.GetValue<string>());
        Assert.Equal(411, page["page"]!["throughSequence"]!.GetValue<long>());
        Assert.EndsWith("/transcript-page/compact?limit=1", Assert.Single(fixture.Gateway.Paths));
    }

    private static JsonObject CompactRow(int id, string type, string call)
    {
        var row = new JsonObject
        {
            ["id"] = id, ["role"] = "assistant", ["eventType"] = type,
            ["messageId"] = call, ["messageUid"] = "same-turn", ["epoch"] = "epoch/opaque+value",
            ["sequence"] = id, ["recordCreatedAt"] = "2026-10-27T10:00:00Z",
        };
        if (type != "text")
        {
            var field = type == "tool_use" ? "arguments" : "result";
            row[type == "tool_use" ? "toolInputRef" : "toolResultRef"] = new JsonObject
            {
                ["field"] = field, ["recordId"] = id, ["state"] = "available",
            };
        }
        return row;
    }

    [Fact]
    public async Task CompactHistoryForwardsAssociationMetadataAndUsesNoSnapshot()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(200, """
            {"session":{"id":"session-1"},"messages":[
              {"id":7,"role":"assistant","eventType":"tool_result","messageUid":"turn","messageId":"call",
               "parentToolUseId":"parent","epoch":"opaque:epoch","sequence":7,"recordCreatedAt":"2026-10-27T10:00:00Z",
               "toolActivity":{"outcome":"error"},"toolInputRef":{"recordId":7,"field":"arguments","state":"available"},
               "toolResultRef":{"recordId":7,"field":"result","state":"available"}}
            ],"page":{"epoch":"opaque:epoch","projection":"compact-v1","newestCursor":"compute-next","boundaryComplete":true}}
            """);

        var (status, body) = await fixture.InvokeAsync(Human(Owner), "?limit=2", (ctx, compute) =>
            DiscussionEndpoints.GetHistoryPageAsync(DiscussionId, ctx, fixture.Store, fixture.Discussions,
                compute, new ConversationUnread(fixture.Store, fixture.Discussions, compute), compact: true));

        Assert.Equal(200, status);
        Assert.Equal("/ai-session/sessions/session-1/transcript-page/compact?limit=2", Assert.Single(fixture.Gateway.Paths));
        var page = JsonNode.Parse(body)!;
        Assert.Equal("compact-v1", page["page"]!["projection"]!.GetValue<string>());
        Assert.Equal("opaque:epoch", page["page"]!["epoch"]!.GetValue<string>());
        var record = page["messages"]![0]!;
        Assert.Equal("call", record["messageId"]!.GetValue<string>());
        Assert.Equal("parent", record["parentToolUseId"]!.GetValue<string>());
        Assert.Equal("error", record["toolActivity"]!["outcome"]!.GetValue<string>());
        Assert.Equal(7, record["toolInputRef"]!["recordId"]!.GetValue<long>());
        Assert.Equal("result", record["toolResultRef"]!["field"]!.GetValue<string>());
    }

    [Theory]
    [InlineData(404, "", 503, "history_compact_unavailable")]
    [InlineData(413, "{\"error\":\"transcript_message_too_large\"}", 413, "transcript_message_too_large")]
    [InlineData(409, "{\"error\":\"transcript_cursor_stale\"}", 409, "history_cursor_stale")]
    [InlineData(503, "{\"error\":\"redleaf_unavailable\"}", 503, "redleaf_unavailable")]
    public async Task CompactHistorySeparatesCapabilityFromUpstreamErrors(int upstream, string content, int expected, string code)
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(upstream, content);
        var (status, body) = await fixture.InvokeAsync(Human(Owner), "", (ctx, compute) =>
            DiscussionEndpoints.GetHistoryPageAsync(DiscussionId, ctx, fixture.Store, fixture.Discussions,
                compute, new ConversationUnread(fixture.Store, fixture.Discussions, compute), compact: true));
        Assert.Equal(expected, status);
        Assert.Equal(code, JsonNode.Parse(body)!["error"]!.GetValue<string>());
        Assert.Contains("/transcript-page/compact?", Assert.Single(fixture.Gateway.Paths));
    }

    [Fact]
    public async Task CompactCursorChecksDiscussionAndProfileBeforeCompute()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner, confidential: true);
        var legacyCursor = HistoryPageCursorCodec.Encode(new(DiscussionId, SessionId, "opaque", HistoryPageCursorEdge.Newest,
            "do-not-forward", new(DateTimeOffset.UnixEpoch, 1), 1));

        Assert.Equal(404, (await fixture.GetCompactHistoryAsync(Human("other"), "?after=bad&before=bad")).Status);
        var stale = await fixture.GetCompactHistoryAsync(Human(Owner), $"?after={legacyCursor}");
        Assert.Equal(409, stale.Status);
        Assert.Equal("history_cursor_stale", JsonNode.Parse(stale.Body)!["error"]!.GetValue<string>());
        Assert.Empty(fixture.Gateway.Paths);
    }

    [Fact]
    public async Task APageOpenedAtAMessageShowsNothingFromFurtherOnUntilItsPlaceIsReached()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        static string Page(string direction, int firstId, bool hasLater) => $$"""
            {"session":{"id":"session-1"},"messages":[
              {"id":{{firstId}},"sessionId":"session-1","role":"user","eventType":"text","content":"asked","messageUid":"mine-{{firstId}}","recordCreatedAt":"2026-12-01T10:00:{{firstId:00}}Z"},
              {"id":{{firstId + 1}},"sessionId":"session-1","role":"assistant","eventType":"text","content":"answered","messageUid":"yours-{{firstId}}","recordCreatedAt":"2026-12-01T10:00:{{firstId + 1:00}}Z"}
            ],"page":{"epoch":"opaque:epoch","projection":"compact-v1","direction":"{{direction}}","oldestCursor":"compute-old","newestCursor":"compute-new","hasEarlier":true,"hasLater":{{(hasLater ? "true" : "false")}},"boundaryComplete":true} }
            """;
        var requests = new List<DiscussionMessagePageRequest>();
        fixture.OverlayPage = request => { requests.Add(request); return new([], false, false, null, null); };

        fixture.Gateway.Respond(200, Page("around", 10, hasLater: true));
        var opened = await fixture.GetCompactHistoryAsync(Human(Owner), "?limit=2&around=mine-10");
        Assert.True(opened.Status == 200, opened.Body);
        Assert.Equal("/ai-session/sessions/session-1/transcript-page/compact?limit=2&around=mine-10", fixture.Gateway.Paths[^1]);
        var page = JsonNode.Parse(opened.Body)!["page"]!;
        Assert.Equal("around", page["direction"]!.GetValue<string>());
        Assert.Equal((10L, 11L), (requests[^1].FromInclusive!.Id, requests[^1].ToExclusive!.Id));

        fixture.Gateway.Respond(200, Page("after", 20, hasLater: true));
        var later = await fixture.GetCompactHistoryAsync(Human(Owner), $"?limit=2&after={page["newestCursor"]!.GetValue<string>()}");
        Assert.Equal(200, later.Status);
        Assert.Equal((11L, 21L), (requests[^1].FromInclusive!.Id, requests[^1].ToExclusive!.Id));

        fixture.Gateway.Respond(200, Page("after", 30, hasLater: false));
        var end = await fixture.GetCompactHistoryAsync(Human(Owner),
            $"?limit=2&after={JsonNode.Parse(later.Body)!["page"]!["newestCursor"]!.GetValue<string>()}");
        Assert.Equal(200, end.Status);
        Assert.Equal(21L, requests[^1].FromInclusive!.Id);
        Assert.Null(requests[^1].ToExclusive);
    }

    [Fact]
    public async Task AroundNeedsATranscriptAndARedComputeThatKnowsIt()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(200, """
            {"session":{"id":"session-1"},"messages":[],
             "page":{"epoch":"opaque:epoch","projection":"compact-v1","direction":"newest","boundaryComplete":true}}
            """);
        var old = await fixture.GetCompactHistoryAsync(Human(Owner), "?around=mine");
        Assert.Equal((503, "history_paging_unavailable"), (old.Status, JsonNode.Parse(old.Body)!["error"]!.GetValue<string>()));
        Assert.Equal(400, (await fixture.GetCompactHistoryAsync(Human(Owner), "?around=mine&after=x")).Status);

        var sessionless = new Fixture();
        sessionless.Add(owner: Owner, sessionId: null);
        var none = await sessionless.GetCompactHistoryAsync(Human(Owner), "?around=mine");
        Assert.Equal((404, "message_not_found"), (none.Status, JsonNode.Parse(none.Body)!["error"]!.GetValue<string>()));
        Assert.Empty(sessionless.Gateway.Paths);
    }

    [Fact]
    public async Task SessionlessCompactPageRetriesCompositionBeforeEmittingACursor()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner, sessionId: null);
        var entityId = fixture.Entities.Items.Single().Id;
        var text = new string('x', 9 * 1024 * 1024);
        var source = new JsonObject { ["source"] = "event:system" };
        var first = new DiscussionMessage(1, entityId, "user", text, source, DateTimeOffset.UnixEpoch);
        var last = first with { Id = 2, CreatedAt = DateTimeOffset.UnixEpoch.AddSeconds(1) };
        var limits = new List<int>();
        fixture.OverlayPage = request =>
        {
            limits.Add(request.Limit);
            return request.Limit == 1
                ? new([last], true, false, 2, 2)
                : new([first, last], false, false, 1, 2);
        };

        var response = await fixture.GetCompactHistoryAsync(Human(Owner), "?limit=2");
        Assert.Equal(200, response.Status);
        Assert.Equal(new[] { 2, 1 }, limits);
        Assert.Empty(fixture.Gateway.Paths);
        var json = JsonNode.Parse(response.Body)!;
        Assert.Single(json["overlays"]!.AsArray());
        var page = json["page"]!;
        Assert.True(page["hasEarlier"]!.GetValue<bool>());
        var cursor = HistoryPageCursorCodec.Decode(page["oldestCursor"]!.GetValue<string>(), DiscussionId,
            null, $"discussion:{entityId:N}", HistoryPageCursorEdge.Oldest, "compact-v1");
        Assert.Equal(2, cursor.OverlayAnchorId);
    }

    [Fact]
    public async Task FieldProxyChecksAccessBeforeReferenceAndUsesOnlyCurrentSession()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner, confidential: true);
        var denied = Human("other");
        Assert.Equal(404, (await fixture.InvokeAsync(denied, "", (ctx, compute) =>
            DiscussionEndpoints.GetToolFieldAsync(DiscussionId, "bad-id", "result", ctx, fixture.Store, compute))).Status);
        Assert.Equal("private, no-store", denied.Response.Headers.CacheControl.ToString());
        Assert.Empty(fixture.Gateway.Paths);

        var owner = Human(Owner);
        owner.Request.Headers.Range = "bytes=0-4";
        fixture.Gateway.Respond(206, "hello");
        fixture.Gateway.ContentRange = new(0, 4, 100);
        var (status, body) = await fixture.InvokeAsync(owner, "?epoch=opaque%2F%2B&sessionId=forged", (ctx, compute) =>
            DiscussionEndpoints.GetToolFieldAsync(DiscussionId, "7", "result", ctx, fixture.Store, compute));
        Assert.Equal(206, status);
        Assert.Equal("hello", body);
        Assert.Equal("bytes 0-4/100", owner.Response.Headers.ContentRange.ToString());
        Assert.Equal("nosniff", owner.Response.Headers.XContentTypeOptions.ToString());
        Assert.Equal("/ai-session/sessions/session-1/messages/7/result?epoch=opaque%2F%2B", Assert.Single(fixture.Gateway.Paths));
        Assert.Equal("bytes=0-4", fixture.Gateway.Range);
    }

    [Theory]
    [InlineData("bytes=0-32768")]
    [InlineData("bytes=0-1,3-5")]
    [InlineData("bytes=0-")]
    public async Task FieldProxyRejectsUnboundedRangesLocally(string range)
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        var owner = Human(Owner);
        owner.Request.Headers.Range = range;
        Assert.Equal(416, (await fixture.InvokeAsync(owner, "?epoch=e", (ctx, compute) =>
            DiscussionEndpoints.GetToolFieldAsync(DiscussionId, "7", "arguments", ctx, fixture.Store, compute))).Status);
        Assert.Empty(fixture.Gateway.Paths);
    }

    [Theory]
    [InlineData(200, "oversized", 502, "invalid_tool_field_response")]
    [InlineData(206, "more than advertised", 502, "invalid_tool_field_response")]
    [InlineData(409, "{\"error\":\"transcript_cursor_stale\"}", 409, "transcript_cursor_stale")]
    [InlineData(410, "{\"error\":\"transcript_field_expired\"}", 410, "transcript_field_expired")]
    [InlineData(503, "{\"error\":\"redleaf_unavailable\"}", 503, "redleaf_unavailable")]
    public async Task FieldProxyRejectsWrongSuccessBodiesAndRelaysBoundedErrors(int upstream, string content, int expected, string code)
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(upstream, content);
        fixture.Gateway.ContentRange = upstream == 206 ? new(0, 4, 100) : null;
        var owner = Human(Owner);
        owner.Request.Headers.Range = "bytes=0-4";
        var (status, body) = await fixture.InvokeAsync(owner, "?epoch=e", (ctx, compute) =>
            DiscussionEndpoints.GetToolFieldAsync(DiscussionId, "7", "arguments", ctx, fixture.Store, compute));
        Assert.Equal(expected, status);
        Assert.Equal(code, JsonNode.Parse(body)!["error"]!.GetValue<string>());
        Assert.Equal("private, no-store", owner.Response.Headers.CacheControl.ToString());
    }

    [Fact]
    public async Task ExplicitFieldDownloadUsesAnInertAttachment()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        const string content = "{\"file_path\":\"Élan\",\"content\":\"<script>synthetic</script>\"}";
        fixture.Gateway.Respond(200, content);
        var owner = Human(Owner);
        var (status, body) = await fixture.InvokeAsync(owner, "?epoch=e&download=true", (ctx, compute) =>
            DiscussionEndpoints.GetToolFieldAsync(DiscussionId, "7", "arguments", ctx, fixture.Store, compute));
        Assert.Equal(200, status);
        Assert.Equal(content, body);
        Assert.Equal("text/plain; charset=utf-8", owner.Response.ContentType);
        Assert.Equal("attachment; filename=tool-arguments.txt", owner.Response.Headers.ContentDisposition.ToString());
        Assert.EndsWith("/messages/7/arguments?epoch=e&download=true", Assert.Single(fixture.Gateway.Paths));
        Assert.Null(fixture.Gateway.Range);
    }

    private const string PageJson = """
        {"sessionId":"session-1","epoch":"e1","throughSequence":9,"extractorVersion":1,"items":[
          {"key":"payload:7","kind":"image","origin":"assistant-image","role":"assistant",
           "target":"/ai-session/sessions/session-1/messages/7/output","payloadRef":{"recordId":7,"kind":"assistant-image"},
           "first":{"messageUid":"u1","recordId":7,"sequence":7,"timestamp":"2026-10-27T10:00:00Z"},
           "last":{"messageUid":"u1","recordId":7,"sequence":7,"timestamp":"2026-10-27T10:00:00Z"},"occurrences":1},
          {"key":"asset:a.png","kind":"image","origin":"assistant-text","role":"assistant","target":"/api/assets/a.png",
           "first":{"messageUid":"u2","recordId":8,"sequence":8,"timestamp":"2026-10-27T10:01:00Z"},
           "last":{"messageUid":"u2","recordId":8,"sequence":8,"timestamp":"2026-10-27T10:01:00Z"},"occurrences":1},
          {"key":"payload:other","kind":"image","origin":"assistant-image","role":"assistant",
           "target":"/ai-session/sessions/another-session/messages/3/output",
           "first":{"messageUid":"u0","recordId":3,"sequence":3,"timestamp":"2026-10-27T09:00:00Z"},
           "last":{"messageUid":"u0","recordId":3,"sequence":3,"timestamp":"2026-10-27T09:00:00Z"},"occurrences":1},
          {"key":"attachment:x","kind":"document","origin":"user-attachment","role":"user","target":"/ai-session/input-attachments/x/report.pdf",
           "first":{"messageUid":"u3","recordId":9,"sequence":9,"timestamp":"2026-10-27T10:02:00Z"},
           "last":{"messageUid":"u3","recordId":9,"sequence":9,"timestamp":"2026-10-27T10:02:00Z"},"occurrences":1}
        ],"page":{"nextCursor":"next"}}
        """;

    [Fact]
    public async Task UnknownDiscussionIsNotFoundAndNeverReachesRedCompute()
    {
        var fixture = new Fixture();

        var (status, _) = await fixture.GetAsync("missing", Human(Owner));

        Assert.Equal(404, status);
        Assert.Empty(fixture.Gateway.Paths);
    }

    [Fact]
    public async Task AccessMatchesHistoryPageForOrdinaryDiscussions()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);

        Assert.Equal(200, (await fixture.GetAsync(DiscussionId, Human(Owner))).Status);
        var denied = await fixture.GetAsync(DiscussionId, Human("someone-else"));

        Assert.Equal(403, denied.Status);
        Assert.Single(fixture.Gateway.Paths);
    }

    [Fact]
    public async Task ConfidentialDiscussionHidesItselfFromEveryoneButItsOwnerAndOwningAgent()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner, confidential: true);

        Assert.Equal(404, (await fixture.GetAsync(DiscussionId, Human("someone-else"))).Status);
        Assert.Equal(404, (await fixture.GetAsync(DiscussionId, LocalDefault())).Status);
        Assert.Empty(fixture.Gateway.Paths);

        Assert.Equal(200, (await fixture.GetAsync(DiscussionId, Human(Owner))).Status);
        Assert.Equal(200, (await fixture.GetAsync(DiscussionId, AgentExecution(Agent, Owner))).Status);
        Assert.Equal(404, (await fixture.GetAsync(DiscussionId, AgentExecution("another-agent", Owner))).Status);
        Assert.Equal(2, fixture.Gateway.Paths.Count);
    }

    [Fact]
    public async Task DiscussionWithoutASessionReturnsAnEmptyPageWithoutCallingRedCompute()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner, sessionId: null);

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(200, status);
        var page = JsonNode.Parse(body)!.AsObject();
        Assert.Null(page["sessionId"]);
        Assert.Null(page["epoch"]);
        Assert.Equal(0, page["throughSequence"]!.GetValue<long>());
        Assert.Null(page["extractorVersion"]);
        Assert.Empty(page["items"]!.AsArray());
        Assert.Null(page["page"]!["nextCursor"]);
        Assert.Empty(fixture.Gateway.Paths);
    }

    [Fact]
    public async Task AssistantImageTargetsMoveToTheDiscussionOutputProxyAndEverythingElsePassesThrough()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(200, PageJson);

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(200, status);
        var page = JsonNode.Parse(body)!.AsObject();
        var items = page["items"]!.AsArray().Select(item => item!.AsObject()).ToList();
        Assert.Equal($"/api/apps/nova/discussions/{DiscussionId}/messages/7/output", items[0]["target"]!.GetValue<string>());
        Assert.Equal("/api/assets/a.png", items[1]["target"]!.GetValue<string>());
        // A target that names another session is not this discussion's to proxy.
        Assert.Equal("/ai-session/sessions/another-session/messages/3/output", items[2]["target"]!.GetValue<string>());
        Assert.Equal("/ai-session/input-attachments/x/report.pdf", items[3]["target"]!.GetValue<string>());
        // Nothing but target changes.
        var original = JsonNode.Parse(PageJson)!.AsObject();
        original["items"]![0]!["target"] = items[0]["target"]!.GetValue<string>();
        Assert.True(JsonNode.DeepEquals(original, page));
    }

    [Fact]
    public void RewriteKeepsTheQueryOfAPayloadTarget()
    {
        var rewritten = DiscussionEndpoints.RewriteArtifactTargets(
            """{"items":[{"target":"/ai-session/sessions/s%2F1/messages/12/output?download=true"}]}""",
            "d1", "s/1");

        Assert.Equal(
            "/api/apps/nova/discussions/d1/messages/12/output?download=true",
            JsonNode.Parse(rewritten!)!["items"]![0]!["target"]!.GetValue<string>());
    }

    [Fact]
    public async Task FiltersPagingAndWatermarkReachRedComputeUnchanged()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);

        await fixture.GetAsync(
            DiscussionId, Human(Owner),
            "?kinds=image,video&origins=assistant-image&sinceSequence=41&limit=25&cursor=a%2Bb%3D");

        var path = Assert.Single(fixture.Gateway.Paths);
        Assert.Equal(
            "/ai-session/sessions/session-1/artifacts?kinds=image%2Cvideo&origins=assistant-image&sinceSequence=41&limit=25&cursor=a%2Bb%3D",
            path);
    }

    [Fact]
    public async Task NoFilterSendsNoQueryString()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);

        await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal("/ai-session/sessions/session-1/artifacts", Assert.Single(fixture.Gateway.Paths));
    }

    [Theory]
    [InlineData(400, """{"error":"invalid_filter","message":"Unknown kind 'x'"}""", "invalid_filter")]
    [InlineData(403, """{"error":"forbidden","message":"no"}""", "forbidden")]
    [InlineData(404, """{"error":"not_found","message":"Session 'session-1' not found"}""", "not_found")]
    [InlineData(409, """{"error":"transcript_cursor_stale","message":"old epoch"}""", "transcript_cursor_stale")]
    [InlineData(413, """{"error":"transcript_message_too_large","message":"big"}""", "transcript_message_too_large")]
    [InlineData(503, """{"error":"redleaf_unavailable","message":"down"}""", "redleaf_unavailable")]
    public async Task RedComputeRefusalsKeepTheirStatusAndCode(int upstream, string content, string code)
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(upstream, content);

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(upstream, status);
        Assert.Equal(code, JsonNode.Parse(body)!["error"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("")]
    [InlineData("Not Found")]
    [InlineData("""{"title":"Not Found","status":404}""")]
    public async Task ARedComputeWithoutTheRouteIsUnavailableNotAnEmptyPanel(string content)
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(404, content);

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(503, status);
        Assert.Equal("artifacts_unavailable", JsonNode.Parse(body)!["error"]!.GetValue<string>());
    }

    [Fact]
    public async Task UnexpectedUpstreamStatusIsABadGatewayNeverAnEmptyList()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(500, "boom");

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(502, status);
        Assert.Equal("redcompute_error", JsonNode.Parse(body)!["error"]!.GetValue<string>());
    }

    [Fact]
    public async Task UnreachableRedComputeIsServiceUnavailable()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Throw = new HttpRequestException("connection refused");

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(503, status);
        Assert.Equal("redcompute_unavailable", JsonNode.Parse(body)!["error"]!.GetValue<string>());
    }

    [Fact]
    public async Task OutlineHasTheSameAccessEmptyPageAndRefusals()
    {
        Task<(int Status, string Body)> Read(Fixture fixture, HttpContext ctx) => fixture.InvokeAsync(ctx, "",
            (context, compute) => DiscussionEndpoints.GetOutlineAsync(DiscussionId, context, fixture.Store, compute));

        var fixture = new Fixture();
        fixture.Add(owner: Owner, confidential: true);
        Assert.Equal(404, (await Read(fixture, Human("other"))).Status);
        Assert.Empty(fixture.Gateway.Paths);

        const string page = """{"sessionId":"session-1","epoch":"e","throughSequence":4,"items":[{"messageUid":"m1","steps":3}]}""";
        fixture.Gateway.Respond(200, page);
        Assert.Equal((200, page), await Read(fixture, Human(Owner)));
        Assert.Equal("/ai-session/sessions/session-1/outline", Assert.Single(fixture.Gateway.Paths));

        fixture.Gateway.Respond(404, "");
        var (status, body) = await Read(fixture, Human(Owner));
        Assert.Equal((503, "outline_unavailable"), (status, JsonNode.Parse(body)!["error"]!.GetValue<string>()));

        var empty = new Fixture();
        empty.Add(owner: Owner, sessionId: null);
        (status, body) = await Read(empty, Human(Owner));
        Assert.Equal(200, status);
        Assert.Empty(JsonNode.Parse(body)!["items"]!.AsArray());
        Assert.Empty(empty.Gateway.Paths);
    }

    [Fact]
    public async Task MalformedPageIsABadGateway()
    {
        var fixture = new Fixture();
        fixture.Add(owner: Owner);
        fixture.Gateway.Respond(200, """{"items":"nope"}""");

        var (status, body) = await fixture.GetAsync(DiscussionId, Human(Owner));

        Assert.Equal(502, status);
        Assert.Equal("invalid_artifacts_page", JsonNode.Parse(body)!["error"]!.GetValue<string>());
    }

    private static DefaultHttpContext Human(string userId)
        => Context(new ClaimsIdentity([new Claim("sub", userId)], "Bearer"));

    private static DefaultHttpContext LocalDefault()
        => Context(new ClaimsIdentity([new Claim("sub", "local-user")], "LocalDefault"));

    private static DefaultHttpContext AgentExecution(string agentId, string beneficiaryId)
    {
        var identity = JsonSerializer.Serialize(new
        {
            app = new { id = "nova", name = "Nova" },
            actor = new { kind = "agent", id = "nova", entityId = agentId },
            beneficiary = new { kind = "user", id = beneficiaryId },
            context = Array.Empty<object>(),
        });
        return Context(new ClaimsIdentity([
            new Claim("sub", beneficiaryId),
            new Claim("token_use", "execution"),
            new Claim("execution_identity", identity),
        ], "Bearer"));
    }

    private static DefaultHttpContext Context(ClaimsIdentity identity)
        => new() { User = new ClaimsPrincipal(identity) };

    private sealed class Fixture
    {
        public MemoryEntities Entities { get; } = new();
        public DiscussionStore Store { get; }
        public RecordingGateway Gateway { get; } = new();

        public IDiscussions Discussions { get; }
        public Func<DiscussionMessagePageRequest, DiscussionMessagePage>? OverlayPage { get; set; }
        public Fixture()
        {
            Discussions = new NoDiscussions(request => OverlayPage?.Invoke(request) ?? new([], false, false, null, null));
            Store = new DiscussionStore(Entities, Discussions);
        }

        public void Add(string owner, bool confidential = false, string? sessionId = SessionId)
        {
            var data = new JsonObject
            {
                ["discussion_id"] = DiscussionId,
                ["app"] = "nova",
                ["type"] = "chat",
                ["status"] = "idle",
                ["title"] = "Artifacts",
                ["owner_id"] = owner,
                ["agent"] = Agent,
                ["confidential"] = confidential,
            };
            if (sessionId is not null) data["session_id"] = sessionId;
            Entities.Items.Add(new LeafEntity(
                Guid.NewGuid(), "discussion", DiscussionStore.Slug(DiscussionId), "Artifacts", data,
                DateTimeOffset.UtcNow, DateTimeOffset.UtcNow, "test"));
        }

        public Task<(int Status, string Body)> GetAsync(string id, HttpContext ctx, string query = "")
            => InvokeAsync(ctx, query, (context, compute) => DiscussionEndpoints.GetArtifactsAsync(id, context, Store, compute));

        public Task<(int Status, string Body)> GetCompactHistoryAsync(HttpContext ctx, string query = "")
            => InvokeAsync(ctx, query, (context, compute) => DiscussionEndpoints.GetHistoryPageAsync(DiscussionId, context,
                Store, Discussions, compute, new ConversationUnread(Store, Discussions, compute), compact: true));

        public async Task<(int Status, string Body)> InvokeAsync(HttpContext ctx, string query, Func<HttpContext, RedComputeClient, Task<IResult>> handler)
        {
            ctx.Request.QueryString = new QueryString(query);
            using var services = new ServiceCollection().AddLogging().AddOptions().BuildServiceProvider();
            ctx.RequestServices = services;
            using var body = new MemoryStream();
            ctx.Response.Body = body;

            var result = await handler(ctx, new RedComputeClient(Gateway));
            await result.ExecuteAsync(ctx);

            return (ctx.Response.StatusCode, System.Text.Encoding.UTF8.GetString(body.ToArray()));
        }
    }

    private sealed class RecordingGateway : IComputeGateway
    {
        private int _status = 200;
        private string _content = PageJson;
        public List<string> Paths { get; } = [];
        public Exception? Throw { get; set; }
        public string? Range { get; private set; }
        public System.Net.Http.Headers.ContentRangeHeaderValue? ContentRange { get; set; }

        public void Respond(int status, string content) => (_status, _content) = (status, content);

        public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            Paths.Add(request.RequestUri!.OriginalString);
            Range = request.Headers.Range?.ToString();
            if (Throw is not null) throw Throw;
            var response = new HttpResponseMessage((HttpStatusCode)_status)
            {
                Content = new StringContent(_content, System.Text.Encoding.UTF8, "application/json"),
            };
            response.Content.Headers.ContentRange = ContentRange;
            return Task.FromResult(response);
        }
    }

    private sealed class MemoryEntities : IEntityStore
    {
        public List<LeafEntity> Items { get; } = [];
        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default) =>
            Task.FromResult(Items.SingleOrDefault(entity => entity.Id == id));
        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default) =>
            Task.FromResult(Items.SingleOrDefault(entity => entity.Slug == slug));
        public Task<LeafEntity?> GetBySlugAsync(string typeSlug, string slug, CancellationToken ct = default) =>
            Task.FromResult(Items.SingleOrDefault(entity => entity.TypeSlug == typeSlug && entity.Slug == slug));
        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<LeafEntity>>(Items.Where(entity => entity.TypeSlug == query.TypeSlug).ToList());
        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name, JsonObject? data = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<LeafEntity> PatchAsync(Guid id, JsonObject patch, string? name = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task DeleteAsync(Guid id, CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed class NoDiscussions(Func<DiscussionMessagePageRequest, DiscussionMessagePage> readPage) : IDiscussions
    {
        public Task<DiscussionMessagePage> GetMessagePageAsync(Guid discussionId, DiscussionMessagePageRequest request, CancellationToken ct = default)
            => Task.FromResult(readPage(request));
        public Task<LeafEntity> CreateAsync(string? title, string? agentSlugOrId = null, JsonObject? data = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task PostAsync(Guid discussionId, string role, string content, JsonObject? metadata = null, string? userId = null, CancellationToken ct = default) =>
            Task.CompletedTask;
        public Task<IReadOnlyList<DiscussionMessage>> GetMessagesAsync(Guid discussionId, int limit = 1000, long afterId = 0, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<DiscussionMessage>>([]);
        public Task<IReadOnlyList<DiscussionMessage>> SearchMessagesAsync(string query, int limit = 1000, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<DiscussionMessage>>([]);
        public Task ClearMessagesAsync(Guid discussionId, CancellationToken ct = default) => Task.CompletedTask;
        public Task SetReactionAsync(Guid discussionId, ReactionChange change, CancellationToken ct = default) => Task.CompletedTask;
        public Task<IReadOnlyList<LeafRecord>> GetReactionsAsync(Guid discussionId, DateTimeOffset? since = null, int limit = 1000, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<LeafRecord>>([]);
        public IDisposable Subscribe(Guid discussionId, Func<DiscussionMessage, Task> onMessage) => new EmptyDisposable();
        private sealed class EmptyDisposable : IDisposable
        {
            public void Dispose() { }
        }
    }
}

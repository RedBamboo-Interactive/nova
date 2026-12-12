using System.Text.Json;
using Leaf.Plugins.Nova;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class RedComputeClientTests
{
    [Fact]
    public void SessionMessageContractCarriesProviderNeutralUid()
    {
        using var document = JsonDocument.Parse(
            """{"role":"user","eventType":"text","content":"hello","timestamp":"2026-08-07T09:48:45Z","messageUid":"stable-uid"}""");
        var message = RedComputeClient.ParseSessionMessage(document.RootElement);

        Assert.Equal("stable-uid", message.MessageUid);
        Assert.Equal("hello", message.Content);
    }

    [Fact]
    public void SessionMessageContractCarriesCodexMessagePhase()
    {
        using var document = JsonDocument.Parse(
            """{"role":"assistant","eventType":"text","content":"done","phase":"final_answer","timestamp":"2026-08-21T08:00:00Z","messageUid":"turn-1"}""");

        var message = RedComputeClient.ParseSessionMessage(document.RootElement);

        Assert.Equal("final_answer", message.Phase);
    }

    [Fact]
    public void SessionMessageContractCarriesToolTranscriptFields()
    {
        using var document = JsonDocument.Parse(
            """{"role":"assistant","eventType":"tool_result","toolName":"Bash","toolInput":{"command":"pwd"},"payloadRef":{"recordId":42,"kind":"tool-output","length":12,"contentType":"text/plain","encoding":"utf-8","sha256":"abc","available":true},"timestamp":"2026-08-16T15:25:28Z","messageUid":"turn-1"}""");

        var message = RedComputeClient.ParseSessionMessage(document.RootElement);

        Assert.Equal("Bash", message.ToolName);
        Assert.Equal("{\"command\":\"pwd\"}", message.ToolInput);
        Assert.Equal(42, message.PayloadRef?.GetProperty("recordId").GetInt32());
    }

    [Fact]
    public async Task TranscriptPageCarriesCanonicalIdentityStorageBoundaryAndAttachments()
    {
        var gateway = new StaticComputeGateway(
            """{"session":{"id":"session-1","status":"Idle","title":"Refined"},"messages":[{"id":42,"sessionId":"session-1","role":"user","eventType":"text","content":"hello","messageId":"provider-message","messageUid":"stable-uid","epoch":"epoch-1","sequence":81,"timestamp":"2026-09-12T12:00:00Z","recordCreatedAt":"2026-09-12T12:00:01Z","attachmentsJson":"[]"}],"page":{"epoch":"epoch-1","direction":"newest","oldestCursor":"older","newestCursor":"newer","hasEarlier":true,"hasLater":false,"fromSequence":81,"throughSequence":81,"boundaryComplete":true}}""");
        var client = new RedComputeClient(gateway);

        var result = await client.GetTranscriptPageAsync("session-1", 500);

        Assert.True(result.Success);
        var page = Assert.IsType<SessionTranscriptPage>(result.Value);
        var message = Assert.Single(page.Messages);
        Assert.Equal(42, message.Id);
        Assert.Equal("session-1", message.SessionId);
        Assert.Equal("provider-message", message.MessageId);
        Assert.Equal("epoch-1", message.Epoch);
        Assert.Equal(81, message.Sequence);
        Assert.Equal(DateTimeOffset.Parse("2026-09-12T12:00:01Z"), message.RecordCreatedAt);
        Assert.Equal("[]", message.AttachmentsJson);
        Assert.True(page.Page.HasEarlier);
        Assert.Equal("newer", page.Page.NewestCursor);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TranscriptPagePreservesFailureAttributionSeparatelyFromTheCurrentBinding(bool hasTarget)
    {
        var attribution = hasTarget
            ? """
              ,"authenticationTarget":{"provider":"codex","providerEntity":"codex-default","nodeId":"remote-node","providerSessionId":"remote-native"}
              """
            : "";
        var gateway = new StaticComputeGateway(
            $$$"""
            {"session":{"id":"logical-session","status":"Idle","provider":"codex","providerEntity":"codex-default",
              "nodeId":"local-node","providerSessionId":"local-native",
              "lastTurn":{"authenticationAction":"reconnect","outcome":"failed","turnId":"remote-turn",
                "endedAt":"2026-12-04T14:00:00Z","error":"raw provider detail"{{{attribution}}} } },
              "messages":[{"id":81,"sessionId":"logical-session","role":"assistant","eventType":"text","content":"Earlier output",
                "epoch":"epoch-1","sequence":81,"timestamp":"2026-12-04T13:59:00Z"}],
              "page":{"epoch":"epoch-1","direction":"newest","fromSequence":81,"throughSequence":81,"boundaryComplete":true}}
            """);

        var result = await new RedComputeClient(gateway).GetTranscriptPageAsync("logical-session", 20);
        Assert.True(result.Success);
        var page = Assert.IsType<SessionTranscriptPage>(result.Value);
        var session = JsonSerializer.SerializeToElement(page.Session, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal("local-node", session.GetProperty("nodeId").GetString());
        Assert.Equal("local-native", session.GetProperty("providerSessionId").GetString());

        var turn = session.GetProperty("lastTurn");
        Assert.Equal("reconnect", turn.GetProperty("authenticationAction").GetString());
        Assert.Equal("remote-turn", turn.GetProperty("turnId").GetString());
        Assert.False(turn.TryGetProperty("error", out _));
        var target = turn.GetProperty("authenticationTarget");
        if (hasTarget)
        {
            Assert.Equal("codex", target.GetProperty("provider").GetString());
            Assert.Equal("codex-default", target.GetProperty("providerEntity").GetString());
            Assert.Equal("remote-node", target.GetProperty("nodeId").GetString());
            Assert.Equal("remote-native", target.GetProperty("providerSessionId").GetString());
        }
        else
        {
            Assert.Equal(JsonValueKind.Null, target.ValueKind);
        }

        var message = Assert.Single(page.Messages);
        Assert.Equal("epoch-1", page.Page.Epoch);
        Assert.Equal("epoch-1", message.Epoch);
        Assert.Equal(81, message.Sequence);
    }

    [Fact]
    public async Task Ordered_logical_history_preserves_each_turns_harness_across_a_return()
    {
        var gateway = new StaticComputeGateway(
            """
            {"session":{"id":"logical-session","status":"Idle"},"messages":[
              {"id":12,"sessionId":"logical-session","provider":"claude-code","role":"assistant","eventType":"text","content":"First","messageUid":"first","epoch":"e","sequence":12,"timestamp":"2026-11-26T11:00:00Z","recordCreatedAt":"2026-11-26T11:00:00Z"},
              {"id":13,"sessionId":"logical-session","provider":"codex","role":"user","eventType":"text","content":"Second","messageUid":"second","epoch":"e","sequence":13,"timestamp":"2026-11-26T11:01:00Z","recordCreatedAt":"2026-11-26T11:01:00Z"},
              {"id":14,"sessionId":"logical-session","provider":"claude-code","role":"assistant","eventType":"text","content":"Third","messageUid":"third","epoch":"e","sequence":14,"timestamp":"2026-11-26T11:02:00Z","recordCreatedAt":"2026-11-26T11:02:00Z"}
            ],"page":{"epoch":"e","direction":"newest","hasEarlier":true,"hasLater":false,"oldestCursor":"older","fromSequence":12,"throughSequence":14,"boundaryComplete":true}}
            """);

        var result = await new RedComputeClient(gateway).GetTranscriptPageAsync("logical-session", 20);
        var page = Assert.IsType<SessionTranscriptPage>(result.Value);
        var projected = DiscussionEndpoints.ProjectCanonicalHistoryMessages(page.Messages);
        using var json = System.Text.Json.JsonDocument.Parse(System.Text.Json.JsonSerializer.Serialize(projected,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web)));
        Assert.Collection(json.RootElement.EnumerateArray(),
            row => Assert.Equal(("first", "claude-code", 12L), Read(row)),
            row => Assert.Equal(("second", "codex", 13L), Read(row)),
            row => Assert.Equal(("third", "claude-code", 14L), Read(row)));
        Assert.Equal("older", page.Page.OldestCursor);

        static (string?, string?, long) Read(System.Text.Json.JsonElement row)
            => (row.GetProperty("messageUid").GetString(), row.GetProperty("provider").GetString(),
                row.GetProperty("sequence").GetInt64());
    }

    // Background work attribution must survive Nova's typed proxy of the transcript page,
    // or the client renders a subagent's calls as phantom assistant turns.
    [Fact]
    public async Task TranscriptPageCarriesBackgroundAttributionAndLiveTasks()
    {
        var gateway = new StaticComputeGateway(
            """{"session":{"id":"session-1","status":"Idle","backgroundTasks":[{"taskId":"t1","kind":"agent","status":"running"}]},"messages":[{"id":7,"role":"assistant","eventType":"tool_use","toolName":"Bash","messageId":"toolu_child","messageUid":"turn-1","parentToolUseId":"toolu_agent","epoch":"e","sequence":7,"timestamp":"2026-10-22T09:00:00Z","recordCreatedAt":"2026-10-22T09:00:00Z"},{"id":8,"role":"assistant","eventType":"text","content":"noted","messageUid":"wake","turnOrigin":{"kind":"background-task","taskId":"t1"},"epoch":"e","sequence":8,"timestamp":"2026-10-22T09:00:01Z","recordCreatedAt":"2026-10-22T09:00:01Z"}],"page":{"epoch":"e","direction":"newest","hasEarlier":false,"hasLater":false,"fromSequence":7,"throughSequence":8,"boundaryComplete":true}}""");

        var result = await new RedComputeClient(gateway).GetTranscriptPageAsync("session-1", 500);

        var page = Assert.IsType<SessionTranscriptPage>(result.Value);
        Assert.Equal("toolu_agent", page.Messages[0].ParentToolUseId);
        Assert.Equal("t1", page.Messages[1].TurnOrigin!.Value.GetProperty("taskId").GetString());
        Assert.Equal("t1", page.Session.BackgroundTasks!.Value[0].GetProperty("taskId").GetString());
        var projected = DiscussionEndpoints.ProjectCanonicalHistoryMessages(page.Messages);
        Assert.Equal("toolu_agent", projected[0].ParentToolUseId);
        var json = System.Text.Json.JsonSerializer.Serialize(projected,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
        Assert.Contains("\"parentToolUseId\":\"toolu_agent\"", json);
        Assert.Contains("\"turnOrigin\":{\"kind\":\"background-task\",\"taskId\":\"t1\"}", json);
    }

    // A reload during a provider's retry wait must still say why the turn is quiet, so the live
    // providerRetry overlay survives Nova's typed proxy of the transcript page.
    [Fact]
    public async Task TranscriptPageCarriesTheProviderRetry()
    {
        var gateway = new StaticComputeGateway(
            """{"session":{"id":"session-1","status":"Active","providerRetry":{"reason":"rate_limited","attempt":2,"maxAttempts":5,"httpStatus":429,"retryAt":"2026-12-12T14:05:46Z","observedAt":"2026-12-12T14:00:00Z","service":"OpenAI","model":"gpt-6.2-sol"}},"messages":[],"page":{"epoch":"e","direction":"newest","hasEarlier":false,"hasLater":false,"boundaryComplete":true}}""");

        var result = await new RedComputeClient(gateway).GetTranscriptPageAsync("session-1", 500);

        var page = Assert.IsType<SessionTranscriptPage>(result.Value);
        var json = System.Text.Json.JsonSerializer.SerializeToElement(page.Session,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
        var retry = json.GetProperty("providerRetry");
        Assert.Equal("rate_limited", retry.GetProperty("reason").GetString());
        Assert.Equal(2, retry.GetProperty("attempt").GetInt32());
        Assert.Equal("2026-12-12T14:05:46Z", retry.GetProperty("retryAt").GetString());
    }

    [Fact]
    public async Task SessionMutationsForwardStructuredProvenance()
    {
        var gateway = new RecordingComputeGateway();
        var client = new RedComputeClient(gateway);

        var provenance = Provenance();
        var sessionId = await client.CreateSessionAsync(new(), provenance);
        var sent = await client.SendMessageDetailedAsync(
            sessionId!, new { content = "queued" }, provenance);
        var injected = await client.InjectAsync(
            sessionId!, new { role = "assistant", content = "persisted" }, provenance);
        var queue = await client.ProxyInputQueueAsync(
            sessionId!, HttpMethod.Get);

        Assert.True(sent.Success);
        Assert.True(injected);
        Assert.Equal(200, queue.StatusCode);
        Assert.Equal(4, gateway.Requests.Count);
        Assert.Equal(provenance, gateway.Requests[0].Provenance);
        Assert.Equal(provenance, gateway.Requests[1].Provenance);
        Assert.Equal(provenance, gateway.Requests[2].Provenance);
        Assert.Null(gateway.Requests[3].Provenance);
    }

    [Fact]
    public async Task StatelessGenerationCarriesFastTierConfidentialityAndProvenance()
    {
        var gateway = new GenerateComputeGateway();
        var client = new RedComputeClient(gateway);
        var provenance = Provenance();

        var result = await client.GenerateAsync(new
        {
            mode = "oneshot",
            qualityTier = "fast",
            confidential = true,
        }, "Update title", provenance);

        Assert.True(result.Success);
        Assert.Equal("A concise title", result.Text);
        Assert.Equal(Guid.Parse("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), result.JobId);
        Assert.Equal("/ai-session/generate", gateway.Path);
        Assert.Equal("Update title", gateway.JobName);
        Assert.Equal(provenance, gateway.Provenance);
        Assert.Contains("\"qualityTier\":\"fast\"", gateway.Body);
        Assert.Contains("\"confidential\":true", gateway.Body);
    }

    [Fact]
    public async Task InputAttachmentDownloadUsesAuthorizedGatewayWithoutLeakingItsUrl()
    {
        var gateway = new BinaryComputeGateway();
        var client = new RedComputeClient(gateway);

        var attachment = await client.GetInputAttachmentAsync("att image/1");

        Assert.NotNull(attachment);
        Assert.Equal(new byte[] { 1, 2, 3 }, attachment.Bytes);
        Assert.Equal("image/png", attachment.MediaType);
        Assert.Equal("/ai-session/input-attachments/att%20image%2F1", gateway.Path);
        Assert.Null(gateway.Provenance);
    }

    [Fact]
    public async Task TranscriptOutputUsesAuthorizedGatewayAndForwardsRange()
    {
        var gateway = new BinaryComputeGateway();
        var client = new RedComputeClient(gateway);

        using var response = await client.OpenTranscriptOutputAsync(
            "session one/2", 42, "bytes=100-199", download: true);
        var bytes = await response.Content.ReadAsByteArrayAsync();

        Assert.Equal(new byte[] { 1, 2, 3 }, bytes);
        Assert.Equal("image/png", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal(
            "/ai-session/sessions/session%20one%2F2/messages/42/output?download=true",
            gateway.Path);
        Assert.Equal("bytes=100-199", gateway.Range);
        Assert.Null(gateway.Provenance);
    }

    [Fact]
    public async Task SessionProbeCarriesRecoveryStateAndProviderThread()
    {
        var gateway = new StaticComputeGateway(
            """{"session":{"status":"Stopped","stopReason":"maintenance_restart","providerSessionId":"thread-1"}}""");
        var client = new RedComputeClient(gateway);

        var probe = await client.ProbeSessionAsync("session-1");

        Assert.True(probe.Reachable);
        Assert.Equal("Stopped", probe.Status);
        Assert.Equal("maintenance_restart", probe.StopReason);
        Assert.Equal("thread-1", probe.ProviderSessionId);
    }

    [Fact]
    public async Task StatusProbesNeverPageTheTranscript()
    {
        // Without a tail RedCompute reads the whole transcript back out of RedLeaf; these
        // helpers read only session fields, so each asks for the minimum tail.
        var gateway = new StaticComputeGateway(
            """{"jobId":"8f1d2b9e-0c39-4d61-9d7a-2f2f6f9e6a10","session":{"status":"Idle","accessLevel":"auto"}}""");
        var client = new RedComputeClient(gateway);

        Assert.Equal(Guid.Parse("8f1d2b9e-0c39-4d61-9d7a-2f2f6f9e6a10"), await client.GetSessionJobIdAsync("s1"));
        Assert.True((await client.ProbeSessionForResumeAsync("s1")).Exists);
        Assert.Equal("auto", (await client.ProbeSessionAsync("s1")).AccessLevel);
        Assert.Equal("Idle", (await client.GetSessionStateAsync("s1"))?.Status);
        Assert.Equal("Idle", await client.GetSessionStatusAsync("s1"));

        Assert.Equal(5, gateway.Paths.Count);
        Assert.All(gateway.Paths, path => Assert.Equal("/ai-session/sessions/s1?tail=0", path));
    }

    [Fact]
    public async Task ResumeProbeReportsTheLiveStatusSoAResumeOfARunningSessionCanBeSkipped()
    {
        var gateway = new StaticComputeGateway(
            """{"session":{"status":"Idle","providerSessionId":"thread-1"}}""");
        var probe = await new RedComputeClient(gateway).ProbeSessionForResumeAsync("session-1");

        Assert.True(probe.Exists);
        Assert.Equal("Idle", probe.Status);
        Assert.Equal("thread-1", probe.ProviderSessionId);
    }

    [Theory]
    [InlineData("Stopped", "maintenance_restart", true)]
    [InlineData("Stopped", "orphaned_on_restart", true)]
    [InlineData("Stopped", "idle_timeout", true)]
    [InlineData("Stopped", "idle_ttl_expired", true)]
    [InlineData("Stopped", "process_exited", true)]
    [InlineData("Stopped", null, true)]
    [InlineData("Error", "provider_fault", true)]
    [InlineData("Stopped", "user_stopped", false)]
    [InlineData("Error", "usage_limit", false)]
    [InlineData("Idle", null, false)]
    public void PresenceRecoveryRespectsInfrastructureAndExplicitStopBoundaries(
        string status, string? stopReason, bool expected)
    {
        var probe = new RedComputeClient.SessionProbe(
            true, status, stopReason, "provider-thread");

        Assert.Equal(expected, HeartbeatService.ShouldAutoResumePresence(probe));
    }

    [Fact]
    public void PresenceRecoveryRequiresReachableResumableProviderState()
    {
        Assert.False(HeartbeatService.ShouldAutoResumePresence(
            new RedComputeClient.SessionProbe(false, "Stopped", "maintenance_restart", "thread")));
        Assert.False(HeartbeatService.ShouldAutoResumePresence(
            new RedComputeClient.SessionProbe(true, "Stopped", "maintenance_restart", null)));
    }

    private static ComputeProvenance Provenance() => new(
        ComputeProvenance.CurrentSchemaVersion,
        new ComputeOrigin("redleaf", new ComputeAppReference("app", "nova", null, "Nova"),
            new ComputeEntrypoint("http", "/api/apps/nova/test", "POST")),
        new ComputeActor("agent", "Nova", Id: "nova"),
        new ComputeBeneficiary("user", "user-1", "Laurent"),
        [], new ComputeTrace(), ComputeProvenanceAssurance.Verified, DateTimeOffset.UtcNow);

    [Fact]
    public async Task MarkAttendedSendsOnlyAttendanceAsTheAmbientBrowserCaller()
    {
        var gateway = new RecordingComputeGateway();
        var result = await new RedComputeClient(gateway).MarkSessionAttendedAsync("session-1", default);

        Assert.True(result.Success);
        var request = Assert.Single(gateway.Requests);
        Assert.Equal("/ai-session/sessions/session-1/access-level", request.Path);
        Assert.Null(request.Provenance);
        Assert.Equal("""{"unattended":false}""", gateway.AttendanceBody);
    }

    private sealed class RecordingComputeGateway : IComputeGateway
    {
        public List<(string Path, ComputeProvenance? Provenance)> Requests { get; } = [];
        public string? AttendanceBody { get; private set; }

        public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            var path = request.RequestUri?.IsAbsoluteUri == true
                ? request.RequestUri.AbsolutePath
                : request.RequestUri?.OriginalString ?? "";
            Requests.Add((path, provenance));
            if (path.EndsWith("/access-level", StringComparison.Ordinal))
            {
                Assert.Equal(HttpMethod.Post, request.Method);
                AttendanceBody = await request.Content!.ReadAsStringAsync(ct);
            }
            var content = path.EndsWith("/sessions", StringComparison.Ordinal)
                ? "{\"id\":\"session-1\"}"
                : path.EndsWith("/message", StringComparison.Ordinal)
                    ? "{\"sent\":true}"
                    : "{\"items\":[],\"queue\":{\"depth\":0,\"state\":\"empty\"}}";
            return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(content, System.Text.Encoding.UTF8, "application/json"),
            };
        }
    }

    private sealed class StaticComputeGateway(string payload) : IComputeGateway
    {
        public System.Collections.Concurrent.ConcurrentQueue<string> Paths { get; } = new();

        public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            Paths.Enqueue(request.RequestUri?.OriginalString ?? "");
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(payload, System.Text.Encoding.UTF8, "application/json"),
            });
        }
    }

    private sealed class GenerateComputeGateway : IComputeGateway
    {
        public string? Path { get; private set; }
        public string? Body { get; private set; }
        public string? JobName { get; private set; }
        public ComputeProvenance? Provenance { get; private set; }

        public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            Path = request.RequestUri?.OriginalString;
            Body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            JobName = request.Headers.TryGetValues("X-Job-Name", out var values)
                ? values.SingleOrDefault() : null;
            Provenance = provenance;
            var response = new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"success\":true,\"text\":\"A concise title\"}",
                    System.Text.Encoding.UTF8, "application/json"),
            };
            response.Headers.Add("X-Job-Id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
            return response;
        }
    }

    private sealed class BinaryComputeGateway : IComputeGateway
    {
        public string? Path { get; private set; }
        public string? Range { get; private set; }
        public ComputeProvenance? Provenance { get; private set; }

        public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            Path = request.RequestUri?.OriginalString;
            Range = request.Headers.Range?.ToString()
                ?? (request.Headers.TryGetValues("Range", out var values)
                    ? values.SingleOrDefault()
                    : null);
            Provenance = provenance;
            var content = new ByteArrayContent([1, 2, 3]);
            content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png");
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = content,
            });
        }
    }
}

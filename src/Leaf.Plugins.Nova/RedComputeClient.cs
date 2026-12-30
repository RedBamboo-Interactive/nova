using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

/// <summary>A single raw message from a RedCompute session transcript.</summary>
public sealed class SessionMessage
{
    public long Id { get; set; }
    public string? SessionId { get; set; }
    public string? Provider { get; set; }
    public string Role { get; set; } = "";
    public string EventType { get; set; } = "";
    public string? Content { get; set; }
    public string? ToolName { get; set; }
    public string? ToolInput { get; set; }
    public string? ToolResult { get; set; }
    public JsonElement? PayloadRef { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public JsonElement? ToolInputRef { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public JsonElement? ToolResultRef { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public JsonElement? ToolActivity { get; set; }
    public string? Phase { get; set; }
    public string? MessageId { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? ToolUseId { get; set; }
    public string? Epoch { get; set; }
    public long? Sequence { get; set; }
    public DateTime Timestamp { get; set; }
    public DateTimeOffset? RecordCreatedAt { get; set; }
    public string? AttachmentsJson { get; set; }

    /// <summary>
    /// Provider-neutral message uid. RedCompute mints one per turn, so every
    /// record in an assistant run shares it -- it is the key the chat UI uses as
    /// a block id, and therefore the key reactions are stored against.
    /// </summary>
    public string? MessageUid { get; set; }

    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? TurnId { get; set; }

    /// <summary>
    /// Launching tool call of the background work (a subagent) this record belongs to.
    /// The chat client attaches such records to that call instead of the timeline.
    /// </summary>
    public string? ParentToolUseId { get; set; }

    /// <summary>Why a turn started without user input; passed through to the client as-is.</summary>
    public JsonElement? TurnOrigin { get; set; }

    internal SessionMessage WithContent(string content)
    {
        var copy = (SessionMessage)MemberwiseClone();
        copy.Content = content;
        return copy;
    }
}

/// <summary>Point-in-time view of a RedCompute session: status, title, and raw messages.</summary>
public sealed record SessionSnapshot(
    string? Status,
    string? StopReason,
    string? Title,
    List<SessionMessage> Messages,
    JsonElement? PendingQuestions = null)
{
    public bool HasPlaceholderTitle { get; init; }
}

public sealed record InputAttachmentContent(byte[] Bytes, string MediaType);

/// <summary>Session metadata carried by every transcript page.</summary>
public sealed class SessionPageInfo
{
    public string Id { get; set; } = "";
    public string? Status { get; set; }
    public string? StopReason { get; set; }
    public string? Title { get; set; }
    public string? TitleSource { get; set; }
    public string? ProjectName { get; set; }

    // RedCompute mirrors an untitled session under its project and provider. Some reads
    // label that display name as provider-owned even though no semantic title exists.
    [System.Text.Json.Serialization.JsonIgnore]
    public bool HasPlaceholderTitle => IsPlaceholder(Title, TitleSource, ProjectName, Provider);

    internal static bool IsPlaceholder(string? title, string? source, string? project, string? provider)
        => source is null or "provider" && !string.IsNullOrWhiteSpace(project)
            && !string.IsNullOrWhiteSpace(provider) && title == $"{project} ({provider})";

    public string? WorkState { get; set; }
    public string? Provider { get; set; }
    public string? ProviderEntity { get; set; }
    public string? NodeId { get; set; }
    public string? ProviderSessionId { get; set; }
    public string? JobId { get; set; }
    public SessionPageLastTurn? LastTurn { get; set; }
    /// <summary>Live background tasks RedCompute overlays on the page; passed through as-is.</summary>
    public JsonElement? BackgroundTasks { get; set; }
    public bool? SupportsRollback { get; set; }
    /// <summary>
    /// The provider is waiting to retry a failed model request (RedCompute's live providerRetry);
    /// passed through as-is so a reload during the wait still shows why the turn is quiet.
    /// </summary>
    public JsonElement? ProviderRetry { get; set; }
}

/// <summary>Safe latest-turn fields for provider authentication recovery in chat.</summary>
public sealed class SessionPageLastTurn
{
    public string? AuthenticationAction { get; set; }
    public string? Outcome { get; set; }
    public string? TurnId { get; set; }
    public string? EndedAt { get; set; }
    public SessionPageAuthenticationTarget? AuthenticationTarget { get; set; }
}

/// <summary>The binding recorded when this turn failed. Older Compute responses omit it.</summary>
public sealed class SessionPageAuthenticationTarget
{
    public string? Provider { get; set; }
    public string? ProviderEntity { get; set; }
    public string? NodeId { get; set; }
    public string? ProviderSessionId { get; set; }
}

/// <summary>Authoritative keyset facts returned by RedCompute.</summary>
public sealed class SessionTranscriptPageMetadata
{
    public string? Projection { get; set; }
    public string Epoch { get; set; } = "";
    public string Direction { get; set; } = "newest";
    public string? OldestCursor { get; set; }
    public string? NewestCursor { get; set; }
    public bool HasEarlier { get; set; }
    public bool HasLater { get; set; }
    public long? FromSequence { get; set; }
    public long? ThroughSequence { get; set; }
    public bool BoundaryComplete { get; set; }
}

/// <summary>One raw, provider-neutral durable transcript page.</summary>
public sealed class SessionTranscriptPage
{
    public SessionPageInfo Session { get; set; } = new();
    public List<SessionMessage> Messages { get; set; } = [];
    public SessionTranscriptPageMetadata Page { get; set; } = new();
}

/// <summary>
/// A transcript-page call keeps RedCompute's status and machine-readable error
/// intact so Nova can proxy cursor and authorization failures without guessing.
/// </summary>
public sealed record SessionTranscriptPageResult(
    int StatusCode,
    SessionTranscriptPage? Value,
    string Content,
    string ContentType)
{
    public bool Success => StatusCode is >= 200 and < 300 && Value is not null;
}

/// <summary>
/// RedCompute (port 18800) session gateway. Local plain-HTTP like the kernel's own
/// AutomationService. Mutating calls carry a signed execution identity.
/// IAiInference is still unwired in the kernel (contract gap); this
/// client needs raw session control (inject, callbacks, interrupt) the SDK interface
/// does not model anyway.
/// </summary>
public sealed class RedComputeClient(IComputeGateway gateway)
{
    public const string BaseUrl = "http://127.0.0.1:18800";
    internal const string CompactProjection = "compact-v1";
    internal const int CompactPageByteLimit = 16 * 1024 * 1024;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private readonly HttpClient _http = new()
    {
        BaseAddress = new Uri(BaseUrl),
        Timeout = TimeSpan.FromSeconds(30),
    };

    public async Task<string?> CreateSessionAsync(Dictionary<string, object?> body,
        ComputeProvenance provenance, CancellationToken ct = default)
        => (await CreateSessionWithReasonAsync(body, provenance, ct)).SessionId;

    /// <summary>
    /// Creates a session and, on refusal, returns why: RedCompute's status, error code and message, or
    /// RedLeaf's own identity refusal, so the caller can say what happened instead of "could not be reached".
    /// </summary>
    public async Task<(string? SessionId, SessionCreateRefusal? Refusal)> CreateSessionWithReasonAsync(
        Dictionary<string, object?> body, ComputeProvenance provenance, CancellationToken ct = default)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ai-session/sessions")
        {
            Content = JsonContent.Create(body, options: JsonOptions),
        };
        HttpResponseMessage resp;
        try
        {
            resp = await gateway.SendAsync(req, provenance, ct);
        }
        catch (Exception ex) when (ex.GetType().Name.Equals(
            "ExecutionIdentityValidationException", StringComparison.Ordinal))
        {
            // RedLeaf would not sign this start for the caller (the discussion belongs to someone else):
            // nothing reached RedCompute.
            return (null, new SessionCreateRefusal(403, SessionCreateRefusal.IdentityRefused, ex.Message));
        }
        using (resp)
        {
            if (!resp.IsSuccessStatusCode)
            {
                // Read once: the response stream cannot be read a second time.
                var refusal = SessionCreateRefusal.FromResponse((int)resp.StatusCode, await resp.Content.ReadAsStringAsync(ct));
                if (resp.StatusCode == System.Net.HttpStatusCode.ServiceUnavailable
                    && refusal.Code == ComputeMaintenanceException.ErrorCode)
                    throw new ComputeMaintenanceException();
                return (null, refusal);
            }

            var session = await resp.Content.ReadFromJsonAsync<JsonElement>(JsonOptions, ct);
            return session.TryGetProperty("id", out var idProp) && idProp.GetString() is { Length: > 0 } id
                ? (id, null)
                : (null, new SessionCreateRefusal((int)resp.StatusCode, "no_session_id", "RedCompute returned no session id"));
        }
    }

    /// <summary>Finds the local node for legacy local launch paths. Signed session admission checks the selected node.</summary>
    public async Task<string?> ReadLocalNodeIdAsync(ComputeProvenance provenance, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/nodes");
        using var response = await gateway.SendAsync(request, provenance, ct);
        if (!response.IsSuccessStatusCode) return null;
        var body = await response.Content.ReadFromJsonAsync<JsonElement>(JsonOptions, ct);
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("nodes", out var nodes)
            || nodes.ValueKind != JsonValueKind.Array)
            return null;

        foreach (var node in nodes.EnumerateArray())
            if (node.ValueKind == JsonValueKind.Object && node.TryGetProperty("isLocal", out var local)
                && local.ValueKind == JsonValueKind.True && node.TryGetProperty("id", out var id)
                && id.ValueKind == JsonValueKind.String)
                return id.GetString();
        return null;
    }

    /// <summary>
    /// RedCompute's update status, passed through. While RedCompute restarts it cannot be reached; that is
    /// an expected state, answered as 503 <c>compute_unavailable</c> for the caller to ask again later.
    /// </summary>
    public async Task<ProxyResult> GetMaintenanceStatusAsync(CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/maintenance/status");
        try
        {
            using var response = await gateway.SendAsync(request, provenance: null, ct);
            return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
                response.Content.Headers.ContentType?.ToString() ?? "application/json");
        }
        catch (Exception ex) when (!ct.IsCancellationRequested
            && ex is HttpRequestException or IOException or OperationCanceledException)
        {
            return new(503, "{\"error\":\"compute_unavailable\"}", "application/json");
        }
    }

    public async Task<bool> SetConfidentialAsync(string sessionId,
        ComputeProvenance provenance, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Put,
            $"/ai-session/sessions/{sessionId}/confidential")
        {
            Content = JsonContent.Create(new { confidential = true }, options: JsonOptions),
        };
        using var response = await gateway.SendAsync(request, provenance, ct);
        return response.IsSuccessStatusCode;
    }

    /// <summary>
    /// Binds a delegated session to the session that waits on it. While the delegate works,
    /// RedCompute's idle parking keeps the supervisor resident.
    /// </summary>
    public async Task<bool> SetSupervisorAsync(string sessionId, string? supervisorSessionId,
        ComputeProvenance provenance, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Put,
            $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/supervisor")
        {
            Content = JsonContent.Create(new { supervisorSessionId }, options: JsonOptions),
        };
        using var response = await gateway.SendAsync(request, provenance, ct);
        return response.IsSuccessStatusCode;
    }

    public sealed record ExecuteResult(
        bool Success, string? Text, string? Error, string? SessionId, Guid? JobId);

    public enum GenerateFailureOrigin { None, Http, Response, Cancelled, Transport, Local }

    public sealed record GenerateResult(
        bool Success, string? Text, string? Error, Guid? JobId, int StatusCode)
    {
        public GenerateFailureOrigin FailureOrigin { get; init; }
    }

    /// <summary>RedCompute's answer to a session title generation; <c>ErrorCode</c> is its machine-readable error.</summary>
    public sealed record SessionTitleResult(
        bool Success, string? Title, string? Error, string? ErrorCode, string? JobId, int StatusCode);

    /// <summary>
    /// Generates a title from a session's transcript with RedCompute's one title generator (fast
    /// tier, at most six words, cleaned), under the caller's provenance. <c>apply=false</c>: RedCompute
    /// stores nothing, so the discussion store's own title policy decides what is kept.
    /// </summary>
    public async Task<SessionTitleResult> GenerateSessionTitleAsync(
        string sessionId, string jobName, ComputeProvenance provenance, CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post,
                $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/title/generate?apply=false&assistantLabel=Nova")
            {
                Content = JsonContent.Create(new { }, options: JsonOptions),
            };
            request.Headers.Add("X-Job-Name", jobName);
            using var response = await gateway.SendAsync(request, provenance, ct);
            var raw = await response.Content.ReadAsStringAsync(ct);

            JsonElement root = default;
            try
            {
                using var document = JsonDocument.Parse(raw);
                root = document.RootElement.Clone();
            }
            catch { }

            string? Text(string name) => root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty(name, out var value)
                && value.ValueKind == JsonValueKind.String
                    ? value.GetString() : null;
            var jobId = Text("jobId");
            var title = Text("title");
            var code = Text("error");
            var message = Text("message");
            var success = response.IsSuccessStatusCode && !string.IsNullOrWhiteSpace(title);
            if (!success && string.IsNullOrWhiteSpace(message))
                message = response.IsSuccessStatusCode
                    ? "RedCompute returned no title"
                    : $"RedCompute HTTP {(int)response.StatusCode}";
            return new(success, success ? title : null, success ? null : message, success ? null : code,
                jobId, (int)response.StatusCode);
        }
        catch (Exception ex) when (ex.GetType().Name.Equals(
            "ExecutionIdentityValidationException", StringComparison.Ordinal))
        {
            return new(false, null, ex.Message, null, null, 403);
        }
        catch (TaskCanceledException ex)
        {
            return new(false, null, ex.Message, null, null, 504);
        }
        catch (HttpRequestException ex)
        {
            return new(false, null, ex.Message, null, null, 502);
        }
        catch (Exception ex)
        {
            return new(false, null, ex.Message, null, null, 500);
        }
    }

    /// <summary>Provider-neutral stateless generation with a signed execution identity.</summary>
    public async Task<GenerateResult> GenerateAsync(
        object body, string jobName, ComputeProvenance provenance,
        CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/ai-session/generate")
            {
                Content = JsonContent.Create(body, options: JsonOptions),
            };
            request.Headers.Add("X-Job-Name", jobName);
            using var response = await gateway.SendAsync(request, provenance, ct);
            var raw = await response.Content.ReadAsStringAsync(ct);
            var jobId = response.Headers.TryGetValues("X-Job-Id", out var jobValues)
                && Guid.TryParse(jobValues.FirstOrDefault(), out var parsedJobId)
                    ? parsedJobId : (Guid?)null;

            JsonElement root = default;
            try
            {
                using var document = JsonDocument.Parse(raw);
                root = document.RootElement.Clone();
            }
            catch { }

            var text = root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("text", out var textValue)
                && textValue.ValueKind == JsonValueKind.String
                    ? textValue.GetString() : null;
            var error = root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("error", out var errorValue)
                && errorValue.ValueKind == JsonValueKind.String
                    ? errorValue.GetString() : null;
            if (string.IsNullOrWhiteSpace(error)
                && root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("message", out var messageValue)
                && messageValue.ValueKind == JsonValueKind.String)
                error = messageValue.GetString();

            var success = response.IsSuccessStatusCode
                && root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("success", out var successValue)
                && successValue.ValueKind == JsonValueKind.True;
            if (!success && string.IsNullOrWhiteSpace(error))
                error = response.IsSuccessStatusCode
                    ? "RedCompute returned an invalid generation response"
                    : $"RedCompute HTTP {(int)response.StatusCode}";
            return new(success, text, error, jobId, (int)response.StatusCode)
            {
                FailureOrigin = success ? GenerateFailureOrigin.None
                    : response.IsSuccessStatusCode ? GenerateFailureOrigin.Response : GenerateFailureOrigin.Http,
            };
        }
        catch (Exception ex) when (ex.GetType().Name.Equals(
            "ExecutionIdentityValidationException", StringComparison.Ordinal))
        {
            return new(false, null, ex.Message, null, 403) { FailureOrigin = GenerateFailureOrigin.Local };
        }
        catch (OperationCanceledException ex)
        {
            return new(false, null, ex.Message, null, 504) { FailureOrigin = GenerateFailureOrigin.Cancelled };
        }
        catch (HttpRequestException ex)
        {
            return new(false, null, ex.Message, null, 502) { FailureOrigin = GenerateFailureOrigin.Transport };
        }
        catch (Exception ex)
        {
            return new(false, null, ex.Message, null, 500) { FailureOrigin = GenerateFailureOrigin.Local };
        }
    }

    /// <summary>
    /// One-shot blocking execution via /ai-session/execute — used by automation runs.
    /// The call returns when the session completes (or <paramref name="timeoutSeconds"/>
    /// plus a small grace period elapses).
    /// </summary>
    public async Task<ExecuteResult> ExecuteAsync(object body, string jobName, string? userId,
        int timeoutSeconds, ComputeProvenance provenance, CancellationToken ct = default,
        string? idempotencyKey = null)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, "/ai-session/execute")
        {
            Content = JsonContent.Create(body, options: JsonOptions),
        };
        req.Headers.Add("X-Job-Name", jobName);
        if (!string.IsNullOrWhiteSpace(idempotencyKey))
            req.Headers.TryAddWithoutValidation("X-Idempotency-Key", idempotencyKey);

        using var callCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        callCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds + 120));

        var resp = await gateway.SendAsync(req, provenance, callCts.Token);
        var raw = await resp.Content.ReadAsStringAsync(callCts.Token);
        var jobId = resp.Headers.TryGetValues("X-Job-Id", out var jobValues)
            && Guid.TryParse(jobValues.FirstOrDefault(), out var parsedJobId)
                ? parsedJobId : (Guid?)null;

        if (!resp.IsSuccessStatusCode)
            return new ExecuteResult(false, null,
                $"RedCompute HTTP {(int)resp.StatusCode}: {raw[..Math.Min(raw.Length, 300)]}",
                null, jobId);

        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        var success = root.TryGetProperty("success", out var s) && s.ValueKind == JsonValueKind.True;
        var text = root.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        var error = root.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
        var sessionId = root.TryGetProperty("sessionId", out var sid) && sid.ValueKind == JsonValueKind.String ? sid.GetString() : null;

        return new ExecuteResult(success, text, error, sessionId, jobId);
    }

    public sealed record SendMessageResult(
        bool Success, JsonElement? Payload, int StatusCode,
        string? ErrorCode = null, string? ErrorMessage = null);

    public sealed record ProxyResult(int StatusCode, string Content, string ContentType);

    public Task<ProxyResult> GetVoiceCallOptionsAsync(CancellationToken ct)
        => SendProxyAsync(HttpMethod.Get, "/voice-session/options", null, null, ct);

    private sealed record LocalTtsVoiceList(string[]? Builtin, string[]? Custom);

    internal async Task<IReadOnlySet<string>?> GetLocalTtsVoicesAsync(CancellationToken ct)
    {
        var result = await SendProxyAsync(HttpMethod.Get, "/tts/voices", null, null, ct,
            VoiceSessionCallOptions.LocalTtsProvider);
        ct.ThrowIfCancellationRequested();
        if (result.StatusCode != 200) return null;
        try
        {
            var catalog = JsonSerializer.Deserialize<LocalTtsVoiceList>(result.Content, JsonOptions);
            return (catalog?.Builtin ?? []).Concat(catalog?.Custom ?? [])
                .Where(VoiceCallSelection.ValidId).ToHashSet(StringComparer.Ordinal);
        }
        catch (JsonException) { return null; }
    }

    private sealed record VoiceRelayRequest(string DiscussionId, string Provider,
        [property: JsonPropertyName("supportsAlternateTurnPorts"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        bool? SupportsAlternateTurnPorts);

    internal Task<ProxyResult> GetVoiceRelayCredentialsAsync(string discussionId, bool? supportsAlternateTurnPorts,
        ComputeProvenance provenance, CancellationToken ct)
        => SendProxyAsync(HttpMethod.Post, "/voice-session/relay-credentials",
            new VoiceRelayRequest(discussionId, "voice-pipeline", supportsAlternateTurnPorts), provenance, ct);

    public Task<ProxyResult> SetNextVoiceAsync(string voiceSessionId, string voice, ComputeProvenance provenance, CancellationToken ct)
        => SendProxyAsync(HttpMethod.Post, $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}/voice",
            new { voice }, provenance, ct);

    internal Task<ProxyResult> SetVoiceCallSettingsAsync(string voiceSessionId, object update,
        ComputeProvenance provenance, CancellationToken ct)
        => SendProxyAsync(HttpMethod.Post, $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}/settings",
            update, provenance, ct);

    public async Task<ProxyResult> CreateVoiceSessionAsync(object body,
        ComputeProvenance provenance, CancellationToken ct = default)
        => await SendProxyAsync(HttpMethod.Post, "/voice-session/sessions", body, provenance, ct);

    internal Task<System.Net.WebSockets.WebSocket> OpenRoomMediaAsync(string path, string discussionId,
        ComputeProvenance provenance, CancellationToken ct)
        => gateway.ConnectWebSocketAsync(path + "?discussionId=" + Uri.EscapeDataString(discussionId), provenance, ct);

    public async Task<ProxyResult> GetVoiceSessionAsync(string voiceSessionId,
        CancellationToken ct = default)
        => await SendProxyAsync(HttpMethod.Get,
            $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}", null, null, ct);

    public async Task<ProxyResult> UpdateVoiceDelegationAsync(string voiceSessionId,
        string delegationId, object body, ComputeProvenance provenance,
        CancellationToken ct = default)
        => await SendProxyAsync(HttpMethod.Post,
            $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}/delegations/{Uri.EscapeDataString(delegationId)}/update",
            body, provenance, ct);

    public async Task<ProxyResult> SendVoiceSessionUpdateAsync(string voiceSessionId,
        object body, ComputeProvenance provenance, CancellationToken ct = default)
        => await SendProxyAsync(HttpMethod.Post,
            $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}/updates",
            body, provenance, ct);

    internal Task<ProxyResult> InterruptSessionInputAsync(string sessionId, string queueItemId, string messageUid,
        ComputeProvenance provenance, CancellationToken ct)
        => SendProxyAsync(HttpMethod.Post,
            $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/input-queue/{Uri.EscapeDataString(queueItemId)}/interrupt?messageUid={Uri.EscapeDataString(messageUid)}",
            null, provenance, ct);

    public async Task<ProxyResult> CloseVoiceSessionAsync(string voiceSessionId,
        ComputeProvenance provenance, CancellationToken ct = default)
        => await SendProxyAsync(HttpMethod.Post,
            $"/voice-session/sessions/{Uri.EscapeDataString(voiceSessionId)}/close",
            new { }, provenance, ct);

    /// <summary>Rewinds a session. RedCompute's status and words come back as they are.</summary>
    public Task<ProxyResult> RollbackSessionAsync(string sessionId, string messageUid, CancellationToken ct = default)
        => SendProxyAsync(HttpMethod.Post,
            $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/rollback",
            new { messageUid }, provenance: null, ct);

    private async Task<ProxyResult> SendProxyAsync(HttpMethod method, string path, object? body,
        ComputeProvenance? provenance, CancellationToken ct, string? provider = null)
    {
        try
        {
            using var request = new HttpRequestMessage(method, path);
            if (provider is not null) request.Headers.Add("X-Provider", provider);
            if (body is not null) request.Content = JsonContent.Create(body, options: JsonOptions);
            using var response = await gateway.SendAsync(request, provenance, ct);
            return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
                response.Content.Headers.ContentType?.ToString() ?? "application/json");
        }
        catch (Exception)
        {
            return new(502,
                JsonSerializer.Serialize(new { error = "redcompute_unavailable", message = "RedCompute is unavailable" }, JsonOptions),
                "application/json");
        }
    }

    /// <summary>Send a user message while preserving RedCompute's status and machine-readable error.</summary>
    public async Task<SendMessageResult> SendMessageDetailedAsync(
        string sessionId, object body, ComputeProvenance provenance,
        CancellationToken ct = default, string? idempotencyKey = null)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/message")
            {
                Content = JsonContent.Create(body, options: JsonOptions),
            };
            if (!string.IsNullOrWhiteSpace(idempotencyKey))
                request.Headers.Add("X-Idempotency-Key", idempotencyKey);
            var resp = await gateway.SendAsync(request, provenance, ct);
            var raw = await resp.Content.ReadAsStringAsync(ct);
            JsonElement? payload = null;
            try
            {
                using var doc = JsonDocument.Parse(raw);
                payload = doc.RootElement.Clone();
            }
            catch { }

            if (resp.IsSuccessStatusCode)
                return new(true, payload, (int)resp.StatusCode);

            var errorCode = payload is { ValueKind: JsonValueKind.Object } p
                && p.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.String
                    ? error.GetString()
                    : null;
            var errorMessage = payload is { ValueKind: JsonValueKind.Object } m
                && m.TryGetProperty("message", out var message)
                && message.ValueKind == JsonValueKind.String
                    ? message.GetString()
                    : errorCode;
            return new(false, payload, (int)resp.StatusCode, errorCode, errorMessage);
        }
        catch (Exception ex) when (ex.GetType().Name.Equals(
            "ExecutionIdentityValidationException", StringComparison.Ordinal))
        {
            return new(false, null, 403, "execution_identity_rejected", ex.Message);
        }
        catch (TaskCanceledException ex)
        {
            return new(false, null, 504, "redcompute_timeout", ex.Message);
        }
        catch (HttpRequestException ex)
        {
            return new(false, null, 502, "redcompute_unavailable", ex.Message);
        }
        catch (Exception ex)
        {
            return new(false, null, 500, "redcompute_request_failed", ex.Message);
        }
    }

    /// <summary>Compatibility wrapper for callers that only need success and the response payload.</summary>
    public async Task<JsonElement?> SendMessageAsync(string sessionId, object body,
        ComputeProvenance provenance, CancellationToken ct = default)
    {
        var result = await SendMessageDetailedAsync(
            sessionId, body, provenance, ct);
        return result.Success ? result.Payload : null;
    }

    /// <summary>
    /// Proxy one discussion-authorized durable queue operation to RedCompute while
    /// preserving its status and machine-readable response verbatim.
    /// </summary>
    public async Task<ProxyResult> ProxyInputQueueAsync(
        string sessionId, HttpMethod method, string suffix = "",
        ComputeProvenance? provenance = null, CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(method,
                $"/ai-session/sessions/{sessionId}/input-queue{suffix}");
            using var response = await gateway.SendAsync(request, provenance, ct);
            var content = await response.Content.ReadAsStringAsync(ct);
            var contentType = response.Content.Headers.ContentType?.ToString() ?? "application/json";
            return new((int)response.StatusCode, content, contentType);
        }
        catch (Exception ex)
        {
            return new(502,
                JsonSerializer.Serialize(new { error = "redcompute_unavailable", message = ex.Message }, JsonOptions),
                "application/json");
        }
    }

    public async Task<bool> InjectAsync(string sessionId, object body,
        ComputeProvenance provenance, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/inject")
        {
            Content = JsonContent.Create(body, options: JsonOptions),
        };
        using var resp = await gateway.SendAsync(request, provenance, ct);
        return resp.IsSuccessStatusCode;
    }

    public async Task<bool> RegisterCallbackAsync(string sessionId, string url, bool force = false,
        CancellationToken ct = default, ComputeProvenance? provenance = null, string? callbackId = null, string? promptMessageUid = null,
        string? questionUrl = null)
    {
        // questionUrl is opt-in: without it RedCompute never sends question payloads.
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/callback")
        {
            Content = JsonContent.Create(questionUrl is not null ? (object)new { url, force, callbackId, promptMessageUid, questionUrl }
                : promptMessageUid is not null ? new { url, force, callbackId, promptMessageUid } : callbackId is null ? new { url, force } : new { url, force, callbackId }, options: JsonOptions),
        };
        using var resp = await gateway.SendAsync(request, provenance, ct);
        return resp.IsSuccessStatusCode;
    }

    public async Task<bool> SubscribeToSessionQuestionsAsync(
        string sessionId, string questionUrl, ComputeProvenance provenance, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/callback")
        {
            Content = JsonContent.Create(new { questionOnly = true, questionUrl }, options: JsonOptions),
        };
        using var response = await gateway.SendAsync(request, provenance, ct);
        return response.IsSuccessStatusCode;
    }

    public async Task<bool> RemoveUnacceptedCallbackAsync(string sessionId, string callbackId, string promptMessageUid, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Delete,
            $"/ai-session/sessions/{sessionId}/callback/unaccepted?callbackId={Uri.EscapeDataString(callbackId)}&promptMessageUid={Uri.EscapeDataString(promptMessageUid)}&definitiveAdmissionFailure=true");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        if (!response.IsSuccessStatusCode) return false;
        using var receipt = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
        return receipt.RootElement.TryGetProperty("removed", out var removed) && removed.ValueKind == JsonValueKind.True;
    }

    /// <summary>Stops a session as the ambient caller, or as <paramref name="provenance"/> when the
    /// work has no caller of its own (the archive reconciler: see <see cref="ArchiveSweepIdentity"/>).</summary>
    public async Task<bool> StopAsync(string sessionId, CancellationToken ct = default,
        ComputeProvenance? provenance = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/stop");
        using var resp = await gateway.SendAsync(request, provenance, ct);
        return resp.IsSuccessStatusCode;
    }

    public async Task<bool> ResumeAsync(string sessionId, ComputeProvenance provenance, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/resume");
        var resp = await gateway.SendAsync(request, provenance, ct);
        return resp.IsSuccessStatusCode;
    }

    /// <summary>How long a resume waits for RedCompute's session read to stop saying Stopped.</summary>
    internal TimeSpan ResumeReadBound { get; set; } = TimeSpan.FromSeconds(2);
    internal static readonly TimeSpan ResumeReadPoll = TimeSpan.FromMilliseconds(50);

    /// <summary>
    /// Resumes, then returns only once RedCompute's session read (the one a person's send is checked against)
    /// no longer reports the session Stopped. RedCompute's resume answers before that read catches up (about
    /// 60-250 ms on the small server), so a send that follows at once would meet the old stop. Bounded: when the
    /// read never flips the resume still answers as it did, and the send is judged by what the read says then.
    /// The first read is immediate, so a read that is already current adds one GET and no delay.
    /// </summary>
    public async Task<bool> ResumeAndAwaitReadAsync(string sessionId, ComputeProvenance provenance, CancellationToken ct = default)
    {
        if (!await ResumeAsync(sessionId, provenance, ct)) return false;
        var deadline = DateTimeOffset.UtcNow + ResumeReadBound;
        while (true)
        {
            var read = await ProbeLastTurnAsync(sessionId, ct);
            if (!read.Reachable || read.Status != "Stopped" || DateTimeOffset.UtcNow >= deadline) return true;
            await Task.Delay(ResumeReadPoll, ct);
        }
    }

    /// <summary>
    /// One-way tightening of an existing session's access: sets or lowers its cap and marks it
    /// unattended. RedCompute takes this from any caller with write access to the session, since
    /// it can only make the session safer; it never carries a level, so nothing here raises one.
    /// Send only what tightens: a cap at or below the current one, and unattended only as true.
    /// </summary>
    public async Task<SendMessageResult> TightenSessionAccessAsync(string sessionId,
        string? maxAccessLevel, bool unattended, ComputeProvenance? provenance, CancellationToken ct = default)
    {
        var body = new Dictionary<string, object>();
        if (!string.IsNullOrWhiteSpace(maxAccessLevel)) body["maxAccessLevel"] = maxAccessLevel;
        if (unattended) body["unattended"] = true;
        return await ChangeSessionAccessLimitsAsync(sessionId, body, provenance, ct);
    }

    // The gateway carries the browser caller. Supplying Nova provenance would make this an Agent request.
    internal Task<SendMessageResult> MarkSessionAttendedAsync(string sessionId, CancellationToken ct)
        => ChangeSessionAccessLimitsAsync(sessionId, new { unattended = false }, provenance: null, ct);

    private async Task<SendMessageResult> ChangeSessionAccessLimitsAsync(string sessionId, object body,
        ComputeProvenance? provenance, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post,
            $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/{TightenAccessRoute}")
        {
            Content = JsonContent.Create(body, options: JsonOptions),
        };
        using var response = await gateway.SendAsync(request, provenance, ct);
        var text = await response.Content.ReadAsStringAsync(ct);
        if (response.IsSuccessStatusCode) return new(true, null, (int)response.StatusCode);
        string? code = null, message = null;
        try
        {
            using var error = JsonDocument.Parse(text);
            if (error.RootElement.ValueKind == JsonValueKind.Object)
            {
                if (error.RootElement.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String)
                    code = e.GetString();
                if (error.RootElement.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String)
                    message = m.GetString();
            }
        }
        catch (JsonException) { }
        return new(false, null, (int)response.StatusCode, code, message);
    }

    /// <summary>The session sub-route RedCompute takes one-way access tightening on.</summary>
    internal const string TightenAccessRoute = "access-level";

    public async Task DismissAsync(string sessionId, CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/ai-session/sessions/{sessionId}/dismiss");
            using var response = await gateway.SendAsync(request, provenance: null, ct);
        }
        catch { }
    }

    /// <summary>
    /// GET /ai-session/sessions/{id} for a caller that must tell RedCompute being unavailable from a missing session:
    /// the HTTP status and, on success, the parsed document. A transport failure throws HttpRequestException (a
    /// timeout becomes one too) and the caller's cancellation propagates; <see cref="GetSessionRawAsync"/> folds all
    /// of these into null.
    /// </summary>
    public async Task<(int StatusCode, JsonDocument? Document)> ReadSessionAsync(
        string sessionId, int? tail = null, CancellationToken ct = default)
    {
        var url = tail is { } count
            ? $"/ai-session/sessions/{sessionId}?tail={count}"
            : $"/ai-session/sessions/{sessionId}";
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        try
        {
            using var response = await gateway.SendAsync(request, provenance: null, ct);
            if (!response.IsSuccessStatusCode) return ((int)response.StatusCode, null);
            return ((int)response.StatusCode, JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct)));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new HttpRequestException("RedCompute did not answer in time");
        }
    }

    /// <summary>Raw GET /ai-session/sessions/{id} as parsed JSON, or null when unreachable/missing.</summary>
    public async Task<JsonDocument?> GetSessionRawAsync(
        string sessionId, CancellationToken ct = default, int? tail = null, ComputeProvenance? provenance = null)
    {
        try
        {
            var url = tail is { } count
                ? $"/ai-session/sessions/{sessionId}?tail={count}"
                : $"/ai-session/sessions/{sessionId}";
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            using var resp = await gateway.SendAsync(request, provenance, ct);
            if (!resp.IsSuccessStatusCode) return null;
            return JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// The transcript tail a probe that reads only <c>session</c> and <c>inputQueue</c> fields asks for. Without a tail
    /// RedCompute pages the whole transcript back out of RedLeaf; the session fields do not depend on
    /// it. 0 is RedCompute's info-only read: no transcript records are read and <c>transcript</c> is absent.
    /// A RedCompute older than that read clamps 0 to one record, so the probe is correct on both.
    /// </summary>
    internal const int StatusProbeTail = 0;

    public async Task<Guid?> GetSessionJobIdAsync(string sessionId, CancellationToken ct = default)
    {
        // Reads no transcript: the minimum tail keeps the session's history out of this probe.
        using var session = await GetSessionRawAsync(sessionId, ct, tail: StatusProbeTail);
        if (session is null) return null;
        var root = session.RootElement;
        if (root.TryGetProperty("jobId", out var job)
            && job.ValueKind == JsonValueKind.String
            && Guid.TryParse(job.GetString(), out var jobId))
            return jobId;
        return null;
    }

    /// <summary>Result of <see cref="ProbeSessionAsync"/>: <c>Reachable</c> false means we
    /// could not get an answer; <c>Status</c> null with <c>Reachable</c> true means the
    /// session no longer exists (a definitive "nothing is running"). <c>Denied</c> means
    /// RedCompute answered but refused this caller the session (403); <c>Reachable</c>
    /// stays false then, so callers that need the session's state keep treating it as unknown.</summary>
    public sealed record SessionProbe(
        bool Reachable,
        string? Status,
        string? StopReason = null,
        string? ProviderSessionId = null,
        bool Unattended = false,
        string? MaxAccessLevel = null,
        string? AccessLevel = null,
        bool Denied = false);

    /// <summary>
    /// Provider-neutral state needed by the discussion resume path. A persisted
    /// RedCompute shell can exist before its provider has created a resumable
    /// conversation/thread; <c>ProviderSessionId</c> is the contract-level signal
    /// that distinguishes the two.
    /// </summary>
    public sealed record SessionResumeProbe(bool Reachable, bool Exists, string? ProviderSessionId, string? Status = null);

    public async Task<SessionResumeProbe> ProbeSessionForResumeAsync(string sessionId, CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"/ai-session/sessions/{sessionId}?tail={StatusProbeTail}");
            using var resp = await gateway.SendAsync(request, provenance: null, ct);
            if (resp.StatusCode == System.Net.HttpStatusCode.NotFound)
                return new(true, false, null);
            if (!resp.IsSuccessStatusCode)
                return new(false, false, null);

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            if (!doc.RootElement.TryGetProperty("session", out var session))
                return new(true, false, null);

            var providerSessionId = session.TryGetProperty("providerSessionId", out var providerId)
                && providerId.ValueKind == JsonValueKind.String
                    ? providerId.GetString()
                    : null;
            var status = session.TryGetProperty("status", out var statusValue)
                && statusValue.ValueKind == JsonValueKind.String
                    ? statusValue.GetString()
                    : null;
            return new(true, true, providerSessionId, status);
        }
        catch
        {
            return new(false, false, null);
        }
    }

    /// <summary>
    /// Status probe that distinguishes "RedCompute unreachable" from "session gone".
    /// The archive finalizer needs the difference: a 404 proves no process is running,
    /// while a transport error means the stop is unverified and must be retried.
    /// </summary>
    public async Task<SessionProbe> ProbeSessionAsync(string sessionId, CancellationToken ct = default)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"/ai-session/sessions/{sessionId}?tail={StatusProbeTail}");
            using var resp = await gateway.SendAsync(request, provenance: null, ct);
            if (resp.StatusCode == System.Net.HttpStatusCode.NotFound) return new(true, null);
            if (resp.StatusCode == System.Net.HttpStatusCode.Forbidden) return new(false, null, Denied: true);
            if (!resp.IsSuccessStatusCode) return new(false, null);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            if (!doc.RootElement.TryGetProperty("session", out var session))
                return new(true, null);

            var status = session.TryGetProperty("status", out var st)
                && st.ValueKind == JsonValueKind.String ? st.GetString() : null;
            var stopReason = session.TryGetProperty("stopReason", out var reason)
                && reason.ValueKind == JsonValueKind.String ? reason.GetString() : null;
            var providerSessionId = session.TryGetProperty("providerSessionId", out var providerId)
                && providerId.ValueKind == JsonValueKind.String ? providerId.GetString() : null;
            var unattended = session.TryGetProperty("unattended", out var unattendedValue)
                && unattendedValue.ValueKind == JsonValueKind.True;
            var maxAccessLevel = session.TryGetProperty("maxAccessLevel", out var cap)
                && cap.ValueKind == JsonValueKind.String ? cap.GetString() : null;
            var accessLevel = session.TryGetProperty("accessLevel", out var level)
                && level.ValueKind == JsonValueKind.String ? level.GetString() : null;
            return new(true, status, stopReason, providerSessionId, unattended, maxAccessLevel, accessLevel);
        }
        catch
        {
            return new(false, null);
        }
    }

    /// <summary>
    /// The session's status and RedCompute's record of its most recent turn (lastTurn): how it
    /// ended, the provider's error when it failed, and whether RedCompute judges that error transient.
    /// <c>Reachable</c> false: no answer. Absent fields read as null (an older RedCompute).
    /// <c>ErrorKind</c> is RedCompute's class of a failed turn's error: usage_limit, authentication,
    /// transient or other.
    /// </summary>
    public sealed record SessionLastTurn(
        bool Reachable, string? Status, string? StopReason = null,
        string? TurnId = null, string? Outcome = null, DateTimeOffset? EndedAt = null,
        string? Error = null, bool Transient = false, string? ErrorKind = null, bool Unattended = false);

    public async Task<SessionLastTurn> ProbeLastTurnAsync(string sessionId, CancellationToken ct = default)
    {
        using var doc = await GetSessionRawAsync(sessionId, ct, tail: StatusProbeTail);
        if (doc is null || !doc.RootElement.TryGetProperty("session", out var session)) return new(false, null);
        string? Str(JsonElement e, string name) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v)
            && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var turn = session.TryGetProperty("lastTurn", out var t) && t.ValueKind == JsonValueKind.Object ? t : default;
        DateTimeOffset? endedAt = Str(turn, "endedAt") is { } at
            && DateTimeOffset.TryParse(at, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.RoundtripKind, out var parsed) ? parsed : null;
        var transient = turn.ValueKind == JsonValueKind.Object && turn.TryGetProperty("transient", out var tr)
            && tr.ValueKind == JsonValueKind.True;
        return new(true, Str(session, "status"), Str(session, "stopReason"),
            Str(turn, "turnId"), Str(turn, "outcome"), endedAt, Str(turn, "error"), transient, Str(turn, "errorKind"),
            session.TryGetProperty("unattended", out var unattended) && unattended.ValueKind == JsonValueKind.True);
    }

    /// <summary>Status of a single session ("Active", "Idle", ...), or null when unreachable/missing.</summary>
    public async Task<string?> GetSessionStatusAsync(string sessionId, CancellationToken ct = default)
    {
        var state = await GetSessionStateAsync(sessionId, ct);
        return state?.Status;
    }

    public sealed record SessionRuntimeState(string Status, string? StopReason);

    public sealed record DelegationSnapshot(
        string Status, string? StopReason, string? Title, string? OwnerId, string? AgentId,
        bool Confidential, string? RepositoryId, int? QueueDepth, string? QueueState,
        string? QueueBlockedReason, string? QueueErrorCode = null, string? WorkState = null,
        decimal? CostUsd = null, bool CostEstimated = false,
        string? Provider = null, string? QualityTier = null, string? Model = null);

    public sealed record DelegationSnapshotResult(DelegationSnapshot? Value, bool Denied = false);

    /// <summary>Authorized session metadata and canonical queue summary; no transcript projection.</summary>
    public async Task<DelegationSnapshotResult> GetDelegationSnapshotAsync(string sessionId, CancellationToken ct = default)
    {
        if (!DelegationActivity.ValidSessionId(sessionId)) return new(null, true);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        try
        {
            // The existing detail contract includes the queue summary. The info-only
            // read keeps the transcript out of this activity read altogether.
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}?tail={StatusProbeTail}");
            using var response = await gateway.SendAsync(request, provenance: null, timeout.Token);
            if ((int)response.StatusCode is 401 or 403 or 404) return new(null, true);
            if (!response.IsSuccessStatusCode) return new(null);
            using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
            var root = document.RootElement;
            if (!root.TryGetProperty("session", out var session)
                || DelegationActivity.String(session, "id") != sessionId
                || DelegationActivity.String(session, "status") is not { } status) return new(null);
            int? depth = null;
            string? queueState = null, blocked = null, queueError = null;
            if (root.TryGetProperty("inputQueue", out var queue) && queue.ValueKind == JsonValueKind.Object)
            {
                if (queue.TryGetProperty("depth", out var count) && count.ValueKind == JsonValueKind.Number
                    && count.TryGetInt32(out var parsed) && parsed >= 0) depth = parsed;
                queueState = DelegationActivity.String(queue, "state");
                blocked = DelegationActivity.String(queue, "blockedReason");
                queueError = DelegationActivity.String(queue, "errorCode");
            }
            if (!session.TryGetProperty("confidential", out var privateNode)
                || privateNode.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return new(null);
            var confidential = privateNode.ValueKind == JsonValueKind.True;
            decimal? cost = session.TryGetProperty("costUsd", out var costNode)
                && costNode.ValueKind == JsonValueKind.Number && costNode.TryGetDecimal(out var amount) && amount >= 0
                ? amount : null;
            var estimated = cost.HasValue && session.TryGetProperty("costEstimated", out var estimateNode)
                && estimateNode.ValueKind == JsonValueKind.True;
            return new(new(status, DelegationActivity.String(session, "stopReason"),
                DelegationActivity.String(session, "title"), DelegationActivity.String(session, "userId"),
                DelegationActivity.String(session, "ownerAgentId"), confidential,
                DelegationActivity.String(session, "repositoryId"), depth, queueState, blocked, queueError,
                // What the session is doing, as RedCompute derives it (working, awaiting_answer,
                // background, idle). Nova reads it rather than re-deriving from tasks or questions.
                DelegationActivity.String(session, "workState"), cost, estimated,
                // The provider instance slug ("anthropic-direct", "codex-default"), the same slug the
                // model digest keys plan values on; the provider kind when no instance is recorded.
                DelegationActivity.String(session, "providerEntity") ?? DelegationActivity.String(session, "provider"),
                DelegationActivity.String(session, "qualityTier"), DelegationActivity.String(session, "model")));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { return new(null); }
    }

    public async Task<SessionRuntimeState?> GetSessionStateAsync(
        string sessionId, CancellationToken ct = default)
    {
        using var doc = await GetSessionRawAsync(sessionId, ct, tail: StatusProbeTail);
        if (doc == null
            || !doc.RootElement.TryGetProperty("session", out var session)
            || !session.TryGetProperty("status", out var status)
            || status.ValueKind != JsonValueKind.String)
            return null;
        var stopReason = session.TryGetProperty("stopReason", out var reason)
            && reason.ValueKind == JsonValueKind.String ? reason.GetString() : null;
        return new(status.GetString()!, stopReason);
    }

    public async Task<SessionSnapshot?> GetSessionAsync(
        string sessionId, CancellationToken ct = default, int? tail = null, ComputeProvenance? provenance = null)
    {
        using var doc = await GetSessionRawAsync(sessionId, ct, tail, provenance);
        if (doc == null) return null;

        string? status = null, stopReason = null, title = null;
        if (doc.RootElement.TryGetProperty("session", out var session))
        {
            if (session.TryGetProperty("status", out var st)) status = st.GetString();
            if (session.TryGetProperty("stopReason", out var sr)
                && sr.ValueKind == JsonValueKind.String) stopReason = sr.GetString();
            if (session.TryGetProperty("title", out var ti)) title = ti.GetString();
        }

        var messages = new List<SessionMessage>();
        if (doc.RootElement.TryGetProperty("messages", out var arr))
        {
            foreach (var el in arr.EnumerateArray())
            {
                messages.Add(ParseSessionMessage(el));
            }
        }

        var questions = doc.RootElement.TryGetProperty("pendingQuestions", out var pending)
            && pending.ValueKind == JsonValueKind.Array ? pending.Clone() : (JsonElement?)null;
        return new SessionSnapshot(status, stopReason, title, messages, questions)
        {
            HasPlaceholderTitle = session.ValueKind == JsonValueKind.Object && SessionPageInfo.IsPlaceholder(
                title, DelegationActivity.String(session, "titleSource"),
                DelegationActivity.String(session, "projectName"), DelegationActivity.String(session, "provider")),
        };
    }

    public async Task<InputAttachmentContent?> GetInputAttachmentAsync(
        string attachmentId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(attachmentId)) return null;
        using var request = new HttpRequestMessage(HttpMethod.Get,
            $"/ai-session/input-attachments/{Uri.EscapeDataString(attachmentId)}");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        if (!response.IsSuccessStatusCode) return null;

        var bytes = await response.Content.ReadAsByteArrayAsync(ct);
        if (bytes.Length == 0) return null;
        var mediaType = response.Content.Headers.ContentType?.MediaType ?? "application/octet-stream";
        return new InputAttachmentContent(bytes, mediaType);
    }

    /// <summary>
    /// Opens one payload-backed transcript output through the kernel-authenticated
    /// Compute gateway. The caller owns the returned response and must dispose it
    /// after streaming the body.
    /// </summary>
    public async Task<HttpResponseMessage> OpenTranscriptOutputAsync(
        string sessionId,
        long recordId,
        string? range = null,
        bool download = false,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            throw new ArgumentException("Session id is required", nameof(sessionId));
        if (recordId <= 0)
            throw new ArgumentOutOfRangeException(nameof(recordId));

        var path = $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/messages/{recordId}/output"
            + (download ? "?download=true" : "");
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        if (!string.IsNullOrWhiteSpace(range))
            request.Headers.TryAddWithoutValidation("Range", range);
        return await gateway.SendAsync(request, provenance: null, ct);
    }

    public async Task<SessionTranscriptPageResult> GetTranscriptPageAsync(
        string sessionId,
        int limit,
        string? before = null,
        string? after = null,
        CancellationToken ct = default, ComputeProvenance? provenance = null, bool compact = false,
        string? around = null)
    {
        if (new[] { before, after, around }.Count(value => !string.IsNullOrWhiteSpace(value)) > 1)
            throw new ArgumentException("before, after and around are mutually exclusive");

        var query = new List<string> { $"limit={Math.Clamp(limit, 1, 500)}" };
        if (!string.IsNullOrWhiteSpace(before))
            query.Add($"before={Uri.EscapeDataString(before)}");
        if (!string.IsNullOrWhiteSpace(after))
            query.Add($"after={Uri.EscapeDataString(after)}");
        if (!string.IsNullOrWhiteSpace(around))
            query.Add($"around={Uri.EscapeDataString(around)}");

        var route = compact ? "transcript-page/compact" : "transcript-page";
        var url = $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/{route}?{string.Join("&", query)}";
        using var timeout = compact ? CancellationTokenSource.CreateLinkedTokenSource(ct) : null;
        timeout?.CancelAfter(TimeSpan.FromSeconds(35));
        ct = timeout?.Token ?? ct;
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        using var response = await gateway.SendAsync(request, provenance, ct);
        if (compact)
        {
            try
            {
                await response.Content.LoadIntoBufferAsync(CompactPageByteLimit, ct);
            }
            catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConfigurationLimitExceeded)
            {
                return new(502, null, "{\"error\":\"invalid_transcript_page\"}", "application/json");
            }
        }
        var content = await response.Content.ReadAsStringAsync(ct);
        var contentType = response.Content.Headers.ContentType?.ToString() ?? "application/json";

        SessionTranscriptPage? page = null;
        if (response.IsSuccessStatusCode)
        {
            try
            {
                page = JsonSerializer.Deserialize<SessionTranscriptPage>(content, JsonOptions);
                if (page is null
                    || page.Session is null
                    || page.Page is null
                    || page.Messages is null
                    || string.IsNullOrWhiteSpace(page.Page.Epoch)
                    || !string.Equals(page.Session.Id, sessionId, StringComparison.Ordinal)
                    || page.Messages.Any(message => !string.IsNullOrWhiteSpace(message.SessionId)
                        && !string.Equals(message.SessionId, sessionId, StringComparison.Ordinal)))
                    page = null;
            }
            catch (JsonException)
            {
                // Keep the malformed upstream response available to the caller,
                // but never present it as a successful typed page.
            }
        }

        return new SessionTranscriptPageResult((int)response.StatusCode, page, content, contentType);
    }

    internal static string? ReadErrorCode(string content)
    {
        try
        {
            using var document = JsonDocument.Parse(content);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.String
                    ? error.GetString() : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    internal async Task<HttpResponseMessage> OpenToolFieldAsync(
        string sessionId, long recordId, string field, string epoch, string? range, bool download, CancellationToken ct)
    {
        var path = $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/messages/{recordId}/{field}?epoch={Uri.EscapeDataString(epoch)}"
            + (download ? "&download=true" : "");
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        if (range is not null)
            request.Headers.Range = System.Net.Http.Headers.RangeHeaderValue.Parse(range);
        return await gateway.SendAsync(request, provenance: null, ct);
    }

    /// <summary>One page of the job list over <c>[since, until)</c>, with the caller's derived identity.</summary>
    public async Task<ProxyResult> ListJobsAsync(
        DateTimeOffset since, DateTimeOffset until, int limit, int offset,
        string? capability = null, string? contextKind = null, string? status = null, CancellationToken ct = default)
    {
        var query = new List<string>
        {
            $"since={Uri.EscapeDataString(since.ToUniversalTime().ToString("O"))}",
            $"until={Uri.EscapeDataString(until.ToUniversalTime().ToString("O"))}",
            $"limit={limit}",
            $"offset={offset}",
        };
        if (!string.IsNullOrWhiteSpace(capability)) query.Add($"capability={Uri.EscapeDataString(capability)}");
        if (!string.IsNullOrWhiteSpace(contextKind)) query.Add($"contextKind={Uri.EscapeDataString(contextKind)}");
        if (!string.IsNullOrWhiteSpace(status)) query.Add($"status={Uri.EscapeDataString(status)}");
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/jobs?{string.Join("&", query)}");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    /// <summary>
    /// One page of the jobs created in a context (a discussion, a session) and queued in
    /// <c>[since, until)</c>. Every call is bounded below; <paramref name="until"/> may stay open.
    /// The caller's derived identity applies, and transport failures throw.
    /// </summary>
    public async Task<ProxyResult> ListContextJobsAsync(
        string contextKind, string contextId, DateTimeOffset since, DateTimeOffset? until,
        int limit, int offset, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(contextKind)) throw new ArgumentException("Context kind is required", nameof(contextKind));
        if (string.IsNullOrWhiteSpace(contextId)) throw new ArgumentException("Context id is required", nameof(contextId));
        var query = new List<string>
        {
            $"contextKind={Uri.EscapeDataString(contextKind)}",
            $"contextId={Uri.EscapeDataString(contextId)}",
            $"since={Uri.EscapeDataString(since.ToUniversalTime().ToString("O"))}",
        };
        if (until is { } end) query.Add($"until={Uri.EscapeDataString(end.ToUniversalTime().ToString("O"))}");
        query.Add($"limit={limit}");
        query.Add($"offset={offset}");
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/jobs?{string.Join("&", query)}");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    /// <summary>Asks RedCompute to cancel one job, as the caller. Its status and words come back as they are.</summary>
    public async Task<ProxyResult> CancelJobAsync(Guid jobId, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Delete, $"/jobs/{jobId:D}");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    private static readonly System.Text.RegularExpressions.Regex JobOutputPath = new(
        @"^/[a-z0-9][a-z0-9-]*/jobs/(?<job>[0-9a-fA-F-]{36})/output(?:\?[A-Za-z0-9=&%._-]*)?$",
        System.Text.RegularExpressions.RegexOptions.CultureInvariant | System.Text.RegularExpressions.RegexOptions.Compiled);

    /// <summary>
    /// Opens one job output named by the job's own record (<c>outputs[n].url</c>). Only a
    /// capability's output route of that same job is followed. The caller owns the response.
    /// </summary>
    public async Task<HttpResponseMessage> OpenJobOutputAsync(
        Guid jobId, string outputPath, string? range = null, CancellationToken ct = default)
    {
        var match = JobOutputPath.Match(outputPath ?? "");
        if (!match.Success || !Guid.TryParse(match.Groups["job"].Value, out var named) || named != jobId)
            throw new ArgumentException("Not an output route of this job", nameof(outputPath));
        using var request = new HttpRequestMessage(HttpMethod.Get, outputPath);
        if (!string.IsNullOrWhiteSpace(range))
            request.Headers.TryAddWithoutValidation("Range", range);
        return await gateway.SendAsync(request, provenance: null, ct);
    }

    /// <summary>One job's full record. Its result holds a session's last assistant text.</summary>
    public async Task<ProxyResult> GetJobAsync(Guid jobId, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/jobs/{jobId:D}");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    /// <summary>
    /// Reads the session's derived artifact list through the kernel-authenticated gateway, with the
    /// caller's derived identity like <see cref="GetTranscriptPageAsync"/>. Filters are forwarded
    /// verbatim so RedCompute stays the only place that validates them; transport failures throw.
    /// </summary>
    public async Task<ProxyResult> GetSessionArtifactsAsync(
        string sessionId,
        string? kinds = null,
        string? origins = null,
        string? sinceSequence = null,
        string? limit = null,
        string? cursor = null,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            throw new ArgumentException("Session id is required", nameof(sessionId));

        var query = new List<string>();
        void Add(string name, string? value)
        {
            if (!string.IsNullOrWhiteSpace(value))
                query.Add($"{name}={Uri.EscapeDataString(value)}");
        }
        Add("kinds", kinds);
        Add("origins", origins);
        Add("sinceSequence", sinceSequence);
        Add("limit", limit);
        Add("cursor", cursor);

        var url = $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/artifacts"
            + (query.Count > 0 ? $"?{string.Join("&", query)}" : "");
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    /// <summary>
    /// Reads what a person wrote in the session and how much followed each message, with the caller's
    /// derived identity like <see cref="GetSessionArtifactsAsync"/>; transport failures throw.
    /// </summary>
    public async Task<ProxyResult> GetSessionOutlineAsync(string sessionId, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get,
            $"/ai-session/sessions/{Uri.EscapeDataString(sessionId)}/outline");
        using var response = await gateway.SendAsync(request, provenance: null, ct);
        return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(ct),
            response.Content.Headers.ContentType?.ToString() ?? "application/json");
    }

    internal static SessionMessage ParseSessionMessage(JsonElement el) => new()
    {
        Id = el.TryGetProperty("id", out var id) && id.TryGetInt64(out var parsedId) ? parsedId : 0,
        SessionId = el.TryGetProperty("sessionId", out var sessionId) && sessionId.ValueKind == JsonValueKind.String
            ? sessionId.GetString()
            : null,
        Role = el.GetProperty("role").GetString() ?? "unknown",
        EventType = el.TryGetProperty("eventType", out var et) ? et.GetString() ?? "text" : "text",
        Content = el.TryGetProperty("content", out var c) ? c.GetString() : null,
        ToolName = el.TryGetProperty("toolName", out var toolName) && toolName.ValueKind == JsonValueKind.String
            ? toolName.GetString()
            : null,
        ToolInput = ReadStringOrJson(el, "toolInput"),
        ToolResult = ReadStringOrJson(el, "toolResult"),
        PayloadRef = el.TryGetProperty("payloadRef", out var payloadRef)
            && payloadRef.ValueKind == JsonValueKind.Object
                ? payloadRef.Clone()
                : null,
        ToolInputRef = ReadObject(el, "toolInputRef"),
        ToolResultRef = ReadObject(el, "toolResultRef"),
        ToolActivity = ReadObject(el, "toolActivity"),
        Phase = el.TryGetProperty("phase", out var phase) && phase.ValueKind == JsonValueKind.String
            ? phase.GetString()
            : null,
        MessageId = el.TryGetProperty("messageId", out var messageId) && messageId.ValueKind == JsonValueKind.String
            ? messageId.GetString()
            : null,
        ToolUseId = el.TryGetProperty("toolUseId", out var toolUseId) && toolUseId.ValueKind == JsonValueKind.String
            ? toolUseId.GetString()
            : null,
        Epoch = el.TryGetProperty("epoch", out var epoch) && epoch.ValueKind == JsonValueKind.String
            ? epoch.GetString()
            : null,
        Sequence = el.TryGetProperty("sequence", out var sequence) && sequence.TryGetInt64(out var parsedSequence)
            ? parsedSequence
            : null,
        Timestamp = el.TryGetProperty("timestamp", out var ts) ? ts.GetDateTimeOffset().UtcDateTime : DateTime.MinValue,
        RecordCreatedAt = el.TryGetProperty("recordCreatedAt", out var recordCreatedAt)
            && recordCreatedAt.ValueKind == JsonValueKind.String
            && recordCreatedAt.TryGetDateTimeOffset(out var parsedRecordCreatedAt)
                ? parsedRecordCreatedAt.ToUniversalTime()
                : null,
        MessageUid = el.TryGetProperty("messageUid", out var uid) && uid.ValueKind == JsonValueKind.String
            ? uid.GetString()
            : null,
        TurnId = el.TryGetProperty("turnId", out var turnId) && turnId.ValueKind == JsonValueKind.String
            ? turnId.GetString()
            : null,
        ParentToolUseId = el.TryGetProperty("parentToolUseId", out var parentToolUseId)
            && parentToolUseId.ValueKind == JsonValueKind.String ? parentToolUseId.GetString() : null,
        AttachmentsJson = el.TryGetProperty("attachmentsJson", out var attachmentsJson)
            && attachmentsJson.ValueKind == JsonValueKind.String
                ? attachmentsJson.GetString()
                : null,
    };

    private static JsonElement? ReadObject(JsonElement parent, string propertyName)
        => parent.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.Object
            ? value.Clone()
            : null;

    private static string? ReadStringOrJson(JsonElement parent, string propertyName)
    {
        if (!parent.TryGetProperty(propertyName, out var value)
            || value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;

        return value.ValueKind == JsonValueKind.String ? value.GetString() : value.GetRawText();
    }

    public sealed record SessionListEntry(
        string Id,
        string Status,
        int MessageCount,
        string? StopReason = null);

    public async Task<List<SessionListEntry>?> GetSessionsAsync(int? limit = null, CancellationToken ct = default)
    {
        try
        {
            var url = limit is { } l ? $"/ai-session/sessions?limit={l}" : "/ai-session/sessions";
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            using var response = await gateway.SendAsync(request, provenance: null, ct);
            if (!response.IsSuccessStatusCode) return null;
            return await response.Content.ReadFromJsonAsync<List<SessionListEntry>>(JsonOptions, ct);
        }
        catch
        {
            return null;
        }
    }
}

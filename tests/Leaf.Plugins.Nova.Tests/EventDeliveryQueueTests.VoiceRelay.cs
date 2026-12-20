using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed partial class EventDeliveryQueueTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Voice_wake_refuses_existing_device_and_room_calls_without_replacing_them(bool roomCall)
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "wake-owner";
        var discussion = fixture.World.Discussion();
        var started = await fixture.Voice.StartAsync(discussion, roomCall ? "" : "fixture", CancellationToken.None,
            null, new("voice-pipeline", null, "fixture"), roomCall: roomCall);
        Assert.Equal(200, started.StatusCode);
        Assert.Equal(roomCall, fixture.AdmissionRequest.TryGetProperty("roomAgentName", out _));
        var paths = fixture.World.Gateway.Paths.ToArray();
        await using var app = BuildVoiceRoutes(fixture);
        var request = new { offerSdp = "wake offer", selection = new { provider = "voice-pipeline" } };

        var conflict = await VoiceRequestAsync(app, discussion.Id, "voice-sessions/wake", "wake-owner", request);
        Assert.Equal(409, conflict.Status);
        Assert.Equal("voice_call_active", JsonSerializer.Deserialize<JsonElement>(conflict.Body).GetProperty("error").GetString());
        Assert.Contains("no-store", conflict.Cache);

        Assert.Equal(403, (await VoiceRequestAsync(app, discussion.Id, "voice-sessions/wake", "someone-else", request)).Status);
        fixture.World.Entity.Data["confidential"] = true;
        Assert.Equal(404, (await VoiceRequestAsync(app, discussion.Id, "voice-sessions/wake", "someone-else", request)).Status);
        Assert.Equal(paths, fixture.World.Gateway.Paths.ToArray());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("openai-live")]
    public async Task Voice_wake_requires_explicit_leaf_voice(string? provider)
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "wake-owner";
        await using var app = BuildVoiceRoutes(fixture);
        var result = await VoiceRequestAsync(app, fixture.World.Discussion().Id, "voice-sessions/wake", "wake-owner",
            new { offerSdp = "fixture", selection = new { provider } });
        Assert.Equal(422, result.Status);
        Assert.Empty(fixture.World.Gateway.Paths);
    }

    [Theory]
    [InlineData("status", "archived")]
    [InlineData("owner_plugin", "b226d917-e04f-4614-96d4-27274784020e")]
    public async Task Direct_wake_cannot_start_a_call_in_a_read_only_discussion(string field, string value)
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "wake-owner";
        fixture.World.Entity.Data[field] = value;
        await using var app = BuildVoiceRoutes(fixture);
        var result = await VoiceRequestAsync(app, fixture.World.Discussion().Id, "voice-sessions/wake", "wake-owner",
            new { offerSdp = "fixture", selection = new { provider = "voice-pipeline" } });
        Assert.Equal(409, result.Status);
        Assert.Equal("discussion_read_only", JsonSerializer.Deserialize<JsonElement>(result.Body).GetProperty("error").GetString());
        Assert.Empty(fixture.World.Gateway.Paths);
    }

    [Fact]
    public async Task Voice_wake_starts_device_call_and_ordinary_start_can_reconnect()
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "wake-owner";
        await using var app = BuildVoiceRoutes(fixture);
        var id = fixture.World.Discussion().Id;

        var started = await VoiceRequestAsync(app, id, "voice-sessions/wake", "wake-owner",
            new { offerSdp = "wake offer", selection = new { provider = "voice-pipeline", voice = "fixture" } });
        Assert.Equal(200, started.Status);
        Assert.Equal("vs_1", JsonSerializer.Deserialize<JsonElement>(started.Body).GetProperty("id").GetString());
        Assert.Equal("voice-pipeline", fixture.AdmissionRequest.GetProperty("provider").GetString());
        Assert.Equal("wake offer", fixture.AdmissionRequest.GetProperty("offerSdp").GetString());
        Assert.False(fixture.AdmissionRequest.TryGetProperty("roomAgentName", out _));
        Assert.Single(fixture.World.Gateway.Paths, path => path == "/voice-session/sessions");

        var replacement = await VoiceRequestAsync(app, id, "voice-sessions", "wake-owner", new { offerSdp = "manual offer" });
        Assert.Equal(200, replacement.Status);
        Assert.Equal("vs_2", JsonSerializer.Deserialize<JsonElement>(replacement.Body).GetProperty("id").GetString());
        Assert.Equal("manual offer", fixture.AdmissionRequest.GetProperty("offerSdp").GetString());
        Assert.Equal(new[] { "/voice-session/sessions", "/voice-session/sessions/vs_1/close", "/voice-session/sessions" },
            fixture.World.Gateway.Paths.Where(path => path == "/voice-session/sessions" || path.EndsWith("/close")));
    }

    [Fact]
    public async Task Voice_relay_http_preflight_and_ticket_validation_preserve_the_current_call()
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "relay-owner";
        await fixture.StartAsync();
        await using var app = BuildVoiceRoutes(fixture);
        var original = fixture.World.Gateway.HandleRequest!;
        ComputeProvenance? preflightIdentity = null;
        ComputeProvenance? admissionIdentity = null;
        var alternatePortRequests = new List<bool?>();
        var relayExpiry = DateTimeOffset.UtcNow.AddMinutes(-1);
        fixture.World.Gateway.HandleRequest = async (request, provenance, ct) =>
        {
            switch (request.RequestUri!.OriginalString)
            {
                case "/voice-session/options":
                    return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { defaultProvider = "voice-pipeline" }) };
                case "/voice-session/relay-credentials":
                    preflightIdentity = provenance;
                    var body = await request.Content!.ReadFromJsonAsync<JsonElement>(ct);
                    Assert.Equal(fixture.World.Discussion().Id, body.GetProperty("discussionId").GetString());
                    Assert.Equal("voice-pipeline", body.GetProperty("provider").GetString());
                    alternatePortRequests.Add(body.TryGetProperty("supportsAlternateTurnPorts", out var capability)
                        ? capability.GetBoolean()
                        : null);
                    return new(HttpStatusCode.OK) { Content = JsonContent.Create(new
                    {
                        relayTicket = "compute-ticket",
                        expiresAt = relayExpiry,
                        iceServers = new[] { new { urls = new[] { "turn:fixture.invalid" }, username = "fixture", credential = "mock" } },
                    }) };
                case "/voice-session/sessions":
                    admissionIdentity = provenance;
                    break;
            }
            return await original(request, provenance, ct);
        };

        var discussionId = fixture.World.Discussion().Id;
        var denied = await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "someone-else", new { });
        Assert.Equal(403, denied.Status);
        var unauthorized = await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "local-user", new { });
        Assert.Equal(403, unauthorized.Status);
        fixture.World.Entity.Data["confidential"] = true;
        Assert.Equal(404, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "someone-else", new { })).Status);
        fixture.World.Entity.Data["status"] = "archived";
        Assert.Equal(409, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner", new { })).Status);
        fixture.World.Entity.Data["status"] = "idle";
        fixture.World.Entity.Data["owner_plugin"] = Guid.NewGuid().ToString();
        Assert.Equal(409, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner", new { })).Status);
        fixture.World.Entity.Data.Remove("owner_plugin");
        Assert.Null(preflightIdentity);

        Assert.Equal(502, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner", new { })).Status);
        relayExpiry = DateTimeOffset.UtcNow.AddMinutes(1);
        Assert.Equal(200, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner", new { })).Status);
        Assert.Equal(200, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { supportsAlternateTurnPorts = false })).Status);
        var issued = await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { supportsAlternateTurnPorts = true });
        Assert.Equal(200, issued.Status);
        Assert.Equal(new bool?[] { null, null, false, true }, alternatePortRequests);
        Assert.Contains("no-store", issued.Cache);
        var ticket = JsonDocument.Parse(issued.Body).RootElement.GetProperty("relayTicket").GetString();
        Assert.NotEqual("compute-ticket", ticket);
        Assert.Equal("relay-owner", preflightIdentity!.OnBehalfOf.Id);
        Assert.Equal(fixture.World.Store.AgentId.ToString(), preflightIdentity.Actor.EntityId);
        Assert.Contains(preflightIdentity.Context, item => item.Kind == "discussion" && item.Id == discussionId);
        Assert.Equal(422, (await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", relayTicket = Guid.NewGuid().ToString("N") })).Status);
        Assert.Equal(422, (await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", relayTicket = ticket, selection = new { provider = "openai-live" } })).Status);
        fixture.World.Store.CreateDiscussion("Other discussion", fixture.World.Store.AgentId.ToString(), new JsonObject
        {
            ["discussion_id"] = "other123", ["app"] = "nova", ["type"] = "chat", ["owner_id"] = "relay-owner",
        });
        Assert.Equal(422, (await VoiceRequestAsync(app, "other123", "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", relayTicket = ticket })).Status);
        var wake = await VoiceRequestAsync(app, discussionId, "voice-sessions/wake", "relay-owner",
            new { offerSdp = "fixture", relayTicket = ticket, selection = new { provider = "voice-pipeline" } });
        Assert.Equal(409, wake.Status);
        Assert.Equal("voice_call_active", JsonSerializer.Deserialize<JsonElement>(wake.Body).GetProperty("error").GetString());
        Assert.DoesNotContain(fixture.World.Gateway.Paths, path => path.EndsWith("/close"));
        Assert.Null(admissionIdentity);

        var admitted = await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", relayTicket = ticket });
        Assert.Equal(200, admitted.Status);
        Assert.Equal("compute-ticket", fixture.AdmissionRequest.GetProperty("relayTicket").GetString());
        Assert.False(fixture.AdmissionRequest.TryGetProperty("supportsAlternateTurnPorts", out _));
        Assert.Equal(preflightIdentity.Actor, admissionIdentity!.Actor);
        Assert.Equal(preflightIdentity.OnBehalfOf, admissionIdentity.OnBehalfOf);
        Assert.Contains(admissionIdentity.Context, item => item.Kind == "discussion" && item.Id == discussionId);
        Assert.Equal(422, (await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", relayTicket = ticket })).Status);
        Assert.Single(fixture.World.Gateway.Paths, path => path.EndsWith("/close"));
    }

    [Theory]
    [InlineData("openai-live", 200)]
    [InlineData("voice-pipeline", 503)]
    public async Task Voice_relay_http_works_with_older_compute(string provider, int expected)
    {
        using var fixture = new VoiceFixture(provider: provider);
        fixture.World.Entity.Data["owner_id"] = "relay-owner";
        await using var app = BuildVoiceRoutes(fixture);
        fixture.World.Gateway.HandleRequest = (_, _, _) => Task.FromResult<HttpResponseMessage?>(
            new(HttpStatusCode.NotFound) { Content = new StringContent("upstream private detail") });
        var result = await VoiceRequestAsync(app, fixture.World.Discussion().Id, "voice-relay-credentials", "relay-owner",
            new { selection = new { provider, voice = "fixture" } });
        Assert.Equal(expected, result.Status);
        Assert.Contains("no-store", result.Cache);
        Assert.DoesNotContain("upstream private detail", result.Body);
        Assert.DoesNotContain("relayTicket", result.Body);
        Assert.Equal(provider == "voice-pipeline" ? new[] { "/voice-session/relay-credentials" } : [],
            fixture.World.Gateway.Paths.ToArray());
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task Voice_http_legacy_admission_keeps_existing_caller_and_discussion_scope(bool archived, bool foreign)
    {
        using var fixture = new VoiceFixture(provider: "openai-live");
        fixture.World.Entity.Data["owner_id"] = "relay-owner";
        if (archived) fixture.World.Entity.Data["status"] = "archived";
        if (foreign) fixture.World.Entity.Data["owner_plugin"] = Guid.NewGuid().ToString();
        await using var app = BuildVoiceRoutes(fixture);
        var discussionId = fixture.World.Discussion().Id;
        var agentExecution = new[]
        {
            new Claim("token_use", "execution"),
            new Claim("execution_identity", JsonSerializer.Serialize(new
            {
                app = new { id = "nova" },
                actor = new { kind = "agent", id = fixture.World.Store.AgentId },
                beneficiary = new { kind = "user", id = "relay-owner" },
                context = new[] { new { kind = "discussion", id = discussionId } },
            })),
        };
        var selection = new { provider = "openai-live", voice = "fixture" };
        var rejected = await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", selection, relayTicket = Guid.NewGuid().ToString("N") }, agentExecution);
        Assert.Equal(403, rejected.Status);
        Assert.Empty(fixture.World.Gateway.Paths);
        if (archived || foreign)
        {
            var readOnly = await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
                new { offerSdp = "fixture", selection, relayTicket = Guid.NewGuid().ToString("N") });
            Assert.Equal(409, readOnly.Status);
            Assert.Empty(fixture.World.Gateway.Paths);
        }

        var admitted = await VoiceRequestAsync(app, discussionId, "voice-sessions", "relay-owner",
            new { offerSdp = "fixture", selection }, agentExecution);
        Assert.Equal(200, admitted.Status);
        Assert.Equal("openai-live", fixture.AdmissionRequest.GetProperty("provider").GetString());
        Assert.False(fixture.AdmissionRequest.TryGetProperty("relayTicket", out _));
    }

    [Fact]
    public async Task Voice_relay_accepts_a_nova_token_minted_by_its_shell_service_on_home()
    {
        using var fixture = new VoiceFixture();
        fixture.World.Entity.Data["owner_id"] = "relay-owner";
        await fixture.StartAsync();
        var log = new CapturedLog();
        await using var app = BuildVoiceRoutes(fixture, log);
        var original = fixture.World.Gateway.HandleRequest!;
        fixture.World.Gateway.HandleRequest = async (request, provenance, ct) => request.RequestUri!.OriginalString switch
        {
            "/voice-session/options" => new(HttpStatusCode.OK) { Content = JsonContent.Create(new { defaultProvider = "voice-pipeline" }) },
            "/voice-session/relay-credentials" => new(HttpStatusCode.OK) { Content = JsonContent.Create(new
            {
                relayTicket = "compute-ticket",
                expiresAt = DateTimeOffset.UtcNow.AddMinutes(1),
                iceServers = new[] { new { urls = new[] { "turn:fixture.invalid" }, username = "fixture", credential = "mock" } },
            }) },
            _ => await original(request, provenance, ct),
        };
        var discussionId = fixture.World.Discussion().Id;
        Claim[] Browser(string app, string route, string? name) =>
        [
            new("token_use", "execution"),
            new("execution_identity", JsonSerializer.Serialize(new
            {
                app = new { id = app },
                actor = new { kind = "app", id = app },
                beneficiary = new { kind = "user", id = "relay-owner" },
                context = new[] { new { kind = "browser", name, route } },
            })),
        ];

        var home = await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { }, Browser("nova", "/apps/home", "shell-service"));
        Assert.Equal(200, home.Status);
        Assert.Equal(200, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { }, Browser("nova", $"/apps/nova/chat/{discussionId}", null))).Status);
        Assert.Empty(log.Lines);

        var unmarked = await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { }, Browser("nova", "/apps/home", null));
        Assert.Equal(403, unmarked.Status);
        Assert.Equal("voice_call_forbidden", JsonSerializer.Deserialize<JsonElement>(unmarked.Body).GetProperty("error").GetString());
        Assert.Equal(403, (await VoiceRequestAsync(app, discussionId, "voice-relay-credentials", "relay-owner",
            new { }, Browser("codered", "/apps/home", "shell-service"))).Status);
        Assert.Collection(log.Lines,
            line => Assert.Contains("not_nova_surface (browser check not_nova_surface, app nova, route /apps/home, shell-service False", line),
            line => Assert.Contains("not_nova_app (browser check not_nova_app, app codered, route /apps/home, shell-service False", line));
        Assert.DoesNotContain(log.Lines, line => line.Contains("execution_identity") || line.Contains("relay-owner"));
    }

    private sealed class CapturedLog : ILoggerProvider, ILogger
    {
        public List<string> Lines { get; } = [];
        public ILogger CreateLogger(string categoryName) => categoryName == "Nova.VoiceAccess" ? this : NullLogger.Instance;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (Lines) Lines.Add(formatter(state, exception));
        }
        public void Dispose() { }
    }

    private static WebApplication BuildVoiceRoutes(VoiceFixture fixture, ILoggerProvider? log = null)
    {
        var builder = WebApplication.CreateSlimBuilder();
        if (log is not null) builder.Logging.AddProvider(log);
        builder.Services.AddAuthentication("fixture").AddCookie("fixture", options =>
        {
            options.Events.OnRedirectToAccessDenied = context =>
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                return Task.CompletedTask;
            };
        });
        builder.Services.AddSingleton(fixture.World.Discussions);
        builder.Services.AddSingleton(fixture.Voice);
        builder.Services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, fixture.World.Store);
        var app = builder.Build();
        VoiceSessionEndpoints.Map(app.MapGroup("/api/apps/nova"));
        return app;
    }

    private static async Task<(int Status, string Cache, string Body)> VoiceRequestAsync(
        WebApplication app, string id, string operation, string subject, object body, Claim[]? claims = null)
    {
        var endpoint = ((IEndpointRouteBuilder)app).DataSources.SelectMany(source => source.Endpoints)
            .OfType<RouteEndpoint>().Single(route => route.RoutePattern.RawText == $"/api/apps/nova/discussions/{{id}}/{operation}");
        using var scope = app.Services.CreateScope();
        using var request = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(body));
        using var response = new MemoryStream();
        var context = new DefaultHttpContext
        {
            RequestServices = scope.ServiceProvider,
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", subject), .. claims ?? []], "fixture")),
        };
        context.Request.RouteValues["id"] = id;
        context.Request.Method = "POST";
        context.Request.ContentType = "application/json";
        context.Request.Body = request;
        context.Response.Body = response;
        await endpoint.RequestDelegate!(context);
        return (context.Response.StatusCode, context.Response.Headers.CacheControl.ToString(),
            System.Text.Encoding.UTF8.GetString(response.ToArray()));
    }
}

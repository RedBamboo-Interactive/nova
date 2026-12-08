using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Leaf.Sdk.Services;
using Microsoft.Extensions.DependencyInjection;

namespace Leaf.Plugins.Nova.Endpoints;

public static class VoiceSessionEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/discussions/{id}/voice-options", async (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var result = await voice.GetOptionsAsync(discussion, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Lists call providers, speech providers and voice choices for one discussion.");

        group.MapPut("/discussions/{id}/voice-preferences/{scope}", async (string id, string scope,
            HttpContext ctx, DiscussionStore store, [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities) =>
        {
            NoStore(ctx);
            var ct = ctx.RequestAborted;
            var discussion = await store.GetAsync(id, ct);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (DiscussionMutationPolicy.RejectSend(discussion) || DiscussionApplicationOwner.IsForeign(discussion))
                return Results.Conflict(new { error = "discussion_read_only" });
            if (!DiscussionAccessPolicy.IsPersonAtBrowser(ctx.User) && !DiscussionAccessPolicy.IsExplicitHuman(ctx.User))
                return Results.Forbid();

            VoicePreferences? preferences;
            try { preferences = await ctx.Request.ReadFromJsonAsync<VoicePreferences>(ct); }
            catch (JsonException) { return Results.BadRequest(new { error = "invalid_voice_preferences" }); }
            if (preferences is not { IsValid: true })
                return Results.UnprocessableEntity(new { error = "invalid_voice_preferences", message = "Choose a valid language, provider and voice." });

            if (scope == "discussion")
                await store.PatchAsync(discussion.EntityId, preferences.Patch(), ct: ct);
            else if (scope == "agent")
            {
                var agent = await VoicePreferences.FindAgentAsync(entities, discussion.AgentId, ct);
                if (agent is not { TypeSlug: "agent" }) return Results.NotFound();
                var subject = ctx.User.FindFirst("sub")?.Value;
                if (!DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(ctx.User)
                    && (string.IsNullOrEmpty(subject) || !string.Equals(agent.CreatedBy, subject, StringComparison.OrdinalIgnoreCase)))
                    return Results.Forbid();
                await entities.PatchAsync(agent.Id, preferences.Patch(), ct: ct);
            }
            else return Results.NotFound();

            return Results.Json(preferences);
        }).WithSummary("Saves independent discussion Voice choices or the linked Agent defaults.");

        group.MapPost("/discussions/{id}/voice-sessions", async (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            JsonElement body;
            try { body = await ctx.Request.ReadFromJsonAsync<JsonElement>(ctx.RequestAborted); }
            catch { return Results.BadRequest(new { error = "invalid_body" }); }
            var offerSdp = String(body, "offerSdp");
            if (string.IsNullOrWhiteSpace(offerSdp) || offerSdp.Length > 256_000)
                return Results.BadRequest(new { error = "invalid_sdp", message = "A valid SDP offer is required" });
            var selection = new VoiceCallSelection(null, null, null);
            if (body.ValueKind == JsonValueKind.Object && body.TryGetProperty("selection", out var requested))
            {
                if (requested.ValueKind != JsonValueKind.Object)
                    return Results.BadRequest(new { error = "invalid_voice_selection", message = "Call settings must be an object" });
                selection = new(String(requested, "provider"), String(requested, "speechProvider"), String(requested, "voice"));
            }
            if (!selection.IsValid)
                return Results.UnprocessableEntity(new { error = "invalid_voice_selection", message = "Select a valid provider and voice" });
            var result = await voice.StartAsync(discussion, offerSdp, ctx.RequestAborted,
                NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId), selection);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        })
            .WithSummary("Starts a voice session with a WebRTC offer. An optional selection object specifies provider, speechProvider and voice for this call.");

        group.MapGet("/discussions/{id}/voice-sessions/{voiceSessionId}", async (string id,
            string voiceSessionId, HttpContext ctx, DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var result = await voice.GetAsync(discussion, voiceSessionId, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        })
            .WithSummary("Returns the state of one voice session of a discussion.");

        group.MapPost("/discussions/{id}/voice-sessions/{voiceSessionId}/voice", async (string id,
            string voiceSessionId, HttpContext ctx, DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            JsonElement body;
            try { body = await ctx.Request.ReadFromJsonAsync<JsonElement>(ctx.RequestAborted); }
            catch { return Results.BadRequest(new { error = "invalid_body" }); }
            var voiceId = String(body, "voice");
            if (!VoiceCallSelection.ValidId(voiceId))
                return Results.UnprocessableEntity(new { error = "invalid_voice", message = "Select a valid voice ID" });
            var result = await voice.SetNextVoiceAsync(discussion, voiceSessionId, voiceId!, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Updates the voice for subsequent replies of one pipeline call.");

        group.MapPost("/discussions/{id}/voice-sessions/{voiceSessionId}/close", async (string id,
            string voiceSessionId, HttpContext ctx, DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var result = await voice.CloseAsync(discussion, voiceSessionId, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        })
            .WithSummary("Closes one voice session of a discussion.");

        group.MapPost("/callbacks/voice-session", async (HttpContext ctx, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var ip = ctx.Connection.RemoteIpAddress;
            if (ip is null || !System.Net.IPAddress.IsLoopback(ip))
                return Results.Json(new { error = "Local callers only" }, statusCode: 403);
            JsonElement body;
            try { body = await ctx.Request.ReadFromJsonAsync<JsonElement>(ctx.RequestAborted); }
            catch { return Results.BadRequest(new { error = "invalid_body" }); }
            return await voice.HandleCallbackAsync(body, ctx.RequestAborted)
                ? Results.Ok(new { handled = true })
                : Results.BadRequest(new { error = "invalid_voice_event" });
        })
            .WithSummary("Voice backend webhook delivering a voice session event for Nova to handle. Loopback callers only and not meant for Agents; the body is the voice event.");
    }

    private static string? String(JsonElement element, string name)
        => element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value)
            && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static IResult AccessDenied(DiscussionRead discussion)
        => discussion.Confidential ? Results.NotFound() : Results.Forbid();

    private static void NoStore(HttpContext context)
    {
        context.Response.Headers.CacheControl = "private, no-store";
        context.Response.Headers.Pragma = "no-cache";
    }
}

using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using System.Text.Json.Nodes;

namespace Leaf.Plugins.Nova.Endpoints;

public static partial class VoiceSessionEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        MapRooms(group);
        group.MapGet("/discussions/{id}/voice-options", async (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var result = await voice.GetOptionsAsync(discussion, ctx.User.FindFirst("sub")?.Value, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Lists call providers, voices, discussion quality and supported Talk quality choices.");

        group.MapGet("/voice-settings", async (HttpContext ctx, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            if (VoiceSettingsStore.Account(ctx) is not { } owner) return Results.Forbid();
            var result = await voice.GetSettingsOptionsAsync(owner, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Reads the signed-in account's Voice settings and supported choices.");

        group.MapPut("/voice-settings", async (HttpContext ctx, VoiceSettingsStore settings) =>
        {
            NoStore(ctx);
            if (VoiceSettingsStore.Account(ctx) is not { } owner
                || (!DiscussionAccessPolicy.IsPersonAtBrowser(ctx.User) && !DiscussionAccessPolicy.IsExplicitHuman(ctx.User)))
                return Results.Forbid();

            JsonObject? patch;
            try { patch = await ctx.Request.ReadFromJsonAsync<JsonObject>(ctx.RequestAborted); }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException)
            { return Results.BadRequest(new { error = "invalid_voice_settings" }); }

            var updated = patch is null ? null : await settings.SaveAsync(owner, patch, ctx.RequestAborted);
            return updated is null
                ? Results.UnprocessableEntity(new { error = "invalid_voice_settings", message = "Choose valid Voice settings." })
                : Results.Json(updated);
        }).WithSummary("Updates the changed fields in the signed-in account's Voice settings.");

        group.MapPut("/discussions/{id}/voice-preferences/{scope}", async (string id, string scope,
            HttpContext ctx, DiscussionStore store) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            if (scope is not ("agent" or "discussion")) return Results.NotFound();
            return Results.Conflict(new
            {
                error = "voice_settings_moved",
                message = "Voice settings now apply across discussions. Reload to edit them.",
            });
        }).WithSummary("Notifies older clients that Voice settings have moved to the account.");

        group.MapPost("/discussions/{id}/voice-relay-credentials", async (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var ct = ctx.RequestAborted;
            var discussion = await store.GetAsync(id, ct);
            if (RelayAccessDenied(discussion, ctx) is { } denied) return denied;
            JsonElement body;
            try { body = await ctx.Request.ReadFromJsonAsync<JsonElement>(ct); }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException)
            { return Results.BadRequest(new { error = "invalid_body" }); }
            if (ReadSelection(body, out var selection, strict: true) is { } invalid) return invalid;
            bool? supportsAlternateTurnPorts = null;
            if (body.TryGetProperty("supportsAlternateTurnPorts", out var capability))
            {
                if (capability.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    return Results.BadRequest(new { error = "invalid_body" });
                supportsAlternateTurnPorts = capability.GetBoolean();
            }
            var result = await voice.PreflightRelayAsync(discussion!, selection, supportsAlternateTurnPorts, ctx.User.FindFirst("sub")!.Value,
                NovaComputeProvenance.RequestCause(ctx, discussion!.OwnerId), ct);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Prepares remote Voice Pipeline relay credentials for an authorized discussion call.")
            .WithDescription("Returns temporary ICE servers and a Nova relay ticket for the next call. A direct provider returns its provider ID.");

        group.MapPost("/discussions/{id}/voice-sessions", (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
            StartDeviceCallAsync(id, ctx, store, voice, wake: false))
            .WithSummary("Starts a voice session with a WebRTC offer.")
            .WithDescription("An optional selection object specifies provider, speechProvider and voice. A relay call supplies the one-use relayTicket from preflight.");

        group.MapPost("/discussions/{id}/voice-sessions/wake", (string id, HttpContext ctx,
            DiscussionStore store, VoiceSessionService voice) =>
            StartDeviceCallAsync(id, ctx, store, voice, wake: true))
            .WithSummary("Starts a Leaf Voice session from a wake trigger when the discussion has no active call.")
            .WithDescription("Uses the device voice session request with selection.provider set to voice-pipeline.");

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

        group.MapGet("/discussions/{id}/voice-sessions/{voiceSessionId}/activity", async (string id,
            string voiceSessionId, HttpContext ctx, DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var result = await voice.GetActivityAsync(discussion, voiceSessionId, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Reads authorized tool and written activity correlated to one current voice call.");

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

        group.MapPost("/discussions/{id}/voice-sessions/{voiceSessionId}/settings", async (string id,
            string voiceSessionId, HttpContext ctx, DiscussionStore store, VoiceSessionService voice) =>
        {
            NoStore(ctx);
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null) return Results.NotFound();
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
            var subject = ctx.User.FindFirst("sub")?.Value;
            if (subject is null) return Results.NotFound();
            JsonElement body;
            try { body = await ctx.Request.ReadFromJsonAsync<JsonElement>(ctx.RequestAborted); }
            catch (JsonException) { return Results.BadRequest(new { error = "invalid_body" }); }
            if (body.ValueKind != JsonValueKind.Object) return Results.BadRequest(new { error = "invalid_body" });
            object update = body;
            var requestedAvatar = String(body, "avatarMode");
            var avatar = VoicePreferences.NormalizeAvatarMode(requestedAvatar);
            if (avatar != requestedAvatar)
            {
                var normalized = JsonNode.Parse(body.GetRawText())!.AsObject();
                normalized["avatarMode"] = avatar;
                update = normalized;
            }
            var result = await voice.SetCallSettingsAsync(discussion, voiceSessionId, subject, update, ctx.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Updates supported speech and avatar settings on the caller's exact active Voice session.");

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

    private static async Task<IResult> StartDeviceCallAsync(string id, HttpContext ctx,
        DiscussionStore store, VoiceSessionService voice, bool wake)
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
        var ticket = String(body, "relayTicket");
        var hasTicket = body.TryGetProperty("relayTicket", out _);
        if (hasTicket)
        {
            if (RelayAccessDenied(discussion, ctx) is { } denied) return denied;
            if (!Guid.TryParseExact(ticket, "N", out _))
                return Results.UnprocessableEntity(new { error = "invalid_relay_ticket", message = "Request fresh relay credentials and try again." });
        }
        if (ReadSelection(body, out var selection, strict: hasTicket) is { } invalid) return invalid;
        var result = await voice.StartAsync(discussion, offerSdp, ctx.RequestAborted,
            NovaComputeProvenance.RequestCause(ctx, discussion.OwnerId), selection, ticket, ctx.User.FindFirst("sub")?.Value,
            VoicePreferences.NormalizeAvatarMode(String(body, "avatarMode")), wake: wake);
        return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
    }

    private static string? String(JsonElement element, string name)
        => element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value)
            && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static IResult? RelayAccessDenied(DiscussionRead? discussion, HttpContext ctx)
    {
        if (discussion is null) return Results.NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return CallForbidden(discussion, ctx, "cannot_read");
        var subject = ctx.User.FindFirst("sub")?.Value;
        var refusal = ctx.User.Identity?.IsAuthenticated != true || string.IsNullOrWhiteSpace(subject) ? "unauthenticated"
            : subject.Equals(OwnerScope.LocalUser, StringComparison.OrdinalIgnoreCase) ? "local_user"
            : subject.Equals("system", StringComparison.OrdinalIgnoreCase) ? "system_subject"
            : subject.StartsWith("service:", StringComparison.OrdinalIgnoreCase) ? "service_subject"
            : DiscussionAccessPolicy.IsExplicitHuman(ctx.User) ? null
            : DiscussionAccessPolicy.CheckNovaBrowser(ctx.User, discussion.Id).Refusal;
        if (refusal is not null) return CallForbidden(discussion, ctx, refusal);
        if (DiscussionMutationPolicy.RejectSend(discussion) || DiscussionApplicationOwner.IsForeign(discussion))
            return Results.Conflict(new { error = "discussion_read_only" });
        return null;
    }

    private static IResult CallForbidden(DiscussionRead discussion, HttpContext ctx, string reason)
    {
        // A refused call otherwise leaves nothing in the log. Attribution only, never the token.
        var browser = DiscussionAccessPolicy.CheckNovaBrowser(ctx.User, discussion.Id);
        ctx.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("Nova.VoiceAccess").LogWarning(
            "Refused a Leaf Voice call for discussion {DiscussionId}: {Reason} (browser check {BrowserRefusal}, app {AppId}, route {BrowserRoute}, shell-service {ShellService}, {Path})",
            discussion.Id, reason, browser.Refusal ?? "passed", browser.AppId ?? "none", browser.BrowserRoute ?? "none",
            browser.ShellService, ctx.Request.Path.Value);
        return discussion.Confidential
            ? Results.NotFound()
            : Results.Json(new { error = "voice_call_forbidden", message = "You cannot start a voice call in this discussion." }, statusCode: 403);
    }

    private static IResult? ReadSelection(JsonElement body, out VoiceCallSelection selection, bool strict)
    {
        selection = new(null, null, null);
        if (body.ValueKind != JsonValueKind.Object) return Results.BadRequest(new { error = "invalid_body" });
        if (!body.TryGetProperty("selection", out var requested)) return null;
        if (requested.ValueKind != JsonValueKind.Object)
            return Results.BadRequest(new { error = "invalid_voice_selection", message = "Call settings must be an object" });
        if (strict)
        {
            foreach (var field in new[] { "provider", "speechProvider", "voice" })
                if (requested.TryGetProperty(field, out var value)
                    && value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null))
                    return InvalidSelection();
        }
        selection = new(String(requested, "provider"), String(requested, "speechProvider"), String(requested, "voice"));
        return selection.IsValid ? null : InvalidSelection();
    }

    private static IResult InvalidSelection() => Results.UnprocessableEntity(
        new { error = "invalid_voice_selection", message = "Select a valid provider and voice" });

    private static IResult AccessDenied(DiscussionRead discussion)
        => discussion.Confidential ? Results.NotFound() : Results.Forbid();

    private static void NoStore(HttpContext context)
    {
        context.Response.Headers.CacheControl = "private, no-store";
        context.Response.Headers.Pragma = "no-cache";
    }
}

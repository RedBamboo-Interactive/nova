using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Leaf.Plugins.Nova.Endpoints;

public static class VoiceVisualEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/voice-visuals", async (HttpContext ctx, VoiceVisualRenderer renderer) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            if (VoiceSettingsStore.Account(ctx) is null) return Results.Forbid();
            return await renderer.OptionsAsync(ctx.RequestAborted);
        }).WithSummary("Lists available avatar renderers for Voice settings.");

        group.MapGet("/discussions/{id}/voice-visuals", async (string id, HttpContext ctx,
            DiscussionStore store, VoiceVisualRenderer renderer) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            var discussion = await store.GetAsync(id, ctx.RequestAborted);
            if (discussion is null || !DiscussionAccessPolicy.CanRead(discussion, ctx)) return Results.NotFound();
            return await renderer.OptionsAsync(ctx.RequestAborted);
        }).WithSummary("Lists the enabled optional Voice Live avatar renderers.");

        group.MapMethods("/discussions/{id}/voice-sessions/{voiceSessionId}/visuals/{action}",
            ["GET", "POST", "DELETE"], RelayAsync)
            .WithSummary("Streams ephemeral avatar frames for the caller's current voice leg.")
            .WithDescription("An initial LivePortrait or LocAvatar request supplies a portrait. The renderer accepts assistant audio or expression cues and streams its output over a separate channel.");
    }

    private static async Task RelayAsync(string id, string voiceSessionId, string action, HttpContext ctx,
        DiscussionStore store, VoiceSessionService voice, VoiceVisualRenderer renderer)
    {
        ctx.Response.Headers.CacheControl = "no-store";
        var discussion = await store.GetAsync(id, ctx.RequestAborted);
        if (discussion is null || !DiscussionAccessPolicy.CanRead(discussion, ctx)
            || !voice.TryGetVisualLifetime(discussion, voiceSessionId, ctx.User.FindFirst("sub")?.Value, out var retired))
        {
            ctx.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        var triplet = (ctx.Request.Method, action);
        var allowed = triplet switch
        {
            ("POST", "liveportrait" or "locavatar") =>
                ctx.Request.ContentLength is > 0 and <= 4_194_304 && ctx.Request.ContentType is "image/png" or "image/jpeg" or "image/webp",
            ("POST", "audio") => ctx.Request.ContentLength == 48_000 && ctx.Request.ContentType == "application/octet-stream",
            ("POST", "cue") => ctx.Request.ContentLength is > 0 and <= 1024 && ctx.Request.ContentType == "application/json",
            ("GET", "frames") or ("DELETE", "close") => ctx.Request.ContentLength is null or 0,
            _ => false,
        };
        if (!allowed)
        {
            ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }
        var rendererId = RendererId(voiceSessionId, ctx.Request.Query["attempt"]);
        if (rendererId is null)
        {
            ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }
        await renderer.ProxyAsync(ctx, rendererId, action, retired);
    }

    internal static string? RendererId(string voiceSessionId, Microsoft.Extensions.Primitives.StringValues attempt)
        => attempt.Count switch
        {
            0 => voiceSessionId,
            1 when Guid.TryParseExact(attempt[0], "N", out var value) => $"{voiceSessionId}_{value:N}",
            _ => null,
        };
}
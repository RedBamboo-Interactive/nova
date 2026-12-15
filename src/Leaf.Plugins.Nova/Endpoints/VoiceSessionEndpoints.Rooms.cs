using System.Text.Json;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Leaf.Plugins.Nova.Endpoints;

public static partial class VoiceSessionEndpoints
{
    private static void MapRooms(RouteGroupBuilder group)
    {
        var rooms = group.MapGroup("/discussions/{id}/voice-rooms")
            .AddEndpointFilter(async (invocation, next) =>
            {
                var http = invocation.HttpContext;
                NoStore(http);
                var id = (string)http.Request.RouteValues["id"]!;
                var store = http.RequestServices.GetRequiredService<DiscussionStore>();
                var discussion = await store.GetAsync(id, http.RequestAborted);
                if (RelayAccessDenied(discussion, http) is { } denied) return denied;
                if (discussion!.AgentId is not { Length: > 0 } agent)
                    return Results.UnprocessableEntity(new { message = "Select an Agent for this discussion." });
                var user = http.User.FindFirst("sub")!.Value;
                http.Items[typeof(DiscussionRead)] = discussion;
                http.Items[typeof(VoiceRoomContext)] = new VoiceRoomContext(discussion.Id, agent, discussion.OwnerId ?? user, user,
                    DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(http.User));
                return await next(invocation);
            });

        rooms.MapGet("/destinations", async (HttpContext http, [FromServices] VoiceRoomCalls calls) =>
            Results.Ok(new
            {
                items = await calls.ListAsync(Context(http), http.RequestAborted),
                addressInputs = calls.ListAddressInputs(),
            }))
            .WithSummary("Lists room destinations and room address fields for a discussion and its Agent.");

        rooms.MapPost("/calls", async (HttpContext http, [FromServices] VoiceRoomCalls calls) =>
        {
            JsonElement body;
            try { body = await http.Request.ReadFromJsonAsync<JsonElement>(http.RequestAborted); }
            catch (JsonException) { return Results.BadRequest(new { error = "invalid_body" }); }
            if (ReadSelection(body, out var selection, strict: true) is { } invalid) return invalid;
            if (selection.Provider != "voice-pipeline" || selection.SpeechProvider is null || selection.Voice is null)
                return InvalidSelection();
            var isAddress = body.TryGetProperty("roomAddress", out _);
            var field = isAddress ? "roomAddress" : "destinationId";
            if (String(body, "transportId") is not { Length: > 0 and <= 160 } transport
                || String(body, field) is not { Length: > 0 and <= 512 } destination
                || (isAddress && body.TryGetProperty("destinationId", out _)))
                return Results.BadRequest(new { error = "invalid_room_destination" });
            var discussion = (DiscussionRead)http.Items[typeof(DiscussionRead)]!;
            var context = Context(http);
            var cause = NovaComputeProvenance.RequestCause(http, discussion.OwnerId);
            var result = await calls.StartAsync(discussion, context, transport, destination, isAddress, selection, cause,
                http.RequestAborted);
            return Results.Content(result.Content, result.ContentType, statusCode: result.StatusCode);
        }).WithSummary("Connects an authorized room to the discussion's normal Leaf Voice session.");

        rooms.MapPost("/calls/{callId}/poll", (string callId, long after, HttpContext http, [FromServices] VoiceRoomCalls calls) =>
            calls.Find(Context(http), callId) is { } call ? Results.Ok(call.Poll(after)) : Results.NotFound())
            .WithSummary("Renews the room call lease and returns new Voice events.");

        rooms.MapPost("/calls/{callId}/listening", (string callId, bool paused, HttpContext http, [FromServices] VoiceRoomCalls calls) =>
        {
            if (calls.Find(Context(http), callId) is not { } call) return Results.NotFound();
            call.Paused = paused;
            return Results.Ok(new { paused });
        }).WithSummary("Pauses or resumes room microphone input.");

        rooms.MapPost("/calls/{callId}/leave", (string callId, HttpContext http, [FromServices] VoiceRoomCalls calls) =>
        {
            calls.Find(Context(http), callId)?.Leave();
            return Results.Ok(new { closed = true });
        }).WithSummary("Closes the connected room and its Voice session.");
    }

    private static VoiceRoomContext Context(HttpContext http) => (VoiceRoomContext)http.Items[typeof(VoiceRoomContext)]!;
}

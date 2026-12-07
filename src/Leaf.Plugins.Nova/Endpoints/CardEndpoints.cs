using System.Security.Claims;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Leaf.Plugins.Nova.Endpoints;

/// <summary>
/// Interactive cards: an Agent-written card's state, set by the person and read by anyone who can read the
/// discussion (its Agent included), without anyone pressing Send.
/// </summary>
public static class CardEndpoints
{
    public const string StateEvent = "discussion.card-state";

    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/discussions/{id}/cards", async (string id, HttpContext ctx, DiscussionStore store, CardStates cards) =>
            await store.GetAsync(id, ctx.RequestAborted) is { } discussion
                ? await ListAsync(discussion, ctx, cards)
                : DiscussionEndpoints.NotFound())
            .WithSummary("Lists the interactive cards of a discussion that people have set, each with its latest state, plain values, revision and whether it was sent. Agents read their cards here without the person pressing Send.");

        group.MapGet("/discussions/{id}/cards/{messageKey}/{blockKey}", async (string id, string messageKey, string blockKey, HttpContext ctx, DiscussionStore store, CardStates cards) =>
            await store.GetAsync(id, ctx.RequestAborted) is { } discussion
                ? await GetAsync(discussion, messageKey, blockKey, ctx, cards)
                : DiscussionEndpoints.NotFound())
            .WithSummary("Reads one interactive card's latest state, addressed by its message key and block key.");

        group.MapPut("/discussions/{id}/cards/{messageKey}/{blockKey}", async (string id, string messageKey, string blockKey, CardStateWrite request, HttpContext ctx, DiscussionStore store, CardStates cards, [FromKeyedServices(NovaAppPlugin.PluginId)] IPluginEvents events) =>
            await store.GetAsync(id, ctx.RequestAborted) is { } discussion
                ? await PutAsync(discussion, messageKey, blockKey, request, ctx, cards, events)
                : DiscussionEndpoints.NotFound())
            .WithSummary("Stores a person's change to an interactive card. Body: state (the card's $-keyed state object, at most 16 KB), optional title, library, sent (the person is sending it with their message) and clientId. People only: an Agent or automation execution is refused. Publishes discussion.card-state.");
    }

    internal static async Task<IResult> ListAsync(DiscussionRead discussion, HttpContext ctx, CardStates cards)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return DiscussionEndpoints.AccessDenied(discussion);
        var list = await cards.ListAsync(discussion.EntityId, ctx.RequestAborted);
        return Results.Ok(new { cards = list.Select(card => card.ToJson()).ToArray() });
    }

    internal static async Task<IResult> GetAsync(DiscussionRead discussion, string messageKey, string blockKey,
        HttpContext ctx, CardStates cards)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return DiscussionEndpoints.AccessDenied(discussion);
        var card = await cards.GetAsync(discussion.EntityId, messageKey, blockKey, ctx.RequestAborted);
        return card is null
            ? Results.NotFound(new { error = "card_not_set", message = "Nobody has set this card yet." })
            : Results.Ok(card.ToJson());
    }

    internal static async Task<IResult> PutAsync(DiscussionRead discussion, string messageKey, string blockKey,
        CardStateWrite request, HttpContext ctx, CardStates cards, IPluginEvents events)
    {
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return DiscussionEndpoints.AccessDenied(discussion);
        if (ResolveWriter(ctx.User, ctx.User.FindFirstValue("sub")) is not { } writer)
            return Results.Json(new { error = "people_only", message = "Only a person sets a card; Agents read it." },
                statusCode: StatusCodes.Status403Forbidden);
        if (CardStates.Validate(messageKey, blockKey, request) is { } invalid)
            return Results.BadRequest(new { error = "invalid_card_state", message = invalid });

        var card = await cards.SaveAsync(discussion, messageKey, blockKey, request, writer.Id, writer.Name, ctx.RequestAborted);
        var payload = card.ToJson();
        payload["discussionId"] = discussion.Id;
        await events.PublishAsync(StateEvent, payload);
        return Results.Ok(card.ToJson());
    }

    /// <summary>
    /// Who may set a card: a person, never an Agent or an automation. A card is the person's answer;
    /// an Agent that could write it could answer for them.
    /// </summary>
    internal static (string Id, string Name)? ResolveWriter(ClaimsPrincipal user, string? userId)
    {
        var signed = DiscussionAccessPolicy.ReadSignedActor(user);
        if (signed is { IsAgent: true }) return null;
        if (signed is not null && !DiscussionAccessPolicy.IsHumanInitiated(user)) return null;
        return (userId ?? "anonymous", user.FindFirstValue("name") ?? "User");
    }
}

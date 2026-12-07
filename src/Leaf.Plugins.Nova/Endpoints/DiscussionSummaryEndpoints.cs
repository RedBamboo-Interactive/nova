using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Leaf.Plugins.Nova.Endpoints;

public static class DiscussionSummaryEndpoints
{
    public sealed record DefaultChange(bool? Enabled);
    public sealed record SummaryChange(string? ExpectedVersion, SummaryText? Text);

    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/discussion-summaries", ListAsync)
            .WithSummary("Read owner-authorized Nova discussion status projections and the per-person Fast auto-summary default. A discussion waiting on another that needs the owner presents as needs_you with via. No inference.");
        group.MapGet("/discussion-summaries/settings", GetSettingsAsync)
            .WithSummary("Read the signed beneficiary's Nova auto-summary default. On unless the person has saved an opt-out.");
        group.MapPut("/discussion-summaries/settings", PutSettingsAsync)
            .WithSummary("Owner-only. Persist the signed beneficiary's Nova auto-summary default for their discussions. Body {enabled: boolean}.");
        group.MapGet("/discussions/{id}/summary", ReadAsync)
            .WithSummary("Read this authorized discussion's derived work status, next step, user action, waitingOn (you, discussion:<id>, external or null), source, evidence, whether summaries are enabled (the Nova default, always for an Orchestrated discussion), freshness and write version. When it waits on another discussion of the same owner whose current summary needs the owner, summary presents as needs_you with that action and via names the other discussion (one hop). No inference.");
        group.MapPut("/discussions/{id}/summary", AuthorAsync)
            .WithSummary("The person or owning signed Agent can correct the enabled summary. Body {expectedVersion, text:{status,label,overview,nextStep,userAction,waitingOn,action}}. waitingOn: you (needs_you only), external or discussion:<id> of another discussion of the same owner (waiting only), or null. Read GET first. Status: waiting, needs_you, in_progress, complete, unclear. action is optional {label,message,kind}: kind send (in_progress, or waiting on external) or wrap_up (complete), otherwise null. A stale write returns 409 with current state. No transcript or work mutation.");
    }

    private static async Task<IResult> ListAsync(HttpContext ctx, DiscussionStore store, DiscussionSummaries summaries)
    {
        var owner = DiscussionSummaries.Subject(ctx);
        if (owner is null) return Results.Unauthorized();
        var ct = ctx.RequestAborted;
        var defaultEnabled = await summaries.DefaultAsync(owner, ct);
        var list = DiscussionSummaries.Views(
            (await store.ListOpenAsync(ct: ct)).Where(d => DiscussionSummaries.CanAccess(d, ctx)).ToArray(), defaultEnabled);
        return Results.Ok(new { defaultEnabled, discussions = list });
    }

    private static async Task<IResult> GetSettingsAsync(HttpContext ctx, DiscussionSummaries summaries)
        => DiscussionSummaries.Subject(ctx) is { } owner
            ? Results.Ok(new { enabled = await summaries.DefaultAsync(owner, ctx.RequestAborted) })
            : Results.Unauthorized();

    private static async Task<IResult> PutSettingsAsync(HttpContext ctx, DiscussionSummaries summaries, DefaultChange change)
    {
        if (DiscussionSummaries.Subject(ctx) is not { } owner) return Results.Unauthorized();
        if (!DiscussionAccessPolicy.CanManageNovaOwnerSettings(owner, ctx) && !DiscussionAccessPolicy.IsPersonAtBrowser(ctx.User))
            return Results.StatusCode(StatusCodes.Status403Forbidden);
        if (change.Enabled is not { } enabled) return Results.BadRequest(new { error = "enabled_required" });
        await summaries.SetDefaultAsync(owner, enabled, ctx.RequestAborted);
        return Results.Ok(new { enabled });
    }

    private static async Task<DiscussionRead?> AuthorizedAsync(string id, HttpContext ctx, DiscussionStore store)
        => await store.GetAsync(id, ctx.RequestAborted) is { } d && DiscussionSummaries.CanAccess(d, ctx) ? d : null;

    private static async Task<IResult> ReadAsync(string id, HttpContext ctx, DiscussionStore store, DiscussionSummaries summaries)
        => await AuthorizedAsync(id, ctx, store) is { } d
            ? Results.Ok(await summaries.ViewAsync(d, ctx.RequestAborted))
            : Results.NotFound();

    private static async Task<IResult> AuthorAsync(string id, HttpContext ctx, DiscussionStore store, DiscussionSummaries summaries,
        SummaryChange change)
    {
        if (await AuthorizedAsync(id, ctx, store) is not { } d) return Results.NotFound();
        var (status, view) = await summaries.AuthorAsync(d, ctx, change.ExpectedVersion, change.Text);
        return status switch
        {
            200 => Results.Ok(view),
            409 => Results.Conflict(new { error = "summary_changed_or_disabled", current = view }),
            400 => Results.BadRequest(new { error = "invalid_summary" }),
            _ => Results.NotFound(),
        };
    }
}

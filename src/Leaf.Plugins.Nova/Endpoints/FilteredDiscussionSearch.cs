using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;

namespace Leaf.Plugins.Nova.Endpoints;

internal static class FilteredDiscussionSearch
{
    private static readonly string[] Streams = ["nova-messages", "session-messages"];

    private sealed record Match(DiscussionRead Discussion, bool TitleMatch)
    {
        public long MessageCount { get; set; }
        public List<Snippet> Snippets { get; } = [];
    }

    private sealed record Snippet(
        string Role, DateTime Timestamp, string Text, IReadOnlyList<SearchHighlight> Highlights);

    public static async Task<IResult> SearchAsync(
        HttpContext ctx, DiscussionStore store, IDatabaseSearch search, ISearchAccessScopeProvider searchAccess,
        string query, string scope, string? status, string? agentId, bool? includeLive, bool? includeHeartbeats, int limit)
    {
        if (scope is not ("all" or "titles" or "messages"))
            return Results.BadRequest(new { error = "invalid_search_scope", message = "Scope must be all, titles or messages." });
        if (status is not (null or "open" or DiscussionStatus.Archived))
            return Results.BadRequest(new { error = "invalid_search_status", message = "Status must be open or archived." });
        if (query.Length > 200)
            return Results.BadRequest(new { error = "search_query_too_long", message = "Search accepts up to 200 characters." });

        if (Guid.TryParse(agentId, out var agentGuid)) agentId = agentGuid.ToString();

        var ct = ctx.RequestAborted;
        bool CanInclude(DiscussionRead discussion) =>
            DiscussionAccessPolicy.CanRead(discussion, ctx)
            && MatchesFilters(discussion, status, agentId)
            && DiscussionEndpoints.MatchesSearchTypeScope(discussion, includeLive, includeHeartbeats);

        var matches = new Dictionary<string, Match>(StringComparer.Ordinal);
        if (scope != "messages")
        {
            // Title matches lead the combined list. Break ties using the same activity ordering as the sidebar.
            var titles = await store.FindTitleSearchMatchesAsync(query, agentId, ct);
            foreach (var discussion in titles.Where(CanInclude).Take(limit + 1))
                matches.TryAdd(discussion.Id, new Match(discussion, TitleMatch: true));
        }

        if (scope != "titles")
        {
            var accessScope = await searchAccess.ResolveAsync(ctx.User, ct);
            string? cursor = null;
            do
            {
                var page = await search.QueryAsync(new DatabaseSearchQuery
                {
                    Query = query,
                    Sources = ["records"],
                    Streams = Streams,
                    PageSize = 100,
                    RecordCursor = cursor,
                    SnippetsPerParent = 3,
                    AccessScope = accessScope,
                }, ct);

                foreach (var group in page.Records.Items)
                {
                    var discussion = group.Parent switch
                    {
                        { } parent when DiscussionStore.IsNovaDiscussion(parent) => DiscussionStore.Map(parent),
                        { TypeSlug: "ai-session" } parent when parent.Data["session_id"]?.GetValue<string>() is { } sid
                            => await store.GetBySessionIdAsync(sid, ct),
                        _ => null,
                    };
                    if (discussion is null || !CanInclude(discussion)) continue;

                    if (!matches.TryGetValue(discussion.Id, out var match))
                    {
                        if (matches.Count > limit) continue;
                        matches.Add(discussion.Id, match = new Match(discussion, TitleMatch: false));
                    }
                    match.MessageCount += group.OccurrenceCount.Value;
                    match.Snippets.AddRange(group.Occurrences.Select(hit => new Snippet(
                        hit.Role ?? "", hit.CreatedAt.UtcDateTime, hit.Excerpt, hit.Highlights)));
                }

                cursor = page.Records.NextCursor;
            } while (cursor is not null && matches.Count <= limit);
        }

        var displayTitle = DiscussionDisplayTitle.Resolver(
            matches.Values.Select(match => DiscussionDisplayTitle.Of(match.Discussion)));
        var results = matches.Values.Take(limit).Select(match => new
        {
            discussionId = match.Discussion.Id,
            title = match.Discussion.Title,
            displayTitle = displayTitle(DiscussionDisplayTitle.Of(match.Discussion)),
            status = match.Discussion.Status,
            lastActivity = match.Discussion.LastActivity,
            titleMatch = match.TitleMatch,
            matchCount = match.MessageCount,
            snippets = match.Snippets.OrderByDescending(hit => hit.Timestamp).Take(3).Select(hit => new
            {
                role = hit.Role,
                timestamp = hit.Timestamp,
                snippet = hit.Text,
                highlights = hit.Highlights,
            }),
            discussion = DiscussionStore.ToInfo(match.Discussion),
        });
        return Results.Ok(new { query, results, hasMore = matches.Count > limit });
    }

    internal static bool MatchesFilters(DiscussionRead discussion, string? status, string? agentId)
        => (agentId is null || string.Equals(discussion.AgentId, agentId, StringComparison.OrdinalIgnoreCase))
            && (status is null || DiscussionStatus.IsClosed(discussion.Status) == (status == DiscussionStatus.Archived));
}

using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class DiscussionSearchPolicyTests
{
    [Fact]
    public void Heartbeat_content_match_is_excluded_by_archive_scope_but_preserved_when_scope_is_absent()
    {
        var heartbeat = Discussion("heartbeat");
        Assert.False(DiscussionEndpoints.MatchesSearchTypeScope(
            heartbeat, includeLive: true, includeHeartbeats: false));
        Assert.True(DiscussionEndpoints.MatchesSearchTypeScope(
            heartbeat, includeLive: null, includeHeartbeats: null));
    }

    [Fact]
    public async Task Scoped_message_search_continues_past_other_agents_statuses_and_unreadable_matches()
    {
        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test")),
        };
        var search = new PagedSearch(
            [Group("wrong-agent", "other", DiscussionStatus.Archived),
             Group("unassigned", null, DiscussionStatus.Archived),
             Group("wrong-status", "nova", DiscussionStatus.Idle),
             Group("private", "nova", DiscussionStatus.Archived, "different-owner")],
            [Group("matching", "nova", DiscussionStatus.Archiving)]);

        var response = await FilteredDiscussionSearch.SearchAsync(context, new DiscussionStore(null!, null!),
            search, search, "migration", "messages", "archived", "nova", null, null, 1);

        var payload = JsonSerializer.SerializeToElement(
            Assert.IsAssignableFrom<IValueHttpResult>(response).Value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var result = Assert.Single(payload.GetProperty("results").EnumerateArray());
        Assert.Equal("matching", result.GetProperty("discussionId").GetString());
        Assert.False(payload.GetProperty("hasMore").GetBoolean());
        Assert.Equal<string?>([null, "next"], search.ReadCursors);
        var highlight = Assert.Single(Assert.Single(result.GetProperty("snippets").EnumerateArray())
            .GetProperty("highlights").EnumerateArray());
        Assert.Equal(9, highlight.GetProperty("length").GetInt32());
    }

    private static RecordSearchGroup Group(string id, string? agent, string status, string owner = "owner")
    {
        var now = DateTimeOffset.UtcNow;
        var data = new JsonObject
        {
            ["discussion_id"] = id, ["app"] = "nova", ["status"] = status, ["agent"] = agent,
            ["owner_id"] = owner, ["confidential"] = owner != "owner",
        };
        var entity = new LeafEntity(Guid.NewGuid(), "discussion", DiscussionStore.Slug(id), id, data, now, now, owner);
        var hit = new RecordSearchOccurrence(1, "nova-messages", "user", owner, now, "content",
            "migration", [new SearchHighlight(0, 9)], "/test");
        return new RecordSearchGroup(entity.Id, entity, new SearchCount(1), [hit], null);
    }

    private sealed class PagedSearch(RecordSearchGroup[] first, RecordSearchGroup[] second)
        : IDatabaseSearch, ISearchAccessScopeProvider
    {
        public List<string?> ReadCursors { get; } = [];

        public Task<DatabaseSearchAccessScope> ResolveAsync(ClaimsPrincipal caller, CancellationToken ct = default)
            => Task.FromResult(new DatabaseSearchAccessScope([], ["discussion"], "owner", ["nova-messages"]));

        public Task<DatabaseSearchResult> QueryAsync(DatabaseSearchQuery query, CancellationToken ct = default)
        {
            Assert.NotNull(query.AccessScope);
            ReadCursors.Add(query.RecordCursor);
            var items = query.RecordCursor == null ? first : second;
            return Task.FromResult(new DatabaseSearchResult("schema", "rank", query.Query,
                new SearchCoverage("complete", 0, 0, [], []),
                new SearchResultSection<EntitySearchResult>(new SearchCount(0), [], null),
                new SearchResultSection<RecordSearchGroup>(new SearchCount(items.Length), items,
                    query.RecordCursor == null ? "next" : null), []));
        }

        public Task<DatabaseSearchCapabilities> GetCapabilitiesAsync(CancellationToken ct = default) => throw new NotSupportedException();

        public Task<RecordSearchContext?> GetRecordContextAsync(string stream, long recordId, int before = 5, int after = 5,
            CancellationToken ct = default) => throw new NotSupportedException();

        public Task<RecordOccurrencePage> GetRecordOccurrencesAsync(DatabaseSearchOccurrenceQuery query, CancellationToken ct = default)
            => throw new NotSupportedException();
    }

    private static DiscussionRead Discussion(string type)
        => new(
            "discussion", "Title", "session", DiscussionStatus.Archived,
            DateTime.UtcNow, DateTime.UtcNow, 1, null, "owner", Guid.NewGuid(),
            "agent", type);
}

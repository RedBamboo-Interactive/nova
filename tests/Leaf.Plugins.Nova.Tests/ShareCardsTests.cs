using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// Public share projection: tool markers stay in their own role's message, and interactive cards carry their
/// stored state and immutable images to the snapshot.
/// </summary>
public sealed class ShareCardsTests
{
    private const string Turn = "turn-mains";

    // The Christmas-mains card: two dishes, the second picked, a nutrition line that follows the pick.
    private const string Mains = """
        root = Card("Christmas week mains", [pick, nutrition])
        $dish = "Roast goose"
        pick = ImageChoice("dish", ["/api/assets/goose.png", "https://images.example/duck.jpg"], ["Roast goose", "Roast duck"], $dish)
        nutrition = Text($dish == "Roast duck" ? "Rich: 640 kcal a portion" : "Lean: 520 kcal a portion")
        """;

    private static string Fence(string source) => $"```openui-lang\n{source}\n```";

    private static SessionMessage Text(string role, string content, string? uid = Turn, string? attachments = null) => new()
    {
        Role = role, EventType = "text", Content = content, MessageUid = uid, AttachmentsJson = attachments,
        Timestamp = new DateTime(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc),
    };

    private static SessionMessage Tool(string uid = Turn) => new()
    {
        Role = "assistant", EventType = "tool_use", ToolName = "Read", MessageUid = uid,
        Timestamp = new DateTime(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc),
    };

    private static CardState State(string messageKey, string blockKey, string dish, long id = 1) => new(
        id, "disc-1", messageKey, blockKey, "Christmas week mains", CardStates.Library,
        new JsonObject { ["$dish"] = dish }, 3, DateTimeOffset.Parse("2026-12-17T10:05:00Z"), null, "laurent", "Laurent", null);

    private static NovaShareEnricher Enricher() => new(null!, null!, null!, null!, new Assets());

    private static Task<List<ShareableMessage>> Project(IEnumerable<SessionMessage> transcript, IReadOnlyList<CardState>? cards = null)
        => Enricher().ProjectMessagesAsync([], new SessionSnapshot("Idle", null, "Mains", [.. transcript]), "Nova", default, cards);

    // ---------------------------------------------------------------- tool markers

    [Fact]
    public async Task ASteerMidTurnKeepsToolMarkersOutOfThePersonsMessage()
    {
        var messages = await Project([
            Text("assistant", "Looking at the menu."),
            Tool(), Tool(),
            Text("user", "Make it vegetarian, please.", uid: "steer-1"),
            Tool(), Tool(), Tool(), Tool(), Tool(), Tool(),
            Text("assistant", "Here is a vegetarian version."),
        ]);

        Assert.Collection(messages,
            first =>
            {
                Assert.Equal("assistant", first.Role);
                Assert.EndsWith("{{tools:2}}", first.Content, StringComparison.Ordinal);
            },
            steer =>
            {
                Assert.Equal("user", steer.Role);
                Assert.Equal("Make it vegetarian, please.", steer.Content);
                Assert.DoesNotContain("{{tools:", steer.Content, StringComparison.Ordinal);
            },
            last =>
            {
                Assert.Equal("assistant", last.Role);
                Assert.StartsWith("{{tools:6}}", last.Content, StringComparison.Ordinal);
                Assert.EndsWith("Here is a vegetarian version.", last.Content, StringComparison.Ordinal);
            });
    }

    [Fact]
    public async Task ToolCallsWithinOneRoleStillGroupAsBefore()
    {
        var messages = await Project([Text("assistant", "One."), Tool(), Tool(), Text("assistant", "Two."), Tool()]);
        Assert.Equal("One.\n\n{{tools:2}}\n\nTwo.\n\n{{tools:1}}", Assert.Single(messages).Content);
    }

    // ---------------------------------------------------------------- block keys

    [Theory]
    [InlineData("root = Card(\"A\", [])", "6cdc58f0")]
    [InlineData("root = Card(\"A\", [])\r\nt = Text(\"x\")\r\n", "6eb35643")]
    [InlineData("\uFEFF\u00A0 \t\nroot = Card(\"A\", [])\u2028\n", "6cdc58f0")]
    [InlineData("\u0085root = Card(\"A\", [])", "b6191a7d")]
    [InlineData("root = Card(\"Bûche de Noël 🎄\", [])", "c58f5a29")]
    [InlineData("", "811c9dc5")]
    public void HostBlockKeyMatchesTheChatPackage(string source, string expected)
    {
        // Vectors from @redbamboo/chat src/lib/block-key.ts (hostBlockKey), computed by the package itself.
        Assert.Equal(expected, NovaShareCards.HostBlockKey(source));
    }

    // ---------------------------------------------------------------- cards

    [Fact]
    public async Task ACardCarriesItsSavedStateAndACopyOfItsLeafImage()
    {
        var key = NovaShareCards.HostBlockKey(Mains);
        var messages = await Project(
            [Text("user", "What should we cook on the 25th?", uid: "q-1"), Text("assistant", $"Two mains I like.\n\n{Fence(Mains)}\n\nTell me which.")],
            [State(Turn, key, "Roast duck")]);

        var reply = messages[1];
        Assert.Contains(Fence(Mains), reply.Content, StringComparison.Ordinal);
        var card = Assert.Single(reply.Cards!);
        Assert.Equal(key, card.BlockKey);
        Assert.Equal("""{"$dish":"Roast duck"}""", card.State!.ToJsonString());
        var image = Assert.Single(card.Images!);
        Assert.Equal("/api/assets/goose.png", image.Src);
        Assert.Equal("image/png", image.MediaType);
        Assert.Equal(Convert.ToBase64String([1, 2, 3]), image.Base64);
        Assert.Null(messages[0].Cards);
    }

    [Fact]
    public async Task AUnsavedCardIsSharedWithItsDefaults()
    {
        var messages = await Project([Text("assistant", Fence(Mains))]);
        var card = Assert.Single(Assert.Single(messages).Cards!);
        Assert.Null(card.State);
        Assert.Equal(NovaShareCards.HostBlockKey(Mains), card.BlockKey);
    }

    [Fact]
    public async Task PrivateImageUrlsNeverReachTheSnapshot()
    {
        const string source = """
            root = Card("Looks", [pick])
            pick = ImageChoice("look", ["http://127.0.0.1:18804/api/assets/goose.png", "http://localhost:18800/image-gen/jobs/j1/output", "/api/assets/missing.png", "https://images.example/duck.jpg"], ["A", "B", "C", "D"])
            """;
        var messages = await Project([Text("assistant", Fence(source))], [State(Turn, NovaShareCards.HostBlockKey(source), "B")]);

        var message = Assert.Single(messages);
        Assert.DoesNotContain("127.0.0.1", message.Content, StringComparison.Ordinal);
        Assert.DoesNotContain("localhost", message.Content, StringComparison.Ordinal);
        Assert.Contains("\"/shared-media/0\", \"/shared-media/1\", \"/api/assets/missing.png\", \"https://images.example/duck.jpg\"", message.Content, StringComparison.Ordinal);

        var card = Assert.Single(message.Cards!);
        var shared = NovaShareCards.FindCardFences(message.Content).Single().Source;
        Assert.Equal(NovaShareCards.HostBlockKey(shared), card.BlockKey);
        Assert.Equal("""{"$dish":"B"}""", card.State!.ToJsonString());
        // The loopback asset is copied under its share path; the RedCompute output and the missing asset show a placeholder.
        var image = Assert.Single(card.Images!);
        Assert.Equal("/shared-media/0", image.Src);
    }

    [Fact]
    public async Task SegmentsMergedIntoOneSharedMessageKeepTheirOwnStates()
    {
        // An internal input splits the turn into two segments in the app; the share merges them into one message.
        const string agentNote = """<nova-event source="agent-note">Keep going</nova-event>""";
        var key = NovaShareCards.HostBlockKey(Mains);
        var messages = await Project([
            Text("assistant", $"First pick:\n\n{Fence(Mains)}"),
            Text("user", agentNote, uid: "note-1", attachments: """{"metadata":{"novaEvent":true}}"""),
            Text("assistant", $"\n\nAnd for the 26th:\n\n{Fence(Mains)}"),
        ], [State($"{Turn}:segment:1", key, "Roast goose", 2), State(Turn, key, "Roast duck", 1)]);

        var message = Assert.Single(messages);
        Assert.Equal(["""{"$dish":"Roast duck"}""", """{"$dish":"Roast goose"}"""],
            message.Cards!.Select(card => card.State!.ToJsonString()));
    }

    [Fact]
    public async Task AFenceSplitAcrossTextEventsIsReadWhole()
    {
        var key = NovaShareCards.HostBlockKey(Mains);
        var fence = Fence(Mains);
        var half = fence.Length / 2;
        var messages = await Project([Text("assistant", fence[..half]), Text("assistant", fence[half..])], [State(Turn, key, "Roast duck")]);
        Assert.Equal("""{"$dish":"Roast duck"}""", Assert.Single(Assert.Single(messages).Cards!).State!.ToJsonString());
    }

    [Fact]
    public void OnlyTopLevelOpenUiFencesAreCards()
    {
        var markdown = $"""
            ````md
            {Fence("root = Card(\"Example\", [])")}
            ````

            ~~~OpenUI-Lang extra
            root = Card("Tilde", [])
            ~~~

                ```openui-lang
                root = Card("Indented code, not a fence", [])
                ```
            """;
        var fence = Assert.Single(NovaShareCards.FindCardFences(markdown));
        Assert.Equal("root = Card(\"Tilde\", [])", fence.Source);
    }

    [Fact]
    public async Task PersistedRecordsCarryCardsToo()
    {
        var key = NovaShareCards.HostBlockKey(Mains);
        var row = new DiscussionMessage(1, Guid.Empty, "assistant", Fence(Mains),
            new JsonObject { ["uid"] = Turn, ["source"] = "session-transcript" }, DateTimeOffset.Parse("2026-12-17T10:00:00Z"));
        var messages = await Enricher().ProjectMessagesAsync([row], null, "Nova", default, [State(Turn, key, "Roast duck")]);
        Assert.Equal("""{"$dish":"Roast duck"}""", Assert.Single(Assert.Single(messages).Cards!).State!.ToJsonString());
    }

    [Theory]
    [InlineData("http://127.0.0.1/x.png", true)]
    [InlineData("http://localhost:18800/x.png", true)]
    [InlineData("http://192.168.1.20/x.png", true)]
    [InlineData("http://10.0.0.2/x.png", true)]
    [InlineData("http://172.20.0.2/x.png", true)]
    [InlineData("http://[::1]/x.png", true)]
    [InlineData("http://titine/x.png", true)]
    [InlineData("http://printer.local/x.png", true)]
    [InlineData("https://images.example/x.png", false)]
    [InlineData("https://8.8.8.8/x.png", false)]
    public void PrivateHostsAreRecognized(string url, bool isPrivate)
        => Assert.Equal(isPrivate, NovaShareCards.IsPrivateHost(new Uri(url)));

    private sealed class Assets : IAssets
    {
        public Task<AssetRef> UploadAsync(Stream content, string fileName, string? contentType = null, CancellationToken ct = default)
            => throw new NotSupportedException();

        public string GetUrl(string assetId) => $"/api/assets/{assetId}";

        public Task<AssetFile?> ReadAsync(string assetId, CancellationToken ct = default)
            => Task.FromResult<AssetFile?>(assetId == "goose.png" ? new AssetFile([1, 2, 3], "image/png") : null);
    }
}

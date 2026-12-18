using System.Text.Json.Nodes;
using Leaf.Sdk;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class AgentProtocolTests
{
    private const string ReactionsParagraph =
        "React to messages from time to time, the way a person in a chat would: when something lands, is funny, "
        + "is a good call or is good news, add a reaction alongside your reply (the context block shows how; its "
        + "message attribute is the uid to react to). Not on every message. The person's reactions reach you in "
        + "context and carry no fixed meaning; read them in context. When a reaction or nothing at all says it "
        + "better than words, reply with exactly <nova-no-reply/> and the turn ends with no visible message. Never "
        + "use a reaction or silence in place of answering something personal.";

    [Fact]
    public void Nova_ships_the_reactions_protocol_with_exactly_the_former_template_paragraph()
    {
        var markdown = File.ReadAllText(SeedPath("protocols", "reactions.md")).Replace("\r\n", "\n");
        var lines = markdown.Split('\n');
        Assert.Equal("---", lines[0]);
        var closing = Array.IndexOf(lines, "---", 1);
        Assert.True(closing > 0);
        var frontmatter = lines[1..closing];
        Assert.Contains("name: reactions", frontmatter);
        Assert.Single(frontmatter, line => line.StartsWith("description: ", StringComparison.Ordinal)
            && line.Length > "description: ".Length);
        Assert.Equal(2, frontmatter.Length);

        var body = string.Join('\n', lines[(closing + 1)..]).Trim();
        Assert.Equal(ReactionsParagraph, body);
        Assert.True(body.Length <= AgentProtocols.MaxInstructionLength);
    }

    [Fact]
    public void Nova_ships_the_I_need_you_protocol_a_discussion_blocked_on_its_person_opens_with()
    {
        var lines = File.ReadAllText(SeedPath("protocols", "i-need-you.md")).Replace("\r\n", "\n").Split('\n');
        Assert.Equal("---", lines[0]);
        var closing = Array.IndexOf(lines, "---", 1);
        var frontmatter = lines[1..closing];
        Assert.Equal(2, frontmatter.Length);
        Assert.Contains("name: i-need-you", frontmatter);
        Assert.Single(frontmatter, line => line.StartsWith("description: ", StringComparison.Ordinal) && !line[13..].Contains(": "));

        var body = string.Join('\n', lines[(closing + 1)..]).Trim();
        Assert.True(body.Length <= AgentProtocols.MaxInstructionLength);
        // One plain line first, in the conversation's language, with the action and where.
        Assert.Contains("open your final message with one plain line, before any evidence", body);
        Assert.Contains("\"I need you: <the action>, <where>\", written in the conversation's language", body);
        // Machine wording is not asking.
        foreach (var notAsking in new[] { "Auto rejected", "ordinary authorization", "the owner must" })
            Assert.Contains(notAsking, body);
        Assert.DoesNotContain("Laurent", body);
        // It renders as a Protocol block like any other.
        var block = Assert.Single(AgentProtocols.Select([Protocol("I need you", body)]));
        Assert.StartsWith("When the work cannot go on without your person", block.Instructions);
    }

    [Fact]
    public void Nova_ships_the_cards_protocol_pointing_to_its_Skill()
    {
        var lines = File.ReadAllText(SeedPath("protocols", "cards.md")).Replace("\r\n", "\n").Split('\n');
        Assert.Equal("---", lines[0]);
        var closing = Array.IndexOf(lines, "---", 1);
        var frontmatter = lines[1..closing];
        Assert.Equal(2, frontmatter.Length);
        Assert.Contains("name: cards", frontmatter);
        Assert.Single(frontmatter, line => line.StartsWith("description: ", StringComparison.Ordinal) && !line[13..].Contains(": "));

        var body = string.Join('\n', lines[(closing + 1)..]).Trim();
        Assert.True(body.Length <= AgentProtocols.MaxInstructionLength);
        // When, that prose stays the default, that unsent choices are not answers, and where the contract is.
        Assert.Contains("openui-lang", body);
        Assert.Contains("Prose stays the default", body);
        Assert.Contains("without Send", body);
        Assert.Contains("not an answer", body);
        Assert.Contains("interactive-cards Skill", body);
        Assert.DoesNotContain("Laurent", body);
        Assert.Single(AgentProtocols.Select([Protocol("Cards", body)]));
    }

    [Fact]
    public void Nova_ships_a_self_contained_rich_media_protocol()
    {
        var lines = File.ReadAllText(SeedPath("protocols", "rich-media.md")).Replace("\r\n", "\n").Split('\n');
        Assert.Equal("---", lines[0]);
        var closing = Array.IndexOf(lines, "---", 1);
        var frontmatter = lines[1..closing];
        Assert.Equal(2, frontmatter.Length);
        Assert.Contains("name: rich-media", frontmatter);
        Assert.Single(frontmatter, line => line.StartsWith("description: ", StringComparison.Ordinal) && !line[13..].Contains(": "));

        var body = string.Join('\n', lines[(closing + 1)..]).Trim();
        Assert.True(body.Length <= AgentProtocols.MaxInstructionLength);
        // Inline images, the gallery rule as the chat renderer implements it, and no dependency on any Skill,
        // so any Agent can select it.
        Assert.Contains("![descriptive alt text](url)", body);
        Assert.Contains("one per line, with nothing between them", body);
        Assert.Contains("a line of text between two runs starts a new gallery", body);
        Assert.Contains("a single image stays on its own", body);
        Assert.DoesNotContain("Skill", body);
        Assert.DoesNotContain("openui-lang", body);
        Assert.DoesNotContain("Laurent", body);
        Assert.Single(AgentProtocols.Select([Protocol("Rich media", body)]));
    }

    private static readonly string[] CardComponents =
    [
        "Card", "Stack", "Text", "Tag", "Metric", "Divider", "Table", "BarChart", "LineChart", "ColumnChart", "PieChart",
        "Progress", "Steps", "Button", "Buttons", "Choice", "MultiChoice", "TextField", "Slider", "Toggle", "ColorField",
        "ImageChoice", "Rank", "DateField", "Calendar", "Checklist", "Image", "Gallery", "ImageCompare", "Map",
    ];

    [Fact]
    public void The_interactive_cards_Skill_embeds_the_whole_leaf_cards_contract()
    {
        var markdown = File.ReadAllText(SeedPath("skills", "interactive-cards", "SKILL.md")).Replace("\r\n", "\n");
        Assert.StartsWith("---\nname: interactive-cards\ndescription: \"", markdown);
        Assert.Contains("GET /api/apps/nova/discussions/{id}/cards", markdown);
        Assert.Contains("You can't write a card's state: only the person can.", markdown);

        const string begin = "<!-- leaf-cards@1 contract: begin -->\n";
        const string end = "\n<!-- leaf-cards@1 contract: end -->";
        var start = markdown.IndexOf(begin, StringComparison.Ordinal);
        var stop = markdown.IndexOf(end, StringComparison.Ordinal);
        Assert.True(start > 0 && stop > start, "the Skill marks its generated contract");
        var contract = markdown[(start + begin.Length)..stop].Trim();

        var signatures = contract.Split('\n').Where(line => CardComponents.Any(name => line.StartsWith(name + "(", StringComparison.Ordinal))).ToList();
        Assert.Equal(CardComponents.Length, signatures.Count);
        Assert.DoesNotContain("Query(", contract);
        Assert.Contains("Never use Query or Mutation", contract);

        // Drift: when the chat package's generated contract is reachable, the Skill embeds exactly it.
        if (GeneratedCardContract() is { } generated)
            Assert.Equal(generated, contract);
    }

    // LEAF_CARDS_CONTRACT names the generated file; otherwise a sibling redbamboo-packages checkout is used.
    private static string? GeneratedCardContract()
    {
        var path = Environment.GetEnvironmentVariable("LEAF_CARDS_CONTRACT");
        if (string.IsNullOrWhiteSpace(path))
        {
            var repo = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
            var parent = Path.GetDirectoryName(repo)!;
            if (parent.EndsWith(".worktrees", StringComparison.OrdinalIgnoreCase))
                parent = Path.GetDirectoryName(parent)!;
            path = Path.Combine(parent, "redbamboo-packages", "packages", "chat", "src", "cards", "authoring-contract.generated.md");
        }
        if (!File.Exists(path)) return null;
        var text = File.ReadAllText(path).Replace("\r\n", "\n");
        return text.StartsWith("<!--", StringComparison.Ordinal) ? text[(text.IndexOf("-->", StringComparison.Ordinal) + 3)..].Trim() : text.Trim();
    }

    [Fact]
    public void Template_output_protocol_no_longer_carries_the_reactions_paragraph()
    {
        var template = new NovaAgentTemplateProvider().Template;

        Assert.DoesNotContain(ReactionsParagraph, template.OutputProtocol, StringComparison.Ordinal);
        Assert.DoesNotContain("React to messages", template.OutputProtocol, StringComparison.Ordinal);
        Assert.DoesNotContain("nova-no-reply", template.OutputProtocol, StringComparison.Ordinal);
        Assert.Contains("Read what you wrote before sending it.", template.OutputProtocol, StringComparison.Ordinal);
        Assert.Equal("1.2.0-draft.7", template.TemplateVersion);
        Assert.Contains("one per line, with nothing between them, show as a gallery", template.OutputProtocol, StringComparison.Ordinal);
    }

    [Fact]
    public void Select_keeps_order_and_skips_over_cap_empty_duplicate_and_other_types()
    {
        var second = Protocol("Second", "Second rule.");
        var first = Protocol("First", "First rule.");
        var selected = AgentProtocols.Select([
            second,
            Protocol("Too long", new string('x', AgentProtocols.MaxInstructionLength + 1)),
            Protocol("Empty", "  "),
            Protocol("A Skill", "Skill body.", "agent-skill"),
            first,
            second,
        ]);

        Assert.Equal(["Second", "First"], selected.Select(protocol => protocol.Name));
    }

    [Fact]
    public void Fallback_workspace_renders_protocols_right_after_the_output_protocol()
    {
        var root = Path.Combine(Path.GetTempPath(), $"nova-protocol-workspace-{Guid.NewGuid():N}");
        var agent = new AgentInfo(
            Id: Guid.NewGuid().ToString(),
            Slug: "muse",
            Name: "Muse",
            Description: null,
            AvatarFilename: null,
            WorkspaceId: null,
            Identity: "# Muse",
            OutputProtocol: "Own protocol text.",
            Capabilities: "Create art direction.",
            MemoryInstructions: null,
            Protocols: [new("Beta", "Beta rule."), new("Alpha", "Alpha rule.")]);

        try
        {
            var workspace = AgentWorkspace.CreateDisposable(root, agent);
            workspace.GenerateClaudeMd();

            var content = File.ReadAllText(Path.Combine(root, "CLAUDE.md")).Replace("\r\n", "\n");
            var own = content.IndexOf("Own protocol text.", StringComparison.Ordinal);
            var beta = content.IndexOf("## Beta\nBeta rule.", StringComparison.Ordinal);
            var alpha = content.IndexOf("## Alpha\nAlpha rule.", StringComparison.Ordinal);
            var capabilities = content.IndexOf("# Capabilities", StringComparison.Ordinal);
            Assert.True(own >= 0 && own < beta && beta < alpha && alpha < capabilities, content);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
        }
    }

    private static LeafEntity Protocol(string name, string instructions, string type = AgentProtocols.EntityType)
        => new(Guid.NewGuid(), type, name.ToLowerInvariant().Replace(' ', '-'), name,
            new JsonObject { ["description"] = "d", ["instructions"] = instructions },
            DateTimeOffset.UtcNow, DateTimeOffset.UtcNow, "plugin:nova");

    private static string SeedPath(params string[] parts)
        => Path.GetFullPath(Path.Combine(
            [AppContext.BaseDirectory, "..", "..", "..", "..", "..", "seeds", .. parts]));
}

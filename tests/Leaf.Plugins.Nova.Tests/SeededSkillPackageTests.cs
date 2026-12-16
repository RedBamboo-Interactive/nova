using System.Text;
using System.Text.RegularExpressions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>
/// RedLeaf compiles every <c>seeds/skills/&lt;slug&gt;</c> folder into an agent-skill when Nova
/// loads, and refuses the whole package when one folder is malformed. These checks mirror the
/// loader's rules so a bad seed fails here instead of on every installation.
/// </summary>
public sealed class SeededSkillPackageTests
{
    private static string SeedsPath(params string[] parts) => Path.GetFullPath(Path.Combine(
        [AppContext.BaseDirectory, "..", "..", "..", "..", "..", "seeds", .. parts]));

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public static TheoryData<string> SkillSlugs()
    {
        var data = new TheoryData<string>();
        foreach (var dir in Directory.GetDirectories(SeedsPath("skills")).Order(StringComparer.Ordinal))
            data.Add(Path.GetFileName(dir));
        return data;
    }

    [Theory]
    [MemberData(nameof(SkillSlugs))]
    public void Every_seeded_skill_has_the_frontmatter_the_loader_accepts(string slug)
    {
        var markdown = File.ReadAllText(SeedsPath("skills", slug, "SKILL.md")).Replace("\r\n", "\n");
        var lines = markdown.Split('\n');
        Assert.Equal("---", lines[0]);
        var closing = Array.IndexOf(lines, "---", 1);
        Assert.True(closing > 0, "frontmatter is not closed");

        var keys = lines[1..closing].Select(line => line[..line.IndexOf(':')].Trim()).ToArray();
        Assert.Equal(["description", "name"], keys.Order(StringComparer.Ordinal).ToArray());
        Assert.Equal($"name: {slug}", lines[1..closing].Single(line => line.StartsWith("name:", StringComparison.Ordinal)));
        Assert.Matches(new Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$"), slug);

        var description = lines[1..closing].Single(line => line.StartsWith("description:", StringComparison.Ordinal));
        Assert.InRange(description.Length - "description: ".Length, 1, 1024 + 2);
        Assert.NotEmpty(string.Join('\n', lines.Skip(closing + 1)).Trim());
    }

    [Theory]
    [MemberData(nameof(SkillSlugs))]
    public void Every_seeded_skill_file_is_utf8_text_within_the_package_limits(string slug)
    {
        var root = SeedsPath("skills", slug);
        long total = 0;
        foreach (var path in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(root, path).Replace('\\', '/');
            Assert.DoesNotContain("__pycache__", relative);
            Assert.False(relative.EndsWith(".pyc", StringComparison.OrdinalIgnoreCase), relative);

            var bytes = File.ReadAllBytes(path);
            Assert.True(bytes.Length <= 1024 * 1024, $"{relative} exceeds 1 MiB");
            total += bytes.Length;
            var text = StrictUtf8.GetString(bytes); // throws on invalid UTF-8, like the loader
            Assert.DoesNotContain('\b', text);      // a regex \b written through a shell turns into this
        }
        Assert.True(total <= 8 * 1024 * 1024, $"{slug} exceeds 8 MiB of inline files");
    }

    [Fact]
    public void The_year_in_review_skill_ships_its_tools_and_keeps_people_safe_to_share()
    {
        var markdown = File.ReadAllText(SeedsPath("skills", "leaf-year-in-review", "SKILL.md"));

        foreach (var script in new[] { "collect.py", "compose.py", "contact_sheet.py", "kinds.py", "render.py" })
            Assert.True(File.Exists(SeedsPath("skills", "leaf-year-in-review", "scripts", script)), script);
        foreach (var reference in new[] { "design.md", "metrics.md" })
            Assert.True(File.Exists(SeedsPath("skills", "leaf-year-in-review", "references", reference)), reference);
        Assert.True(File.Exists(SeedsPath("skills", "leaf-year-in-review", "agents", "openai.yaml")));

        foreach (var phrase in new[]
        {
            "## How people get it", "never their real or account name", "--name", "## 4. Safe for work",
            "contact_sheet.py", "Confidential discussions arrive without a title", "## 7. Deliver and share on Discord",
            "Posting anywhere public is their act", "refuse any",
        })
            Assert.Contains(phrase, markdown.Replace("\r\n", "\n"));
        Assert.DoesNotContain("Laurent", markdown, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void The_year_in_review_scripts_send_the_token_only_to_loopback()
    {
        foreach (var script in new[] { "collect.py", "render.py" })
        {
            var source = File.ReadAllText(SeedsPath("skills", "leaf-year-in-review", "scripts", script));
            Assert.Contains("http://127.0.0.1", source);
            Assert.Contains("REDLEAF_EXECUTION_TOKEN", source);
        }
        var render = File.ReadAllText(SeedsPath("skills", "leaf-year-in-review", "scripts", "render.py"));
        Assert.Contains("LOOPBACK and TOKEN", render);
    }
}

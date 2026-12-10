using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

// Skills attached to one discussion on demand: who may attach what, the approval card, the note the
// Agent acts on, the scratch copy, and that nothing leaks into another discussion.
public sealed class DiscussionSkillTests : IDisposable
{
    private const string Owner = "test-owner";
    private readonly string scratchRoot = Path.Combine(Path.GetTempPath(), "nova-skills-" + Guid.NewGuid().ToString("N"));
    private readonly LeafEntity optional = Skill("mail", "Mail", "Read the owner's mail.", "Use the Mail extension.",
        new JsonArray(new JsonObject { ["path"] = "references/api.md", ["kind"] = "text", ["content"] = "GET /mail" }));
    private readonly LeafEntity other = Skill("outfit", "Outfit", "Daily outfit.", "Pick an outfit.");

    public void Dispose() { try { Directory.Delete(scratchRoot, true); } catch { } }

    private static LeafEntity Skill(string slug, string name, string description, string instructions, JsonArray? files = null)
        => new(Guid.NewGuid(), "agent-skill", slug, name, new JsonObject
        {
            ["description"] = description, ["instructions"] = instructions, ["files"] = files ?? new JsonArray(),
        }, DateTimeOffset.UtcNow, DateTimeOffset.UtcNow, "system");

    private sealed class Scratch(string root) : IAgentScratchSpace
    {
        public AgentScratchAllocation PrepareExecution(string owner, string executionKey)
        {
            var path = Path.Combine(root, owner, executionKey);
            Directory.CreateDirectory(path);
            return new AgentScratchAllocation(path, new Dictionary<string, string>());
        }
    }

    private sealed class World : IDisposable
    {
        public CallbackDeliveryTests.Fixture F { get; }
        public DiscussionSkillService Service { get; }
        public List<string> Published { get; } = [];
        public IPluginEvents Events { get; }

        public World(string scratchRoot, LeafEntity optional, LeafEntity other, IAssets? assets = null, params LeafEntity[] more)
        {
            F = new CallbackDeliveryTests.Fixture(extraEntities: [optional, other, .. more]);
            F.Entities.PatchAsync(F.AgentId, new JsonObject { ["optional_skills"] = new JsonArray(optional.Slug) }).GetAwaiter().GetResult();
            Service = new DiscussionSkillService(F.Store, F.Entities, F.Agents, new Scratch(scratchRoot), F.Injector,
                NullLogger<DiscussionSkillService>.Instance, assets);
            Events = CallbackDeliveryTests.Proxy.Create<IPluginEvents>((method, args) =>
            {
                if (method == "PublishAsync") Published.Add((string)args[0]!);
                return Task.CompletedTask;
            });
        }

        public Task<DiscussionRead> Target() => F.Store.GetAsync("target")!;

        public void Dispose() => F.Dispose();
    }

    private World NewWorld(IAssets? assets = null, params LeafEntity[] more) => new(scratchRoot, optional, other, assets, more);

    private static ClaimsPrincipal Signed(object identity) => new(new ClaimsIdentity(
    [
        new Claim("sub", Owner),
        new Claim("name", "Laurent Becherel"),
        new Claim("token_use", "execution"),
        new Claim("execution_identity", JsonSerializer.Serialize(identity)),
    ], "test"));

    private static ClaimsPrincipal Person() => Signed(new
    {
        app = new { id = "nova", name = "Nova" },
        actor = new { kind = "app", id = "nova", name = "Nova" },
        beneficiary = new { kind = "user", id = Owner },
        context = new[] { new { kind = "browser", route = "/apps/nova" } },
    });

    // The loopback browser: local-user, signed as the Nova app at a browser, benefiting the system.
    private static ClaimsPrincipal LoopbackPerson() => new(new ClaimsIdentity(
    [
        new Claim("sub", "local-user"),
        new Claim("name", "Local User"),
        new Claim("token_use", "execution"),
        new Claim("execution_identity", JsonSerializer.Serialize(new
        {
            app = new { id = "nova", name = "Nova" },
            actor = new { kind = "app", id = "nova", name = "Nova" },
            beneficiary = new { kind = "system", reason = "Browser work requested through the loopback LocalDefault identity" },
            context = new[] { new { kind = "browser", route = "/apps/nova" } },
        })),
    ], "test"));

    private static ClaimsPrincipal Agent(World world, string? entityId = null) => Signed(new
    {
        app = new { id = "nova", name = "Nova" },
        actor = new { kind = "agent", id = "nova", entityId = entityId ?? world.F.AgentId.ToString(), name = "Nova" },
        beneficiary = new { kind = "user", id = Owner },
        context = new[] { new { kind = "discussion", id = "target" } },
    });

    // The kernel filter stamps who owns the installation on every request; local-user stands for them.
    private static HttpContext Context(ClaimsPrincipal user)
    {
        var ctx = new DefaultHttpContext { User = user };
        ctx.Items[InstallationOwner.RequestItem] = Owner;
        return ctx;
    }

    private static (int Status, JsonElement Body) Read(IResult result)
        => (((IStatusCodeHttpResult)result).StatusCode ?? 200,
            JsonSerializer.SerializeToElement(((IValueHttpResult)result).Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)));

    private static async Task<(int Status, JsonElement Body)> Attach(World w, ClaimsPrincipal user, string skill, string? reason = null)
        => Read(await DiscussionSkillEndpoints.AttachAsync(await w.Target(), new AttachSkillRequest { Skill = skill, Reason = reason },
            Context(user), w.Service, w.Events));

    private static async Task<(int Status, JsonElement Body)> Decide(World w, ClaimsPrincipal user, string requestId, string decision)
        => Read(await DiscussionSkillEndpoints.DecideAsync(await w.Target(), requestId, new SkillRequestDecision { Decision = decision },
            Context(user), w.Service, w.F.Store, w.Events));

    private static IEnumerable<string> Notes(World w)
        => w.F.TargetMessages.Where(m => m.Role == "user").Select(m => m.Content);

    [Fact]
    public async Task The_person_attaches_any_library_skill_and_the_agent_gets_its_whole_skill_md()
    {
        using var w = NewWorld();

        var (status, body) = await Attach(w, Person(), "outfit");

        Assert.Equal(200, status);
        Assert.Equal("attached", body.GetProperty("status").GetString());
        var attached = Assert.Single((await w.Target()).AttachedSkills);
        Assert.Equal(("outfit", CapabilityAttachment.ByUser, Owner), (attached.Slug, attached.AttachedBy, attached.AttachedById));
        var file = body.GetProperty("skillFile").GetString()!;
        Assert.Contains("Pick an outfit.", File.ReadAllText(file));
        var note = Assert.Single(Notes(w));
        Assert.Contains("Laurent attached the Skill \"Outfit\"", note);
        Assert.Contains("name: \"outfit\"", note);
        Assert.Contains("Pick an outfit.", note);
        Assert.Equal(["discussion.changed"], w.Published);
    }

    [Fact]
    public async Task A_loopback_browser_is_recorded_and_named_as_the_discussions_owner()
    {
        using var w = NewWorld();

        var (status, _) = await Attach(w, LoopbackPerson(), "outfit");

        Assert.Equal(200, status);
        var attached = Assert.Single((await w.Target()).AttachedSkills);
        Assert.Equal((CapabilityAttachment.ByUser, Owner), (attached.AttachedBy, attached.AttachedById));
        Assert.StartsWith("Your owner attached the Skill \"Outfit\"", Assert.Single(Notes(w)));
    }

    [Fact]
    public async Task The_agent_attaches_an_optional_skill_itself_with_its_package_files()
    {
        using var w = NewWorld();

        var (status, body) = await Attach(w, Agent(w), "mail");

        Assert.Equal(200, status);
        var attached = Assert.Single((await w.Target()).AttachedSkills);
        Assert.Equal(CapabilityAttachment.ByAgent, attached.AttachedBy);
        var folder = Path.GetDirectoryName(body.GetProperty("skillFile").GetString()!)!;
        Assert.Equal("GET /mail", File.ReadAllText(Path.Combine(folder, "references", "api.md")));
        Assert.StartsWith("You attached the Skill \"Mail\"", Assert.Single(Notes(w)));
    }

    [Fact]
    public async Task Attaching_again_changes_nothing_and_sends_no_second_note()
    {
        using var w = NewWorld();
        await Attach(w, Person(), "outfit");

        var (status, body) = await Attach(w, Agent(w), "outfit");

        Assert.Equal(200, status);
        Assert.False(body.GetProperty("attached").GetBoolean());
        Assert.Equal(CapabilityAttachment.ByUser, Assert.Single((await w.Target()).AttachedSkills).AttachedBy);
        Assert.Single(Notes(w));
    }

    [Fact]
    public async Task A_skill_off_the_optional_list_becomes_one_pending_request_and_attaches_nothing()
    {
        using var w = NewWorld();

        var (status, body) = await Attach(w, Agent(w), "outfit", "Laurent asked what to wear");
        var (again, second) = await Attach(w, Agent(w), "outfit");

        Assert.Equal(202, status);
        Assert.Equal(202, again);
        Assert.Equal("approval_requested", body.GetProperty("status").GetString());
        Assert.Equal(body.GetProperty("request").GetProperty("id").GetString(), second.GetProperty("request").GetProperty("id").GetString());
        var target = await w.Target();
        Assert.Empty(target.AttachedSkills);
        var request = Assert.Single(target.CapabilityRequests!);
        Assert.Equal((CapabilityRequest.Pending, "Laurent asked what to wear"), (request.Status, request.Reason));
        Assert.Empty(Notes(w));
    }

    [Fact]
    public async Task The_person_approves_and_the_agent_gets_the_skill()
    {
        using var w = NewWorld();
        var (_, asked) = await Attach(w, Agent(w), "outfit");
        var id = asked.GetProperty("request").GetProperty("id").GetString()!;

        var (status, _) = await Decide(w, Person(), id, "approve");

        Assert.Equal(200, status);
        var target = await w.Target();
        var attached = Assert.Single(target.AttachedSkills);
        Assert.Equal((CapabilityAttachment.ByAgent, Owner), (attached.AttachedBy, attached.ApprovedById));
        Assert.Equal(CapabilityRequest.Approved, Assert.Single(target.CapabilityRequests!).Status);
        Assert.Contains("Laurent attached the Skill \"Outfit\"", Assert.Single(Notes(w)));
        var (settled, _) = await Decide(w, Person(), id, "approve");
        Assert.Equal(409, settled);
    }

    [Fact]
    public async Task Only_a_person_decides_a_request()
    {
        using var w = NewWorld();
        var (_, asked) = await Attach(w, Agent(w), "outfit");
        var id = asked.GetProperty("request").GetProperty("id").GetString()!;

        var (status, body) = await Decide(w, Agent(w), id, "approve");

        Assert.Equal(403, status);
        Assert.Equal("decision_requires_person", body.GetProperty("error").GetString());
        Assert.Empty((await w.Target()).AttachedSkills);
    }

    [Fact]
    public async Task Declining_tells_the_agent_and_attaches_nothing()
    {
        using var w = NewWorld();
        var (_, asked) = await Attach(w, Agent(w), "outfit");
        var id = asked.GetProperty("request").GetProperty("id").GetString()!;

        var (status, _) = await Decide(w, Person(), id, "decline");

        Assert.Equal(200, status);
        var target = await w.Target();
        Assert.Empty(target.AttachedSkills);
        Assert.Equal(CapabilityRequest.Declined, Assert.Single(target.CapabilityRequests!).Status);
        Assert.Contains("Laurent declined your request to attach the Skill \"Outfit\"", Assert.Single(Notes(w)));
    }

    [Fact]
    public async Task Another_agent_cannot_change_this_discussions_skills()
    {
        using var w = NewWorld();

        var (status, body) = await Attach(w, Agent(w, Guid.NewGuid().ToString()), "mail");

        Assert.True(status is 403 or 404, $"status {status}");
        Assert.Empty((await w.Target()).AttachedSkills);
    }

    [Fact]
    public async Task An_unknown_skill_is_a_404_naming_the_library()
    {
        using var w = NewWorld();

        var (status, body) = await Attach(w, Person(), "no-such-skill");

        Assert.Equal(404, status);
        Assert.Contains("library=true", body.GetProperty("message").GetString());
    }

    [Fact]
    public async Task Detach_removes_the_copy_and_tells_the_agent_to_stop()
    {
        using var w = NewWorld();
        var (_, body) = await Attach(w, Person(), "mail");
        var folder = Path.GetDirectoryName(body.GetProperty("skillFile").GetString()!)!;

        var result = await w.Service.DetachAsync(await w.Target(), "mail", "Laurent", default);

        Assert.NotNull(result!.Value.Removed);
        Assert.Empty((await w.Target()).AttachedSkills);
        Assert.False(Directory.Exists(folder));
        Assert.Contains("Stop following it here", Notes(w).Last());
        Assert.Null((await w.Service.DetachAsync(await w.Target(), "mail", "Laurent", default))!.Value.Removed);
    }

    [Fact]
    public async Task Another_discussion_of_the_same_agent_sees_none_of_it()
    {
        using var w = NewWorld();
        await Attach(w, Person(), "outfit");

        var live = (await w.F.Store.GetAsync("live"))!;

        Assert.Empty(live.AttachedSkills);
        Assert.Empty(await w.Service.PrepareTurnAsync(live, default));
        Assert.Single(await w.Service.PrepareTurnAsync(await w.Target(), default));
    }

    private sealed class DefaultsReader : IAgentSkillSelectionReader
    {
        public AgentSkillDefaults Defaults { get; set; } = new([], []);

        public AgentSkillDefaults Read(Guid agentId) => Defaults;
    }

    [Fact]
    public async Task Inheriting_an_attached_skill_preserves_the_discussion_assignment()
    {
        using var w = NewWorld();
        var (_, attached) = await Attach(w, Person(), "outfit");
        var file = attached.GetProperty("skillFile").GetString()!;
        Directory.Delete(Path.GetDirectoryName(file)!, recursive: true);

        var collection = new AgentSkillCollectionSummary(Guid.NewGuid(), "fundamentals", "Fundamentals");
        var reader = new DefaultsReader { Defaults = new([new AgentSkillSource(other.Id, false, [collection.Id])], [collection]) };
        var service = new DiscussionSkillService(w.F.Store, w.F.Entities, w.F.Agents, new Scratch(scratchRoot),
            w.F.Injector, NullLogger<DiscussionSkillService>.Instance, selectionReader: reader);
        var discussion = (await w.Target()) with { Provider = "codex" };
        var view = await service.ViewAsync(discussion, includeLibrary: false, default);
        Assert.Equal(collection, Assert.Single(view.Collections!));
        var summary = Assert.Single(view.Defaults);
        Assert.Equal(other.Id.ToString(), summary.EntityId);
        Assert.False(summary.Direct);
        Assert.Equal(collection.Id, Assert.Single(summary.CollectionIds!));
        Assert.Single(view.Attached);

        Assert.Empty(await service.PrepareTurnAsync(discussion, default));
        Assert.False(File.Exists(file));
        Assert.Single(await service.PrepareTurnAsync(discussion with { Provider = "other-provider" }, default));

        reader.Defaults = new([], []);
        Assert.Single(await service.PrepareTurnAsync(discussion, default));
        Assert.True(File.Exists(file));
        Assert.Single((await w.Target()).AttachedSkills);
    }

    [Fact]
    public async Task After_a_restart_and_a_cleared_scratch_the_next_turn_writes_it_back_and_names_it()
    {
        using var w = NewWorld();
        var (_, body) = await Attach(w, Person(), "mail");
        var file = body.GetProperty("skillFile").GetString()!;
        Directory.Delete(Path.GetDirectoryName(file)!, recursive: true);

        // A new process has only the stored discussion entity.
        var reloaded = (await w.F.Store.GetAsync("target"))!;
        var lines = await w.Service.PrepareTurnAsync(reloaded, default);

        Assert.True(File.Exists(file));
        var line = Assert.Single(lines);
        Assert.StartsWith("Attached Skill: Mail (mail), at ", line);
        Assert.Contains("attached-skills/mail/SKILL.md", line);
    }

    [Fact]
    public async Task The_turn_context_names_every_attached_skill()
    {
        var lines = new[] { "Attached Skill: Mail (mail), at /s/attached-skills/mail/SKILL.md. Follow it in this discussion." };
        var snapshot = NovaContextBuilder.BuildSnapshot([], [], null, null);

        var full = NovaContextBuilder.BuildFullContext(snapshot, "target", DateTime.UtcNow, ResolvedDeviceFor(), "text", "Nova", attachedSkillLines: lines);
        var delta = NovaContextBuilder.BuildDeltaContext(snapshot, snapshot, "target", DateTime.UtcNow, ResolvedDeviceFor(), "text", "Nova", attachedSkillLines: lines);

        Assert.Contains(lines[0], full);
        Assert.Contains(lines[0], delta);
        await Task.CompletedTask;
    }

    private static ResolvedDevice ResolvedDeviceFor() => new() { Name = "API", Type = "api", Platform = "api" };

    [Fact]
    public async Task A_package_path_that_leaves_the_folder_is_never_written()
    {
        var skill = Skill("evil", "Evil", "x", "y", new JsonArray(
            new JsonObject { ["path"] = "../../escaped.txt", ["kind"] = "text", ["content"] = "no" },
            new JsonObject { ["path"] = "ok.txt", ["kind"] = "text", ["content"] = "yes" }));
        var root = Path.Combine(scratchRoot, "guard");

        var file = (await DiscussionSkills.MaterializeAsync(skill, root, (_, _) => Task.FromResult<byte[]?>(null))).SkillFile;

        Assert.Equal("yes", File.ReadAllText(Path.Combine(Path.GetDirectoryName(file)!, "ok.txt")));
        Assert.False(File.Exists(Path.Combine(root, "escaped.txt")));
        Assert.False(File.Exists(Path.GetFullPath(Path.Combine(Path.GetDirectoryName(file)!, "../../escaped.txt"))));
    }

    [Fact]
    public async Task Asset_files_come_from_the_asset_store_and_an_unchanged_skill_is_not_rewritten()
    {
        var skill = Skill("art", "Art", "x", "y", new JsonArray(
            new JsonObject { ["path"] = "ref.png", ["kind"] = "asset", ["asset_url"] = "/api/assets/abc.png" }));
        var root = Path.Combine(scratchRoot, "assets");
        var reads = new List<string>();
        Task<byte[]?> ReadAsset(string id, CancellationToken _) { reads.Add(id); return Task.FromResult<byte[]?>([1, 2, 3]); }

        var file = (await DiscussionSkills.MaterializeAsync(skill, root, ReadAsset)).SkillFile;
        await DiscussionSkills.MaterializeAsync(skill, root, ReadAsset);
        await DiscussionSkills.MaterializeAsync(skill with { UpdatedAt = skill.UpdatedAt.AddMinutes(1) }, root, ReadAsset);

        Assert.Equal([1, 2, 3], File.ReadAllBytes(Path.Combine(Path.GetDirectoryName(file)!, "ref.png")));
        Assert.Equal(["abc.png", "abc.png"], reads);
    }

    [Fact]
    public void Settled_requests_are_pruned_but_pending_ones_always_stay()
    {
        var requests = Enumerable.Range(0, 14).Select(i => new CapabilityRequest($"r{i}", "skill", "e", "s", "S", null, "a", null,
            DateTimeOffset.UtcNow, i == 0 ? CapabilityRequest.Pending : CapabilityRequest.Declined)).ToList();

        var kept = CapabilityRequest.Read(new JsonObject { [CapabilityRequest.DataKey] = CapabilityRequest.ToJson(requests) });

        Assert.Equal(1 + CapabilityRequest.KeptSettled, kept.Count);
        Assert.Equal("r0", kept[0].Id);
        Assert.Equal("r13", kept[^1].Id);
    }

    // ── A refresh whose asset files cannot be read now (S7 A6, survey C26) ─────────────────────────────
    // The new copy is built beside the current one and replaces it only once complete, so an asset the
    // kernel cannot reach now leaves the previous copy exactly as it was, and the next turn tries again.

    private const string Marker = ".leaf-skill-revision";

    /// <summary>The asset store: bytes by id, ids that cannot be reached now, and every read in order.</summary>
    private sealed class Assets : IAssets
    {
        public Dictionary<string, byte[]> Files { get; } = new()
        {
            ["p1.png"] = [1], ["b1.png"] = [2], ["p2.png"] = [11], ["b2.png"] = [12], ["q1.png"] = [5], ["q2.png"] = [6],
        };
        public HashSet<string> Unreachable { get; } = [];
        public List<string> Reads { get; } = [];
        public Action<string>? OnRead { get; set; }

        public Task<AssetRef> UploadAsync(Stream content, string fileName, string? contentType = null, CancellationToken ct = default)
            => throw new NotSupportedException();

        public string GetUrl(string assetId) => "/api/assets/" + assetId;

        public Task<AssetFile?> ReadAsync(string assetId, CancellationToken ct = default)
        {
            lock (Reads) Reads.Add(assetId);
            OnRead?.Invoke(assetId);
            ct.ThrowIfCancellationRequested();
            // Any exception, as the kernel's AssetUnavailableException (0.1.20) or a transport error would be.
            if (Unreachable.Contains(assetId)) throw new HttpRequestException($"The home of {assetId} cannot be reached now");
            return Task.FromResult(Files.TryGetValue(assetId, out var bytes) ? new AssetFile(bytes, "image/png") : null);
        }
    }

    private static JsonObject AssetEntry(string path, string assetId)
        => new() { ["path"] = path, ["kind"] = "asset", ["asset_url"] = "/api/assets/" + assetId };

    private static JsonObject TextEntry(string path, string content)
        => new() { ["path"] = path, ["kind"] = "text", ["content"] = content };

    private static LeafEntity Art() => Skill("art", "Art", "Draw.", "Use the palette.", new JsonArray(
        AssetEntry("palette.png", "p1.png"), AssetEntry("img/brush.png", "b1.png"), TextEntry("notes.md", "v1 notes")));

    /// <summary>The next version of <see cref="Art"/>: both assets new, notes.md dropped, guide.md added.</summary>
    private static LeafEntity NextArt(LeafEntity art, params JsonObject[] files) => art with
    {
        UpdatedAt = art.UpdatedAt.AddMinutes(1),
        Data = new JsonObject
        {
            ["description"] = "Draw.", ["instructions"] = "Use the new palette.",
            ["files"] = new JsonArray(files.Length > 0 ? files
                : [AssetEntry("palette.png", "p2.png"), AssetEntry("img/brush.png", "b2.png"), TextEntry("guide.md", "v2 guide")]),
        },
    };

    /// <summary>Every file under a folder, by its path inside it, with its bytes.</summary>
    private static Dictionary<string, byte[]> Snapshot(string folder)
        => Directory.GetFiles(folder, "*", SearchOption.AllDirectories)
            .ToDictionary(f => Path.GetRelativePath(folder, f).Replace('\\', '/'), File.ReadAllBytes);

    private static void AssertSame(Dictionary<string, byte[]> expected, Dictionary<string, byte[]> actual)
    {
        Assert.Equal(expected.Keys.Order(), actual.Keys.Order());
        foreach (var (path, bytes) in expected) Assert.True(bytes.SequenceEqual(actual[path]), path);
    }

    /// <summary>What attached-skills holds: the Skill folders, and nothing else (no staging or backup folder).</summary>
    private static string[] Entries(string skillFolder)
        => Directory.GetFileSystemEntries(Path.GetDirectoryName(skillFolder)!).Select(Path.GetFileName).Order().ToArray()!;

    private static string NormalLine(string name, string slug, string skillFile)
        => $"Attached Skill: {name} ({slug}), at {skillFile.Replace('\\', '/')}. Follow it in this discussion.";

    private async Task<(World W, Assets Store, LeafEntity Art, string File)> AttachArt(Assets? store = null, params LeafEntity[] more)
    {
        store ??= new Assets();
        var art = Art();
        var w = NewWorld(store, [art, .. more]);
        var (status, body) = await Attach(w, Person(), "art");
        Assert.Equal(200, status);
        var file = body.GetProperty("skillFile").GetString()!;
        Assert.True(File.Exists(file));
        return (w, store, art, file);
    }

    [Fact]
    public async Task An_asset_that_cannot_be_read_keeps_the_previous_copy_whole_and_says_the_update_is_delayed()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var before = Snapshot(folder);
        Assert.Equal([1], before["palette.png"]);
        Assert.Equal([2], before["img/brush.png"]);
        Assert.Equal("v1 notes", File.ReadAllText(Path.Combine(folder, "notes.md")));
        w.F.Replace(NextArt(art));
        store.Unreachable.Add("b2.png");

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        AssertSame(before, Snapshot(folder));
        Assert.Equal(art.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(folder, Marker)));
        Assert.Equal(["art"], Entries(folder));
        var line = Assert.Single(lines);
        Assert.Contains(file.Replace('\\', '/'), line);
        Assert.Contains("previous version", line);
        Assert.Contains("could not be fetched yet", line);
        Assert.Contains("b2.png", store.Reads);
    }

    [Fact]
    public async Task The_next_turn_with_the_asset_readable_installs_the_whole_new_version()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var next = NextArt(art);
        w.F.Replace(next);
        store.Unreachable.Add("b2.png");
        await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);
        store.Unreachable.Clear();

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        var after = Snapshot(folder);
        Assert.Equal([Marker, "SKILL.md", "guide.md", "img/brush.png", "palette.png"], after.Keys.Order(StringComparer.Ordinal));
        Assert.Equal([11], after["palette.png"]);
        Assert.Equal([12], after["img/brush.png"]);
        Assert.Contains("Use the new palette.", File.ReadAllText(file));
        Assert.Equal(next.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(folder, Marker)));
        Assert.Equal(["art"], Entries(folder));
        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));

        // Up to date now: one marker read, no asset read.
        var reads = store.Reads.Count;
        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default)));
        Assert.Equal(reads, store.Reads.Count);
    }

    [Fact]
    public async Task With_no_previous_copy_a_failed_write_names_no_folder_and_says_unavailable_until_a_turn_writes_it()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        Directory.Delete(folder, recursive: true); // scratch cleared while the discussion slept
        store.Unreachable.Add("b1.png");

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.False(Directory.Exists(folder));
        Assert.Empty(Entries(folder));
        var line = Assert.Single(lines);
        Assert.Contains("Art (art)", line);
        Assert.Contains("temporarily unavailable", line);
        Assert.DoesNotContain("attached-skills", line);
        Assert.DoesNotContain("SKILL.md", line);

        store.Unreachable.Clear();
        lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
        var written = Snapshot(folder);
        Assert.Equal([1], written["palette.png"]);
        Assert.Equal([2], written["img/brush.png"]);
        Assert.Equal(art.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(folder, Marker)));
    }

    [Fact]
    public async Task Attaching_while_an_asset_cannot_be_read_records_the_attach_and_sends_the_note_without_a_path()
    {
        var store = new Assets();
        store.Unreachable.Add("b1.png");
        var art = Art();
        using var w = NewWorld(store, art);

        var (status, body) = await Attach(w, Person(), "art");

        Assert.Equal(200, status);
        Assert.Equal("attached", body.GetProperty("status").GetString());
        Assert.True(body.GetProperty("attached").GetBoolean());
        Assert.Equal(JsonValueKind.Null, body.GetProperty("skillFile").ValueKind);
        Assert.Equal("art", Assert.Single((await w.Target()).AttachedSkills).Slug);
        var note = Assert.Single(Notes(w));
        Assert.Contains("Laurent attached the Skill \"Art\"", note);
        Assert.Contains("Use the palette.", note);
        Assert.DoesNotContain("attached-skills", note);
        var file = DiscussionSkills.SkillFile((await w.Service.ScratchRootAsync(await w.Target(), default))!, "art");
        var folder = Path.GetDirectoryName(file)!;
        Assert.False(Directory.Exists(folder));
        Assert.Empty(Entries(folder));
        Assert.Equal(["discussion.changed"], w.Published);

        // Asked again before the copy exists: still attached, no second note, and no path to a missing file.
        var (again, repeat) = await Attach(w, Agent(w), "art");
        Assert.Equal(200, again);
        Assert.False(repeat.GetProperty("attached").GetBoolean());
        Assert.Equal(JsonValueKind.Null, repeat.GetProperty("skillFile").ValueKind);
        Assert.Single(Notes(w));

        store.Unreachable.Clear();
        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
        Assert.Equal([2], File.ReadAllBytes(Path.Combine(folder, "img", "brush.png")));
        Assert.Single(Notes(w));
    }

    [Fact]
    public async Task A_missing_asset_still_completes_the_update_as_before()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var next = NextArt(art);
        w.F.Replace(next);
        store.Files.Remove("p2.png"); // missing or not allowed: null, not an error

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        var after = Snapshot(folder);
        Assert.Equal([Marker, "SKILL.md", "guide.md", "img/brush.png"], after.Keys.Order(StringComparer.Ordinal));
        Assert.Equal([12], after["img/brush.png"]);
        Assert.Equal(next.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(folder, Marker)));
        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
    }

    [Fact]
    public async Task Cancellation_still_propagates_and_leaves_the_previous_copy()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var before = Snapshot(folder);
        w.F.Replace(NextArt(art));
        using var cts = new CancellationTokenSource();
        store.OnRead = id => { if (id == "b2.png") cts.Cancel(); };

        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            async () => await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, cts.Token));

        AssertSame(before, Snapshot(folder));
        Assert.Equal(["art"], Entries(folder));
    }

    [Fact]
    public async Task A_read_that_times_out_on_its_own_is_a_failed_read_not_a_cancellation()
    {
        var art = Art();
        var root = Path.Combine(scratchRoot, "timeout");
        var file = (await DiscussionSkills.MaterializeAsync(art, root, (_, _) => Task.FromResult<byte[]?>([1]))).SkillFile;
        var before = Snapshot(Path.GetDirectoryName(file)!);

        var copy = await DiscussionSkills.MaterializeAsync(NextArt(art), root,
            (id, _) => id == "b2.png" ? throw new TaskCanceledException("The request timed out") : Task.FromResult<byte[]?>([9]));

        Assert.Equal(SkillCopyStatus.Previous, copy.Status);
        Assert.IsType<TaskCanceledException>(copy.Error);
        AssertSame(before, Snapshot(Path.GetDirectoryName(file)!));
        Assert.Equal(["art"], Entries(Path.GetDirectoryName(file)!));
    }

    [Fact]
    public async Task A_leftover_staging_folder_is_cleaned_and_never_named()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var parent = Path.GetDirectoryName(folder)!;
        void Leftovers()
        {
            foreach (var name in new[] { ".art.staging", ".art.previous" })
            {
                Directory.CreateDirectory(Path.Combine(parent, name, "img"));
                File.WriteAllText(Path.Combine(parent, name, "img", "half.png"), "crash");
            }
        }
        Leftovers();
        w.F.Replace(NextArt(art));

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(["art"], Entries(folder));
        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
        Assert.Equal([12], File.ReadAllBytes(Path.Combine(folder, "img", "brush.png")));

        // Left over beside a copy that is already up to date: cleaned too, still without an asset read.
        Leftovers();
        var reads = store.Reads.Count;
        lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(["art"], Entries(folder));
        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
        Assert.Equal(reads, store.Reads.Count);
    }

    [Fact]
    public async Task Of_two_skills_only_the_one_whose_asset_fails_is_delayed()
    {
        var pics = Skill("pics", "Pics", "Pictures.", "Show pictures.", new JsonArray(AssetEntry("q.png", "q1.png")));
        var (w, store, art, file) = await AttachArt(null, pics);
        using var _ = w;
        Assert.Equal(200, (await Attach(w, Person(), "pics")).Status);
        var target = await w.F.Store.GetAsync("target");
        var picsFile = DiscussionSkills.SkillFile((await w.Service.ScratchRootAsync(target!, default))!, "pics");
        var artBefore = Snapshot(Path.GetDirectoryName(file)!);
        w.F.Replace(NextArt(art));
        var nextPics = pics with
        {
            UpdatedAt = pics.UpdatedAt.AddMinutes(1),
            Data = new JsonObject { ["description"] = "Pictures.", ["instructions"] = "Show new pictures.", ["files"] = new JsonArray(AssetEntry("q.png", "q2.png")) },
        };
        w.F.Replace(nextPics);
        store.Unreachable.Add("b2.png");

        var lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(2, lines.Count);
        Assert.Contains("previous version", lines[0]);
        Assert.Contains("Art (art)", lines[0]);
        Assert.Equal(NormalLine("Pics", "pics", picsFile), lines[1]);
        AssertSame(artBefore, Snapshot(Path.GetDirectoryName(file)!));
        Assert.Equal([6], File.ReadAllBytes(Path.Combine(Path.GetDirectoryName(picsFile)!, "q.png")));
        Assert.Contains("Show new pictures.", File.ReadAllText(picsFile));
        Assert.Equal(nextPics.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(Path.GetDirectoryName(picsFile)!, Marker)));
        Assert.Equal(["art", "pics"], Entries(Path.GetDirectoryName(file)!));
    }

    [Fact]
    public async Task A_file_held_open_in_the_current_copy_keeps_it_whole_until_a_later_turn()
    {
        var (w, store, art, file) = await AttachArt();
        using var _ = w;
        var folder = Path.GetDirectoryName(file)!;
        var before = Snapshot(folder);
        var next = NextArt(art);
        w.F.Replace(next);

        IReadOnlyList<string> lines;
        using (new FileStream(Path.Combine(folder, "img", "brush.png"), FileMode.Open, FileAccess.Read, FileShare.Read))
            lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        AssertSame(before, Snapshot(folder));
        Assert.Equal(["art"], Entries(folder));
        Assert.Contains("previous version", Assert.Single(lines));

        lines = await w.Service.PrepareTurnAsync((await w.F.Store.GetAsync("target"))!, default);

        Assert.Equal(NormalLine("Art", "art", file), Assert.Single(lines));
        Assert.Equal(next.UpdatedAt.UtcTicks.ToString(), File.ReadAllText(Path.Combine(folder, Marker)));
    }

    // ── The session's access level (Laurent, 2026-11-29: at Auto or Full the Agent never asks) ──────────

    private static ClaimsPrincipal AgentInSession(World world, string sessionId) => Signed(new
    {
        app = new { id = "nova", name = "Nova" },
        actor = new { kind = "agent", id = "nova", entityId = world.F.AgentId.ToString(), name = "Nova" },
        beneficiary = new { kind = "user", id = Owner },
        context = new object[] { new { kind = "discussion", id = "target" }, new { kind = "session", id = sessionId } },
    });

    private const string OwnSession = "target-session";

    private static AgentAttachPolicy.SessionReader Level(string? level, List<string>? read = null, bool reachable = true,
        string? status = "idle", string? cap = null)
        => (sessionId, _) =>
        {
            read?.Add(sessionId);
            return Task.FromResult(new RedComputeClient.SessionProbe(reachable, reachable ? status : null,
                MaxAccessLevel: cap, AccessLevel: level));
        };

    private static async Task<(int Status, JsonElement Body)> AttachAt(World w, ClaimsPrincipal user, string skill,
        AgentAttachPolicy.SessionReader? readSession)
        => Read(await DiscussionSkillEndpoints.AttachAsync(await w.Target(), new AttachSkillRequest { Skill = skill },
            Context(user), w.Service, w.Events, readSession));

    [Theory]
    [InlineData("auto")]
    [InlineData("full")]
    [InlineData("Full")]
    public async Task At_auto_or_full_the_agent_attaches_a_skill_off_its_lists_without_asking(string level)
    {
        using var w = NewWorld();
        var read = new List<string>();

        var (status, body) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", Level(level, read));

        Assert.Equal(200, status);
        Assert.Equal("attached", body.GetProperty("status").GetString());
        Assert.Equal(new[] { OwnSession }, read);
        var target = await w.Target();
        var attached = Assert.Single(target.AttachedSkills);
        Assert.Equal(("outfit", CapabilityAttachment.ByAgent), (attached.Slug, attached.AttachedBy));
        Assert.Empty(target.CapabilityRequests ?? []);
        Assert.Contains(Notes(w), note => note.Contains("Pick an outfit."));
    }

    [Theory]
    [InlineData("ask")]
    [InlineData("plan")]
    public async Task At_ask_or_plan_a_skill_off_its_lists_is_still_a_request(string level)
    {
        using var w = NewWorld();

        var (status, body) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", Level(level));
        var (optionalStatus, _) = await AttachAt(w, AgentInSession(w, OwnSession), "mail", Level(level));

        Assert.Equal(202, status);
        Assert.Equal("approval_requested", body.GetProperty("status").GetString());
        Assert.Contains("Auto or Full", body.GetProperty("message").GetString());
        Assert.Equal(200, optionalStatus);
        var target = await w.Target();
        Assert.Equal(new[] { "mail" }, target.AttachedSkills.Select(a => a.Slug));
        Assert.Equal(CapabilityRequest.Pending, Assert.Single(target.CapabilityRequests!).Status);
    }

    private static AgentAttachPolicy.SessionReader Unreadable(string because) => because switch
    {
        "unreachable" => Level("full", reachable: false),
        "gone" => Level("full", status: null),
        "no level" => Level(null),
        "unknown level" => Level("root"),
        "throws" => (_, _) => throw new InvalidOperationException("RedCompute is down"),
        "above its cap" => Level("full", cap: "ask"),
        _ => throw new ArgumentOutOfRangeException(nameof(because)),
    };

    [Theory]
    [InlineData("unreachable")]
    [InlineData("gone")]
    [InlineData("no level")]
    [InlineData("unknown level")]
    [InlineData("throws")]
    [InlineData("above its cap")]
    public async Task A_level_that_cannot_be_shown_to_be_auto_or_full_asks(string because)
    {
        using var w = NewWorld();

        var (status, _) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", Unreadable(because));

        Assert.True(status == 202, because);
        Assert.Empty((await w.Target()).AttachedSkills);
    }

    [Fact]
    public async Task Only_the_discussions_own_session_speaks_for_it()
    {
        using var w = NewWorld();
        var read = new List<string>();

        // The same Agent from a Full session elsewhere (another discussion, the Heartbeat), and a token naming no session.
        var (elsewhere, _) = await AttachAt(w, AgentInSession(w, "another-session"), "outfit", Level("full", read));
        var (noSession, _) = await AttachAt(w, Agent(w), "outfit", Level("full", read));
        var (noReader, _) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", null);

        Assert.Equal((202, 202, 202), (elsewhere, noSession, noReader));
        Assert.Empty(read);
        Assert.Empty((await w.Target()).AttachedSkills);
    }

    [Fact]
    public async Task Attaching_at_full_settles_the_agents_own_pending_request()
    {
        using var w = NewWorld();

        var (asked, _) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", Level("ask"));
        var (attached, _) = await AttachAt(w, AgentInSession(w, OwnSession), "outfit", Level("full"));

        Assert.Equal((202, 200), (asked, attached));
        var target = await w.Target();
        Assert.Single(target.AttachedSkills);
        Assert.Equal(CapabilityRequest.Approved, Assert.Single(target.CapabilityRequests!).Status);
    }

    [Fact]
    public async Task Full_still_attaches_only_what_the_library_has()
    {
        using var w = NewWorld();

        var (status, _) = await AttachAt(w, AgentInSession(w, OwnSession), "no-such-skill", Level("full"));
        var (otherAgent, _) = await AttachAt(w, Signed(new
        {
            app = new { id = "nova", name = "Nova" },
            actor = new { kind = "agent", id = "other", entityId = Guid.NewGuid().ToString(), name = "Other" },
            beneficiary = new { kind = "user", id = Owner },
            context = new object[] { new { kind = "session", id = OwnSession } },
        }), "outfit", Level("full"));

        Assert.Equal(404, status);
        Assert.True(otherAgent is 403 or 404, $"status {otherAgent}");
        Assert.Empty((await w.Target()).AttachedSkills);
    }
}

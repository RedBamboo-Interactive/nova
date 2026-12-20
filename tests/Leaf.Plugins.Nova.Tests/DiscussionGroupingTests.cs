using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class DiscussionGroupingTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-11-19T14:00:00Z");
    private static GroupingInput[] Inputs => [new("a", "Lands of Lore inventory", "agent", []), new("b", "Lands of Lore icons", "agent", [])];
    private const string Output = """{"assignments":[{"discussionId":"a","group":"Lands of Lore","label":"Inventory","icon":"layout"},{"discussionId":"b","group":"Lands of Lore","label":"Icons","icon":"image"}],"groups":[{"name":"Lands of Lore","icon":"mountains","thumbnailDiscussionId":"b"}]}""";
    private const string SingletonOutput = """{"assignments":[{"discussionId":"a","group":"Lands of Lore","label":"Inventory","icon":"layout"}],"groups":[{"name":"Lands of Lore","icon":"mountains","thumbnailDiscussionId":"a"}]}""";
    private static DefaultHttpContext Human(string subject = "owner") => new() { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", subject)], "Bearer")) };

    [Fact]
    public void Strict_ids_and_lengths_prevent_model_invented_rows()
    {
        // Invented and repeated rows are dropped without discarding the valid rest of the answer.
        var invented = DiscussionGroupingPolicy.Parse(Output.Replace("\"a\"", "\"unknown\""), Inputs, null, Now);
        Assert.Equal("b", Assert.Single(invented.Assignments).DiscussionId);
        var repeated = DiscussionGroupingPolicy.Parse(Output.Replace("\"b\"", "\"a\""), Inputs, null, Now);
        Assert.Equal("Inventory", Assert.Single(repeated.Assignments).Label);
        var tooLong = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", new string('x', 91)), Inputs, null, Now);
        Assert.Equal("inventory", tooLong.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Throws<JsonException>(() => DiscussionGroupingPolicy.Parse(Output.Replace("\"a\"", "\"x\"").Replace("\"b\"", "\"y\""), Inputs, null, Now));
        Assert.Throws<JsonException>(() => DiscussionGroupingPolicy.Parse("[]", Inputs, null, Now));
        Assert.Throws<JsonException>(() => DiscussionGroupingPolicy.Parse("{\"assignments\":false}", Inputs, null, Now));
    }

    [Fact]
    public void A_recognizable_project_with_one_discussion_keeps_its_heading()
    {
        var result = DiscussionGroupingPolicy.Parse(SingletonOutput, Inputs, null, Now);
        Assert.Equal("Lands of Lore", Assert.Single(result.Assignments).Group);
        Assert.Equal("Lands of Lore", Assert.Single(result.GroupOrder));
        Assert.Equal("a", Assert.Single(result.Groups!).ThumbnailDiscussionId);
    }

    [Theory]
    [InlineData("Codex")]
    [InlineData(" openai codex ")]
    [InlineData("CODEX CLI")]
    public void Codex_provider_names_cannot_create_automatic_groups(string providerName)
    {
        var result = DiscussionGroupingPolicy.Parse(Output.Replace("Lands of Lore", providerName), Inputs, null, Now);
        Assert.Equal(2, result.Assignments.Length);
        Assert.All(result.Assignments, a => Assert.Null(a.Group));
        Assert.Empty(result.GroupOrder);
        Assert.Empty(result.Groups!);
    }

    [Fact]
    public async Task A_saved_codex_group_is_retired_and_can_be_reclassified_under_its_project()
    {
        var world = new World();
        await world.Refresh();
        var previous = world.Records.Rows[0].Data["projection"]!.AsObject();
        previous["fingerprint"] = "old-policy";
        previous["groupOrder"] = new JsonArray("Codex");
        previous["groups"]![0]!["name"] = "Codex";
        foreach (var assignment in previous["assignments"]!.AsArray()) assignment!["group"] = "Codex";

        var cached = await world.Read();
        Assert.All(cached.Assignments, a => Assert.Null(a.Group));
        Assert.Empty(cached.GroupOrder);
        Assert.Empty(cached.Groups!);
        Assert.Equal(1, world.Gateway.Calls);

        world.Gateway.Output = Output.Replace("Lands of Lore", "RedLeaf");
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal("RedLeaf", Assert.Single(refreshed.GroupOrder));
        Assert.All(refreshed.Assignments, a => Assert.Equal("RedLeaf", a.Group));
    }

    [Fact]
    public void Existing_meaningful_memberships_and_group_order_survive_additions()
    {
        var previous = DiscussionGroupingPolicy.Parse(Output, Inputs, null, Now);
        var inputs = Inputs.Append(new("c", "Cloud nodes", "agent", [])).ToArray();
        var result = DiscussionGroupingPolicy.Parse(Output.Replace("Lands of Lore", "Games"), inputs, previous, Now);
        Assert.Equal(["Lands of Lore"], result.GroupOrder);
        Assert.All(result.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
    }

    [Fact]
    public void Redundant_project_prefixes_are_removed()
    {
        var first = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "Lands of Lore: Inventory"), Inputs, null, Now);
        Assert.Equal("Inventory", first.Assignments.Single(a => a.DiscussionId == "a").Label);
        var exact = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "Lands of Lore"), Inputs, null, Now);
        Assert.Equal("Lands of Lore", exact.Assignments.Single(a => a.DiscussionId == "a").Label);
        var prefixWord = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "Lands of Lorekeepers"), Inputs, null, Now);
        Assert.Equal("Lands of Lorekeepers", prefixWord.Assignments.Single(a => a.DiscussionId == "a").Label);
    }

    [Fact]
    public void A_label_is_kept_while_its_canonical_title_is_unchanged()
    {
        var first = DiscussionGroupingPolicy.Parse(Output, Inputs, null, Now);
        var reworded = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "HUD and inventory").Replace("Icons", "Icon set"), Inputs, first, Now);
        Assert.Equal("Inventory", reworded.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Equal("Icons", reworded.Assignments.Single(a => a.DiscussionId == "b").Label);
        Assert.All(reworded.Assignments, a => Assert.Equal("Lands of Lore", a.Group));

        // A real title change frees the row for a new name; its neighbour keeps its own.
        var renamed = new GroupingInput[] { Inputs[0] with { Title = "Lands of Lore HUD" }, Inputs[1] };
        var relabelled = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "HUD").Replace("Icons", "Icon set"), renamed, reworded, Now);
        Assert.Equal("HUD", relabelled.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Equal("Icons", relabelled.Assignments.Single(a => a.DiscussionId == "b").Label);
    }

    [Fact]
    public void A_pinned_loose_label_is_compacted_when_the_row_joins_a_group()
    {
        var loose = DiscussionGroupingPolicy.Parse(Output.Replace("\"group\":\"Lands of Lore\",\"label\":\"Inventory\"", "\"group\":\"\",\"label\":\"Lands of Lore inventory\""), Inputs, null, Now);
        Assert.Null(loose.Assignments.Single(a => a.DiscussionId == "a").Group);
        var placed = DiscussionGroupingPolicy.Parse(Output.Replace("Inventory", "Inventory screens"), Inputs, loose, Now);
        var row = placed.Assignments.Single(a => a.DiscussionId == "a");
        Assert.Equal("Lands of Lore", row.Group);
        Assert.Equal("inventory", row.Label);
    }

    [Fact]
    public void Cached_metadata_is_retained_by_id_and_a_removed_member_invalidates_it()
    {
        var previous = DiscussionGroupingPolicy.Parse(Output, Inputs, null, Now);
        Assert.True(DiscussionGroupingPolicy.StillReadable(previous, Inputs.Append(new("c", "New", "agent", [])).ToArray()));
        Assert.False(DiscussionGroupingPolicy.StillReadable(previous, Inputs.Take(1).ToArray()));
        // An eligible row's identity may change: the view goes stale, it is not withdrawn.
        Assert.True(DiscussionGroupingPolicy.StillReadable(previous, [Inputs[0] with { Title = "New subject", Repositories = ["RedLeaf"], SessionId = "s2" }, Inputs[1]]));
    }

    [Fact]
    public void Unknown_icons_are_replaced_without_accepting_classes_or_urls()
    {
        var result = DiscussionGroupingPolicy.Parse(Output.Replace("layout", "https://evil.test/img"), Inputs, null, Now);
        Assert.Equal("chats-circle", result.Assignments[0].Icon);
        Assert.Equal("Lands of Lore inventory", result.Assignments[0].SourceTitle);
    }

    [Fact]
    public void Groups_have_their_own_stable_visual_identity()
    {
        var first = DiscussionGroupingPolicy.Parse(Output, Inputs, null, Now);
        var visual = Assert.Single(first.Groups!);
        Assert.Equal("mountains", visual.Icon);
        Assert.Equal("b", visual.ThumbnailDiscussionId);
        var refreshed = DiscussionGroupingPolicy.Parse(Output.Replace("mountains", "code")
            .Replace("\"thumbnailDiscussionId\":\"b\"", "\"thumbnailDiscussionId\":\"a\""), Inputs, first, Now);
        Assert.Equal(visual, Assert.Single(refreshed.Groups!));
    }

    [Fact]
    public void Model_thumbnail_choices_use_only_the_exact_reviewed_image_for_its_owner()
    {
        var output = JsonNode.Parse(Output)!;
        output["assignments"]![0]!["thumbnailId"] = "image-2";
        output["assignments"]![1]!["thumbnailId"] = "image-2";
        output["groups"]![0]!["thumbnailId"] = "image-2";
        DiscussionGroupingImageChoice[] images = [new("image-2", "b", "/api/assets/art.png")];
        var result = DiscussionGroupingPolicy.Parse(output.ToJsonString(), Inputs, null, Now, images);
        Assert.Null(result.Assignments[0].ThumbnailTarget);
        Assert.Equal("/api/assets/art.png", result.Assignments[1].ThumbnailTarget);
        Assert.Equal("/api/assets/art.png", Assert.Single(result.Groups!).ThumbnailTarget);
        var archived = DiscussionGroupingPolicy.RetainOpen(result, [Inputs[0]]);
        Assert.Null(Assert.Single(archived.Groups!).ThumbnailTarget);

        output["assignments"]![1]!["thumbnailId"] = "https://example.com/arbitrary.png";
        output["groups"]![0]!["thumbnailId"] = "https://example.com/arbitrary.png";
        var rejected = DiscussionGroupingPolicy.Parse(output.ToJsonString(), Inputs, null, Now, images);
        Assert.Null(rejected.Assignments[1].ThumbnailTarget);
        Assert.Null(Assert.Single(rejected.Groups!).ThumbnailTarget);

        var retained = DiscussionGroupingPolicy.Parse(Output, Inputs, result, Now);
        Assert.Equal("/api/assets/art.png", retained.Assignments[1].ThumbnailTarget);
        Assert.Equal("/api/assets/art.png", Assert.Single(retained.Groups!).ThumbnailTarget);
    }

    [Fact]
    public void Group_visuals_drop_unknown_duplicate_and_cross_group_members_without_failing_the_pass()
    {
        var foreign = DiscussionGroupingPolicy.Parse(Output.Replace("\"thumbnailDiscussionId\":\"b\"", "\"thumbnailDiscussionId\":\"foreign\""), Inputs, null, Now);
        Assert.Null(Assert.Single(foreign.Groups!).ThumbnailDiscussionId);
        var extra = Inputs.Append(new("c", "Unrelated", "agent", [])).ToArray();
        var crossGroup = DiscussionGroupingPolicy.Parse(Output.Replace("\"thumbnailDiscussionId\":\"b\"", "\"thumbnailDiscussionId\":\"c\""), extra, null, Now);
        Assert.Null(Assert.Single(crossGroup.Groups!).ThumbnailDiscussionId);
        var parsed = JsonNode.Parse(Output)!;
        var groups = parsed["groups"]!.AsArray();
        var duplicate = groups[0]!.DeepClone();
        duplicate["icon"] = "cube";
        groups.Add(duplicate);
        groups.Add(new JsonObject { ["name"] = "Unused heading", ["icon"] = "cube" });
        var first = DiscussionGroupingPolicy.Parse(parsed.ToJsonString(), Inputs, null, Now);
        Assert.Equal("mountains", Assert.Single(first.Groups!).Icon);
        parsed["groups"] = new JsonArray(42);
        Assert.Equal("chats-circle", Assert.Single(DiscussionGroupingPolicy.Parse(parsed.ToJsonString(), Inputs, null, Now).Groups!).Icon);
        parsed.AsObject().Remove("groups");
        var missing = DiscussionGroupingPolicy.Parse(parsed.ToJsonString(), Inputs, null, Now);
        Assert.Equal(new DiscussionGroupVisual("Lands of Lore", "chats-circle", null), Assert.Single(missing.Groups!));
        var fallback = DiscussionGroupingPolicy.Parse(Output.Replace("mountains", "invalid"), Inputs, null, Now);
        Assert.Equal("chats-circle", Assert.Single(fallback.Groups!).Icon);
    }

    [Fact]
    public async Task Legacy_snapshots_refresh_once_for_explicit_group_visuals()
    {
        var world = new World();
        await world.Refresh();
        world.Records.Rows[0].Data["projection"]!.AsObject().Remove("groups");
        Assert.Null((await world.Service().ReadAsync("owner", Human(), default)).SourceFingerprint);
        var result = await world.Service().RefreshAsync("owner", Human(), default);
        Assert.Single(result.Groups!);
        Assert.Equal(2, world.Gateway.Calls);
    }

    [Fact]
    public async Task Reads_do_no_inference_and_success_survives_a_new_service_instance()
    {
        var world = new World();
        Assert.Empty((await world.Read()).Assignments);
        Assert.Equal(0, world.Gateway.Calls);
        var result = await world.Refresh();
        Assert.Equal(2, result.Assignments.Length);
        Assert.Equal(1, world.Gateway.Calls);
        Assert.Single(world.Records.Rows);
        var restored = world.Service();
        Assert.Equal(result.Assignments, (await restored.ReadAsync("owner", Human(), default)).Assignments);
        await restored.RefreshAsync("owner", Human(), default);
        Assert.Equal(1, world.Gateway.Calls);
        Assert.Equal("Lands of Lore inventory", world.Entities.Items.First(e => e.TypeSlug == "discussion").Data["title"]!.ToString());
    }

    [Fact]
    public async Task Canonical_cache_owner_does_not_impersonate_a_local_browser_compute_beneficiary()
    {
        var local = new World();
        // The endpoint already resolved its canonical cache key to owner.
        var localContext = Human("local-user");
        localContext.Items[InstallationOwner.RequestItem] = "owner";
        await local.Service().RefreshAsync("owner", localContext, default);
        Assert.Equal("system", local.Gateway.Provenance!.OnBehalfOf.Kind);
        Assert.Equal("owner", Assert.Single(local.Records.Rows).UserId);
        var signedOwner = new World();
        await signedOwner.Refresh();
        Assert.Equal("user", signedOwner.Gateway.Provenance!.OnBehalfOf.Kind);
        Assert.Equal("owner", signedOwner.Gateway.Provenance!.OnBehalfOf.Id);
    }

    [Fact]
    public async Task Concurrent_clients_share_one_completion_and_one_snapshot()
    {
        var world = new World();
        await Task.WhenAll(world.Refresh(), world.Refresh(), world.Refresh());
        Assert.Equal(1, world.Gateway.Calls);
        Assert.Single(world.Records.Rows);
        Assert.Contains("\"qualityTier\":\"fast\"", world.Gateway.Body);
        Assert.Contains("\"provider\":\"codex-default\"", world.Gateway.Body);
        Assert.Contains("\"requireToolFree\":true", world.Gateway.Body);
        Assert.NotNull(world.Gateway.Provenance);
    }

    [Fact]
    public async Task Unauthorized_confidential_archived_and_special_rows_never_enter_inference()
    {
        var world = new World();
        world.Add("private", "TOP SECRET", confidential: true);
        world.Add("foreign", "SOMEONE ELSE", owner: "other");
        world.Add("archive", "ANCIENT", status: "archived");
        world.Add("live", "LIVE PERSONAL", type: "live");
        foreach (var id in new[] { "private", "foreign", "archive", "live" })
            world.AddMessage(id, $"Excluded opening for {id}");
        await world.Refresh();
        Assert.Empty(world.Messages.Reads);
        Assert.DoesNotContain("Excluded opening", world.Gateway.Body);
        Assert.DoesNotContain("TOP SECRET", world.Gateway.Body);
        Assert.DoesNotContain("SOMEONE ELSE", world.Gateway.Body);
        Assert.DoesNotContain("ANCIENT", world.Gateway.Body);
        Assert.DoesNotContain("LIVE PERSONAL", world.Gateway.Body);
        Assert.Empty((await world.Service().ReadAsync("other", Human("other"), default)).Assignments);
    }

    [Fact]
    public async Task Generic_title_classification_uses_only_bounded_human_context_and_does_not_store_it()
    {
        var world = new World();
        world.Entities.Items.First(e => e.TypeSlug == "discussion").Data["title"] = "Where should this live?";
        world.AddMessage("a", "HIDDEN EVENT", "agent-note");
        world.AddMessage("a", "QUEUED TEXT", "queued-user-message");
        world.AddMessage("a", "ASSISTANT TEXT", role: "assistant");
        world.AddMessage("a", "<nova-context>INJECTED CONTEXT</nova-context> I want to start a story roleplay. " + new string('x', 400) + "TRUNCATED TAIL");
        world.AddMessage("a", "My character is the navigator.");
        for (var i = 0; i < 5; i++) world.AddMessage("a", $"Later accepted turn {i}");
        world.AddMessage("a", "BEYOND EXCERPT LIMIT");
        world.Gateway.Output = SingletonOutput.Replace("Lands of Lore", "Roleplay").Replace("Inventory", "Starting a story");

        await world.Read();
        Assert.Empty(world.Messages.Reads);
        var result = await world.Refresh();
        Assert.Equal("Roleplay", Assert.Single(result.GroupOrder));
        Assert.Equal("Where should this live?", Assert.Single(result.Assignments).SourceTitle);
        Assert.Contains("I want to start a story roleplay", world.Gateway.Body);
        Assert.Contains("My character is the navigator", world.Gateway.Body);
        Assert.Contains("Later accepted turn 3", world.Gateway.Body);
        foreach (var excluded in new[] { "HIDDEN EVENT", "QUEUED TEXT", "ASSISTANT TEXT", "INJECTED CONTEXT", "TRUNCATED TAIL", "Later accepted turn 4", "BEYOND EXCERPT LIMIT" })
            Assert.DoesNotContain(excluded, world.Gateway.Body);
        Assert.DoesNotContain("My character is the navigator", Assert.Single(world.Records.Rows).Data.ToJsonString());
        await world.Read();
        world.Later();
        await world.Refresh();
        Assert.Single(world.Messages.Reads);
    }

    [Fact]
    public async Task A_later_final_reply_can_supply_project_context_once_the_discussion_is_established()
    {
        var world = new World();
        world.AttachSession("a", "session-a");
        world.AttachSession("b", "session-b", confidential: true);
        world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("a")).Data["title"] = "Tool square redesign";
        for (var i = 0; i < 4; i++) world.AddMessage("a", $"Design choice {i}");
        world.AddMessage("b", "Ordinary user message");
        var initialOutput = JsonNode.Parse(Output)!;
        initialOutput["assignments"]!.AsArray().Single(row => row!["discussionId"]!.GetValue<string>() == "a")!["group"] = "";
        world.Gateway.Output = initialOutput.ToJsonString();
        var first = await world.Refresh();
        Assert.Null(first.Assignments.Single(row => row.DiscussionId == "a").Group);

        world.Gateway.Transcript =
        [
            new() { Role = "assistant", EventType = "text", Phase = "commentary", Content = "COMMENTARY ONLY" },
            new() { Role = "assistant", EventType = "tool_result", Phase = "final_answer", Content = "TOOL OUTPUT" },
            new() { Role = "assistant", EventType = "text", Phase = "final_answer", ParentToolUseId = "background", Content = "BACKGROUND REPLY" },
            new() { Role = "assistant", EventType = "text", Phase = "final_answer", Content =
                "<nova-context>INJECTED FINAL CONTEXT</nova-context> This is the shared Code chat UI for Compute jobs." },
        ];
        world.Gateway.Output = SingletonOutput.Replace("Lands of Lore", "Code");
        // The eighth message crosses the last context step.
        for (var i = 0; i < 4; i++) world.AddMessage("a", i == 3 ? "Let's implement it." : $"Detail {i}");

        var cached = await world.Read();
        Assert.NotEqual(cached.Fingerprint, cached.SourceFingerprint);
        Assert.Single(world.Gateway.TranscriptReads);

        world.Later();
        var updated = await world.Refresh();
        Assert.Equal("Code", updated.Assignments.Single(row => row.DiscussionId == "a").Group);
        Assert.Equal(new[] { "session-a", "session-a" }, world.Gateway.TranscriptReads);
        Assert.Contains("shared Code chat UI for Compute jobs", world.Gateway.Body);
        foreach (var excluded in new[] { "COMMENTARY ONLY", "TOOL OUTPUT", "BACKGROUND REPLY", "INJECTED FINAL CONTEXT" })
            Assert.DoesNotContain(excluded, world.Gateway.Body);
        Assert.DoesNotContain("shared Code chat UI", world.Records.Rows[^1].Data.ToJsonString());
    }

    [Fact]
    public async Task Rechecks_access_after_reading_context_before_sending_inference()
    {
        var world = new World();
        world.AddMessage("a", "CONTENT MADE PRIVATE DURING READ");
        world.Messages.AfterRead = () => world.Entities.Items.First(e => e.TypeSlug == "discussion").Data["confidential"] = true;
        await world.Refresh();
        Assert.Equal(0, world.Gateway.Calls);
        Assert.Empty(world.Records.Rows);
    }

    [Fact]
    public async Task Rechecks_access_after_inference_and_does_not_store_a_raced_result()
    {
        var world = new World();
        world.Gateway.BeforeReturn = () => world.Entities.Items.First(e => e.TypeSlug == "discussion").Data["confidential"] = true;
        var result = await world.Refresh();
        Assert.Empty(result.Assignments);
        Assert.Empty(world.Records.Rows);
    }

    [Fact]
    public async Task Disabling_grouping_cancels_an_inflight_pass_without_saving_its_result()
    {
        var world = new World();
        using var cancelled = new CancellationTokenSource();
        // Simulate a provider racing cancellation and still returning valid output.
        world.Gateway.BeforeReturn = cancelled.Cancel;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            world.Service().RefreshAsync("owner", Human(), cancelled.Token));
        Assert.Empty(world.Records.Rows);
        Assert.Equal(0, (await world.Read()).RetryAfterSeconds);

        world.Gateway.BeforeReturn = null;
        var replacement = await world.Refresh();
        Assert.Equal(replacement.Fingerprint, replacement.SourceFingerprint);
        Assert.Equal(2, world.Gateway.Calls);
        Assert.Single(world.Records.Rows);
    }

    [Theory]
    [InlineData("archiving")]
    [InlineData("archived")]
    public async Task Verified_archive_projects_the_surviving_rows_without_reclassification(string status)
    {
        var world = new World();
        var original = await world.Refresh();
        var member = world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b"));
        member.Data["status"] = status;

        var current = await world.Read();
        Assert.Equal(current.Fingerprint, current.SourceFingerprint);
        Assert.Equal("a", Assert.Single(current.Assignments).DiscussionId);
        Assert.Equal("Lands of Lore", Assert.Single(current.GroupOrder));
        Assert.Null(Assert.Single(current.Groups!).ThumbnailDiscussionId);
        world.Later();
        await world.Refresh();
        Assert.Equal(1, world.Gateway.Calls);
        Assert.Single(world.Records.Rows);

        member.Data["status"] = "idle";
        Assert.Equal(original.Assignments, (await world.Read()).Assignments);
        member.Data["status"] = status;
        member.Data["confidential"] = true;
        Assert.Empty((await world.Read()).Assignments);
    }

    [Fact]
    public async Task New_inputs_keep_surviving_groups_after_archive_even_when_the_model_leaves_them_ungrouped()
    {
        var world = new World();
        await world.Refresh();
        world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b")).Data["status"] = "archived";
        world.Add("c", "Newly opened topic");
        var cached = await world.Read();
        Assert.NotEqual(cached.Fingerprint, cached.SourceFingerprint);
        Assert.Equal("a", Assert.Single(cached.Assignments).DiscussionId);

        world.Gateway.Output = """{"assignments":[{"discussionId":"a","group":"","label":"Inventory","icon":"layout"}],"groups":[]}""";
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal(refreshed.Fingerprint, refreshed.SourceFingerprint);
        Assert.Equal("Lands of Lore", Assert.Single(refreshed.Assignments).Group);
        Assert.Null(Assert.Single(refreshed.Groups!).ThumbnailDiscussionId);
        Assert.Equal(2, world.Gateway.Calls);
        Assert.DoesNotContain("Lands of Lore icons", world.Gateway.Body);
        // A verified archive no longer makes the model start cold: surviving rows offer their prior choices.
        var userData = world.PromptData();
        Assert.Equal("Lands of Lore", Assert.Single(userData["existingGroups"]!.AsArray())!.GetValue<string>());
        Assert.Equal("a", Assert.Single(userData["existingAssignments"]!.AsArray())!["discussionId"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_message_or_a_new_discussion_arriving_during_the_pass_keeps_the_result()
    {
        var world = new World();
        world.Gateway.BeforeReturn = () => { world.AddMessage("a", "Another turn"); world.Add("c", "Opened meanwhile"); };
        var refreshed = await world.Refresh();
        Assert.Single(world.Records.Rows);
        Assert.Equal(0, refreshed.RetryAfterSeconds);
        Assert.NotEqual(refreshed.Fingerprint, refreshed.SourceFingerprint);
        Assert.Equal(["a", "b"], refreshed.Assignments.Select(a => a.DiscussionId).Order().ToArray());
        Assert.All(refreshed.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
    }

    [Fact]
    public async Task A_new_message_refreshes_placement_without_rewording_existing_labels()
    {
        var world = new World();
        await world.Refresh();
        world.AddMessage("a", "Another turn");
        world.Gateway.Output = Output.Replace("Inventory", "Inventory screen work").Replace("Icons", "Icon pass");

        var cached = await world.Read();
        Assert.NotEqual(cached.Fingerprint, cached.SourceFingerprint);
        world.Later();
        var refreshed = await world.Refresh();

        Assert.Equal(2, world.Records.Rows.Count);
        Assert.Equal("Inventory", refreshed.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Equal("Icons", refreshed.Assignments.Single(a => a.DiscussionId == "b").Label);
        Assert.Equal(refreshed.Fingerprint, refreshed.SourceFingerprint);
    }

    [Fact]
    public async Task A_renamed_row_offers_its_previous_group_as_a_hint_without_pinning_it()
    {
        var world = new World();
        await world.Refresh();
        world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b")).Data["title"] = "Lands of Lore palette";
        world.Gateway.Output = Output.Replace("\"discussionId\":\"b\",\"group\":\"Lands of Lore\"", "\"discussionId\":\"b\",\"group\":\"Art\"")
            .Replace("\"groups\":[", "\"groups\":[{\"name\":\"Art\",\"icon\":\"paint-brush\"},");
        world.Later();
        var refreshed = await world.Refresh();
        var hinted = world.PromptData()["existingAssignments"]!.AsArray().Single(a => a!["discussionId"]!.GetValue<string>() == "b")!;
        Assert.Equal("Lands of Lore", hinted["group"]!.GetValue<string>());
        Assert.Equal("Art", refreshed.Assignments.Single(a => a.DiscussionId == "b").Group);
        Assert.Equal("Lands of Lore", refreshed.Assignments.Single(a => a.DiscussionId == "a").Group);
    }

    [Fact]
    public async Task The_owners_nova_classifies_even_when_another_agents_row_sorts_first()
    {
        var world = new World();
        var other = Guid.NewGuid().ToString();
        world.Entities.Items.Add(new(Guid.Parse(other), "agent", "gemma", "Gemma", new JsonObject { ["provider"] = "ollama-local" }, Now, Now, null));
        world.Add("0", "Roleplay scenario test", agent: other);
        world.NovaAgentId = world.AgentId;
        await world.Refresh();
        var request = JsonNode.Parse(world.Gateway.Body)!;
        Assert.Equal("codex-default", request["provider"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_archived_member_becoming_confidential_during_refresh_discards_the_retained_groups()
    {
        var world = new World();
        await world.Refresh();
        var archived = world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b"));
        archived.Data["status"] = "archived";
        world.Add("c", "New discussion");
        world.Gateway.Output = """{"assignments":[{"discussionId":"a","group":"","label":"Inventory","icon":"layout"}],"groups":[]}""";
        world.Gateway.BeforeReturn = () => archived.Data["confidential"] = true;

        world.Later();
        var refreshed = await world.Refresh();
        // The model was offered hints derived with that member, so its answer is not stored either.
        Assert.Empty(refreshed.Assignments);
        Assert.Empty(refreshed.GroupOrder);
        Assert.Empty(refreshed.Groups!);
        Assert.Single(world.Records.Rows);

        world.Gateway.BeforeReturn = null;
        world.Later();
        var cold = await world.Refresh();
        Assert.Empty(world.PromptData()["existingAssignments"]!.AsArray());
        Assert.Null(Assert.Single(cold.Assignments, a => a.DiscussionId == "a").Group);
    }

    [Fact]
    public async Task An_added_discussion_and_a_renamed_member_keep_the_untouched_group_visible()
    {
        var world = new World();
        await world.Refresh();
        world.Add("c", "A different project");
        var added = await world.Read();
        Assert.Equal(2, added.Assignments.Length);
        Assert.NotEqual(added.Fingerprint, added.SourceFingerprint);

        var renamed = world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b"));
        renamed.Data["title"] = "A changed subject";
        var pending = await world.Read();
        // The renamed row keeps its group while a pass decides; it shows its live title, not the stale label.
        Assert.Equal(["a", "b"], pending.Assignments.Select(a => a.DiscussionId).Order().ToArray());
        Assert.All(pending.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
        Assert.Equal("A changed subject", pending.Assignments.Single(a => a.DiscussionId == "b").Label);
        Assert.Equal("Lands of Lore", Assert.Single(pending.GroupOrder));
        Assert.Equal("b", Assert.Single(pending.Groups!).ThumbnailDiscussionId);
        Assert.NotEqual(pending.Fingerprint, pending.SourceFingerprint);

        world.Gateway.Output = "Incomplete JSON";
        world.Later();
        var failed = await world.Refresh();
        Assert.Equal(pending.Assignments, failed.Assignments);
        Assert.Equal(pending.GroupOrder, failed.GroupOrder);
        Assert.True(failed.RetryAfterSeconds > 0);
    }

    [Fact]
    public async Task Growing_a_discussions_opening_keeps_its_group_during_and_after_refresh()
    {
        var world = new World();
        world.AddMessage("b", "Review inventory icons");
        world.AddMessage("b", "First reply", role: "assistant");
        var saved = await world.Refresh();

        // The third message crosses from the first step to the opening exchange.
        world.AddMessage("b", "Check the palette too");
        var reads = world.Messages.Reads.Count;
        var pending = await world.Read();
        Assert.NotEqual(pending.Fingerprint, pending.SourceFingerprint);
        Assert.Equal(saved.Assignments, pending.Assignments);
        Assert.Equal(saved.Groups, pending.Groups);
        Assert.Equal(reads, world.Messages.Reads.Count);
        Assert.Equal(1, world.Gateway.Calls);

        var output = JsonNode.Parse(Output)!;
        output["assignments"]!.AsArray().Single(row => row!["discussionId"]!.GetValue<string>() == "b")!["group"] = "";
        world.Gateway.Output = output.ToJsonString();
        world.Later();
        var updated = await world.Refresh();
        Assert.Equal(updated.Fingerprint, updated.SourceFingerprint);
        Assert.Equal("Lands of Lore", updated.Assignments.Single(row => row.DiscussionId == "b").Group);
        Assert.Equal(2, world.Gateway.Calls);

        for (var i = 0; i < 4; i++) world.AddMessage("b", $"Opening turn {i}");
        world.Later();
        Assert.Equal(updated.SourceFingerprint, (await world.Refresh()).SourceFingerprint);
        Assert.Equal(2, world.Gateway.Calls);

        world.AddMessage("b", "Eighth message");
        world.Later();
        var established = await world.Refresh();
        Assert.NotEqual(updated.SourceFingerprint, established.SourceFingerprint);
        Assert.Equal(3, world.Gateway.Calls);

        // An established discussion is never reclassified for growth alone.
        for (var i = 0; i < 24; i++) world.AddMessage("b", $"Later turn {i}");
        world.Later();
        Assert.Equal(established.SourceFingerprint, (await world.Refresh()).SourceFingerprint);
        Assert.Equal(3, world.Gateway.Calls);

        // A shrunken discussion keeps its group; the changed step only makes the view stale.
        var member = world.Entities.Items.Single(entity => entity.Slug == DiscussionStore.Slug("b"));
        member.Data["message_count"] = 2;
        var shrunk = await world.Read();
        Assert.Equal("Lands of Lore", shrunk.Assignments.Single(row => row.DiscussionId == "b").Group);
        Assert.NotEqual(shrunk.Fingerprint, shrunk.SourceFingerprint);
    }

    [Theory]
    [InlineData(-1, 0)]
    [InlineData(0, 0)]
    [InlineData(1, 1)]
    [InlineData(2, 1)]
    [InlineData(3, 3)]
    [InlineData(7, 3)]
    [InlineData(8, 8)]
    [InlineData(9, 8)]
    [InlineData(20, 8)]
    [InlineData(1000, 8)]
    public void Context_revisions_change_only_at_discrete_steps(int messageCount, int step)
        => Assert.Equal(step, DiscussionGroupingPolicy.ContextRevision(messageCount));

    [Fact]
    public async Task Snapshots_saved_with_per_message_revisions_stay_grouped_across_the_upgrade()
    {
        var world = new World();
        var saved = await world.Refresh();
        // Before the step policy, revisions were raw counts (every message to 12, then every 8) under v9.
        var projection = world.Records.Rows[0].Data["projection"]!.AsObject();
        projection["fingerprint"] = "group-labels-v9-fingerprint";
        foreach (var (id, revision, count) in new[] { ("a", 20, 23), ("b", 28, 29) })
        {
            projection["inputs"]!.AsArray().Single(input => input!["id"]!.GetValue<string>() == id)!["openingRevision"] = revision;
            world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug(id)).Data["message_count"] = count;
        }

        // A restarted service on the new policy still shows the stored grouping while it schedules one pass.
        var upgraded = await world.Service().ReadAsync("owner", Human(), default);
        Assert.Equal(saved.Assignments, upgraded.Assignments);
        Assert.Equal(["Lands of Lore"], upgraded.GroupOrder);
        Assert.Equal(saved.Groups, upgraded.Groups);
        Assert.NotEqual(upgraded.Fingerprint, upgraded.SourceFingerprint);

        // A legacy raw count is compared as its step, so the upgrade alone never frees a row to move.
        var label = new DiscussionGroupLabel("a", "Lands of Lore inventory", "Lands of Lore", "Inventory", "layout");
        bool Changed(int stored, int current) => DiscussionGroupingPolicy.MeaningChanged(label,
            new("v9", [new("a", "Lands of Lore inventory", "agent", [], stored)], [label], ["Lands of Lore"], Now),
            new("a", "Lands of Lore inventory", "agent", [], DiscussionGroupingPolicy.ContextRevision(current)));
        Assert.False(Changed(28, 9));
        Assert.False(Changed(12, 8));
        Assert.False(Changed(5, 7));
        Assert.False(Changed(5, 2));
        Assert.True(Changed(2, 3));
        Assert.True(Changed(5, 8));
    }

    [Fact]
    public async Task The_pass_floor_returns_the_previous_grouping_without_inference_until_it_ends()
    {
        var world = new World();
        // The floor is measured from the start of the previous pass, not its end.
        world.Gateway.BeforeReturn = () => world.Clock.Advance(TimeSpan.FromSeconds(30));
        var first = await world.Refresh();
        world.Gateway.BeforeReturn = null;
        Assert.Equal(first.Fingerprint, first.SourceFingerprint);
        Assert.Equal(150, first.NextPassAfterSeconds);

        world.Add("c", "A different project");
        world.Clock.Advance(TimeSpan.FromSeconds(149));
        foreach (var view in new[] { await world.Refresh(), await world.Refresh(), await world.Read() })
        {
            Assert.Equal(1, world.Gateway.Calls);
            Assert.NotEqual(view.Fingerprint, view.SourceFingerprint);
            Assert.Equal(1, view.NextPassAfterSeconds);
            Assert.Equal(0, view.RetryAfterSeconds);
            Assert.Equal(["a", "b"], view.Assignments.Select(a => a.DiscussionId).Order().ToArray());
            Assert.All(view.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
            Assert.Equal(["Lands of Lore"], view.GroupOrder);
        }
        var deferred = await world.Refresh();
        Assert.False(deferred.AttemptFailed);
        Assert.Single(world.Records.Rows);

        world.Clock.Advance(TimeSpan.FromSeconds(1));
        var next = await world.Refresh();
        Assert.Equal(2, world.Gateway.Calls);
        Assert.Equal(next.Fingerprint, next.SourceFingerprint);
        Assert.Equal(180, next.NextPassAfterSeconds);
    }

    [Fact]
    public async Task A_failure_backoff_longer_than_the_pass_floor_still_applies()
    {
        var world = new World();
        world.Gateway.Status = HttpStatusCode.GatewayTimeout;
        world.Gateway.BeforeReturn = () => world.Clock.Advance(TimeSpan.FromSeconds(100));
        var failed = await world.Refresh();
        world.Gateway.BeforeReturn = null;
        Assert.True(failed.AttemptFailed);
        Assert.Equal(120, failed.RetryAfterSeconds);
        Assert.Equal(80, failed.NextPassAfterSeconds);

        world.Clock.Advance(TimeSpan.FromSeconds(80));
        var waiting = await world.Refresh();
        Assert.Equal(1, world.Gateway.Calls);
        Assert.False(waiting.AttemptFailed);
        Assert.Equal(40, waiting.RetryAfterSeconds);
        Assert.Equal(0, waiting.NextPassAfterSeconds);

        world.Clock.Advance(TimeSpan.FromSeconds(40));
        world.Gateway.Status = HttpStatusCode.OK;
        var recovered = await world.Refresh();
        Assert.Equal(2, world.Gateway.Calls);
        Assert.Equal(recovered.Fingerprint, recovered.SourceFingerprint);
    }

    [Fact]
    public async Task Explicit_corrections_persist_independently_and_are_scoped_to_eligible_owner_rows()
    {
        var world = new World();
        await world.Refresh();
        var owner = Human();
        var service = world.Service();
        Assert.True(await service.CorrectAsync("owner", owner, [new("a", "RedLeaf"), new("b", null)], default));
        Assert.False(await service.CorrectAsync("other", Human("other"), [new("a", "Wrong Owner")], default));
        var restored = await world.Service().ReadAsync("owner", owner, default);
        Assert.Equal("RedLeaf", restored.Assignments.Single(a => a.DiscussionId == "a").Group);
        Assert.Null(restored.Assignments.Single(a => a.DiscussionId == "b").Group);
        Assert.Equal("RedLeaf", Assert.Single(restored.GroupOrder));
        Assert.Null(Assert.Single(restored.Groups!).ThumbnailDiscussionId);
        Assert.Equal(restored.Fingerprint, restored.SourceFingerprint);
        Assert.Equal(1, world.Gateway.Calls);

        var first = world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("a"));
        first.Data["confidential"] = true;
        var after = await world.Read();
        Assert.DoesNotContain(after.Assignments, a => a.DiscussionId == "a");
        Assert.DoesNotContain("RedLeaf", after.GroupOrder);
    }

    [Fact]
    public async Task Newly_confidential_member_invalidates_saved_group_names_on_read()
    {
        var world = new World();
        await world.Refresh();
        world.Entities.Items.First(e => e.TypeSlug == "discussion").Data["confidential"] = true;
        var result = await world.Read();
        Assert.Empty(result.Assignments);
        Assert.Empty(result.GroupOrder);
    }

    [Fact]
    public async Task Malformed_or_failed_model_output_backs_off_without_mutating_discussions()
    {
        var world = new World();
        world.Gateway.Output = "Not JSON";
        var result = await world.Refresh();
        Assert.Empty(result.Assignments);
        Assert.True(result.RetryAfterSeconds > 0);
        await world.Refresh();
        Assert.Equal(1, world.Gateway.Calls);
        Assert.Empty(world.Records.Rows);
    }

    [Fact]
    public async Task Anonymous_endpoints_do_not_read_or_refresh_a_projection()
    {
        var world = new World();
        var context = new DefaultHttpContext();
        var read = await Endpoints.DiscussionGroupingEndpoints.ReadAsync(context, world.Service());
        var refresh = await Endpoints.DiscussionGroupingEndpoints.RefreshAsync(context, world.Service());
        Assert.Equal(401, ((IStatusCodeHttpResult)read).StatusCode);
        Assert.Equal(401, ((IStatusCodeHttpResult)refresh).StatusCode);
        Assert.Equal(0, world.Gateway.Calls);
        Assert.Empty(world.Records.Rows);
    }

    [Fact]
    public async Task Empty_list_skips_inference_and_one_discussion_can_get_a_project()
    {
        var world = new World();
        world.Entities.Items.RemoveAll(e => e.TypeSlug == "discussion" && e.Data["discussion_id"]!.ToString() == "b");
        world.Gateway.Output = SingletonOutput;
        var one = await world.Refresh();
        Assert.Equal(one.Fingerprint, one.SourceFingerprint);
        Assert.Single(one.GroupOrder);
        world.Entities.Items.RemoveAll(e => e.TypeSlug == "discussion");
        var none = await world.Refresh();
        Assert.Equal(none.Fingerprint, none.SourceFingerprint);
        Assert.Empty(none.GroupOrder);
        Assert.Equal(1, world.Gateway.Calls);
    }
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_full_grouping_pass_uses_the_callers_lifetime(bool cancel)
    {
        var world = new World();
        for (var index = 0; index < 61; index++)
            world.Add($"row-{index}", $"Topic {index}");
        world.Gateway.Output = JsonSerializer.Serialize(new
        {
            assignments = new[] { "a", "b" }.Concat(Enumerable.Range(0, 61).Select(index => $"row-{index}"))
                .Select(id => new { discussionId = id, group = "Project", label = id, icon = "layout" }),
        });

        var clock = new GroupingClock();
        var log = new GroupingLog();
        var admitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        world.Gateway.WaitForResponse = async ct =>
        {
            admitted.TrySetResult();
            await completed.Task.WaitAsync(ct);
        };

        var service = world.Service(clock, log);
        using var caller = new CancellationTokenSource();
        var refresh = service.RefreshAsync("owner", Human(), caller.Token);
        await admitted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var request = JsonNode.Parse(world.Gateway.Body)!;
        Assert.True(request["callerManagedDeadline"]!.GetValue<bool>());
        Assert.Null(request["timeout"]);
        Assert.NotNull(world.Gateway.Provenance!.Trace.CorrelationId);
        clock.Advance(TimeSpan.FromMinutes(12));
        Assert.False(refresh.IsCompleted);

        if (cancel)
        {
            caller.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => refresh.WaitAsync(TimeSpan.FromSeconds(5)));
            var cached = await service.ReadAsync("owner", Human(), default);
            Assert.Null(cached.SourceFingerprint);
            Assert.Equal(0, cached.RetryAfterSeconds);
            Assert.Empty(log.Warnings);
            Assert.Equal(1, world.Gateway.Calls);
            Assert.Empty(world.Records.Rows);
        }
        else
        {
            completed.SetResult();
            var result = await refresh.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(63, result.Assignments.Length);
            Assert.Equal(result.Fingerprint, result.SourceFingerprint);
            Assert.Empty(log.Warnings);
            Assert.Single(world.Records.Rows);
        }
    }

    [Fact]
    public async Task A_wire_504_is_logged_separately_and_retry_after_cooldown_can_recover()
    {
        var world = new World();
        var clock = new GroupingClock();
        var log = new GroupingLog();
        var service = world.Service(clock, log);
        world.Gateway.Status = HttpStatusCode.GatewayTimeout;
        world.Gateway.Output = "Sensitive synthetic model text";
        var failed = await service.RefreshAsync("owner", Human(), default);
        Assert.True(failed.AttemptFailed);
        Assert.Equal(120, failed.RetryAfterSeconds);
        Assert.Empty(world.Records.Rows);
        var warning = Assert.Single(log.Warnings);
        Assert.Contains("compute_http_failure", warning);
        Assert.Contains("HTTP 504", warning);
        Assert.DoesNotContain(world.Gateway.Output, warning);

        Assert.False((await service.RefreshAsync("owner", Human(), default)).AttemptFailed);
        Assert.Equal(1, world.Gateway.Calls);
        clock.Advance(TimeSpan.FromSeconds(120));
        // The backoff has ended, but the pass floor from the failed pass's start still holds.
        var floor = await service.RefreshAsync("owner", Human(), default);
        Assert.Equal(1, world.Gateway.Calls);
        Assert.False(floor.AttemptFailed);
        Assert.Equal(0, floor.RetryAfterSeconds);
        Assert.Equal(60, floor.NextPassAfterSeconds);
        clock.Advance(TimeSpan.FromSeconds(60));
        world.Gateway.Status = HttpStatusCode.OK;
        world.Gateway.Output = Output;
        var recovered = await service.RefreshAsync("owner", Human(), default);
        Assert.Equal(recovered.Fingerprint, recovered.SourceFingerprint);
        Assert.Equal(2, world.Gateway.Calls);
        Assert.Single(world.Records.Rows);
    }

    [Fact]
    public async Task A_failed_refresh_rechecks_access_before_returning_previous_groups()
    {
        var world = new World();
        var saved = await world.Refresh();
        Assert.Equal(2, saved.Assignments.Length);
        world.Add("new", "An unrelated fixture");
        world.Gateway.Status = HttpStatusCode.GatewayTimeout;
        world.Gateway.BeforeReturn = () =>
            world.Entities.Items.Single(e => e.Slug == DiscussionStore.Slug("b")).Data["confidential"] = true;

        world.Later();
        var failed = await world.Refresh();

        Assert.True(failed.AttemptFailed);
        Assert.Null(failed.SourceFingerprint);
        Assert.Empty(failed.Assignments);
        Assert.Empty(failed.GroupOrder);
        Assert.Single(world.Records.Rows);
    }

    // Stable membership: a row changes group only when its meaning changed, and never drops to Ungrouped.

    private static string Assign(params (string Id, string Group)[] rows) => JsonSerializer.Serialize(new
    {
        assignments = rows.Select(row => new { discussionId = row.Id, group = row.Group, label = "Label " + row.Id, icon = "layout" }),
        groups = rows.Select(row => row.Group).Where(group => group.Length > 0).Distinct().Select(group => new { name = group, icon = "cube" }),
    });

    private static string? GroupOf(DiscussionGroupingView view, string id) => view.Assignments.SingleOrDefault(a => a.DiscussionId == id)?.Group;
    private static string? GroupOf(DiscussionGroupingSnapshot snapshot, string id) => snapshot.Assignments.SingleOrDefault(a => a.DiscussionId == id)?.Group;

    [Theory]
    [InlineData("Lands of Lore \u2014 Inventory")]
    [InlineData("Lands of Lore\u2014Inventory")]
    [InlineData("Lands of Lore \u2013 Inventory")]
    [InlineData("Lands of Lore \u00B7 Inventory")]
    [InlineData("Lands of Lore | Inventory")]
    public void Typographic_separators_after_the_group_name_are_compacted(string label)
    {
        var result = DiscussionGroupingPolicy.Parse(Output.Replace("\"Inventory\"", JsonSerializer.Serialize(label)), Inputs, null, Now);
        Assert.Equal("Inventory", result.Assignments.Single(a => a.DiscussionId == "a").Label);
    }

    [Fact]
    public async Task Attaching_and_detaching_a_worktree_never_shows_a_grouped_row_ungrouped_or_moves_it()
    {
        var world = new World();
        var saved = await world.Refresh();
        world.AttachWorktree("a", "RedLeaf");
        var attached = await world.Read();
        Assert.Equal(saved.Assignments, attached.Assignments);
        Assert.Equal(saved.Groups, attached.Groups);
        Assert.NotEqual(attached.Fingerprint, attached.SourceFingerprint);

        // The pass the repository change triggers suggests another group: repositories alone never move a row.
        world.Gateway.Output = Assign(("a", "RedLeaf"), ("b", "Lands of Lore"));
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal(refreshed.Fingerprint, refreshed.SourceFingerprint);
        Assert.Equal("Lands of Lore", GroupOf(refreshed, "a"));
        Assert.Equal(["Lands of Lore"], refreshed.GroupOrder);

        world.DetachWorktrees("a");
        var detached = await world.Read();
        Assert.Equal("Lands of Lore", GroupOf(detached, "a"));
        Assert.Equal("Inventory", detached.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.NotEqual(detached.Fingerprint, detached.SourceFingerprint);
        world.Gateway.Output = Assign(("a", "RedCompute"), ("b", ""));
        world.Later();
        var again = await world.Refresh();
        Assert.All(again.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
        Assert.Equal(3, world.Gateway.Calls);
    }

    [Fact]
    public async Task A_session_change_keeps_the_group_and_drops_only_the_session_bound_thumbnail()
    {
        var world = new World();
        world.AttachSession("b", "session-1");
        var saved = await world.Refresh();
        Assert.Equal("b", Assert.Single(saved.Groups!).ThumbnailDiscussionId);

        world.AttachSession("b", "session-2");
        var moved = await world.Read();
        Assert.Equal(saved.Assignments, moved.Assignments);
        Assert.Null(Assert.Single(moved.Groups!).ThumbnailDiscussionId);
        Assert.NotEqual(moved.Fingerprint, moved.SourceFingerprint);

        world.Gateway.Output = Assign(("a", "Lands of Lore"), ("b", "Smart Home"));
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal("Lands of Lore", GroupOf(refreshed, "b"));
        var hinted = world.PromptData()["existingAssignments"]!.AsArray().Single(a => a!["discussionId"]!.GetValue<string>() == "b")!;
        Assert.True(hinted["groupFixed"]!.GetValue<bool>());
    }

    [Fact]
    public async Task A_retitled_row_keeps_its_group_with_its_live_title_until_a_pass_may_move_it()
    {
        var world = new World();
        await world.Refresh();
        world.Discussion("a").Data["title"] = "Palette exploration";
        var pending = await world.Read();
        var row = pending.Assignments.Single(a => a.DiscussionId == "a");
        Assert.Equal("Lands of Lore", row.Group);
        Assert.Equal("Palette exploration", row.Label);
        Assert.NotEqual(pending.Fingerprint, pending.SourceFingerprint);

        // The model leaves the retitled row out: it stays grouped and still shows its live title.
        world.Gateway.Output = Assign(("b", "Lands of Lore"));
        world.Later();
        var omitted = await world.Refresh();
        Assert.Equal("Lands of Lore", GroupOf(omitted, "a"));
        Assert.Equal("Palette exploration", omitted.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Equal(omitted.Fingerprint, omitted.SourceFingerprint);

        // Its meaning changed since the group was decided, so a later pass may still move it.
        world.Discussion("b").Data["title"] = "Lands of Lore icon set";
        world.Gateway.Output = Assign(("a", "Art"), ("b", "Lands of Lore"));
        world.Later();
        var movedPass = await world.Refresh();
        var hinted = world.PromptData()["existingAssignments"]!.AsArray().Single(a => a!["discussionId"]!.GetValue<string>() == "a")!;
        Assert.False(hinted["groupFixed"]!.GetValue<bool>());
        Assert.Equal("Art", GroupOf(movedPass, "a"));
        Assert.Equal("Label a", movedPass.Assignments.Single(a => a.DiscussionId == "a").Label);
        Assert.Equal("Lands of Lore", GroupOf(movedPass, "b"));

        // Once decided under the new title, the row is fixed again.
        world.Add("c", "Something else");
        world.Gateway.Output = Assign(("a", "Lands of Lore"), ("b", "Lands of Lore"), ("c", ""));
        world.Later();
        Assert.Equal("Art", GroupOf(await world.Refresh(), "a"));
    }

    [Fact]
    public void Without_a_meaning_change_a_different_empty_or_missing_model_group_keeps_the_row()
    {
        var inputs = new GroupingInput[] { new("a", "Inventory", "agent", [], 1, "s1"), new("b", "Icons", "agent", [], 1), new("c", "Maps", "agent", [], 1) };
        var first = DiscussionGroupingPolicy.Parse(Assign(("a", "Lands of Lore"), ("b", "Lands of Lore"), ("c", "Lands of Lore")), inputs, null, Now);
        // Repositories, session and agent changes are not meaning changes.
        var changed = new GroupingInput[] { inputs[0] with { Repositories = ["RedLeaf"], SessionId = "s2", AgentId = "other" }, inputs[1], inputs[2] };
        var next = DiscussionGroupingPolicy.Parse(Assign(("a", "RedLeaf"), ("b", "")), changed, first, Now);
        Assert.Equal("Lands of Lore", GroupOf(next, "a"));
        Assert.Equal("Lands of Lore", GroupOf(next, "b"));
        Assert.Equal("Lands of Lore", GroupOf(next, "c"));
        Assert.Equal(["Lands of Lore"], next.GroupOrder);
        // "Other" style headings are an empty choice too.
        var generic = DiscussionGroupingPolicy.Parse(Assign(("a", "Other"), ("b", "General"), ("c", "Miscellaneous")), changed, next, Now);
        Assert.All(generic.Assignments, a => Assert.Equal("Lands of Lore", a.Group));
    }

    [Fact]
    public void A_context_step_increase_lets_the_model_move_a_row_and_then_fixes_it_again()
    {
        var inputs = new GroupingInput[] { new("a", "Inventory", "agent", [], 1), new("b", "Icons", "agent", [], 1) };
        var first = DiscussionGroupingPolicy.Parse(Assign(("a", "Lands of Lore"), ("b", "Lands of Lore")), inputs, null, Now);
        var grown = new GroupingInput[] { inputs[0] with { OpeningRevision = 3 }, inputs[1] };
        // The grown row's first pass leaves it out: it stays, and its freedom to move is not spent.
        var omitted = DiscussionGroupingPolicy.Parse(Assign(("b", "Lands of Lore")), grown, first, Now);
        Assert.Equal("Lands of Lore", GroupOf(omitted, "a"));
        var moved = DiscussionGroupingPolicy.Parse(Assign(("a", "Art"), ("b", "Art")), grown, omitted, Now);
        Assert.Equal("Art", GroupOf(moved, "a"));
        Assert.Equal("Lands of Lore", GroupOf(moved, "b"));
        Assert.Equal(3, moved.Assignments.Single(a => a.DiscussionId == "a").DecidedRevision);
        var settled = DiscussionGroupingPolicy.Parse(Assign(("a", "Games"), ("b", "Games")), grown, moved, Now);
        Assert.Equal("Art", GroupOf(settled, "a"));
        Assert.Equal("Lands of Lore", GroupOf(settled, "b"));
    }

    [Fact]
    public async Task User_corrections_override_sticky_membership_in_both_directions()
    {
        var world = new World();
        await world.Refresh();
        var service = world.Service();
        Assert.True(await service.CorrectAsync("owner", Human(), [new("a", null), new("b", "RedLeaf")], default));
        world.Add("c", "A new topic");
        world.Gateway.Output = Assign(("a", "Lands of Lore"), ("b", "Lands of Lore"), ("c", "Lands of Lore"));
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Null(GroupOf(refreshed, "a"));
        Assert.Equal("RedLeaf", GroupOf(refreshed, "b"));
        Assert.Equal("Lands of Lore", GroupOf(refreshed, "c"));
    }

    [Fact]
    public async Task A_deleted_discussion_leaving_the_list_keeps_every_other_group_and_the_hints()
    {
        var world = new World();
        world.Add("c", "Smart home lights");
        world.Gateway.Output = Assign(("a", "Lands of Lore"), ("b", "Lands of Lore"), ("c", "Smart Home"));
        await world.Refresh();
        world.Entities.Items.Remove(world.Discussion("b"));
        world.Add("d", "Another thread");

        var cached = await world.Read();
        Assert.Equal("Lands of Lore", GroupOf(cached, "a"));
        Assert.Equal("Smart Home", GroupOf(cached, "c"));
        Assert.DoesNotContain(cached.Assignments, a => a.DiscussionId == "b");
        Assert.NotEqual(cached.Fingerprint, cached.SourceFingerprint);

        world.Gateway.Output = Assign(("a", "Games"), ("c", ""), ("d", ""));
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal("Lands of Lore", GroupOf(refreshed, "a"));
        Assert.Equal("Smart Home", GroupOf(refreshed, "c"));
        var hints = world.PromptData()["existingAssignments"]!.AsArray().Select(a => a!["discussionId"]!.GetValue<string>()).Order().ToArray();
        Assert.Equal(["a", "c"], hints);
    }

    [Fact]
    public async Task A_member_leaving_by_becoming_confidential_still_discards_the_view_and_the_hints()
    {
        var world = new World();
        await world.Refresh();
        world.Discussion("b").Data["confidential"] = true;
        var read = await world.Read();
        Assert.Empty(read.Assignments);
        Assert.Empty(read.GroupOrder);

        world.Gateway.Output = Assign(("a", ""));
        world.Later();
        var cold = await world.Refresh();
        Assert.Empty(world.PromptData()["existingAssignments"]!.AsArray());
        Assert.Empty(world.PromptData()["existingGroups"]!.AsArray());
        Assert.Null(GroupOf(cold, "a"));
    }

    [Fact]
    public async Task A_stored_snapshot_without_decision_basis_loads_and_keeps_its_memberships()
    {
        var world = new World();
        world.AddMessage("a", "Opening");
        var saved = await world.Refresh();
        var projection = world.Records.Rows[0].Data["projection"]!.AsObject();
        foreach (var assignment in projection["assignments"]!.AsArray())
        {
            assignment!.AsObject().Remove("decidedTitle");
            assignment.AsObject().Remove("decidedRevision");
        }

        var upgraded = await world.Service().ReadAsync("owner", Human(), default);
        Assert.Equal(saved.Assignments, upgraded.Assignments);
        Assert.Equal(upgraded.Fingerprint, upgraded.SourceFingerprint);

        // Unchanged rows stay put; the stored input revision is the basis for the row that grew.
        world.AddMessage("b", "First");
        world.AddMessage("b", "Second");
        world.AddMessage("b", "Third");
        world.Gateway.Output = Assign(("a", "Games"), ("b", "Art"));
        world.Later();
        var refreshed = await world.Refresh();
        Assert.Equal("Lands of Lore", GroupOf(refreshed, "a"));
        Assert.Equal("Art", GroupOf(refreshed, "b"));
        var stored = world.Records.Rows[^1].Data["projection"]!["assignments"]!.AsArray();
        Assert.All(stored, a => Assert.NotNull(a!["decidedTitle"]));
    }

    private sealed class GroupingClock : TimeProvider
    {
        private DateTimeOffset _now = Now;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan elapsed) => _now += elapsed;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
            => throw new InvalidOperationException("Grouping must not arm a provider wall-clock deadline");
    }

    private sealed class GroupingLog : ILogger<DiscussionGrouping>
    {
        public List<string> Warnings { get; } = [];
        public bool IsEnabled(LogLevel level) => level == LogLevel.Warning;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? exception,
            Func<TState, Exception?, string> format)
        {
            if (IsEnabled(level)) Warnings.Add(format(state, exception));
        }
    }

    private sealed class World
    {
        public Entities Entities { get; } = new();
        public Records Records { get; } = new();
        public Gateway Gateway { get; } = new();
        public OpeningMessages Messages { get; } = new();
        public GroupingClock Clock { get; } = new();
        /// <summary>Moves past the pass floor so the next refresh may call the model again.</summary>
        public void Later() => Clock.Advance(DiscussionGrouping.MinimumPassInterval);
        private readonly string _agentId = Guid.NewGuid().ToString();
        private readonly DiscussionGrouping _service;
        public World()
        {
            Add("a", "Lands of Lore inventory"); Add("b", "Lands of Lore icons");
            Entities.Items.Add(new(Guid.Parse(_agentId), "agent", "nova", "Nova", new JsonObject { ["provider"] = "codex-default" }, Now, Now, null));
            Entities.Items.Add(new(Guid.NewGuid(), "plugin", "nova", "Nova", new JsonObject(), Now, Now, null));
            _service = Service();
        }
        public string AgentId => _agentId;
        public string? NovaAgentId;
        public void Add(string id, string title, string owner = "owner", bool confidential = false, string status = "idle", string type = "chat", string? agent = null) => Entities.Items.Add(new(Guid.NewGuid(), "discussion", DiscussionStore.Slug(id), title,
            new JsonObject { ["discussion_id"] = id, ["app"] = "nova", ["title"] = title, ["type"] = type, ["status"] = status, ["owner_id"] = owner, ["agent"] = agent ?? _agentId, ["confidential"] = confidential }, Now, Now, null));
        public JsonNode PromptData()
        {
            var content = JsonNode.Parse(Gateway.Body)!["messages"]![0]!["content"]!.GetValue<string>();
            return JsonNode.Parse(content[content.IndexOf("{\"discussions\":", StringComparison.Ordinal)..])!;
        }
        public void AddMessage(string id, string content, string source = "user-message", string role = "user")
        {
            var entity = Entities.Items.Single(e => e.Slug == DiscussionStore.Slug(id));
            Messages.Rows.Add(new(Messages.Rows.Count + 1, entity.Id, role, content, new JsonObject { ["source"] = source }, Now));
            entity.Data["message_count"] = Messages.Rows.Count(m => m.DiscussionId == entity.Id);
        }
        public void AttachSession(string id, string sessionId, bool confidential = false)
        {
            Entities.Items.Single(e => e.Slug == DiscussionStore.Slug(id)).Data["session_id"] = sessionId;
            Entities.Items.Add(new(Guid.NewGuid(), "ai-session", sessionId, sessionId,
                new JsonObject { ["session_id"] = sessionId, ["confidential"] = confidential }, Now, Now, null));
        }
        public LeafEntity Discussion(string id) => Entities.Items.Single(e => e.Slug == DiscussionStore.Slug(id));
        public void AttachWorktree(string id, string repository)
        {
            var items = (WorktreeAttachment.Read(Discussion(id).Data) ?? []).Append(
                new WorktreeAttachment(repository.ToLowerInvariant(), repository, "main", $"C:/work/{id}/{repository}", Now));
            Discussion(id).Data[WorktreeAttachment.DataKey] = WorktreeAttachment.ToJson(items);
        }
        public void DetachWorktrees(string id) => Discussion(id).Data[WorktreeAttachment.DataKey] = new JsonArray();
        public DiscussionGrouping Service(TimeProvider? time = null, ILogger<DiscussionGrouping>? logger = null)
            => new(new DiscussionStore(Entities, Messages), Records,
                Agents, new RedComputeClient(Gateway), Entities, Messages, time: time ?? Clock, logger: logger);
        private AgentDirectory? _agents;
        private AgentDirectory Agents => _agents ??= new AgentDirectory(Entities, new Events());
        public Task<DiscussionGroupingView> Read() => _service.ReadAsync("owner", Human(), default);
        public Task<DiscussionGroupingView> Refresh() { Agents.NovaAgentId = NovaAgentId; return _service.RefreshAsync("owner", Human(), default); }
    }

    private sealed class Gateway : IComputeGateway
    {
        public int Calls; public string Body = ""; public string Output = DiscussionGroupingTests.Output;
        public Action? BeforeReturn; public ComputeProvenance? Provenance;
        public HttpStatusCode Status = HttpStatusCode.OK;
        public Func<CancellationToken, Task>? WaitForResponse;
        public SessionMessage[] Transcript = [];
        public List<string> TranscriptReads { get; } = [];
        public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            if (request.Method == HttpMethod.Get)
            {
                var path = request.RequestUri!.OriginalString;
                if (path.EndsWith("/artifacts?kinds=image&limit=8", StringComparison.Ordinal))
                    return new(HttpStatusCode.NotFound);
                Assert.EndsWith("/transcript-page?limit=48", path);
                var sessionId = path.Split('/')[3];
                TranscriptReads.Add(sessionId);
                var page = new { session = new { id = sessionId }, messages = Transcript,
                    page = new { epoch = "epoch", boundaryComplete = true } };
                var json = JsonSerializer.Serialize(page, new JsonSerializerOptions(JsonSerializerDefaults.Web));
                return new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
            }
            Calls++; Body = await request.Content!.ReadAsStringAsync(ct); Provenance = provenance;
            await Task.Yield(); BeforeReturn?.Invoke();
            if (WaitForResponse is not null) await WaitForResponse(ct);
            return new(Status) { Content = new StringContent(JsonSerializer.Serialize(new { success = true, text = Output }), Encoding.UTF8, "application/json") };
        }
    }
    private sealed class Records : IRecordStreams
    {
        public List<LeafRecord> Rows { get; } = [];
        public Task AppendAsync(string stream, JsonObject data, Guid? entityId = null, string? userId = null, CancellationToken ct = default)
        { Rows.Add(new(Rows.Count + 1, stream, entityId, userId, data, DateTimeOffset.UtcNow)); return Task.CompletedTask; }
        public Task<IReadOnlyList<LeafRecord>> QueryAsync(string stream, RecordQuery? query = null, CancellationToken ct = default)
            => Task.FromResult<IReadOnlyList<LeafRecord>>(Rows.Where(r => r.Stream == stream && r.UserId == query?.UserId).Reverse().Take(query?.Limit ?? 100).ToArray());
    }
    private sealed class Events : IPluginEvents
    {
        public Task PublishAsync(string type, JsonObject data, CancellationToken ct = default) => throw new InvalidOperationException("Grouping must not publish discussion changes");
        public IDisposable Subscribe(string type, Func<PluginEvent, Task> handler) => new EmptyDisposable();
    }
    private sealed class EmptyDisposable : IDisposable { public void Dispose() { } }
    private sealed class Entities : IEntityStore
    {
        public List<LeafEntity> Items { get; } = [];
        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default) => Task.FromResult(Items.FirstOrDefault(e => e.Id == id));
        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default) => Task.FromResult(Items.FirstOrDefault(e => e.Slug == slug));
        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default) => Task.FromResult<IReadOnlyList<LeafEntity>>(Items.Where(e => e.TypeSlug == query.TypeSlug
            && (query.DataEquals is null || query.DataEquals.All(f => e.Data[f.Key]?.ToString() == f.Value?.ToString()))).ToArray());
        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new InvalidOperationException("No entity mutations");
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name, JsonObject? data = null, CancellationToken ct = default) => throw new InvalidOperationException("No entity mutations");
        public Task<LeafEntity> PatchAsync(Guid id, JsonObject dataPatch, string? name = null, CancellationToken ct = default) => throw new InvalidOperationException("No entity mutations");
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null, CancellationToken ct = default) => throw new InvalidOperationException("No entity mutations");
        public Task DeleteAsync(Guid id, CancellationToken ct = default) => throw new InvalidOperationException("No entity mutations");
    }
    private sealed class OpeningMessages : IDiscussions
    {
        public List<DiscussionMessage> Rows { get; } = [];
        public List<Guid> Reads { get; } = [];
        public Action? AfterRead;
        public Task<LeafEntity> CreateAsync(string? title, string? agentSlugOrId = null, JsonObject? data = null, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public Task PostAsync(Guid discussionId, string role, string content, JsonObject? metadata = null, string? userId = null, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public Task<IReadOnlyList<DiscussionMessage>> GetMessagesAsync(Guid discussionId, int limit = 1000, long afterId = 0, CancellationToken ct = default)
        {
            Assert.Equal(32, limit);
            Assert.Equal(0, afterId);
            Reads.Add(discussionId);
            IReadOnlyList<DiscussionMessage> page = Rows.Where(m => m.DiscussionId == discussionId).Take(limit).ToArray();
            AfterRead?.Invoke();
            return Task.FromResult(page);
        }
        public Task<IReadOnlyList<DiscussionMessage>> SearchMessagesAsync(string query, int limit = 1000, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public Task ClearMessagesAsync(Guid discussionId, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public Task SetReactionAsync(Guid discussionId, ReactionChange change, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public Task<IReadOnlyList<LeafRecord>> GetReactionsAsync(Guid discussionId, DateTimeOffset? since = null, int limit = 1000, CancellationToken ct = default) => throw new InvalidOperationException("No transcript access");
        public IDisposable Subscribe(Guid discussionId, Func<DiscussionMessage, Task> onMessage) => throw new InvalidOperationException("No transcript access");
    }
}

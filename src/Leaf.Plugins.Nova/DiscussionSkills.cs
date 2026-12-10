using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;

namespace Leaf.Plugins.Nova;

/// <summary>
/// A Skill attached to one discussion on demand, beside the Agent's default Skills. The record lives
/// on the discussion entity (<see cref="DataKey"/>), so a restart, a resume or idle parking keeps it,
/// and RedLeaf can read it. <see cref="Kind"/> is <c>skill</c> or <c>mcp</c> (an <c>mcp-server</c> entity,
/// whose tools RedLeaf's MCP gateway serves to this discussion's sessions).
/// </summary>
public sealed record CapabilityAttachment(
    string Kind, string EntityId, string Slug, string Name,
    string AttachedBy, string? AttachedById, string? AttachedByName, DateTimeOffset AttachedAt,
    string? ApprovedById = null)
{
    public const string DataKey = "attached_capabilities";
    public const string SkillKind = "skill";
    public const string McpKind = "mcp";

    /// <summary>Who asked for it: the person (<c>user</c>) or the Agent (<c>agent</c>).</summary>
    public const string ByUser = "user";
    public const string ByAgent = "agent";

    public static IReadOnlyList<CapabilityAttachment>? Read(JsonObject data)
    {
        if (data[DataKey] is not JsonArray array) return null;
        var items = new List<CapabilityAttachment>();
        foreach (var node in array)
        {
            if (node is not JsonObject o) continue;
            var entityId = Text(o, "entityId");
            var slug = Text(o, "slug");
            if (entityId is null || slug is null) continue;
            items.Add(new CapabilityAttachment(
                Text(o, "kind") ?? SkillKind, entityId, slug, Text(o, "name") ?? slug,
                Text(o, "attachedBy") == ByAgent ? ByAgent : ByUser,
                Text(o, "attachedById"), Text(o, "attachedByName"),
                DateTimeOffset.TryParse(Text(o, "attachedAt"), out var at) ? at : DateTimeOffset.MinValue,
                Text(o, "approvedById")));
        }
        return items;
    }

    public static JsonArray ToJson(IEnumerable<CapabilityAttachment> items)
        => new(items.Select(a => (JsonNode)new JsonObject
        {
            ["kind"] = a.Kind,
            ["entityId"] = a.EntityId,
            ["slug"] = a.Slug,
            ["name"] = a.Name,
            ["attachedBy"] = a.AttachedBy,
            ["attachedById"] = a.AttachedById,
            ["attachedByName"] = a.AttachedByName,
            ["attachedAt"] = a.AttachedAt.ToString("O"),
            ["approvedById"] = a.ApprovedById,
        }).ToArray());

    internal static string? Text(JsonObject o, string key)
        => o[key] is JsonValue v && v.TryGetValue<string>(out var s) && !string.IsNullOrWhiteSpace(s) ? s : null;
}

/// <summary>
/// An Agent's request to attach something its owner did not make attachable. It waits for the
/// person's tap; settled requests stay on the record, newest last, so the card can say how it ended.
/// </summary>
public sealed record CapabilityRequest(
    string Id, string Kind, string EntityId, string Slug, string Name, string? Reason,
    string RequestedById, string? RequestedByName, DateTimeOffset RequestedAt,
    string Status, DateTimeOffset? DecidedAt = null)
{
    public const string DataKey = "capability_requests";
    public const string Pending = "pending";
    public const string Approved = "approved";
    public const string Declined = "declined";

    /// <summary>Settled requests kept for the record; older ones drop off.</summary>
    public const int KeptSettled = 10;

    public bool IsPending => Status == Pending;

    public static IReadOnlyList<CapabilityRequest> Read(JsonObject data)
    {
        if (data[DataKey] is not JsonArray array) return [];
        var items = new List<CapabilityRequest>();
        foreach (var node in array)
        {
            if (node is not JsonObject o) continue;
            var id = CapabilityAttachment.Text(o, "id");
            var entityId = CapabilityAttachment.Text(o, "entityId");
            var slug = CapabilityAttachment.Text(o, "slug");
            if (id is null || entityId is null || slug is null) continue;
            var status = CapabilityAttachment.Text(o, "status");
            items.Add(new CapabilityRequest(id,
                CapabilityAttachment.Text(o, "kind") ?? CapabilityAttachment.SkillKind, entityId, slug,
                CapabilityAttachment.Text(o, "name") ?? slug, CapabilityAttachment.Text(o, "reason"),
                CapabilityAttachment.Text(o, "requestedById") ?? "", CapabilityAttachment.Text(o, "requestedByName"),
                DateTimeOffset.TryParse(CapabilityAttachment.Text(o, "requestedAt"), out var at) ? at : DateTimeOffset.MinValue,
                status is Approved or Declined ? status : Pending,
                DateTimeOffset.TryParse(CapabilityAttachment.Text(o, "decidedAt"), out var decided) ? decided : null));
        }
        return items;
    }

    public static JsonArray ToJson(IEnumerable<CapabilityRequest> items)
    {
        var list = items.ToList();
        // Every pending request stays; of the settled ones, only the newest few.
        var settledToDrop = Math.Max(0, list.Count(r => !r.IsPending) - KeptSettled);
        var kept = list.Where(r => r.IsPending || settledToDrop-- <= 0).ToList();
        return new(kept.Select(r => (JsonNode)new JsonObject
        {
            ["id"] = r.Id,
            ["kind"] = r.Kind,
            ["entityId"] = r.EntityId,
            ["slug"] = r.Slug,
            ["name"] = r.Name,
            ["reason"] = r.Reason,
            ["requestedById"] = r.RequestedById,
            ["requestedByName"] = r.RequestedByName,
            ["requestedAt"] = r.RequestedAt.ToString("O"),
            ["status"] = r.Status,
            ["decidedAt"] = r.DecidedAt?.ToString("O"),
        }).ToArray());
    }
}

/// <summary>What a Skill's scratch copy is after <see cref="DiscussionSkills.MaterializeAsync"/>.</summary>
public enum SkillCopyStatus
{
    /// <summary>The copy matches the Skill entity.</summary>
    Current,

    /// <summary>The update failed; the previous whole copy is still there, and the next call tries again.</summary>
    Previous,

    /// <summary>The write failed and there was no copy before; nothing is there to open.</summary>
    Unavailable,
}

/// <summary>
/// The outcome of one refresh: where SKILL.md is (or would be), what is there, and the failure that
/// kept it from being current, for the caller to log once.
/// </summary>
public sealed record SkillCopy(string SkillFile, SkillCopyStatus Status, Exception? Error = null)
{
    /// <summary>Whether a whole copy is at <see cref="SkillFile"/> to open.</summary>
    public bool Present => Status != SkillCopyStatus.Unavailable;
}

/// <summary>A library Skill as the attach surfaces show it.</summary>
public sealed record SkillSummary(string EntityId, string Slug, string Name, string Description,
    bool? Direct = null, IReadOnlyList<Guid>? CollectionIds = null);

/// <summary>
/// Reads <c>agent-skill</c> entities and writes a discussion's attached Skills into its scratch folder,
/// in the same Agent Skills layout RedLeaf projects default Skills in (<c>SKILL.md</c> plus package
/// files), so the Agent opens an attached Skill exactly as it opens any other.
/// </summary>
public static class DiscussionSkills
{
    public const string SkillType = "agent-skill";

    /// <summary>The Agent field of Skills it may attach to a discussion itself, without asking.</summary>
    public const string OptionalField = "optional_skills";

    /// <summary>The Agent field of Skills every one of its discussions has.</summary>
    public const string DefaultField = "skills";

    /// <summary>Scratch subfolder holding attached Skills, one folder per slug.</summary>
    public const string FolderName = "attached-skills";

    private const string FingerprintFile = ".leaf-skill-revision";

    private static readonly JsonSerializerOptions YamlJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static SkillSummary Summary(LeafEntity skill)
        => new(skill.Id.ToString(), skill.Slug, string.IsNullOrWhiteSpace(skill.Name) ? skill.Slug : skill.Name,
            Text(skill.Data, "description").Trim());

    /// <summary>The references (ids or slugs) an Agent field lists.</summary>
    public static IReadOnlyList<string> References(JsonObject agentData, string field)
        => agentData[field] is JsonArray list
            ? list.OfType<JsonValue>()
                .Select(value => value.TryGetValue<string>(out var text) ? text?.Trim() : null)
                .Where(text => !string.IsNullOrWhiteSpace(text))
                .Select(text => text!)
                .ToList()
            : [];

    /// <summary>Whether <paramref name="skill"/> is one of <paramref name="references"/>, by id or slug.</summary>
    public static bool Lists(IReadOnlyList<string> references, LeafEntity skill)
        => references.Any(reference =>
            string.Equals(reference, skill.Id.ToString(), StringComparison.OrdinalIgnoreCase)
            || string.Equals(reference, skill.Slug, StringComparison.OrdinalIgnoreCase));

    /// <summary>The Skill's SKILL.md, compiled as RedLeaf compiles default Skills: frontmatter, then the body.</summary>
    public static string CompileSkillMarkdown(LeafEntity skill)
    {
        var body = Text(skill.Data, "instructions").Replace("\r\n", "\n").Replace('\r', '\n').TrimEnd();
        var result = new StringBuilder()
            .Append("---\n")
            .Append("name: ").Append(JsonSerializer.Serialize(skill.Slug, YamlJson)).Append('\n')
            .Append("description: ").Append(JsonSerializer.Serialize(Text(skill.Data, "description").Trim(), YamlJson)).Append('\n')
            .Append("---\n\n");
        if (body.Length > 0) result.Append(body).Append('\n');
        return result.ToString();
    }

    /// <summary>The folder an attached Skill is written to inside a discussion's scratch folder.</summary>
    public static string SkillFolder(string scratchRoot, string slug)
        => Path.Combine(scratchRoot, FolderName, SafeSegment(slug));

    public static string SkillFile(string scratchRoot, string slug)
        => Path.Combine(SkillFolder(scratchRoot, slug), "SKILL.md");

    /// <summary>
    /// Brings the Skill's copy in <paramref name="scratchRoot"/> up to the entity when it is missing or
    /// older. Scratch may be cleared after inactivity, so every turn and session start calls this; an
    /// up-to-date copy costs one small file read and no asset read.
    /// <para>
    /// The new copy is built whole in a staging folder beside the current one (<see cref="StagingFolder"/>),
    /// every asset read first, and replaces the current folder only once its SKILL.md, package and
    /// marker are all written. Windows cannot replace a folder in one step, so the swap is two renames
    /// on the same volume: the current folder becomes <see cref="PreviousFolder"/>, then staging takes
    /// its name, then the previous one is deleted. A reader sees the old folder or the new one, and for
    /// the instant between the renames no folder at that path; never a mix of the two. A file held open
    /// in the current folder stops the first rename, which then changes nothing.
    /// </para>
    /// <para>
    /// If anything fails before the swap completes (an asset whose home cannot be reached now, a write,
    /// a locked folder), the current folder and its marker stay exactly as they were, staging is
    /// removed, and the marker still names the old revision, so the next call tries again. The result
    /// says whether the copy at <see cref="SkillCopy.SkillFile"/> is current, the previous version, or
    /// absent. A null asset (missing, or not readable by this caller) is skipped and the update
    /// completes. Cancellation of <paramref name="ct"/> propagates, with the current folder kept.
    /// </para>
    /// </summary>
    public static async Task<SkillCopy> MaterializeAsync(LeafEntity skill, string scratchRoot,
        Func<string, CancellationToken, Task<byte[]?>> readAsset, CancellationToken ct = default)
    {
        var folder = SkillFolder(scratchRoot, skill.Slug);
        var skillFile = Path.Combine(folder, "SKILL.md");
        var revision = skill.UpdatedAt.UtcTicks.ToString();
        var staging = StagingFolder(scratchRoot, skill.Slug);
        var previous = PreviousFolder(scratchRoot, skill.Slug);

        // One refresh of a folder at a time in this process: a turn and an attach may overlap, and
        // both use the same staging name.
        var gate = Gates.GetOrAdd(Path.GetFullPath(folder), _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            if (File.Exists(skillFile) && File.Exists(Path.Combine(folder, FingerprintFile))
                && (await File.ReadAllTextAsync(Path.Combine(folder, FingerprintFile), ct)).Trim() == revision)
            {
                // Left by a crash after an earlier swap; nothing names them, so they just go.
                TryDelete(staging);
                TryDelete(previous);
                return new SkillCopy(skillFile, SkillCopyStatus.Current);
            }

            try
            {
                // A crash mid-refresh leaves these behind.
                DeleteIfPresent(staging);
                DeleteIfPresent(previous);
                await WriteCopyAsync(skill, staging, revision, readAsset, ct);
                await SwapAsync(folder, staging, previous, ct);
                return new SkillCopy(skillFile, SkillCopyStatus.Current);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                TryDelete(staging);
                throw;
            }
            catch (Exception ex)
            {
                // Includes a read that timed out on its own: that is the asset not reachable now.
                TryDelete(staging);
                var kept = File.Exists(skillFile) && File.Exists(Path.Combine(folder, FingerprintFile));
                return new SkillCopy(skillFile, kept ? SkillCopyStatus.Previous : SkillCopyStatus.Unavailable, ex);
            }
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Where a refresh builds the new copy: a sibling of the Skill folders whose name starts with a dot,
    /// which <see cref="SafeSegment"/> never produces, so no Skill slug can name it.
    /// </summary>
    internal static string StagingFolder(string scratchRoot, string slug)
        => Path.Combine(scratchRoot, FolderName, "." + SafeSegment(slug) + ".staging");

    /// <summary>Where the current copy waits during a swap, for the moment before it is deleted.</summary>
    internal static string PreviousFolder(string scratchRoot, string slug)
        => Path.Combine(scratchRoot, FolderName, "." + SafeSegment(slug) + ".previous");

    private static async Task WriteCopyAsync(LeafEntity skill, string staging, string revision,
        Func<string, CancellationToken, Task<byte[]?>> readAsset, CancellationToken ct)
    {
        Directory.CreateDirectory(staging);
        var root = Path.GetFullPath(staging) + Path.DirectorySeparatorChar;
        await File.WriteAllTextAsync(Path.Combine(staging, "SKILL.md"), CompileSkillMarkdown(skill), Utf8NoBom, ct);

        if (skill.Data["files"] is JsonArray files)
        {
            foreach (var file in files.OfType<JsonObject>())
            {
                var relative = Text(file, "path").Trim().Replace('\\', '/');
                if (relative.Length == 0 || relative.Equals("SKILL.md", StringComparison.OrdinalIgnoreCase)) continue;
                var target = Path.GetFullPath(Path.Combine(staging, relative));
                // RedLeaf validates package paths; this is the last guard against one leaving the folder.
                if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                if (!string.Equals(Text(file, "kind"), "asset", StringComparison.OrdinalIgnoreCase))
                {
                    await File.WriteAllTextAsync(target, Text(file, "content"), Utf8NoBom, ct);
                    continue;
                }
                var assetId = AssetId(Text(file, "asset_url"));
                var bytes = assetId is null ? null : await readAsset(assetId, ct);
                if (bytes is not null) await File.WriteAllBytesAsync(target, bytes, ct);
            }
        }
        // Last, so a staging folder with a marker is a whole copy.
        await File.WriteAllTextAsync(Path.Combine(staging, FingerprintFile), revision, ct);
    }

    /// <summary>
    /// Puts the complete <paramref name="staging"/> copy at <paramref name="folder"/>. If the second
    /// rename fails, the current copy is moved back before the failure is reported.
    /// </summary>
    private static async Task SwapAsync(string folder, string staging, string previous, CancellationToken ct)
    {
        if (!Directory.Exists(folder))
        {
            await MoveDirectoryAsync(staging, folder, ct);
            return;
        }
        await MoveDirectoryAsync(folder, previous, ct);
        try
        {
            await MoveDirectoryAsync(staging, folder, ct);
        }
        catch
        {
            try { await MoveDirectoryAsync(previous, folder, CancellationToken.None); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            throw;
        }
        // The new copy is in place; a previous folder that cannot go now goes on the next call.
        TryDelete(previous);
    }

    private static async Task MoveDirectoryAsync(string source, string destination, CancellationToken ct)
    {
        for (var delayMs = 20; ; delayMs *= 2)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                Directory.Move(source, destination);
                return;
            }
            catch (Exception ex) when (OperatingSystem.IsWindows() && delayMs <= 160
                && ex.HResult is unchecked((int)0x80070005) // Access denied
                    or unchecked((int)0x80070020) // Sharing violation
                    or unchecked((int)0x80070021)) // Lock violation
            {
                // An open handle can deny a directory rename briefly even after our streams close.
                await Task.Delay(delayMs, ct);
            }
        }
    }

    private static void DeleteIfPresent(string folder)
    {
        if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true);
    }

    private static void TryDelete(string folder)
    {
        try { DeleteIfPresent(folder); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> Gates =
        new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Removes a detached Skill's copy, and anything a refresh of it left. Only these folders are touched; the Skill entity stays.</summary>
    public static void Remove(string scratchRoot, string slug)
    {
        TryDelete(SkillFolder(scratchRoot, slug));
        TryDelete(StagingFolder(scratchRoot, slug));
        TryDelete(PreviousFolder(scratchRoot, slug));
    }

    /// <summary>
    /// The note the Agent receives when a Skill is attached: the whole SKILL.md, to act on now. Where
    /// the copy could not be written yet (<paramref name="copy"/>), it says so instead of pointing at a
    /// package that is not there; the next turn writes it and names it.
    /// </summary>
    public static string AttachedNote(CapabilityAttachment attachment, LeafEntity skill, string skillFile, string by,
        SkillCopyStatus copy = SkillCopyStatus.Current)
    {
        var folder = Path.GetDirectoryName(skillFile)!.Replace('\\', '/');
        var package = copy switch
        {
            SkillCopyStatus.Unavailable => "Its package files could not be fetched yet, so there is no copy to open; a later turn writes it and names where it is. Meanwhile this note is its whole text.",
            SkillCopyStatus.Previous => $"Its package is at {folder}, but the copy there is still its previous version: the update could not be fetched yet. This note is the current text; a later turn updates the package and every turn names it.",
            _ => $"Its package is at {folder}; every turn names it, so reopen SKILL.md there if this note is no longer in your context.",
        };
        return $"""
            {by} attached the Skill "{attachment.Name}" ({attachment.Slug}) to this discussion. Follow it here from now on, as you follow your default Skills. It applies to this discussion only. {package}

            {CompileSkillMarkdown(skill).TrimEnd()}
            """;
    }

    public static string DetachedNote(CapabilityAttachment attachment, string by)
        => $"{by} detached the Skill \"{attachment.Name}\" ({attachment.Slug}) from this discussion. Stop following it here, unless it is also one of your default Skills.";

    public static string DeclinedNote(CapabilityRequest request, string by)
        => $"{by} declined your request to attach the Skill \"{request.Name}\" ({request.Slug}) to this discussion. Carry on without it, and do not ask again for it here unless {by} raises it.";

    /// <summary>
    /// The line every turn carries for each attached Skill, so compaction cannot drop it. When the
    /// latest version could not be fetched, it says the copy is the previous one, or, with no copy at
    /// all, that the Skill is unavailable for now, naming no file.
    /// </summary>
    public static string ContextLine(CapabilityAttachment attachment, string scratchRoot, SkillCopyStatus copy = SkillCopyStatus.Current)
    {
        var at = SkillFile(scratchRoot, attachment.Slug).Replace('\\', '/');
        return copy switch
        {
            SkillCopyStatus.Previous => $"Attached Skill: {attachment.Name} ({attachment.Slug}), at {at}. Follow it in this discussion. The copy there is its previous version: an update could not be fetched yet, and the next turn tries again.",
            SkillCopyStatus.Unavailable => $"Attached Skill: {attachment.Name} ({attachment.Slug}) is temporarily unavailable: its files could not be fetched yet, and the next turn tries again. It is still attached; follow what you already have of it, and say so if something it needs is missing.",
            _ => $"Attached Skill: {attachment.Name} ({attachment.Slug}), at {at}. Follow it in this discussion.",
        };
    }

    /// <summary>The stored asset id of a Skill package file's <c>/api/assets/{id}</c> URL.</summary>
    internal static string? AssetId(string? assetUrl)
    {
        const string prefix = "/api/assets/";
        if (string.IsNullOrWhiteSpace(assetUrl) || !assetUrl.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return null;
        var id = Uri.UnescapeDataString(assetUrl[prefix.Length..]);
        return id.Length == 0 || id != Path.GetFileName(id) ? null : id;
    }

    private static string SafeSegment(string slug)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var clean = new string(slug.Select(c => invalid.Contains(c) || c is '/' or '\\' ? '-' : c).ToArray()).Trim('.', ' ');
        return clean.Length == 0 ? "skill" : clean;
    }

    private static readonly UTF8Encoding Utf8NoBom = new(false);

    private static string Text(JsonObject data, string key)
        => data[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text ?? "" : "";
}

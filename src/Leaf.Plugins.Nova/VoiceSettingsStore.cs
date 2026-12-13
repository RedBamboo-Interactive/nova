using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Leaf.Plugins.Nova;

public sealed class VoiceSettingsStore(
    [FromKeyedServices(NovaAppPlugin.PluginId)] IRecordStreams records,
    [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities,
    AgentDirectory agents,
    InstallationOwner installation)
{
    internal const string Stream = "voice-settings";
    private static readonly JsonSerializerOptions Json = JsonSerializerOptions.Web;

    internal static string? Account(HttpContext context)
    {
        if (context.User.Identity?.IsAuthenticated != true) return null;
        var subject = context.User.FindFirst("sub")?.Value;
        if (subject == OwnerScope.LocalUser) subject = InstallationOwner.ForRequest(context);
        return Guid.TryParse(subject, out var id) ? id.ToString() : null;
    }

    internal async Task<AgentInfo?> LegacyAgentAsync(string? subject, CancellationToken ct)
    {
        var owner = await ResolveAccountAsync(subject, ct);
        if (owner is null || owner != await installation.ResolveAsync(ct) || agents.NovaAgentId is not { } agentId)
            return null;
        return await agents.GetAgentAsync(agentId, ct);
    }

    internal async Task<bool> CanDiscoverLocalVoicesAsync(string? accountId, CancellationToken ct)
        => accountId is not null && accountId == await installation.ResolveAsync(ct);

    internal async Task<VoicePreferences> ReadAsync(string? subject, CancellationToken ct)
    {
        if (await ResolveAccountAsync(subject, ct) is not { } owner) return VoicePreferences.Empty;
        return await ReadAccountAsync(owner, ct);
    }

    internal Task<VoicePreferences?> SaveAsync(string owner, JsonObject patch, CancellationToken ct)
        => DiscussionEntityGate.RunAsync(Guid.Parse(owner), async () =>
        {
            var current = await ReadAccountAsync(owner, ct);
            var before = JsonSerializer.SerializeToNode(current, Json)!.AsObject();
            var merged = (JsonObject)before.DeepClone();
            before.Remove("listeningLanguage");
            foreach (var (key, value) in patch)
            {
                if (key == "voiceByProvider" || !merged.ContainsKey(key) || value is not (JsonValue or null))
                    return null;
                merged[key] = value?.DeepClone();
            }

            // Accept the old field as an alias. An explicit reply-language choice takes precedence.
            if (patch.TryGetPropertyValue("language", out var language))
                merged["listeningLanguage"] = language?.DeepClone();
            else if (patch.TryGetPropertyValue("listeningLanguage", out var listening))
                merged["language"] = listening is JsonValue legacyValue
                    && legacyValue.TryGetValue<string>(out var mode) && mode == "auto" ? null : listening?.DeepClone();

            var updated = VoicePreferences.ReadSettings(merged)?.RememberSelection(current);
            if (updated is not null)
            {
                var data = JsonSerializer.SerializeToNode(updated, Json)!.AsObject();
                data.Remove("listeningLanguage");
                if (!JsonNode.DeepEquals(before, data))
                    await records.AppendAsync(Stream, data, userId: owner, ct: ct);
            }
            return updated;
        }, ct);

    private async Task<VoicePreferences> ReadAccountAsync(string owner, CancellationToken ct)
    {
        var stored = (await records.QueryAsync(Stream, new RecordQuery { UserId = owner, Limit = 1 }, ct)).FirstOrDefault();
        if (stored is not null) return VoicePreferences.ReadSettings(stored.Data) ?? VoicePreferences.Empty;

        // The defaults from the installation's Nova Agent are imported for its owner.
        // No discussion's overrides participate in the account-wide configuration.
        if (owner == await installation.ResolveAsync(ct))
            return await VoicePreferences.ReadAgentAsync(entities, agents.NovaAgentId, ct);
        return VoicePreferences.Empty;
    }

    internal async Task<string?> ResolveAccountAsync(string? subject, CancellationToken ct)
    {
        if (subject is null or OwnerScope.LocalUser)
            subject = await installation.ResolveAsync(ct);
        return Guid.TryParse(subject, out var id) ? id.ToString() : null;
    }
}

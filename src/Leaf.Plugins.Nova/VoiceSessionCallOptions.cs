using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using static Leaf.Plugins.Nova.VoiceSessionVoiceResolver;

namespace Leaf.Plugins.Nova;

internal sealed record VoiceCallSelection(string? Provider, string? SpeechProvider, string? Voice)
{
    public bool IsValid => (Provider is null || ValidId(Provider))
        && (SpeechProvider is null || (Provider is not null && ValidId(SpeechProvider)))
        && (Voice is null || (Provider is not null && ValidId(Voice)));

    public static bool ValidId(string? value) => value is { Length: > 0 and <= 160 }
        && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.' or ':');
}

internal sealed record VoiceCallCatalog(string? DefaultProvider, CallProviderOption[] Providers)
{
    public VoicePreferenceScopes? Preferences { get; init; }
    public VoicePreferences? Settings { get; init; }
    public string? DefaultQualityTier { get; init; }
    public string? DiscussionQualityTier { get; init; }
    public CallQualityTier[]? QualityTiers { get; init; }
}
internal sealed record CallProviderOption(string Id, string Name, string? UnavailableReason, string DefaultVoice,
    string? DefaultSpeechProvider, SpeechProviderOption[]? SpeechProviders)
{
    public string? DefaultListeningLanguage { get; init; }
    public string[]? TalkQualityTiers { get; init; }
    public CallVoiceOption[] Voices { get; init; } = [];
    public string? EntityId { get; init; }
    public string? AgentVoice { get; init; }
}
internal sealed record SpeechProviderOption(string Id, string Name, string? UnavailableReason, string? DefaultVoice)
{
    public CallVoiceOption[] Voices { get; init; } = [];
    public string? EntityId { get; init; }
    public string? AgentVoice { get; init; }
}
internal sealed record CallVoiceOption(string Id, string Name, string? EntityId = null)
{
    public string? EntityType { get; init; }
    public string? Language { get; init; }
    public string? Description { get; init; }
    public string? FallbackAvatar { get; init; }
}
internal sealed record CallQualityTier(string Slug, string Label, string? Icon, string? Color);

internal static class VoiceSessionCallOptions
{
    internal const string SpeechVoice = "voice";
    internal const string LocalTtsProvider = "tts-local";

    public static async Task<VoiceCallCatalog> WithAgentVoicesAsync(IEntityStore store, AgentInfo? agent,
        VoiceCallCatalog catalog, CancellationToken ct, IReadOnlySet<string>? installedLocalVoices = null,
        string? accountId = null)
    {
        var savedLive = agent is null ? null : await GetSavedLiveAsync(store, agent, ct);
        var savedSpeech = agent is null ? null : await GetSavedSpeechAsync(store, agent, ct);
        var providerRefs = new Dictionary<string, string>(StringComparer.Ordinal);
        var providerSlugs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var providerIds = catalog.Providers.Select(provider => provider.Id)
            .Concat(catalog.Providers.SelectMany(provider => provider.SpeechProviders ?? []).Select(engine => engine.Id))
            .Distinct(StringComparer.Ordinal);
        foreach (var id in providerIds)
        {
            if (await ResolveReferenceAsync(store, id, "provider", ct) is not { } entity) continue;
            providerRefs[id] = entity.Id.ToString();
            providerSlugs.TryAdd(entity.Id.ToString(), id);
            providerSlugs.TryAdd(entity.Slug, id);
        }

        var voices = await ReadCatalogAsync(store, providerSlugs, installedLocalVoices, accountId, ct);

        return catalog with
        {
            DefaultProvider = catalog.Providers.Any(provider => provider.Id == savedLive?.ProviderSlug)
                ? savedLive?.ProviderSlug : catalog.DefaultProvider,
            Providers = catalog.Providers.Select(provider =>
            {
                var matches = savedLive?.ProviderSlug == provider.Id ? savedLive.ProviderVoiceId : null;
                return provider with
                {
                    EntityId = providerRefs.GetValueOrDefault(provider.Id),
                    AgentVoice = matches,
                    Voices = Choices(voices.GetValueOrDefault(provider.Id), provider.DefaultVoice, matches),
                    SpeechProviders = provider.SpeechProviders?.Select(engine =>
                    {
                        var agentVoice = savedSpeech?.ProviderSlug == engine.Id ? savedSpeech.ProviderVoiceId : null;
                        agentVoice ??= PipelineAgentVoice(provider, engine, matches);
                        return engine with
                        {
                            EntityId = providerRefs.GetValueOrDefault(engine.Id),
                            AgentVoice = agentVoice,
                            Voices = Choices(voices.GetValueOrDefault(engine.Id), engine.DefaultVoice, agentVoice,
                                engine.Id == LocalTtsProvider ? installedLocalVoices : null),
                        };
                    }).ToArray(),
                };
            }).ToArray(),
        };
    }

    internal static async Task<VoiceSessionVoiceBinding?> GetSavedVoiceAsync(
        IEntityStore store, AgentInfo agent, VoiceCallSelection selection, CancellationToken ct)
    {
        var saved = selection.SpeechProvider is null
            ? await GetSavedLiveAsync(store, agent, ct)
            : await GetSavedSpeechAsync(store, agent, ct);
        return saved?.ProviderSlug == (selection.SpeechProvider ?? selection.Provider) ? saved : null;
    }

    private static async Task<VoiceSessionVoiceBinding?> GetSavedLiveAsync(IEntityStore store, AgentInfo agent, CancellationToken ct)
    {
        try { return await ResolveAsync(store, agent, ct); }
        catch (InvalidOperationException) { return null; }
    }

    private static async Task<VoiceSessionVoiceBinding?> GetSavedSpeechAsync(IEntityStore store, AgentInfo agent, CancellationToken ct)
    {
        var entity = await ResolveReferenceAsync(store, agent.Id, "agent", ct)
            ?? await ResolveReferenceAsync(store, agent.Slug, "agent", ct);
        if (entity is null) return null;
        if (String(entity.Data, SpeechVoice) is { Length: > 0 } reference
            && await ResolveReferenceAsync(store, reference, SpeechVoice, ct) is { } voice)
            return await ReadBindingAsync(store, voice, ct);

        // Older data can be inherited only when both halves of its binding are present.
        if (String(entity.Data, "voice_id") is not { Length: > 0 } id
            || String(entity.Data, "voice_provider") is not { Length: > 0 } provider
            || await ResolveReferenceAsync(store, provider, "provider", ct) is not { } owner
            || !IsSpeechProvider(owner)) return null;
        return new(owner.Slug, id);
    }

    private static async Task<VoiceSessionVoiceBinding?> ReadBindingAsync(IEntityStore store, LeafEntity voice, CancellationToken ct)
    {
        if (String(voice.Data, "provider") is not { Length: > 0 } reference
            || String(voice.Data, "provider_voice_id") is not { Length: > 0 } id
            || await ResolveReferenceAsync(store, reference, "provider", ct) is not { } provider
            || (voice.TypeSlug == SpeechVoice && !IsSpeechProvider(provider))) return null;
        return new(provider.Slug, id);
    }

    private static bool IsSpeechProvider(LeafEntity provider)
        => provider.Data["capabilities"] is JsonArray capabilities
            && capabilities.Any(node => node is JsonValue value && value.TryGetValue<string>(out var name) && name == "tts");

    private static async Task<Dictionary<string, Dictionary<string, CallVoiceOption>>> ReadCatalogAsync(
        IEntityStore store, Dictionary<string, string> providerSlugs, IReadOnlySet<string>? installedLocalVoices,
        string? accountId, CancellationToken ct)
    {
        var voices = new Dictionary<string, Dictionary<string, CallVoiceOption>>(StringComparer.Ordinal);
        // Canonical entries win. Older installations and Agent references may still have Live Voice entities.
        foreach (var type in new[] { SpeechVoice, VoiceType })
        {
            const int pageSize = 200;
            for (var offset = 0; ; offset += pageSize)
            {
                var page = await store.QueryAsync(new EntityQuery
                    { TypeSlug = type, Limit = pageSize, Offset = offset, OrderById = true }, ct);
                foreach (var entity in page)
                {
                    if (Flag(entity.Data, "confidential")
                        && (accountId is null || !string.Equals(String(entity.Data, "owner_id"), accountId, StringComparison.OrdinalIgnoreCase)))
                        continue;
                    if (String(entity.Data, "provider") is not { Length: > 0 } reference
                        || !providerSlugs.TryGetValue(reference, out var provider)
                        || String(entity.Data, "provider_voice_id") is not { } id
                        || !VoiceCallSelection.ValidId(id))
                        continue;
                    if (Flag(entity.Data, "local_custom")
                        && (provider != LocalTtsProvider || installedLocalVoices?.Contains(id) != true))
                        continue;
                    if (!voices.TryGetValue(provider, out var entries))
                        voices[provider] = entries = new(StringComparer.Ordinal);
                    entries.TryAdd(id, new(id, entity.Name, entity.Id.ToString())
                    {
                        EntityType = type,
                        Language = String(entity.Data, "language")?.Trim(),
                        Description = String(entity.Data, "description")?.Trim(),
                    });
                }
                if (page.Count < pageSize) break;
            }
        }
        return voices;
    }

    private static bool Flag(JsonObject data, string key)
        => data[key] is JsonValue value && value.TryGetValue<bool>(out var enabled) && enabled;

    private static string? PipelineAgentVoice(CallProviderOption provider, SpeechProviderOption engine, string? binding)
    {
        if (binding is null) return null;
        var split = binding.IndexOf('/');
        if (split < 0) return engine.Id == provider.DefaultSpeechProvider && VoiceCallSelection.ValidId(binding) ? binding : null;
        var voice = binding[(split + 1)..];
        return binding[..split] == engine.Id && VoiceCallSelection.ValidId(voice) ? voice : null;
    }

    private static CallVoiceOption[] Choices(Dictionary<string, CallVoiceOption>? entries, string? defaultVoice,
        string? saved, IReadOnlySet<string>? discovered = null)
    {
        var result = entries?.Values.ToList() ?? [];
        if (discovered is not null)
            result.AddRange(discovered.Where(id => entries?.ContainsKey(id) != true).Select(id => new CallVoiceOption(id, id)
            {
                FallbackAvatar = "/plugin-static/provider-tts-local/voice-avatars/custom.webp",
            }));
        if (VoiceCallSelection.ValidId(defaultVoice) && result.All(entry => entry.Id != defaultVoice))
            result.Add(new(defaultVoice!, defaultVoice!));
        if (VoiceCallSelection.ValidId(saved) && result.All(entry => entry.Id != saved))
            result.Add(new(saved!, saved!));
        return [.. result.OrderBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase)];
    }
}

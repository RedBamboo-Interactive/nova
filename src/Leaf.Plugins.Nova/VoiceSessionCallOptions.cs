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
    public string? Language { get; init; }
    public string? Description { get; init; }
}
internal sealed record CallQualityTier(string Slug, string Label, string? Icon, string? Color);

internal static class VoiceSessionCallOptions
{
    private const string SpeechVoice = "voice";

    public static async Task<VoiceCallCatalog> WithAgentVoicesAsync(IEntityStore store, AgentInfo? agent,
        VoiceCallCatalog catalog, CancellationToken ct)
    {
        var savedLive = agent is null ? null : await GetSavedLiveAsync(store, agent, ct);
        var savedSpeech = agent is null ? null : await GetSavedSpeechAsync(store, agent, ct);
        var live = await ReadCatalogAsync(store, VoiceType, ct);
        var speech = await ReadCatalogAsync(store, SpeechVoice, ct);
        var providerRefs = new Dictionary<string, string>(StringComparer.Ordinal);
        var providerIds = catalog.Providers.Select(provider => provider.Id)
            .Concat(catalog.Providers.SelectMany(provider => provider.SpeechProviders ?? []).Select(engine => engine.Id))
            .Distinct(StringComparer.Ordinal);
        foreach (var id in providerIds)
            if (await ResolveReferenceAsync(store, id, "provider", ct) is { } entity)
                providerRefs[id] = entity.Id.ToString();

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
                    Voices = Choices(live.GetValueOrDefault(provider.Id), provider.DefaultVoice, matches),
                    SpeechProviders = provider.SpeechProviders?.Select(engine =>
                    {
                        var agentVoice = savedSpeech?.ProviderSlug == engine.Id ? savedSpeech.ProviderVoiceId : null;
                        agentVoice ??= PipelineAgentVoice(provider, engine, matches);
                        return engine with
                        {
                            EntityId = providerRefs.GetValueOrDefault(engine.Id),
                            AgentVoice = agentVoice,
                            Voices = Choices(speech.GetValueOrDefault(engine.Id), engine.DefaultVoice, agentVoice),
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

    private static async Task<Dictionary<string, List<CallVoiceOption>>> ReadCatalogAsync(
        IEntityStore store, string type, CancellationToken ct)
    {
        var voices = new Dictionary<string, List<CallVoiceOption>>(StringComparer.Ordinal);
        foreach (var entity in await store.QueryAsync(new EntityQuery { TypeSlug = type, Limit = 200 }, ct))
        {
            if (await ReadBindingAsync(store, entity, ct) is not { } binding || !VoiceCallSelection.ValidId(binding.ProviderVoiceId))
                continue;
            if (!voices.TryGetValue(binding.ProviderSlug, out var entries))
                voices[binding.ProviderSlug] = entries = [];
            entries.Add(new(binding.ProviderVoiceId, entity.Name, entity.Id.ToString())
            {
                Language = type == SpeechVoice ? String(entity.Data, "language")?.Trim() : null,
                Description = type == SpeechVoice ? String(entity.Data, "description")?.Trim() : null,
            });
        }
        return voices;
    }

    private static string? PipelineAgentVoice(CallProviderOption provider, SpeechProviderOption engine, string? binding)
    {
        if (binding is null) return null;
        var split = binding.IndexOf('/');
        if (split < 0) return engine.Id == provider.DefaultSpeechProvider && VoiceCallSelection.ValidId(binding) ? binding : null;
        var voice = binding[(split + 1)..];
        return binding[..split] == engine.Id && VoiceCallSelection.ValidId(voice) ? voice : null;
    }

    private static CallVoiceOption[] Choices(List<CallVoiceOption>? entries, string? defaultVoice, string? saved)
    {
        var result = entries?.OrderBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase)
            .DistinctBy(entry => entry.Id, StringComparer.Ordinal).ToList() ?? [];
        if (VoiceCallSelection.ValidId(defaultVoice) && result.All(entry => entry.Id != defaultVoice))
            result.Add(new(defaultVoice!, defaultVoice!));
        if (VoiceCallSelection.ValidId(saved) && result.All(entry => entry.Id != saved))
            result.Add(new(saved!, saved!));
        return [.. result];
    }
}

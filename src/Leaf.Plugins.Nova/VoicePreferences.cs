using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed record VoicePreferences(
    string? Language = null, string? ListeningLanguage = null,
    string? Provider = null, string? SpeechProvider = null, string? Voice = null, string? AvatarMode = null,
    string? TalkQualityTier = null)
{
    internal const string DataKey = "voice_preferences";
    internal const string AvatarModeKey = "voice_avatar_mode";
    internal const string TalkQualityTierKey = "voice_talk_quality_tier";
    internal static readonly VoicePreferences Empty = new();
    private const int MaxRememberedProviders = 32;

    public Dictionary<string, string>? VoiceByProvider { get; init; }

    private string? EffectiveVoiceProvider => SpeechProvider ?? (Provider == "voice-pipeline" ? null : Provider);

    internal VoicePreferences RememberSelection(VoicePreferences previous)
    {
        if (Provider == previous.Provider && SpeechProvider == previous.SpeechProvider && Voice == previous.Voice)
            return this;

        var remembered = new Dictionary<string, string>(previous.VoiceByProvider ?? [], StringComparer.Ordinal);
        if (previous.EffectiveVoiceProvider is { } oldProvider && previous.Voice is { } oldVoice)
            remembered[oldProvider] = oldVoice;
        if (EffectiveVoiceProvider is { } provider)
        {
            if (Voice is not null)
            {
                remembered.Remove(provider);
                remembered[provider] = Voice;
            }
            else if (provider == previous.EffectiveVoiceProvider)
                remembered.Remove(provider);
        }
        if (remembered.Count > MaxRememberedProviders) remembered.Remove(remembered.Keys.First());
        return this with { VoiceByProvider = remembered.Count > 0 ? remembered : null };
    }

    internal bool IsValid =>
        (Language is null || LanguageName(Language) is not null)
        && (ListeningLanguage is null or "auto" || LanguageName(ListeningLanguage) is not null)
        && (Provider is null || VoiceCallSelection.ValidId(Provider))
        && (SpeechProvider is null || VoiceCallSelection.ValidId(SpeechProvider))
        && (Voice is null || VoiceCallSelection.ValidId(Voice))
        && (VoiceByProvider is null || (VoiceByProvider.Count <= MaxRememberedProviders
            && VoiceByProvider.All(pair => VoiceCallSelection.ValidId(pair.Key) && VoiceCallSelection.ValidId(pair.Value))))
        && IsAvatarMode(AvatarMode)
        && (TalkQualityTier is null || VoiceCallSelection.ValidId(TalkQualityTier));

    private static bool IsAvatarMode(string? mode) => mode is null or "portrait" or "liveportrait";

    internal static string? NormalizeAvatarMode(string? mode) => mode == "locavatar" ? "portrait" : mode;

    internal static VoicePreferences? ReadSettings(JsonNode? settings)
    {
        try
        {
            var parsed = settings?.Deserialize<VoicePreferences>(JsonSerializerOptions.Web);
            if (parsed is null) return null;
            var normalized = parsed with { AvatarMode = NormalizeAvatarMode(parsed.AvatarMode) };
            return normalized.IsValid ? normalized.WithUnifiedLanguage() : null;
        }
        catch (JsonException) { return null; }
    }

    internal static string? LanguageName(string? value) => value switch
    {
        "en" => "English",
        "fr" => "French",
        "de" => "German",
        "es" => "Spanish",
        "it" => "Italian",
        "zh" => "Chinese",
        "ja" => "Japanese",
        "ko" => "Korean",
        _ => null,
    };

    /// <summary>The saved language is where a conversation starts. The person changes it by speaking or asking.</summary>
    internal static string? ReplyLanguageRule(string? code) => LanguageName(code) is { } name
        ? "Reply in the language the person is speaking or writing to you now, or the one they last asked for. "
            + $"{name} is the starting language, for when that is unclear. A few foreign words in a sentence do not change it. "
            + "Keep user text and quotations in their original language."
        : null;

    private string? ConversationLanguage => Language
        ?? (LanguageName(ListeningLanguage) is not null ? ListeningLanguage : null);

    internal VoicePreferences WithUnifiedLanguage()
        => this with { Language = ConversationLanguage, ListeningLanguage = ConversationLanguage };

    internal VoicePreferences Over(VoicePreferences inherited)
    {
        var language = ConversationLanguage ?? inherited.ConversationLanguage;
        var sameProvider = Provider is null || Provider == inherited.Provider;
        var sameSpeech = SpeechProvider is null || SpeechProvider == inherited.SpeechProvider;
        return new(
            language,
            language,
            Provider ?? inherited.Provider,
            SpeechProvider ?? (sameProvider ? inherited.SpeechProvider : null),
            Voice ?? (sameProvider && sameSpeech ? inherited.Voice : null),
            AvatarMode ?? inherited.AvatarMode,
            TalkQualityTier ?? inherited.TalkQualityTier)
        {
            VoiceByProvider = VoiceByProvider ?? inherited.VoiceByProvider,
        };
    }

    internal static VoicePreferences Read(JsonObject data)
    {
        var avatar = data[AvatarModeKey] is JsonValue value && value.TryGetValue<string>(out var mode)
            ? NormalizeAvatarMode(mode) : null;
        var talkTier = data[TalkQualityTierKey] is JsonValue talkValue && talkValue.TryGetValue<string>(out var tier)
            && VoiceCallSelection.ValidId(tier) ? tier : null;
        return (ReadSettings(data[DataKey]) ?? Empty) with
        {
            AvatarMode = IsAvatarMode(avatar) ? avatar : null,
            TalkQualityTier = talkTier,
        };
    }

    internal JsonObject Patch(bool writeAvatarMode = true, bool writeTalkQualityTier = true)
    {
        var audio = JsonSerializer.SerializeToNode(this, JsonSerializerOptions.Web)!.AsObject();
        audio.Remove("avatarMode");
        audio.Remove("talkQualityTier");
        var patch = new JsonObject { [DataKey] = audio };
        // Older clients may omit settings they do not know about.
        if (writeAvatarMode) patch[AvatarModeKey] = NormalizeAvatarMode(AvatarMode);
        if (writeTalkQualityTier) patch[TalkQualityTierKey] = TalkQualityTier;
        return patch;
    }

    internal static Task<LeafEntity?> FindAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => Guid.TryParse(id, out var guid) ? entities.GetAsync(guid, ct) : Task.FromResult<LeafEntity?>(null);

    internal static async Task<VoicePreferences> ReadAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => await FindAgentAsync(entities, id, ct) is { TypeSlug: "agent" } agent ? Read(agent.Data) : Empty;
}

internal sealed record VoicePreferenceScopes(VoicePreferences Discussion, VoicePreferences Agent);

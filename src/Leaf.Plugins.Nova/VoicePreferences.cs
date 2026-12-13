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

    internal bool IsValid =>
        (Language is null || LanguageName(Language) is not null)
        && (ListeningLanguage is null or "auto" || LanguageName(ListeningLanguage) is not null)
        && (Provider is null || VoiceCallSelection.ValidId(Provider))
        && (SpeechProvider is null || VoiceCallSelection.ValidId(SpeechProvider))
        && (Voice is null || VoiceCallSelection.ValidId(Voice))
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
            return normalized.IsValid ? normalized : null;
        }
        catch (JsonException) { return null; }
    }

    internal static string? LanguageName(string? value) => value switch
    {
        "en" => "English",
        "fr" => "French",
        "zh" => "Chinese",
        "ja" => "Japanese",
        "ko" => "Korean",
        _ => null,
    };

    internal VoicePreferences Over(VoicePreferences inherited)
    {
        var sameProvider = Provider is null || Provider == inherited.Provider;
        var sameSpeech = SpeechProvider is null || SpeechProvider == inherited.SpeechProvider;
        return new(
            Language ?? inherited.Language,
            ListeningLanguage ?? inherited.ListeningLanguage,
            Provider ?? inherited.Provider,
            SpeechProvider ?? (sameProvider ? inherited.SpeechProvider : null),
            Voice ?? (sameProvider && sameSpeech ? inherited.Voice : null),
            AvatarMode ?? inherited.AvatarMode,
            TalkQualityTier ?? inherited.TalkQualityTier);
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

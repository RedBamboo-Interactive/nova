using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed record VoicePreferences(
    string? Language = null, string? ListeningLanguage = null,
    string? Provider = null, string? SpeechProvider = null, string? Voice = null, string? AvatarMode = null)
{
    internal const string DataKey = "voice_preferences";
    internal const string AvatarModeKey = "voice_avatar_mode";
    internal static readonly VoicePreferences Empty = new();

    internal bool IsValid =>
        (Language is null || LanguageName(Language) is not null)
        && (ListeningLanguage is null or "auto" || LanguageName(ListeningLanguage) is not null)
        && (Provider is null || VoiceCallSelection.ValidId(Provider))
        && (SpeechProvider is null || VoiceCallSelection.ValidId(SpeechProvider))
        && (Voice is null || VoiceCallSelection.ValidId(Voice))
        && IsAvatarMode(AvatarMode);

    private static bool IsAvatarMode(string? mode) => mode is null or "portrait" or "liveportrait" or "locavatar";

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
            AvatarMode ?? inherited.AvatarMode);
    }

    internal static VoicePreferences Read(JsonObject data)
    {
        var avatar = data[AvatarModeKey] is JsonValue value && value.TryGetValue<string>(out var mode)
            && IsAvatarMode(mode) ? mode : null;
        try
        {
            var audio = data[DataKey]?.Deserialize<VoicePreferences>(JsonSerializerOptions.Web);
            return (audio is { IsValid: true } ? audio : Empty) with { AvatarMode = avatar };
        }
        catch (JsonException) { return Empty with { AvatarMode = avatar }; }
    }

    internal JsonObject Patch(bool writeAvatarMode = true)
    {
        var audio = JsonSerializer.SerializeToNode(this, JsonSerializerOptions.Web)!.AsObject();
        audio.Remove("avatarMode");
        var patch = new JsonObject { [DataKey] = audio };
        // Keep avatar settings independent so an older client saving audio cannot erase them.
        if (writeAvatarMode) patch[AvatarModeKey] = AvatarMode;
        return patch;
    }

    internal static Task<LeafEntity?> FindAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => Guid.TryParse(id, out var guid) ? entities.GetAsync(guid, ct) : Task.FromResult<LeafEntity?>(null);

    internal static async Task<VoicePreferences> ReadAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => await FindAgentAsync(entities, id, ct) is { TypeSlug: "agent" } agent ? Read(agent.Data) : Empty;
}

internal sealed record VoicePreferenceScopes(VoicePreferences Discussion, VoicePreferences Agent);

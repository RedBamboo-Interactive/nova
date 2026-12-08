using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed record VoicePreferences(
    string? Language = null, string? ListeningLanguage = null,
    string? Provider = null, string? SpeechProvider = null, string? Voice = null)
{
    internal const string DataKey = "voice_preferences";
    internal static readonly VoicePreferences Empty = new();

    internal bool IsValid =>
        (Language is null || LanguageName(Language) is not null)
        && (ListeningLanguage is null or "auto" || LanguageName(ListeningLanguage) is not null)
        && (Provider is null || VoiceCallSelection.ValidId(Provider))
        && (SpeechProvider is null || VoiceCallSelection.ValidId(SpeechProvider))
        && (Voice is null || VoiceCallSelection.ValidId(Voice));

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
            Voice ?? (sameProvider && sameSpeech ? inherited.Voice : null));
    }

    internal static VoicePreferences Read(JsonObject data)
    {
        try
        {
            return data[DataKey]?.Deserialize<VoicePreferences>(JsonSerializerOptions.Web) is { IsValid: true } settings
                ? settings : Empty;
        }
        catch (JsonException) { return Empty; }
    }

    internal JsonObject Patch() => new()
    {
        [DataKey] = JsonSerializer.SerializeToNode(this, JsonSerializerOptions.Web),
    };

    internal static Task<LeafEntity?> FindAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => Guid.TryParse(id, out var guid) ? entities.GetAsync(guid, ct) : Task.FromResult<LeafEntity?>(null);

    internal static async Task<VoicePreferences> ReadAgentAsync(IEntityStore entities, string? id, CancellationToken ct)
        => await FindAgentAsync(entities, id, ct) is { TypeSlug: "agent" } agent ? Read(agent.Data) : Empty;
}

internal sealed record VoicePreferenceScopes(VoicePreferences Discussion, VoicePreferences Agent);

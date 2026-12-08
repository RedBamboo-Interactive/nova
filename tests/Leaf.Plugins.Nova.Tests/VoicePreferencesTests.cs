using Xunit;
using System.Text.Json.Nodes;

namespace Leaf.Plugins.Nova.Tests;

public sealed class VoicePreferencesTests
{
    [Fact]
    public void Discussion_retains_reply_language_while_overriding_listening_mode()
    {
        var agent = new VoicePreferences("en", "fr", "voice-pipeline", "elevenlabs", "alexandra");
        var discussion = new VoicePreferences(ListeningLanguage: "auto");

        Assert.Equal(agent with { ListeningLanguage = "auto" }, discussion.Over(agent));
        Assert.Equal("en", agent.Language);
        Assert.Equal(discussion, VoicePreferences.Read(discussion.Patch()));
    }

    [Fact]
    public void Different_providers_do_not_inherit_another_providers_voice()
    {
        var agent = new VoicePreferences("en", "auto", "voice-pipeline", "elevenlabs", "alexandra");

        Assert.Equal(new VoicePreferences("en", "auto", "openai-live"), new VoicePreferences(Provider: "openai-live").Over(agent));
        Assert.Equal(new VoicePreferences("en", "auto", "voice-pipeline", "tts-local"),
            new VoicePreferences(SpeechProvider: "tts-local").Over(agent));
    }

    [Fact]
    public void Missing_or_invalid_stored_fields_preserve_existing_defaults()
    {
        Assert.Equal(VoicePreferences.Empty, VoicePreferences.Read(new JsonObject()));
        Assert.Equal(VoicePreferences.Empty, VoicePreferences.Read(new VoicePreferences(Language: "auto").Patch()));
        Assert.False(new VoicePreferences(ListeningLanguage: "invalid").IsValid);
    }
}

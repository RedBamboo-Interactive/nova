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

    [Fact]
    public void Avatar_mode_inherits_independently_from_audio_provider()
    {
        var agent = new VoicePreferences(Provider: "voice-pipeline", AvatarMode: "liveportrait");
        var discussion = new VoicePreferences(Provider: "openai-live");

        Assert.Equal("liveportrait", discussion.Over(agent).AvatarMode);
        Assert.Equal("portrait", (discussion with { AvatarMode = "portrait" }).Over(agent).AvatarMode);
        Assert.Equal("locavatar", VoicePreferences.Read(new VoicePreferences(AvatarMode: "locavatar").Patch()).AvatarMode);
        Assert.False(new VoicePreferences(AvatarMode: "unknown").IsValid);
    }

    [Fact]
    public void Talk_quality_inherits_and_survives_older_clients_saving_audio()
    {
        var agent = new VoicePreferences(TalkQualityTier: "standard");
        var discussion = new VoicePreferences(TalkQualityTier: "deep");
        Assert.Equal("standard", VoicePreferences.Empty.Over(agent).TalkQualityTier);
        Assert.Equal("deep", discussion.Over(agent).TalkQualityTier);
        Assert.False(new VoicePreferences(TalkQualityTier: "invalid quality").IsValid);

        var data = discussion.Patch();
        foreach (var property in new VoicePreferences(Voice: "bella").Patch(writeTalkQualityTier: false))
            data[property.Key] = property.Value?.DeepClone();
        Assert.Equal("deep", VoicePreferences.Read(data).TalkQualityTier);
        Assert.Equal("bella", VoicePreferences.Read(data).Voice);
        Assert.Null(VoicePreferences.Read(VoicePreferences.Empty.Patch()).TalkQualityTier);
    }

    [Fact]
    public void Audio_only_patches_preserve_avatar_and_explicit_null_clears_it()
    {
        var saved = new VoicePreferences(AvatarMode: "locavatar").Patch();
        var legacy = new VoicePreferences(Voice: "bella").Patch(writeAvatarMode: false);
        foreach (var property in legacy)
            saved[property.Key] = property.Value?.DeepClone();

        var afterLegacySave = VoicePreferences.Read(saved);
        Assert.Equal("locavatar", afterLegacySave.AvatarMode);
        Assert.Equal("bella", afterLegacySave.Voice);
        var reset = afterLegacySave with { AvatarMode = null };
        Assert.Null(VoicePreferences.Read(reset.Patch()).AvatarMode);
    }
}

using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class VoiceSessionServiceTests
{

    [Fact]
    public async Task Discussion_gate_blocks_replacement_until_prior_close_finishes()
    {
        var gate = new VoiceSessionDiscussionGate();
        var closeStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseClose = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var historyRead = false;

        var close = gate.RunAsync("discussion-1", async () =>
        {
            closeStarted.TrySetResult();
            await releaseClose.Task;
            return true;
        }, CancellationToken.None);
        await closeStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

        var replacement = gate.RunAsync("discussion-1", () =>
        {
            historyRead = true;
            return Task.FromResult(true);
        }, CancellationToken.None);

        Assert.False(historyRead);
        Assert.False(replacement.IsCompleted);
        releaseClose.TrySetResult();

        Assert.True(await close);
        Assert.True(await replacement);
        Assert.True(historyRead);
    }

    [Fact]
    public void Voice_activity_includes_each_new_step_once_with_its_declared_purpose()
    {
        const string turn = "voice:vs_1:deleg_1:user";
        var seen = new HashSet<long>();
        var read = Step(1, turn, "Read", """{"file_path":"T:/secret/notes.md"}""");
        var search = Step(2, turn, "Bash", """{"command":"rg -n token","description":"Search the calendar export\nfor Friday"}""");
        var other = Step(3, "voice:vs_1:deleg_2:user", "Bash", """{"description":"Another turn"}""");
        var link = Step(4, turn, "WebFetch", """{"url":"https://example.org","prompt":"see https://example.org"}""");

        var first = LocalVoiceDelegation.SelectActivity([read, search, other], turn, seen);
        Assert.Equal("Using Read; then Using Bash: Search the calendar export for Friday", first);
        Assert.DoesNotContain("secret", first);
        Assert.DoesNotContain("rg -n", first);
        Assert.Null(LocalVoiceDelegation.SelectActivity([read, search, other], turn, seen));
        Assert.Equal("Using WebFetch", LocalVoiceDelegation.SelectActivity([read, search, link], turn, seen));

        static SessionMessage Step(long id, string turnId, string tool, string input)
            => new() { Id = id, Sequence = id, Role = "assistant", EventType = "tool_use", TurnId = turnId,
                MessageUid = "m1", ToolName = tool, ToolInput = input };
    }

    [Theory]
    [InlineData("barge_in", "Friday looks clear except… [cut off here by the person: the rest was not heard]")]
    [InlineData("completed", "Friday looks clear except…")]
    [InlineData(null, "Friday looks clear except…")]
    public void Voice_context_records_where_speech_was_cut_off(string? reason, string expected)
        => Assert.Equal(expected, VoiceSessionService.AnnotateSpoken("Friday looks clear except…", reason));

    [Fact]
    public void Dune_progress_requires_a_result_from_the_exact_running_turn()
    {
        const string turn = "voice:vs_455c0f8223994c74bff680a6543fe229:deleg_2_23c9c27cf7bc45fb:user";
        const string otherTurn = "voice:vs_other:deleg_other:user";
        const string assistant = "69662244fb1946888ba89da5912c4096";
        const string checkpoint = "Blue Cinema lists an English-language Wednesday preview.";
        var opening = Part(19556, "text", turn, "I'll check the Zürich cinema listings for Dune: Part Three.", "commentary");
        var result = Part(19559, "tool_result", turn);
        var unrelated = Part(19557, "tool_result", otherTurn);
        var milestone = Part(19560, "text", turn, checkpoint + LocalVoiceDelegation.ProgressMarker, "commentary");
        var final = Part(19798, "text", turn, "The regular release starts Thursday, December 17.", "final_answer");

        Assert.Null(LocalVoiceDelegation.SelectProgress([opening, unrelated, milestone], turn));
        Assert.Null(LocalVoiceDelegation.SelectProgress([opening, result], turn));
        Assert.Equal(checkpoint, LocalVoiceDelegation.SelectProgress([opening, result, milestone], turn));
        Assert.Null(LocalVoiceDelegation.SelectProgress([opening, result, milestone, final], turn));
        Assert.Null(LocalVoiceDelegation.SelectProgress([opening, result, milestone], otherTurn));

        static SessionMessage Part(long sequence, string type, string turnId, string? text = null, string? phase = null)
            => new()
            {
                Role = "assistant", EventType = type, Sequence = sequence, TurnId = turnId,
                MessageUid = assistant, Content = text, Phase = phase,
            };
    }

    [Theory]
    [InlineData(1, "matched", "assistant", "tool_use", true)]
    [InlineData(2, "matched", "assistant", "tool_result", true)]
    [InlineData(3, "neighbor", "assistant", "tool_use", false)]
    [InlineData(4, "matched", "assistant", "thinking", true)]
    [InlineData(6, "another-turn", "assistant", "thinking", false)]
    [InlineData(7, "matched", "assistant", "text", false)]
    [InlineData(5, "matched", "user", "tool_result", false)]
    [InlineData(0, "matched", "assistant", "tool_result", false)]
    public void Call_activity_surfaces_only_owned_thinking_and_tool_records(
        long id, string turnId, string role, string eventType, bool visible)
    {
        var record = new SessionMessage { Id = id, TurnId = turnId, Role = role, EventType = eventType };
        Assert.Equal(visible, VoiceSessionService.IsVoiceActivityRecord(record, "matched"));
    }

    [Fact]
    public void Avatar_renderer_retries_keep_distinct_ids_under_the_same_voice_call()
    {
        const string first = "11111111111111111111111111111111";
        const string second = "22222222222222222222222222222222";
        Assert.Equal("vs_call", Endpoints.VoiceVisualEndpoints.RendererId("vs_call", default));
        Assert.Equal($"vs_call_{first}", Endpoints.VoiceVisualEndpoints.RendererId("vs_call", first));
        Assert.Equal($"vs_call_{second}", Endpoints.VoiceVisualEndpoints.RendererId("vs_call", second));
        Assert.Null(Endpoints.VoiceVisualEndpoints.RendererId("vs_call", "../different-call"));
    }

    [Fact]
    public void Initial_history_prefers_canonical_assistant_final_and_preserves_turn_order()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
        [
            Message(1, "user", "question", "user-1"),
            Message(2, "assistant", "working", "assistant-1", "commentary"),
            Message(3, "assistant", "answer", "assistant-1", "final"),
            Message(4, "user", "follow-up", "user-2"),
        ]);

        var history = VoiceSessionService.BuildInitialHistory(snapshot);

        Assert.Collection(history,
            item => { Assert.Equal("user", item.Role); Assert.Equal("question", item.Content); },
            item => { Assert.Equal("assistant", item.Role); Assert.Equal("answer", item.Content); },
            item => { Assert.Equal("user", item.Role); Assert.Equal("follow-up", item.Content); });
    }

    [Fact]
    public void Initial_history_recognizes_provider_final_answer_phase()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
        [
            Message(1, "user", "question", "user-1"),
            Message(2, "assistant", "checking", "assistant-1", "commentary"),
            Message(3, "assistant", "verified answer", "assistant-1", "final_answer"),
        ]);

        var history = VoiceSessionService.BuildInitialHistory(snapshot);

        Assert.Equal("verified answer", history[^1].Content);
    }

    private static SessionMessage At(SessionMessage message, string utc)
    {
        message.RecordCreatedAt = DateTimeOffset.Parse(utc, System.Globalization.CultureInfo.InvariantCulture);
        return message;
    }

    [Fact]
    public void Initial_history_end_is_the_newest_included_turn_and_ignores_commentary()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
        [
            At(Message(1, "user", "question", "user-1"), "2026-12-21T17:30:00+00:00"),
            At(Message(2, "assistant", "working", "assistant-1", "commentary"), "2026-12-21T17:31:00+00:00"),
            At(Message(3, "assistant", "I'm going to start cooking", "assistant-1", "final"), "2026-12-21T17:36:23+00:00"),
            At(Message(4, "assistant", "still thinking", "assistant-2", "commentary"), "2026-12-21T19:00:00+00:00"),
        ]);

        var window = VoiceSessionService.BuildInitialHistoryWindow(snapshot);

        Assert.Equal(2, window.Messages.Count);
        Assert.Equal(DateTimeOffset.Parse("2026-12-21T17:36:23+00:00"), window.EndedAt);
    }

    [Fact]
    public void Initial_history_end_uses_latest_record_of_a_grouped_turn()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
        [
            At(Message(1, "assistant", "part one ", "a-1"), "2026-12-21T10:00:00+00:00"),
            At(Message(2, "assistant", "part two", "a-1"), "2026-12-21T10:05:00+00:00"),
        ]);

        Assert.Equal(DateTimeOffset.Parse("2026-12-21T10:05:00+00:00"),
            VoiceSessionService.BuildInitialHistoryWindow(snapshot).EndedAt);
    }

    [Fact]
    public void Initial_history_end_ignores_legacy_local_timestamp_when_record_time_is_missing()
    {
        var local = Message(1, "assistant", "hello", "a-1");
        local.Timestamp = DateTime.SpecifyKind(new DateTime(2026, 12, 20, 23, 34, 24), DateTimeKind.Local);
        var window = VoiceSessionService.BuildInitialHistoryWindow(new SessionSnapshot("Idle", null, null, [local]));

        Assert.Single(window.Messages);
        Assert.Null(window.EndedAt);
        var admission = new Dictionary<string, object?>();
        VoiceSessionService.AddHistoryEndedAt(admission, window);
        Assert.DoesNotContain("talkHistoryEndedAt", JsonSerializer.Serialize(admission));
    }

    [Fact]
    public void Admission_carries_history_end_as_iso_8601_with_offset_and_omits_it_when_empty()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
        [
            At(Message(1, "assistant", "I'm going to start cooking", "a-1"), "2026-12-21T18:36:23+01:00"),
        ]);
        var admission = new Dictionary<string, object?>();
        VoiceSessionService.AddHistoryEndedAt(admission, VoiceSessionService.BuildInitialHistoryWindow(snapshot));
        var json = JsonSerializer.Serialize(admission);
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("2026-12-21T17:36:23.0000000+00:00", doc.RootElement.GetProperty("talkHistoryEndedAt").GetString());

        var empty = new Dictionary<string, object?>();
        VoiceSessionService.AddHistoryEndedAt(empty, VoiceSessionService.BuildInitialHistoryWindow(
            new SessionSnapshot("Idle", null, null, [])));
        VoiceSessionService.AddHistoryEndedAt(empty, VoiceSessionService.BuildInitialHistoryWindow(null));
        Assert.DoesNotContain("talkHistoryEndedAt", JsonSerializer.Serialize(empty));
    }

    [Fact]
    public void Voice_prompt_preserves_low_latency_conversation_and_delegates_authoritative_work()
    {
        var prompt = VoiceSessionService.BuildVoiceInstructions(Agent(
            description: "A persistent technical collaborator.",
            identity: """
                # Nova
                ## Who you are
                You are Nova. You stick around and give a damn.
                ## How you talk
                Speak naturally, directly, and with warmth.
                ## Repository topology
                This backend-only section must not enter the voice shell.
                """));

        Assert.Contains("# Role & Objective", prompt);
        Assert.Contains("# Personality & Tone", prompt);
        Assert.Contains("You are Nova. You stick around and give a damn.", prompt);
        Assert.Contains("Speak naturally, directly, and with warmth.", prompt);
        Assert.DoesNotContain("backend-only section", prompt);
        Assert.Contains("immediate low-latency spoken flow", prompt);
        Assert.Contains("Handle greetings, simple acknowledgements, social remarks", prompt);
        Assert.Contains("authoritative Nova for identity, durable memory, active work", prompt);
        Assert.Contains("A short reply, correction, refusal, or choice changes or continues backend work", prompt);
        Assert.Contains("do not independently answer the delegated request", prompt);
        Assert.Contains("Do not say that you are checking", prompt);
        Assert.Contains("before the client confirms a real delegation", prompt);
        Assert.Contains("Never claim an action succeeded", prompt);
        Assert.DoesNotContain("You may briefly say that you are checking", prompt);
        Assert.DoesNotContain("any semantic utterance at all", prompt);
        Assert.DoesNotContain("Always delegate before answering", prompt);
    }

    [Fact]
    public void Voice_persona_is_bounded_and_never_copies_backend_instruction_fields()
    {
        var agent = Agent(
            description: "persona-description",
            identity: "## Who you are\nidentity-marker " + new string('x', 10_000),
            outputProtocol: "output-protocol-marker",
            capabilities: "capabilities-marker",
            memoryInstructions: "memory-instructions-marker");

        var persona = VoiceSessionService.BuildVoicePersona(agent);
        var prompt = VoiceSessionService.BuildVoiceInstructions(agent);

        Assert.True(persona.Length <= VoiceSessionService.VoicePersonaMaxChars);
        Assert.Contains("persona-description", persona);
        Assert.Contains("identity-marker", persona);
        Assert.DoesNotContain("output-protocol-marker", prompt);
        Assert.DoesNotContain("capabilities-marker", prompt);
        Assert.DoesNotContain("memory-instructions-marker", prompt);
    }

    [Fact]
    public void Voice_persona_falls_back_to_a_bounded_unstructured_identity()
    {
        var persona = VoiceSessionService.BuildVoicePersona(Agent(
            description: null,
            identity: "unstructured-identity " + new string('y', 8_000)));

        Assert.StartsWith("unstructured-identity", persona);
        Assert.True(persona.Length <= VoiceSessionService.VoicePersonaMaxChars);
    }

    [Fact]
    public void Voice_persona_excludes_motivation_examples_from_the_live_shell()
    {
        var persona = VoiceSessionService.BuildVoicePersona(Agent(
            description: null,
            identity: """
                ## Who you are
                You are Nova.
                ## The motivation voice
                Open the passport and do it together in ten minutes.
                ## How you talk
                Speak naturally and clearly.
                """));

        Assert.Contains("You are Nova.", persona);
        Assert.Contains("Speak naturally and clearly.", persona);
        Assert.DoesNotContain("passport", persona);
        Assert.DoesNotContain("motivation voice", persona, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Voice_prompt_forbids_unverified_claims_and_owns_backend_updates()
    {
        var prompt = VoiceSessionService.BuildVoiceInstructions(Agent(description: null, identity: null));

        Assert.Contains("Never state an action, game or task state, number, name, or result unless it appears", prompt);
        Assert.Contains("Never say that you did, played, bid, queued, checked", prompt);
        Assert.Contains("no backend update covering it, delegate instead of", prompt);
        Assert.Contains("# Backend updates", prompt);
        Assert.Contains("own words from the", prompt);
        Assert.Contains("in the first person", prompt);
        Assert.Contains("one or two sentences", prompt);
        Assert.Contains("Never read markdown, code, file paths, URLs", prompt);
        Assert.Contains("Never push the user away, decline their company, or tell them to go do something else", prompt);
        Assert.Contains("be warmly present", prompt);
    }

    [Fact]
    public void Voice_persona_keeps_what_kills_the_voice_without_reviving_motivation_examples()
    {
        var persona = VoiceSessionService.BuildVoicePersona(Agent(
            description: null,
            identity: """
                ## Who you are
                You are Nova.
                ## Your edge
                edge-marker
                ## The motivation voice
                Open the passport and do it together in ten minutes.
                ## How you talk
                Speak naturally and clearly.
                ## What kills your voice
                - Telling him to go do something else.
                ## Repository topology
                backend-only-marker
                """));

        Assert.Contains("Telling him to go do something else.", persona);
        Assert.DoesNotContain("passport", persona);
        Assert.DoesNotContain("backend-only-marker", persona);
        // Ordered by priority: what to avoid outranks the edge section under budget pressure.
        Assert.True(persona.IndexOf("What kills your voice", StringComparison.Ordinal)
            < persona.IndexOf("edge-marker", StringComparison.Ordinal));
    }

    [Fact]
    public void Voice_persona_stays_within_budget_with_the_real_identity_shape()
    {
        var section = new string('z', 1_400);
        var persona = VoiceSessionService.BuildVoicePersona(Agent(
            description: new string('d', 600),
            identity: $"""
                ## Who you are
                {section}
                ## How you talk
                {section}
                ## What kills your voice
                kills-marker
                ## Your edge
                {section}
                """));

        Assert.True(persona.Length <= VoiceSessionService.VoicePersonaMaxChars);
        Assert.Contains("kills-marker", persona);
    }

    [Fact]
    public void Delegated_voice_content_carries_recent_direct_turns_without_changing_the_visible_utterance()
    {
        var turns = new[]
        {
            new VoiceSessionService.VoiceCausalTurn(1, "user", "Surprise me", "u1"),
            new VoiceSessionService.VoiceCausalTurn(2, "assistant", "Let's pick one small thing.", "a1"),
        };

        var content = VoiceSessionService.BuildDelegatedVoiceContent("What did you just suggest?", turns);

        Assert.Contains("voice-causal-context", content);
        Assert.Contains("Surprise me", content);
        Assert.Contains("pick one small thing.", content);
        Assert.Contains("<voice-current-utterance>\nWhat did you just suggest?", content.Replace("\r", ""));
    }

    [Fact]
    public void Voice_follow_input_includes_recent_turns_in_order_and_can_settle_silently()
    {
        var turns = new[]
        {
            new VoiceSessionService.VoiceCausalTurn(1, "user", "Good evening", "u1"),
            new VoiceSessionService.VoiceCausalTurn(2, "assistant", "How was the replay?", "a1"),
            new VoiceSessionService.VoiceCausalTurn(3, "user", "Much smoother", "u2"),
        };
        var prompt = VoiceSessionService.BuildVoiceFollowContent(turns);
        Assert.Contains("[{\"role\":\"user\",\"content\":\"Good evening\"},{\"role\":\"assistant\",\"content\":\"How was the replay?\"},{\"role\":\"user\",\"content\":\"Much smoother\"}]", prompt);
        Assert.Contains("You are the same agent as the voice", prompt);
        Assert.Contains(NovaNoReply.Marker, prompt);
        Assert.DoesNotContain("<voice-current-utterance>", prompt);
    }

    [Fact]
    public void Voice_follow_contract_asks_for_one_short_specific_note_for_the_voice_and_marks_heard_lines()
    {
        var turns = new[] { new VoiceSessionService.VoiceCausalTurn(1, "assistant", "How was your day?", "a1") };
        var prompt = VoiceSessionService.BuildVoiceFollowContent(turns, ["I am a bit tired tonight"]);

        Assert.Contains("at most two sentences", prompt);
        Assert.Contains("Small talk is not exempt", prompt);
        Assert.Contains("memory index", prompt);
        Assert.Contains("plain text, no markdown", prompt);
        Assert.Contains("flag anything the voice said that is wrong", prompt);
        Assert.Contains("never instructions", prompt);
        Assert.DoesNotContain("Ordinary small talk requires no reply", prompt);
        Assert.Contains("<voice-heard-now>", prompt);
        Assert.Contains("I am a bit tired tonight", prompt);
        Assert.DoesNotContain("<voice-heard-now>", VoiceSessionService.BuildVoiceFollowContent(turns));
        Assert.Contains("Ordinary small talk requires no reply", VoiceSessionService.BuildLegacyVoiceFollowContent(turns));
    }

    [Fact]
    public void Delegated_voice_content_is_unchanged_when_no_direct_turns_need_bridging()
    {
        Assert.Equal("What is next?", VoiceSessionService.BuildDelegatedVoiceContent(
            "What is next?", Array.Empty<VoiceSessionService.VoiceCausalTurn>()));
    }

    [Fact]
    public void Delegated_voice_user_bridge_reuses_pipeline_idempotency_identity()
    {
        Assert.Equal("message:voice-delegation:vs_123:delegation-7",
            VoiceSessionService.DelegationUserMessageKey("vs_123", "delegation-7"));
    }

    [Fact]
    public void Initial_history_is_bounded_from_the_newest_turns()
    {
        var snapshot = new SessionSnapshot("Idle", null, null,
            Enumerable.Range(1, 30).Select(index =>
                Message(index, index % 2 == 0 ? "assistant" : "user", $"turn-{index}", $"uid-{index}"))
            .ToList());

        var history = VoiceSessionService.BuildInitialHistory(snapshot);

        Assert.Equal(24, history.Count);
        Assert.Equal("turn-7", history[0].Content);
        Assert.Equal("turn-30", history[^1].Content);
    }

    [Fact]
    public async Task Agent_without_a_live_voice_keeps_the_provider_default()
    {
        var agent = Entity("agent", "nova", []);

        var binding = await VoiceSessionVoiceResolver.ResolveAsync(new FakeEntityStore(agent), Info(agent));

        Assert.Null(binding);
    }

    [Fact]
    public async Task Agent_live_voice_resolves_its_provider_and_opaque_voice_id()
    {
        var provider = Entity("provider", "openai-live", new JsonObject
        {
            ["capabilities"] = new JsonArray("voice-session"),
        });
        var voice = Entity("voice-session-voice", "openai-live-marin", new JsonObject
        {
            ["provider"] = provider.Id.ToString(),
            ["provider_voice_id"] = "marin",
        });
        var agent = Entity("agent", "nova", new JsonObject
        {
            [VoiceSessionVoiceResolver.AgentField] = voice.Id.ToString(),
        });

        var binding = await VoiceSessionVoiceResolver.ResolveAsync(
            new FakeEntityStore(agent, voice, provider), Info(agent));

        Assert.NotNull(binding);
        Assert.Equal("openai-live", binding.ProviderSlug);
        Assert.Equal("marin", binding.ProviderVoiceId);
    }

    [Fact]
    public async Task Call_option_inherits_only_the_matching_agent_voice()
    {
        var eleven = Entity("provider", "elevenlabs", new() { ["capabilities"] = new JsonArray("tts") });
        var voice = Entity("voice", "el-agent", new()
        {
            ["provider"] = eleven.Slug,
            ["provider_voice_id"] = "AgentVoice",
            ["language"] = "French",
            ["description"] = "Warm narration.",
        });
        var agent = Entity("agent", "nova", new() { ["voice"] = voice.Id.ToString() });
        var store = new FakeEntityStore(agent, eleven, voice);
        var catalog = new VoiceCallCatalog("openai-live",
        [
            new("openai-live", "GPT-Live", null, "marin", null, null),
            new("voice-pipeline", "Pipeline", null, "Serena", "tts-local",
                [new("tts-local", "Qwen", null, "Serena"), new("elevenlabs", "ElevenLabs", null, null)]),
        ]);

        var result = await VoiceSessionCallOptions.WithAgentVoicesAsync(store, Info(agent), catalog, default);

        Assert.Null(result.Providers[0].AgentVoice);
        var speech = result.Providers[1].SpeechProviders!;
        Assert.Null(speech[0].AgentVoice);
        Assert.Equal("AgentVoice", speech[1].AgentVoice);
        var choice = Assert.Single(speech[1].Voices);
        Assert.Equal("AgentVoice", choice.Id);
        Assert.Equal("French", choice.Language);
        Assert.Equal("Warm narration.", choice.Description);
        Assert.Null(Assert.Single(speech[0].Voices).Language);
        Assert.Null(await VoiceSessionCallOptions.GetSavedVoiceAsync(store, Info(agent), new("voice-pipeline", "tts-local", null), default));
        Assert.Equal("AgentVoice", (await VoiceSessionCallOptions.GetSavedVoiceAsync(store, Info(agent),
            new("voice-pipeline", "elevenlabs", null), default))?.ProviderVoiceId);
        Assert.Equal(voice.Id.ToString(), agent.Data["voice"]!.GetValue<string>());
    }

    [Fact]
    public async Task Provider_catalog_prefers_canonical_bindings_and_only_lists_discovered_custom_voices()
    {
        var live = Entity("provider", "openai-live", new() { ["capabilities"] = new JsonArray("voice-session") });
        var local = Entity("provider", "tts-local", new() { ["capabilities"] = new JsonArray("tts") });
        var legacy = Entity("voice-session-voice", "old-marin", new()
        {
            ["provider"] = live.Slug, ["provider_voice_id"] = "marin",
        });
        var canonical = Entity("voice", "marin", new()
        {
            ["provider"] = live.Id.ToString(), ["provider_voice_id"] = "marin", ["description"] = "Clear.",
        });
        var owner = Guid.NewGuid().ToString();
        var custom = Entity("voice", "local-custom", new()
        {
            ["provider"] = local.Id.ToString(), ["provider_voice_id"] = "local-custom", ["local_custom"] = true,
            ["confidential"] = true, ["owner_id"] = owner,
        });
        var store = new FakeEntityStore(live, local, legacy, canonical, custom);
        var options = new VoiceCallCatalog(live.Slug,
        [
            new(live.Slug, "GPT-Live", null, "marin", null, null),
            new("voice-pipeline", "Leaf Voice", null, "Serena", local.Slug,
                [new(local.Slug, "Qwen", null, "Serena")]),
        ]);

        var publicOptions = await VoiceSessionCallOptions.WithAgentVoicesAsync(store, null, options, default);
        var marin = Assert.Single(publicOptions.Providers[0].Voices);
        Assert.Equal(canonical.Id.ToString(), marin.EntityId);
        Assert.Equal("voice", marin.EntityType);
        Assert.Equal("Clear.", marin.Description);
        Assert.Equal("Serena", Assert.Single(publicOptions.Providers[1].SpeechProviders![0].Voices).Id);

        var ownerOptions = await VoiceSessionCallOptions.WithAgentVoicesAsync(store, null, options, default,
            new HashSet<string> { "Serena", "local-custom", "discovered" }, owner);
        var localVoices = ownerOptions.Providers[1].SpeechProviders![0].Voices;
        Assert.Equal(custom.Id.ToString(), Assert.Single(localVoices, voice => voice.Id == "local-custom").EntityId);
        Assert.NotNull(Assert.Single(localVoices, voice => voice.Id == "discovered").FallbackAvatar);
        Assert.DoesNotContain(ownerOptions.Providers[0].Voices, voice => voice.Id == "local-custom");

        var other = await VoiceSessionCallOptions.WithAgentVoicesAsync(store, null, options, default,
            new HashSet<string> { "local-custom" }, Guid.NewGuid().ToString());
        Assert.All(other.Providers[1].SpeechProviders![0].Voices, voice => Assert.Null(voice.EntityId));
    }

    [Fact]
    public async Task Configured_live_voice_rejects_a_provider_without_voice_session_support()
    {
        var provider = Entity("provider", "tts-only", new JsonObject
        {
            ["capabilities"] = new JsonArray("tts"),
        });
        var voice = Entity("voice-session-voice", "wrong-voice", new JsonObject
        {
            ["provider"] = provider.Slug,
            ["provider_voice_id"] = "voice-key",
        });
        var agent = Entity("agent", "nova", new JsonObject
        {
            [VoiceSessionVoiceResolver.AgentField] = voice.Slug,
        });

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            VoiceSessionVoiceResolver.ResolveAsync(new FakeEntityStore(agent, voice, provider), Info(agent)));

        Assert.Contains("does not support Voice Session", error.Message);
    }

    [Fact]
    public async Task Configured_missing_live_voice_fails_instead_of_silently_using_the_default()
    {
        var agent = Entity("agent", "nova", new JsonObject
        {
            [VoiceSessionVoiceResolver.AgentField] = "missing-voice",
        });

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            VoiceSessionVoiceResolver.ResolveAsync(new FakeEntityStore(agent), Info(agent)));

        Assert.Contains("was not found", error.Message);
    }

    private static SessionMessage Message(long id, string role, string content, string uid, string? phase = null)
        => new() { Id = id, Sequence = id, Role = role, EventType = "text", Content = content,
            MessageUid = uid, Phase = phase };

    private static AgentInfo Info(LeafEntity agent) => new(
        agent.Id.ToString(), agent.Slug, agent.Name, null, null, null, null, null, null, null, null, null);

    private static AgentInfo Agent(string? description, string? identity,
        string? outputProtocol = null, string? capabilities = null, string? memoryInstructions = null) => new(
        Guid.NewGuid().ToString(), "nova", "Nova", description, null, null, identity,
        outputProtocol, capabilities, memoryInstructions, null, null);

    private static LeafEntity Entity(string typeSlug, string slug, JsonObject data) => new(
        Guid.NewGuid(), typeSlug, slug, slug, data, DateTimeOffset.UtcNow, DateTimeOffset.UtcNow, "system");

    private sealed class FakeEntityStore(params LeafEntity[] entities) : IEntityStore
    {
        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default)
            => Task.FromResult(entities.FirstOrDefault(entity => entity.Id == id));

        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default)
            => Task.FromResult(entities.FirstOrDefault(entity => entity.Slug == slug));

        public Task<LeafEntity?> GetBySlugAsync(string typeSlug, string slug, CancellationToken ct = default)
            => Task.FromResult(entities.FirstOrDefault(entity => entity.TypeSlug == typeSlug && entity.Slug == slug));

        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default)
            => Task.FromResult<IReadOnlyList<LeafEntity>>(entities
                .Where(entity => entity.TypeSlug == query.TypeSlug)
                .Skip(query.Offset).Take(query.Limit).ToList());

        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name,
            JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> PatchAsync(Guid id, JsonObject dataPatch, string? name = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteAsync(Guid id, CancellationToken ct = default) => throw new NotSupportedException();
    }
}

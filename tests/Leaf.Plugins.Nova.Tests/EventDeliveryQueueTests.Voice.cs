using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed partial class EventDeliveryQueueTests
{
    [Theory]
    [InlineData("voice-pipeline", false, true)]
    [InlineData("voice-pipeline", true, true)]
    [InlineData("openai-live", false, false)]
    public async Task Voice_admission_offers_exact_results_for_local_or_compute_selected_provider(
        string provider, bool useComputeDefault, bool offersExactResults)
    {
        using var fixture = new VoiceFixture(provider: provider);
        await fixture.StartAsync(useComputeDefault);

        var request = fixture.AdmissionRequest;
        Assert.Equal(useComputeDefault ? null : provider, request.GetProperty("provider").GetString());
        Assert.Equal(offersExactResults, request.TryGetProperty("acceptsExactTurnResults", out var capability));
        if (offersExactResults) Assert.Equal(JsonValueKind.True, capability.ValueKind);
    }

    [Theory]
    [InlineData("voice-pipeline", null, true)]
    [InlineData("voice-pipeline", false, false)]
    [InlineData("openai-live", true, false)]
    public async Task Voice_without_exact_local_admission_uses_legacy_serial_settlement(string provider,
        bool? supportsExactTurnResults, bool supportsDelegationCancellation)
    {
        using var fixture = new VoiceFixture(supportsExactTurnResults, supportsDelegationCancellation, provider);
        await fixture.StartAsync();
        await fixture.DelegateAsync("serial", "Check my settings");
        fixture.Transcript =
        [
            Row(1, "user", "Check my settings", Prompt("serial")),
            Row(2, "assistant", "I'll check.", "serial-reply", phase: "commentary"),
            Row(3, "assistant", "Settings verified.", "serial-reply", phase: "final_answer"),
        ];
        await fixture.World.WaitUntilAsync(() => fixture.LegacyReads.Contains(("Active", 3)));
        await fixture.ReconcileAsync();
        // On Leaf Voice the working session is the voice, so its words before a tool call are said at once.
        if (provider == "voice-pipeline")
            await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "spoken"));
        Assert.Equal(provider == "voice-pipeline" ? ["thinking", "spoken"] : ["thinking"],
            fixture.Updates.Select(update => update.Kind));
        Assert.Equal(provider == "voice-pipeline", fixture.Admitted["serial"].Content.Contains("This is a live phone call."));
        Assert.Empty(fixture.HistoryUpdates);

        fixture.SnapshotStatus = "Idle";
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "commentary"));
        await fixture.ReconcileAsync();
        Assert.Equal(("serial", "commentary", "Settings verified."),
            Assert.Single(fixture.Updates, update => update.Kind == "commentary"));
        Assert.Equal("result:vs_1:serial", Assert.Single(fixture.UpdateAttempts, id => id.StartsWith("result:")));
        Assert.Empty(fixture.ReceiptReads);
        Assert.DoesNotContain("/ai-session/sessions/voice-ai/callback", fixture.World.Gateway.Paths);
        Assert.Empty(fixture.HistoryUpdates);
    }

    [Fact]
    public async Task Local_voice_on_older_compute_still_cancels_the_admitted_queue_item()
    {
        using var fixture = new VoiceFixture(supportsExactTurnResults: null);
        await fixture.StartAsync();
        await fixture.DelegateAsync("cancel", "Check my settings");
        await fixture.World.WaitUntilAsync(() => !fixture.LegacyReads.IsEmpty);

        await fixture.CallbackAsync("voice.delegation.cancelled", new { delegationId = "cancel" }, "provider-event");
        await fixture.World.WaitUntilAsync(() => !fixture.Interrupts.IsEmpty);
        Assert.Equal($"/ai-session/sessions/voice-ai/input-queue/q_cancel/interrupt?messageUid={Uri.EscapeDataString(Prompt("cancel"))}",
            Assert.Single(fixture.Interrupts));
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Empty(fixture.ReceiptReads);
    }

    [Fact]
    public async Task Local_voice_delegations_keep_exact_ownership_through_direct_speech_and_typed_overlap()
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("a", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("a"));
        Assert.Equal("thinking", Assert.Single(fixture.Updates).Kind);

        await fixture.UtteranceAsync("user", "Nice to hear you", "voice:vs_1:2:user", "heard-user");
        await fixture.UtteranceAsync("assistant", "Likewise.", "voice:vs_1:3:assistant", "heard-assistant");
        await fixture.UtteranceAsync("assistant", "Likewise.", "voice:vs_1:3:assistant", "retry-assistant");
        var typed = await fixture.World.SendAsync("Typed on the same discussion");
        Assert.True(typed.Success, typed.ErrorMessage);
        await fixture.DelegateAsync("b", "What did you just say?");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("b"));
        Assert.Equal("What did you just say?", fixture.Admitted["b"].DisplayContent);
        Assert.Contains("Likewise.", fixture.Admitted["b"].Content);
        Assert.Contains("Nice to hear you", fixture.Admitted["b"].Content);

        fixture.Transcript =
        [
            Row(1, "user", "Check my settings", Prompt("a")),
            Row(2, "assistant", "Let me check.", "assistant-a", phase: "commentary"),
            Row(3, "user", "Nice to hear you", "voice:vs_1:2:user"),
            Row(4, "assistant", "Likewise.", "voice:vs_1:3:assistant"),
            Row(5, "assistant", "An older snapshot of the answer.", "assistant-a", phase: "final_answer"),
            Row(6, "assistant", "More settings detail.", "assistant-a-detail", phase: "final_answer"),
            Row(7, "user", "Typed on the same discussion", typed.MessageUid!),
            Row(8, "assistant", "Typed reply.", "assistant-typed", phase: "final_answer"),
            Row(9, "user", "What did you just say?", Prompt("b")),
            Row(10, "assistant", "I said likewise.", "assistant-b", phase: "final_answer"),
        ];
        // The cursor page visible to chat can settle before the delegation callback or
        // durable receipt is observed. Untagged results wait for receipt ownership.
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");

        fixture.LoseAcknowledgementFor = "a";
        fixture.Settle("a", "assistant-a", content: "Settings verified.", additionalUid: "assistant-a-detail");
        fixture.Notify("a", Prompt("b")); // wrong prompt is ignored
        fixture.Notify("a");
        fixture.Notify("a");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Delegation == "a"
            && update.Kind == "commentary"));
        // The second callback is lost. Recover from the exact durable receipt while
        // Compute's current session snapshot is Active for an unrelated later turn.
        fixture.Settle("b", "assistant-b", content: "I said likewise.");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Count(update => update.Kind == "commentary") == 2);
        await fixture.World.WaitUntilAsync(() => fixture.UpdateAttempts.Count(id => id == "result:vs_1:a") == 2);
        await fixture.World.WaitUntilAsync(() => !fixture.HistoryUpdates.IsEmpty);
        await fixture.ReconcileAsync();
        await fixture.DelegateAsync("a", "Check my settings");
        await fixture.UtteranceAsync("assistant", "Settings verified.", "voice:vs_1:9:assistant", "played", "a");
        Assert.Equal(new[] { ("a", "Settings verified."), ("b", "I said likewise.") },
            fixture.Updates.Where(update => update.Kind == "commentary")
                .Select(update => (update.Delegation, update.Content)));
        Assert.Equal(2, fixture.UpdateAttempts.Count(id => id == "result:vs_1:a"));
        Assert.Equal("Typed reply.", Assert.Single(fixture.HistoryUpdates).GetProperty("content").GetString());
        Assert.Empty(fixture.TranscriptReads);
        Assert.Equal(2, fixture.Admitted.Count);
        Assert.Equal(new[] { "Likewise." }, fixture.World.Stream.Snapshot()
            .Where(message => message.Role == "assistant").Select(message => message.Content));
        Assert.Single(fixture.World.Stream.Snapshot(), message => message.Content == "Nice to hear you");
        Assert.All(fixture.World.Stream.Snapshot(), message => Assert.DoesNotContain("voice-causal-context", message.Content));
    }

    [Fact]
    public async Task Local_voice_cancels_only_its_exact_queue_item_and_reconnect_retires_results()
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("cancel", "Stop this before it runs");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("cancel"));
        await fixture.CallbackAsync("voice.delegation.cancelled", new { delegationId = "cancel" }, "provider-event-opaque");
        await fixture.World.WaitUntilAsync(() => !fixture.Interrupts.IsEmpty);
        Assert.Equal($"/ai-session/sessions/voice-ai/input-queue/q_cancel/interrupt?messageUid={Uri.EscapeDataString(Prompt("cancel"))}",
            Assert.Single(fixture.Interrupts));

        await fixture.DelegateAsync("retired", "Keep working if the call drops");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("retired"));
        await fixture.StartAsync();
        fixture.Transcript =
        [
            Row(1, "user", "Keep working if the call drops", Prompt("retired")),
            Row(2, "assistant", "Old call result.", "retired-result", phase: "final"),
        ];
        fixture.Settle("retired", "retired-result", content: "Old call result.");
        fixture.Notify("retired");
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Single(fixture.Interrupts);

        fixture.Transcript = [.. fixture.Transcript,
            Row(3, "user", "New typed input", "new-input"),
            Row(4, "assistant", "Independent reply.", "new-reply", "new-input", "final")];
        await fixture.ReconcileAsync();
        Assert.Equal("Independent reply.", Assert.Single(fixture.HistoryUpdates).GetProperty("content").GetString());
    }

    [Theory]
    [InlineData("failed", "failed")]
    [InlineData("cancelled", "interrupted")]
    [InlineData("delivered", "interrupted")]
    [InlineData("delivered", "failed")]
    [InlineData("delivered", "unavailable")]
    [InlineData("delivered", null)]
    public async Task Local_voice_does_not_read_partial_text_from_an_unsuccessful_turn(string state, string? outcome)
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("failed", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("failed"));
        var user = Row(1, "user", "Check my settings", Prompt("failed"));
        fixture.Transcript = state == "delivered"
            ? [user, Row(2, "assistant", "Partial answer.", "partial", phase: "final_answer")]
            : [user];
        await fixture.ReconcileAsync();
        fixture.Settle("failed", "partial", state, outcome, content: "Unverified partial result.");
        fixture.Notify("failed");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "failed"));
        await fixture.ReconcileAsync();
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Empty(fixture.HistoryUpdates);
        Assert.Empty(fixture.TranscriptReads);
        Assert.Empty(fixture.LegacyReads);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Local_voice_rejects_a_receipt_with_a_different_input_or_result_turn(bool wrongInput)
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("mismatch", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("mismatch"));
        fixture.Settle("mismatch", "mismatched-answer", content: "Answer for a different request.",
            receiptPrompt: wrongInput ? Prompt("other") : null, resultTurnId: wrongInput ? null : Prompt("other"));
        fixture.Notify("mismatch");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "failed"));
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Empty(fixture.TranscriptReads);
    }

    private static string Prompt(string delegation) => $"voice:vs_1:{delegation}:user";

    private static SessionMessage Row(long sequence, string role, string content, string uid,
        string? turnId = null, string? phase = null)
        => new() { Id = sequence, Sequence = sequence, Role = role, EventType = "text", Content = content,
            MessageUid = uid, TurnId = turnId, Phase = phase, Epoch = "test-epoch",
            Timestamp = DateTime.UnixEpoch.AddSeconds(sequence) };

    [Fact]
    public async Task VoiceSettingsImportNovaDefaultsAndPatchTheSignedInAccountOnly()
    {
        using var world = new World("voice-ai");
        var owner = world.Store.CreateUser().ToString();
        var second = world.Store.CreateUser().ToString();
        var records = new CardStatesTests.MemoryRecords();
        var settings = new VoiceSettingsStore(records, world.Store, world.Agents, new(world.Store));
        var legacyValues = new JsonObject
        {
            ["voice_preferences"] = new JsonObject { ["language"] = "fr", ["listeningLanguage"] = "en", ["voice"] = "bella" },
            ["voice_avatar_mode"] = "locavatar",
            ["voice_talk_quality_tier"] = "deep",
        };
        await world.Store.PatchAsync(world.Store.AgentId, legacyValues);
        await world.Store.PatchAsync(world.Store.DiscussionId, new JsonObject { ["voice_talk_quality_tier"] = "fast" });

        var ct = CancellationToken.None;
        var expected = new VoicePreferences(Language: "fr", ListeningLanguage: "fr", Voice: "bella", AvatarMode: "portrait", TalkQualityTier: "deep");
        Assert.Equal(expected, await settings.ReadAsync(owner, ct));
        Assert.Equal(VoicePreferences.Empty, await settings.ReadAsync(second, ct));
        Assert.Null(await settings.SaveAsync(owner, new JsonObject { ["qualityTier"] = "fast" }, ct));
        Assert.Null(await settings.SaveAsync(owner, new JsonObject { ["avatarMode"] = false }, ct));
        Assert.Empty(records.All);

        await Task.WhenAll(
            settings.SaveAsync(owner, new JsonObject { ["talkQualityTier"] = null }, ct),
            settings.SaveAsync(owner, new JsonObject { ["avatarMode"] = "portrait" }, ct));
        await settings.SaveAsync(second, new JsonObject { ["language"] = "de", ["listeningLanguage"] = "es" }, ct);
        await world.Store.PatchAsync(world.Store.AgentId, new JsonObject { ["voice_talk_quality_tier"] = "standard" });

        Assert.Equal(expected with { AvatarMode = "portrait", TalkQualityTier = null },
            await new VoiceSettingsStore(records, world.Store, world.Agents, new(world.Store)).ReadAsync(owner, ct));
        Assert.Equal(new VoicePreferences(Language: "de", ListeningLanguage: "de"), await settings.ReadAsync(second, ct));

        await settings.SaveAsync(second, new JsonObject { ["listeningLanguage"] = "it" }, ct);
        Assert.Equal(new VoicePreferences(Language: "it", ListeningLanguage: "it"), await settings.ReadAsync(second, ct));

        await settings.SaveAsync(second, new JsonObject { ["language"] = null }, ct);
        Assert.Equal(VoicePreferences.Empty, await settings.ReadAsync(second, ct));
        Assert.All(records.All, record => Assert.False(record.Data.ContainsKey("listeningLanguage")));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task First_final_voice_message_names_an_empty_discussion_once_then_refines_on_close(bool room)
    {
        using var fixture = new VoiceFixture();
        var world = fixture.World;
        await world.Store.PatchAsync(world.Entity.Id, new JsonObject(), $"Discussion {world.Discussion().Id}");
        await fixture.StartAsync();
        Assert.Null(world.Discussion().Title);
        var opening = new { role = "user", content = "Can you hear me?", messageUid = "first",
            speaker = room ? new { name = "Speaker" } : null };
        await fixture.CallbackAsync("voice.utterance.finalized", opening, "one");
        await fixture.CallbackAsync("voice.utterance.finalized", opening, "one");
        await fixture.UtteranceAsync("user", "Discuss Discord voice pacing.", "second", "two");
        Assert.Equal("Can you hear me?", world.Discussion().Title);
        Assert.Equal(DiscussionTitleSource.Fallback, world.Discussion().TitleSource);
        Assert.Equal(0, fixture.TitleRequests);
        Assert.Contains(world.Published, evt => evt.Name == "discussion.changed"
            && evt.Data?["discussionId"]?.GetValue<string>() == world.Discussion().Id);
        await fixture.CallbackAsync("voice.session.closed", new { reason = "closed" }, "done");
        await world.WaitUntilAsync(() => world.Discussion().Title == "Discord voice pacing");
        Assert.Equal(1, fixture.TitleRequests);
        Assert.Equal(DiscussionTitleSource.Session, world.Discussion().TitleSource);
    }

    [Fact]
    public async Task Title_failure_preserves_the_fallback_without_reopening_or_retrying_the_call()
    {
        using var fixture = new VoiceFixture { TitleUnavailable = true };
        var world = fixture.World;
        await world.Store.PatchAsync(world.Entity.Id, new JsonObject(), $"Discussion {world.Discussion().Id}");
        await fixture.StartAsync();
        await fixture.UtteranceAsync("assistant", "Good evening.", "agent", "hello");
        Assert.Null(world.Discussion().Title);
        await fixture.UtteranceAsync("user", "Fix the streaming output", "u", "request");
        await fixture.CallbackAsync("voice.session.closed", new { reason = "closed" }, "done");
        await world.WaitUntilAsync(() => fixture.TitleRequests == 1);
        Assert.Equal("Fix the streaming output", world.Discussion().Title);
        Assert.Equal(DiscussionTitleSource.Fallback, world.Discussion().TitleSource);
    }

    [Fact]
    public async Task A_delegated_voice_opening_keeps_a_later_manual_rename()
    {
        using var fixture = new VoiceFixture();
        var world = fixture.World;
        await world.Store.PatchAsync(world.Entity.Id, new JsonObject(), $"Discussion {world.Discussion().Id}");
        await fixture.StartAsync();
        await fixture.DelegateAsync("title", "Check my voice settings");
        Assert.Equal("Check my voice settings", world.Discussion().Title);
        await world.Discussions.SetManualTitleAsync(world.Entity.Id, "My own title");
        await fixture.CallbackAsync("voice.session.closed", new { reason = "closed" }, "done");
        Assert.Equal("My own title", world.Discussion().Title);
        Assert.Equal(0, fixture.TitleRequests);
        var stale = await world.Discussions.TryApplySessionTitleAsync(world.Entity.Id, "Late response",
            expectedSessionId: "voice-ai", expectedFallback: "Check my voice settings");
        Assert.Equal("My own title", stale!.Title);
    }

    [Theory]
    [InlineData("voice", true)]
    [InlineData("typed", false)]
    public async Task Old_session_label_is_refined_only_for_an_accepted_voice_opener(string input, bool repair)
    {
        using var fixture = new VoiceFixture();
        var world = fixture.World;
        const string name = "Nova (codex)";
        await world.Store.PatchAsync(world.Entity.Id, new JsonObject
        {
            ["title"] = name, ["title_source"] = DiscussionTitleSource.Session,
        }, name);
        await world.Stream.PostAsync(world.Entity.Id, "system", "Call started");
        await world.Stream.PostAsync(world.Entity.Id, "user", "Hello there", new JsonObject
        {
            ["source"] = "user-message", ["input_method"] = input,
        });
        var original = world.Discussion();
        var stale = await world.Discussions.TryApplySessionTitleAsync(original.EntityId, name,
            isPlaceholder: true, expectedSessionId: "other-session");
        Assert.Equal(name, stale!.Title);
        var recovered = await world.Discussions.TryApplySessionTitleAsync(original.EntityId, name,
            isPlaceholder: true, expectedSessionId: "voice-ai");
        var result = await fixture.Voice.RefineRecoveredTitleAsync(recovered!, "voice-ai", default);
        Assert.Equal(repair ? "Discord voice pacing" : name, result!.Title);
        Assert.Equal(DiscussionTitleSource.Session, result.TitleSource);
        await fixture.Voice.RefineRecoveredTitleAsync(result, "voice-ai", default);
        Assert.Equal(repair ? 1 : 0, fixture.TitleRequests);
    }

    [Fact]
    public async Task A_rotated_session_rejects_a_late_voice_opening_and_its_refinement()
    {
        using var fixture = new VoiceFixture();
        var world = fixture.World;
        var id = world.Entity.Id;
        await world.Store.PatchAsync(id, new JsonObject(), $"Discussion {world.Discussion().Id}");
        world.Store.SetSession("rotated");
        var late = await world.Discussions.TrySetFallbackTitleAsync(id, "Hello", expectedSessionId: "voice-ai");
        Assert.Null(late!.Title);
        await world.Discussions.TrySetFallbackTitleAsync(id, "Hello", expectedSessionId: "rotated");
        var result = await world.Discussions.TryApplySessionTitleAsync(id, "Old call title",
            expectedSessionId: "voice-ai", expectedFallback: "Hello");
        Assert.Equal("Hello", result!.Title);
        Assert.Equal(DiscussionTitleSource.Fallback, result.TitleSource);
    }

    private sealed class VoiceFixture : IDisposable
    {
        public readonly World World = new("voice-ai");
        private readonly VoiceBackendForwarder forwarder = new();
        private readonly VoiceSessionService voice;
        private int call;
        public SessionMessage[] Transcript = [];
        public readonly ConcurrentDictionary<string, (string Content, string DisplayContent)> Admitted = new();
        public readonly ConcurrentBag<string> ReceiptReads = [];
        public readonly ConcurrentQueue<(string Delegation, string Kind, string Content)> Updates = new();
        public readonly ConcurrentQueue<string> UpdateAttempts = new();
        public string? LoseAcknowledgementFor { get; set; }
        public volatile bool RefuseSpoken;
        public readonly ConcurrentQueue<JsonElement> HistoryUpdates = new();
        public readonly ConcurrentQueue<string> Interrupts = new();
        public readonly ConcurrentQueue<string> TranscriptReads = new();
        public readonly ConcurrentQueue<(string Status, int Messages)> LegacyReads = new();
        public volatile string SnapshotStatus = "Active";
        public volatile string? SnapshotStopReason;
        // Session resumes, in order. A gate holds them; a refusal answers as RedCompute does.
        public int Resumes;
        public volatile bool RefuseResume;
        public TaskCompletionSource? ResumeGate { get; set; }
        public readonly ConcurrentQueue<string> LegacyReceiptReads = new();
        // Queue receipts of the legacy (Claude) path: message uid -> turn id of every delivered input.
        public readonly ConcurrentDictionary<string, string> QueueTurns = new();
        public bool? LegacyTurnEnded;
        public string LegacyOutcome = "completed";
        public string LegacyQueueState = "delivered";
        public static string LegacyTurn(string id) => $"legacy-turn-{id}";
        private sealed record Settlement(string[] AssistantUids, string QueueState, string? State, string? Content,
            string? ReceiptPrompt, string? ResultTurnId);
        private readonly ConcurrentDictionary<string, Settlement> settled = new();
        private readonly ConcurrentDictionary<string, string> callbackIds = new();
        private readonly ConcurrentDictionary<string, byte> acceptedUpdates = new();
        private readonly string provider;
        private readonly bool? supportsExactTurnResults;
        private readonly bool supportsDelegationCancellation;
        private readonly bool parallel;
        public readonly ConcurrentQueue<(string Uid, string Content)> Follows = new();
        public readonly ConcurrentQueue<(string Uid, string Expected, string Content)> Steers = new();
        public readonly ConcurrentQueue<string> SteerInterrupts = new();
        // Follow number -> reply content; absent while that follow's turn is still running.
        public readonly ConcurrentDictionary<string, string> FollowReplies = new();
        public volatile bool RefuseSteers;

        public VoiceFixture(bool? supportsExactTurnResults = true, bool supportsDelegationCancellation = true,
            string provider = "voice-pipeline", bool parallel = false)
        {
            this.parallel = parallel;
            this.provider = provider;
            this.supportsExactTurnResults = supportsExactTurnResults;
            this.supportsDelegationCancellation = supportsDelegationCancellation;
            World.Gateway.HandleRequest = HandleAsync;
            voice = new(World.Discussions, World.Pipeline, new(World.Gateway), World.Agents,
                World.Injector, forwarder,
                new VoiceSettingsStore(new CardStatesTests.MemoryRecords(), World.Store, World.Agents, new(World.Store)),
                World.Store, World.Events, NullLogger<VoiceSessionService>.Instance);
        }

        public bool TitleUnavailable;
        public int TitleRequests;
        public JsonElement AdmissionRequest { get; private set; }
        public VoiceSessionService Voice => voice;

        public async Task StartAsync(bool useComputeDefault = false)
        {
            var result = await voice.StartAsync(World.Discussion(), "fake offer", CancellationToken.None, null,
                useComputeDefault ? new(null, null, null) : new(provider, null, "fixture"));
            Assert.Equal(200, result.StatusCode);
        }

        public async Task DelegateAsync(string id, string content)
        {
            await UtteranceAsync("user", content, Prompt(id), $"utterance-{id}", id);
            await CallbackAsync("voice.delegation.created", new { delegationId = id }, $"start-{id}");
        }

        public Task UtteranceAsync(string role, string content, string messageUid, string eventId, string? delegationId = null)
            => CallbackAsync("voice.utterance.finalized", new { role, content, messageUid, delegationId }, eventId);

        public async Task CallbackAsync(string type, object data, string eventId)
            => Assert.True(await voice.HandleCallbackAsync(JsonSerializer.SerializeToElement(new
            {
                type, eventId, data, voiceSessionId = $"vs_{call}", discussionId = World.Discussion().Id,
                aiSessionId = "voice-ai",
            }), CancellationToken.None));

        public void Settle(string id, string assistantUid, string queueState = "delivered", string? state = "completed",
            string? content = null, string? receiptPrompt = null, string? resultTurnId = null, string? additionalUid = null)
            => settled[id] = new(additionalUid is null ? [assistantUid] : [assistantUid, additionalUid],
                queueState, state, content, receiptPrompt, resultTurnId);

        public void Notify(string id, string? promptUid = null)
            => voice.NotifyDelegationSettled(World.Discussion().Id, "vs_1", id,
                JsonSerializer.SerializeToElement(new { sessionId = "voice-ai", callbackId = callbackIds[Prompt(id)],
                    promptMessageUid = promptUid ?? Prompt(id), turnId = BoundTurn(id), turnOutcome = "completed" }));

        private static string BoundTurn(string id) => $"model-turn-{id}";

        public Task ReconcileAsync()
            => forwarder.OnSettledAsync(World.Discussion().Id, "voice-ai", new("Idle", null, null, [Transcript[^1]]),
                refreshPromptContext: _ => Task.FromResult<SessionSnapshot?>(new("Idle", null, null, [.. Transcript])));

        private async Task<HttpResponseMessage?> HandleAsync(HttpRequestMessage request, ComputeProvenance? provenance,
            CancellationToken ct)
        {
            var path = request.RequestUri!.OriginalString;
            var body = request.Content is null ? default : await request.Content.ReadFromJsonAsync<JsonElement>(ct);
            if (path == "/ai-session/sessions/voice-ai/title/generate?apply=false&assistantLabel=Nova")
            {
                Assert.NotNull(provenance);
                Interlocked.Increment(ref TitleRequests);
                if (TitleUnavailable) return new(HttpStatusCode.ServiceUnavailable) { Content = JsonContent.Create(new { }) };
                return Json(new { title = "Discord voice pacing" });
            }
            if (path == "/voice-session/sessions")
            {
                AdmissionRequest = body;
                var admission = new Dictionary<string, object>
                {
                    ["id"] = $"vs_{++call}", ["provider"] = provider,
                    ["supportsDelegationCancellation"] = supportsDelegationCancellation,
                };
                if (parallel) admission["parallelConversation"] = true;
                if (supportsExactTurnResults is { } advertised) admission["supportsExactTurnResults"] = advertised;
                return Json(admission);
            }
            if (path.StartsWith("/voice-session/") && path.EndsWith("/close"))
            {
                await CallbackAsync("voice.session.closed", new { reason = "reconnected" }, "closed");
                return Json(new { });
            }
            if (path.StartsWith("/voice-session/") && path.EndsWith("/updates"))
            {
                HistoryUpdates.Enqueue(body);
                return Json(new { });
            }
            if (path.StartsWith("/voice-session/") && path.EndsWith("/update"))
            {
                var delegation = path.Split('/')[5];
                var kind = body.GetProperty("kind").GetString()!;
                var eventId = body.GetProperty("eventId").GetString()!;
                UpdateAttempts.Enqueue(eventId);
                if (kind == "spoken" && RefuseSpoken)
                    return new(HttpStatusCode.BadRequest) { Content = JsonContent.Create(new { error = "invalid_update" }) };
                if (!acceptedUpdates.TryAdd(eventId, 0)) return Json(new { });
                Updates.Enqueue((delegation, kind, body.GetProperty("content").GetString()!));
                if (delegation == LoseAcknowledgementFor && kind == "commentary")
                    return new(HttpStatusCode.BadGateway) { Content = JsonContent.Create(new { }) };
                return Json(new { });
            }
            if (path == "/ai-session/sessions/voice-ai/resume")
            {
                Assert.NotNull(provenance);
                Interlocked.Increment(ref Resumes);
                if (ResumeGate is { } gate) await gate.Task;
                if (RefuseResume)
                    return new(HttpStatusCode.InternalServerError) { Content = JsonContent.Create(new { error = "resume_failed" }) };
                SnapshotStopReason = null;
                SnapshotStatus = "Idle";
                return Json(new { });
            }
            if (path == "/ai-session/sessions/voice-ai/callback")
            {
                callbackIds[body.GetProperty("promptMessageUid").GetString()!] = body.GetProperty("callbackId").GetString()!;
                return Json(new { });
            }
            if (path == "/ai-session/sessions/voice-ai/message" && body.TryGetProperty("messageUid", out var uid)
                && uid.GetString() is { } prompt && prompt.StartsWith("voice:"))
            {
                var id = prompt.Split(':')[2];
                var dedicatedTurn = body.GetProperty("metadata").TryGetProperty("dedicatedTurn", out var dedicated)
                    && dedicated.ValueKind == JsonValueKind.True;
                Assert.Equal(supportsDelegationCancellation || provider == "voice-pipeline" && supportsExactTurnResults == true,
                    dedicatedTurn);
                Assert.True(Admitted.TryAdd(id, (body.GetProperty("content").GetString()!,
                    body.GetProperty("displayContent").GetString()!)));
                return Json(new { messageUid = prompt, queueItemId = $"q_{id}", disposition = "queued" });
            }
            if (path == "/ai-session/sessions/voice-ai/message" && body.TryGetProperty("messageUid", out var followUid)
                && followUid.GetString() is { } followed && followed.StartsWith("voice-follow-steer:"))
            {
                Steers.Enqueue((followed, body.GetProperty("expectedSteerMessageUid").GetString()!,
                    body.GetProperty("content").GetString()!));
                return Json(new { messageUid = followed, queueItemId = $"qs_{Steers.Count}", disposition = "queued" });
            }
            if (path == "/ai-session/sessions/voice-ai/message" && body.TryGetProperty("messageUid", out var sentFollow)
                && sentFollow.GetString() is { } follow && follow.StartsWith("voice-follow:"))
            {
                Follows.Enqueue((follow, body.GetProperty("content").GetString()!));
                return Json(new { messageUid = follow, queueItemId = $"qf_{follow.Split(':')[2]}", disposition = "delivered" });
            }
            if (path == "/ai-session/sessions/voice-ai/message")
                return Json(new { messageUid = body.GetProperty("messageUid").GetString(),
                    queueItemId = "q_typed", disposition = "queued" });
            if (path.Contains("/interrupt?"))
            {
                if (path.Contains("/qs_")) SteerInterrupts.Enqueue(path);
                else Interrupts.Enqueue(path);
                return Json(new { });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/input-queue/qs_"))
            {
                var index = int.Parse(path.Split("qs_")[1]);
                var steer = Steers.ElementAt(index - 1);
                return Json(new { id = $"qs_{index}", sessionId = "voice-ai", messageUid = steer.Uid,
                    state = RefuseSteers ? "failed" : "delivered", turnId = steer.Expected, delivery = "steer-current" });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/input-queue/qf_"))
            {
                var number = path.Split("qf_")[1].Split('?')[0];
                var followUidText = $"voice-follow:vs_1:{number}";
                var done = FollowReplies.TryGetValue(number, out var reply);
                return Json(new { id = $"qf_{number}", sessionId = "voice-ai", messageUid = followUidText,
                    state = "delivered", turnId = followUidText,
                    turnResult = new { turnId = followUidText, state = done ? "completed" : "pending",
                        content = done ? reply : null,
                        messageUids = done ? new[] { $"reply-{number}" } : Array.Empty<string>() } });
            }
            // Legacy (no exact turn results) waits read the plain receipt and the queue list, never includeTurnResult.
            if (path == "/ai-session/sessions/voice-ai/input-queue?includeTerminal=true")
            {
                Assert.NotNull(provenance);
                var items = QueueTurns.Select(turn => new { messageUid = turn.Key, state = "delivered", turnId = turn.Value });
                return Json(new { items });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/input-queue/q_") && !path.Contains('?'))
            {
                Assert.NotNull(provenance);
                var id = path.Split("q_")[1];
                LegacyReceiptReads.Enqueue(id);
                var ended = LegacyTurnEnded ?? SnapshotStatus == "Idle";
                var turnId = LegacyTurn(id);
                return Json(new { id = $"q_{id}", sessionId = "voice-ai", messageUid = Prompt(id),
                    state = LegacyQueueState, turnId,
                    turn = LegacyQueueState == "delivered"
                        ? new { turnId, outcome = ended ? LegacyOutcome : null, endedAt = ended ? "2026-12-29T19:50:08Z" : null }
                        : null });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/input-queue/q_"))
            {
                Assert.Contains(provenance!.Context, item => item.Kind == "discussion" && item.Id == World.Discussion().Id);
                var suffix = path.Split("q_")[1].Split('?');
                Assert.Equal("includeTurnResult=true&includeVoiceDraft=true", suffix[1]);
                var id = suffix[0];
                ReceiptReads.Add(id);
                settled.TryGetValue(id, out var receipt);
                var boundTurn = receipt?.QueueState == "delivered" ? BoundTurn(id) : null;
                return Json(new { id = $"q_{id}", sessionId = "voice-ai", messageUid = receipt?.ReceiptPrompt ?? Prompt(id),
                    state = receipt?.QueueState ?? "pending", turnId = boundTurn,
                    turnResult = receipt is null
                        ? new { turnId = (string?)null, state = "pending", content = (string?)null, messageUids = Array.Empty<string>() }
                        : receipt.State is null ? null : new { turnId = receipt.ResultTurnId ?? boundTurn,
                            state = receipt.State, content = receipt.Content,
                            messageUids = boundTurn is null ? [] : receipt.AssistantUids } });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/transcript-page/compact"))
            {
                TranscriptReads.Enqueue(path);
                return Json(new { session = new { id = "voice-ai", status = "Active" }, messages = Transcript,
                    page = new { projection = "compact-v1", epoch = "test-epoch", boundaryComplete = true } });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai?") && request.Method == HttpMethod.Get)
            {
                var status = SnapshotStatus;
                var messages = path.EndsWith("tail=0") ? [] : Transcript;
                if (path.EndsWith("tail=500")) LegacyReads.Enqueue((status, messages.Length));
                return Json(new { session = new { id = "voice-ai", status, stopReason = SnapshotStopReason }, messages });
            }
            return null;
        }

        private static HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) { Content = JsonContent.Create(value) };

        public void Dispose() => World.Dispose();
    }
}

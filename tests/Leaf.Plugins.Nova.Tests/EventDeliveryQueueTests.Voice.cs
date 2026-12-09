using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed partial class EventDeliveryQueueTests
{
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
            Row(2, "assistant", "Let me check.", "assistant-a", Prompt("a"), "commentary"),
            Row(3, "user", "Nice to hear you", "voice:vs_1:2:user"),
            Row(4, "assistant", "Likewise.", "voice:vs_1:3:assistant"),
            Row(5, "assistant", "Settings verified.", "assistant-a", Prompt("a"), "final_answer"),
            Row(6, "user", "Typed on the same discussion", typed.MessageUid!),
            Row(7, "assistant", "Typed reply.", "assistant-typed", typed.MessageUid, "final_answer"),
            Row(8, "user", "What did you just say?", Prompt("b")),
            Row(9, "assistant", "I said likewise.", "assistant-b", Prompt("b"), "final_answer"),
        ];
        // The cursor page visible to chat can settle before the delegation callback or
        // durable receipt is observed. The voice owns both of its finals already.
        await fixture.ReconcileAsync();
        Assert.Equal("Typed reply.", Assert.Single(fixture.HistoryUpdates).GetProperty("content").GetString());
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");

        fixture.LoseAcknowledgementFor = "a";
        fixture.Settle("a", "assistant-a");
        fixture.Notify("a", Prompt("b")); // wrong prompt is ignored
        fixture.Notify("a");
        fixture.Notify("a");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Delegation == "a"
            && update.Kind == "commentary"));
        // The second callback is lost. Recover from the exact durable receipt while
        // Compute's current session snapshot is Active for an unrelated later turn.
        fixture.Settle("b", "assistant-b");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Count(update => update.Kind == "commentary") == 2);
        await fixture.World.WaitUntilAsync(() => fixture.UpdateAttempts.Count(id => id == "result:vs_1:a") == 2);
        await fixture.ReconcileAsync();
        await fixture.DelegateAsync("a", "Check my settings");
        await fixture.UtteranceAsync("assistant", "Settings verified.", "voice:vs_1:9:assistant", "played", "a");
        Assert.Equal(new[] { ("a", "Settings verified."), ("b", "I said likewise.") },
            fixture.Updates.Where(update => update.Kind == "commentary")
                .Select(update => (update.Delegation, update.Content)));
        Assert.Equal(2, fixture.UpdateAttempts.Count(id => id == "result:vs_1:a"));
        Assert.Single(fixture.HistoryUpdates);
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
            Row(2, "assistant", "Old call result.", "retired-result", Prompt("retired"), "final"),
        ];
        fixture.Settle("retired", "retired-result");
        fixture.Notify("retired");
        await fixture.ReconcileAsync();
        Assert.Empty(fixture.HistoryUpdates);
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Single(fixture.Interrupts);
    }

    [Theory]
    [InlineData("failed", null)]
    [InlineData("delivered", "interrupted")]
    [InlineData("delivered", "failed")]
    public async Task Local_voice_does_not_read_partial_text_from_an_unsuccessful_turn(string state, string? outcome)
    {
        using var fixture = new VoiceFixture();
        await fixture.StartAsync();
        await fixture.DelegateAsync("failed", "Check my settings");
        await fixture.World.WaitUntilAsync(() => fixture.ReceiptReads.Contains("failed"));
        fixture.Transcript =
        [
            Row(1, "user", "Check my settings", Prompt("failed")),
            Row(2, "assistant", "Partial answer.", "partial", Prompt("failed"), "final_answer"),
        ];
        fixture.Settle("failed", "partial", state, outcome);
        fixture.Notify("failed");
        await fixture.World.WaitUntilAsync(() => fixture.Updates.Any(update => update.Kind == "failed"));
        await fixture.ReconcileAsync();
        Assert.DoesNotContain(fixture.Updates, update => update.Kind == "commentary");
        Assert.Empty(fixture.HistoryUpdates);
    }

    private static string Prompt(string delegation) => $"voice:vs_1:{delegation}:user";

    private static SessionMessage Row(long sequence, string role, string content, string uid,
        string? turnId = null, string? phase = null)
        => new() { Id = sequence, Sequence = sequence, Role = role, EventType = "text", Content = content,
            MessageUid = uid, TurnId = turnId, Phase = phase, Epoch = "test-epoch" };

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
        public readonly ConcurrentQueue<JsonElement> HistoryUpdates = new();
        public readonly ConcurrentQueue<string> Interrupts = new();
        private readonly ConcurrentDictionary<string, (string AssistantUid, string State, string? Outcome)> settled = new();
        private readonly ConcurrentDictionary<string, string> callbackIds = new();
        private readonly ConcurrentDictionary<string, byte> acceptedUpdates = new();

        public VoiceFixture()
        {
            World.Gateway.HandleRequest = HandleAsync;
            voice = new(World.Discussions, World.Pipeline, new(World.Gateway), World.Agents,
                World.Injector, forwarder, World.Store, World.Events, NullLogger<VoiceSessionService>.Instance);
        }

        public async Task StartAsync()
        {
            var result = await voice.StartAsync(World.Discussion(), "fake offer", CancellationToken.None, null,
                new("voice-pipeline", null, "fixture"));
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

        public void Settle(string id, string assistantUid, string state = "delivered", string? outcome = "completed")
            => settled[id] = (assistantUid, state, outcome);

        public void Notify(string id, string? promptUid = null)
            => voice.NotifyDelegationSettled(World.Discussion().Id, "vs_1", id,
                JsonSerializer.SerializeToElement(new { sessionId = "voice-ai", callbackId = callbackIds[Prompt(id)],
                    promptMessageUid = promptUid ?? Prompt(id), turnId = Prompt(id), turnOutcome = "completed" }));

        public Task ReconcileAsync()
            => forwarder.OnSettledAsync(World.Discussion().Id, "voice-ai", new("Idle", null, null, [Transcript[^1]]),
                refreshPromptContext: _ => Task.FromResult<SessionSnapshot?>(new("Idle", null, null, [.. Transcript])));

        private async Task<HttpResponseMessage?> HandleAsync(HttpRequestMessage request, ComputeProvenance? provenance,
            CancellationToken ct)
        {
            var path = request.RequestUri!.OriginalString;
            var body = request.Content is null ? default : await request.Content.ReadFromJsonAsync<JsonElement>(ct);
            if (path == "/voice-session/sessions")
                return Json(new { id = $"vs_{++call}", provider = "voice-pipeline", supportsDelegationCancellation = true });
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
                if (!acceptedUpdates.TryAdd(eventId, 0)) return Json(new { });
                Updates.Enqueue((delegation, kind, body.GetProperty("content").GetString()!));
                if (delegation == LoseAcknowledgementFor && kind == "commentary")
                    return new(HttpStatusCode.BadGateway) { Content = JsonContent.Create(new { }) };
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
                Assert.True(body.GetProperty("metadata").GetProperty("dedicatedTurn").GetBoolean());
                Assert.True(Admitted.TryAdd(id, (body.GetProperty("content").GetString()!,
                    body.GetProperty("displayContent").GetString()!)));
                return Json(new { messageUid = prompt, queueItemId = $"q_{id}", disposition = "queued" });
            }
            if (path == "/ai-session/sessions/voice-ai/message")
                return Json(new { messageUid = body.GetProperty("messageUid").GetString(),
                    queueItemId = "q_typed", disposition = "queued" });
            if (path.Contains("/interrupt?"))
            {
                Interrupts.Enqueue(path);
                return Json(new { });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/input-queue/q_"))
            {
                Assert.Contains(provenance!.Context, item => item.Kind == "discussion" && item.Id == World.Discussion().Id);
                var id = path.Split("q_")[1];
                ReceiptReads.Add(id);
                var complete = settled.TryGetValue(id, out var receipt);
                return Json(new { id = $"q_{id}", sessionId = "voice-ai", messageUid = Prompt(id),
                    state = complete ? receipt.State : "pending", deliveredMessageUid = complete ? Prompt(id) : null,
                    turnId = complete ? Prompt(id) : null,
                    turn = complete ? new { turnId = Prompt(id), outcome = receipt.Outcome, endedAt = DateTimeOffset.UtcNow,
                        assistantMessageUid = receipt.AssistantUid } : null });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai/transcript-page/compact"))
            {
                var older = path.Contains("&before=previous");
                var messages = Transcript.Where(message => older ? message.Sequence <= 2 : message.Sequence > 2).ToArray();
                return Json(new { session = new { id = "voice-ai", status = "Active" }, messages,
                    page = new { projection = "compact-v1", epoch = "test-epoch", throughSequence = messages.LastOrDefault()?.Sequence,
                        hasEarlier = !older && Transcript.Length > 0, oldestCursor = older ? null : "previous", boundaryComplete = true } });
            }
            if (path.StartsWith("/ai-session/sessions/voice-ai?") && request.Method == HttpMethod.Get)
                return Json(new { session = new { id = "voice-ai", status = "Active" }, messages = Array.Empty<SessionMessage>() });
            return null;
        }

        private static HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) { Content = JsonContent.Create(value) };

        public void Dispose() => World.Dispose();
    }
}

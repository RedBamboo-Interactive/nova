using System.Collections.Concurrent;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>One unsolicited backend message for an open Natural Voice session.</summary>
public sealed record VoiceBackendUpdate(
    string VoiceSessionId,
    string DiscussionId,
    string UpdateId,
    string Mode,
    string Content);

/// <summary>
/// Makes Natural Voice hear what canonical Nova says on her own. While a voice binding is
/// open, every settled backend assistant final that the voice did not cause is delivered
/// to the voice session exactly once, keyed by its messageUid: the newest of a batch is
/// spoken, older ones become context. Delegation results (already spoken through their
/// delegation update), GPT-Live's own persisted speech (<c>source=voice-session</c>) and
/// text-free tool turns are excluded. This is delivery only: nothing is written to the
/// transcript, because the canonical message already exists.
/// </summary>
/// <remarks>
/// Fed by <see cref="ConversationUnread"/>, Nova's existing settled-turn reconciliation,
/// which reads RedCompute's Idle snapshot; Nova's backend does not see the live stream. A
/// voice binding implies the discussion is mounted in a visible browser, whose settled
/// lifecycle drives that reconciliation. It is a standalone singleton so the read path does
/// not depend on <see cref="VoiceSessionService"/>, which itself depends on the pipeline.
/// </remarks>
public sealed class VoiceBackendForwarder(ILogger<VoiceBackendForwarder>? logger = null)
{
    public const string Speak = "speak";
    public const string Context = "context";
    /// <summary>Current work activity. Never spoken verbatim or treated as a verified fact.</summary>
    public const string Activity = "activity";
    /// <summary>
    /// A note from the deep session for the fast layer: it enters the voice's context as something
    /// not yet said and is never spoken by itself.
    /// </summary>
    public const string Hint = "hint";
    /// <summary>Prefix of every internal conversation-follow input (the turn and its steers).</summary>
    internal const string FollowUidPrefix = "voice-follow";
    internal const int SpokenMaxChars = 1_200;
    internal const int ContextMaxChars = 1_500;

    internal sealed record BackendFinal(string MessageUid, string Content);

    private sealed class Tracked
    {
        public required string VoiceSessionId { get; init; }
        public required string DiscussionId { get; init; }
        public required string AiSessionId { get; init; }
        public bool ExactVoiceTurns { get; init; }
        // Parallel-conversation calls receive follow replies as hints, never as settled finals.
        public bool WhisperFollows { get; init; }
        public object Lock { get; } = new();
        // Transcript position at admission: the voice already received everything up to
        // here as initial history. Null until a baseline snapshot has been seen.
        public long? Watermark { get; set; }
        public HashSet<string> Delivered { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, int> PendingDelegationPrompts { get; } = new(StringComparer.Ordinal);
        public HashSet<string> CancelledDelegationPrompts { get; } = new(StringComparer.Ordinal);
        public SessionSnapshot? DeferredSnapshot { get; set; }
        public bool HasUnresolvedOwnership { get; set; }
        public bool Closed { get; set; }
    }

    private readonly ConcurrentDictionary<string, Tracked> _sessions = new(StringComparer.Ordinal);
    private Func<VoiceBackendUpdate, CancellationToken, Task<bool>>? _sender;
    private Action<string>? _onVoiceBackendSettled;

    public void AttachSender(Func<VoiceBackendUpdate, CancellationToken, Task<bool>> sender)
        => _sender = sender;

    internal void AttachSettledListener(Action<string> listener) => _onVoiceBackendSettled = listener;

    /// <param name="initial">The snapshot the voice session's initial history came from.</param>
    public void Open(string voiceSessionId, string discussionId, string aiSessionId,
        SessionSnapshot? initial, bool exactVoiceTurns = false, bool whisperFollows = false)
    {
        var tracked = new Tracked
        {
            VoiceSessionId = voiceSessionId,
            DiscussionId = discussionId,
            AiSessionId = aiSessionId,
            ExactVoiceTurns = exactVoiceTurns,
            WhisperFollows = whisperFollows,
            Watermark = initial is null ? null : BaselineWatermark(initial),
        };
        foreach (var retired in _sessions.Values.Where(item => item.DiscussionId == discussionId))
        {
            lock (retired.Lock)
            {
                if (!retired.Closed) continue;
                if (exactVoiceTurns && retired.AiSessionId == aiSessionId)
                    tracked.HasUnresolvedOwnership |= retired.HasUnresolvedOwnership;
                _sessions.TryRemove(retired.VoiceSessionId, out _);
            }
        }
        _sessions[voiceSessionId] = tracked;
    }

    internal void ClaimDelegationAnswers(string voiceSessionId, IEnumerable<string> assistantUids)
    {
        if (_sessions.TryGetValue(voiceSessionId, out var tracked))
            lock (tracked.Lock) tracked.Delivered.UnionWith(assistantUids);
    }

    /// <summary>
    /// The turn answering this internal follow prompt is delivered as a hint by the follow itself.
    /// Until its answer is claimed, an untagged final must wait like a delegation's.
    /// </summary>
    internal void FollowStarted(string voiceSessionId, string promptUid)
        => DelegationStarted(voiceSessionId, [promptUid]);

    internal void FollowFinished(string voiceSessionId, string promptUid, IEnumerable<string> answeredAssistantUids)
        => DelegationFinished(voiceSessionId, [promptUid], answeredAssistantUids);

    internal Task ReplayDeferredAsync(string voiceSessionId)
        => _sessions.TryGetValue(voiceSessionId, out var tracked)
            ? ForwardSettledAsync(tracked, snapshot: null, CancellationToken.None) : Task.CompletedTask;

    public void Close(string voiceSessionId)
    {
        if (!_sessions.TryGetValue(voiceSessionId, out var tracked)) return;
        lock (tracked.Lock)
        {
            tracked.Closed = true;
            if (tracked.ExactVoiceTurns && (tracked.HasUnresolvedOwnership || tracked.PendingDelegationPrompts.Count > 0))
            {
                // The backend can finish after the call retires. Retain the ownership uncertainty
                // until the next call snapshots this discussion, without retaining its history.
                tracked.HasUnresolvedOwnership = true;
                tracked.DeferredSnapshot = null;
                tracked.Delivered.Clear();
                tracked.PendingDelegationPrompts.Clear();
                tracked.CancelledDelegationPrompts.Clear();
            }
            else
                _sessions.TryRemove(voiceSessionId, out _);
        }
    }

    /// <summary>The turn answering this prompt belongs to the delegation, not to the forwarder.</summary>
    public void DelegationStarted(string voiceSessionId, IEnumerable<string?> promptUids)
    {
        if (!_sessions.TryGetValue(voiceSessionId, out var tracked)) return;
        lock (tracked.Lock)
            foreach (var uid in promptUids.OfType<string>().Distinct(StringComparer.Ordinal))
                tracked.PendingDelegationPrompts[uid] = tracked.PendingDelegationPrompts.GetValueOrDefault(uid) + 1;
    }

    /// <param name="answeredAssistantUids">Turns returned to the delegation; never spoken again.</param>
    public void DelegationFinished(string voiceSessionId, IEnumerable<string?> promptUids,
        IEnumerable<string> answeredAssistantUids, bool cancelled = false, bool unresolvedOwnership = false)
    {
        if (!_sessions.TryGetValue(voiceSessionId, out var tracked)) return;
        lock (tracked.Lock)
        {
            if (tracked.Closed) return;
            foreach (var uid in answeredAssistantUids) tracked.Delivered.Add(uid);
            tracked.HasUnresolvedOwnership |= unresolvedOwnership;
            foreach (var uid in promptUids.OfType<string>().Distinct(StringComparer.Ordinal))
            {
                if (cancelled) tracked.CancelledDelegationPrompts.Add(uid);
                if (!tracked.PendingDelegationPrompts.TryGetValue(uid, out var count)) continue;
                if (count <= 1) tracked.PendingDelegationPrompts.Remove(uid);
                else tracked.PendingDelegationPrompts[uid] = count - 1;
            }
        }
    }

    /// <summary>Called with RedCompute's settled (Idle) snapshot of a discussion's AI session.</summary>
    public async Task OnSettledAsync(string discussionId, string? aiSessionId,
        SessionSnapshot snapshot, CancellationToken ct = default,
        Func<CancellationToken, Task<SessionSnapshot?>>? refreshPromptContext = null)
    {
        if (snapshot.Status != "Idle" || aiSessionId is null) return;
        var trackedSessions = _sessions.Values.Where(item =>
            !item.Closed && item.DiscussionId == discussionId && item.AiSessionId == aiSessionId).ToArray();
        if (trackedSessions.Length == 0) return;
        if (refreshPromptContext is not null)
        {
            SessionSnapshot? contextual;
            try
            {
                contextual = await refreshPromptContext(ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger?.LogDebug(ex, "Could not resolve Natural Voice prompt context for {DiscussionId}", discussionId);
                return;
            }
            if (contextual?.Status != "Idle") return;
            snapshot = contextual;
        }
        foreach (var tracked in trackedSessions)
        {
            await ForwardSettledAsync(tracked, snapshot, ct);
            if (tracked.ExactVoiceTurns) _onVoiceBackendSettled?.Invoke(tracked.VoiceSessionId);
        }
    }

    private async Task ForwardSettledAsync(Tracked tracked, SessionSnapshot? snapshot, CancellationToken ct)
    {
        List<BackendFinal> finals;
        lock (tracked.Lock)
        {
            if (tracked.Closed) return;
            var ownershipPending = tracked.PendingDelegationPrompts.Count > 0;
            if (snapshot is null)
            {
                if (ownershipPending || tracked.DeferredSnapshot is not { } deferred) return;
                snapshot = deferred;
            }
            // An untagged final may be owned by a delegation whose receipt has not been observed.
            // Revisit this settled snapshot after its result UIDs have been claimed.
            tracked.DeferredSnapshot = ownershipPending ? snapshot : null;
            if (tracked.Watermark is null)
            {
                tracked.Watermark = BaselineWatermark(snapshot);
                return;
            }
            finals = SelectBackendFinals(snapshot, tracked.Watermark.Value,
                tracked.Delivered, tracked.PendingDelegationPrompts.Keys.ToHashSet(StringComparer.Ordinal),
                    tracked.CancelledDelegationPrompts, tracked.ExactVoiceTurns, tracked.HasUnresolvedOwnership,
                tracked.WhisperFollows);
            foreach (var final in finals) tracked.Delivered.Add(final.MessageUid);
        }
        for (var index = 0; index < finals.Count; index++)
            await DeliverAsync(tracked, finals[index], index == finals.Count - 1 ? Speak : Context, ct);
    }

    /// <summary>A proactive message posted straight into the discussion (nova-message).</summary>
    public async Task OnDirectAssistantMessageAsync(string discussionId, string messageUid,
        string content, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(content)) return;
        foreach (var tracked in _sessions.Values.Where(item => item.DiscussionId == discussionId))
        {
            lock (tracked.Lock)
                if (tracked.Closed || !tracked.Delivered.Add(messageUid)) continue;
            await DeliverAsync(tracked, new(messageUid, content.Trim()), Speak, ct);
        }
    }

    private async Task DeliverAsync(Tracked tracked, BackendFinal final, string mode, CancellationToken ct)
    {
        var sender = _sender;
        // Leaf Voice projects the original Markdown before composing the spoken delivery.
        var content = mode != Speak ? PrepareContextContent(final.Content)
            : tracked.ExactVoiceTurns ? Bound(final.Content.Trim(), 3_800)
            : PrepareSpokenContent(final.Content);
        var delivered = false;
        if (sender is not null && content.Length > 0)
        {
            try
            {
                delivered = await sender(new(tracked.VoiceSessionId, tracked.DiscussionId,
                    $"assistant:{final.MessageUid}", mode, content), ct);
            }
            catch (Exception ex)
            {
                logger?.LogWarning(ex, "Natural Voice backend update {MessageUid} failed for {VoiceSessionId}",
                    final.MessageUid, tracked.VoiceSessionId);
            }
        }
        if (!delivered && content.Length > 0)
            lock (tracked.Lock) tracked.Delivered.Remove(final.MessageUid); // a later settle may retry
    }

    /// <summary>
    /// Assistant turns after <paramref name="watermark"/> that the voice has not received:
    /// not already delivered, not GPT-Live's own persisted speech (<c>voice:</c> message
    /// UIDs, <c>source=voice-session</c>), not the answer to an in-flight delegation, and
    /// with visible text. Content follows <see cref="VoiceSessionService.BuildInitialHistory"/>:
    /// the final phase when present, else non-commentary text.
    /// </summary>
    internal static List<BackendFinal> SelectBackendFinals(SessionSnapshot snapshot, long watermark,
        HashSet<string> delivered, IReadOnlySet<string> pendingDelegationPrompts,
        HashSet<string>? cancelledDelegationPrompts = null, bool exactVoiceTurns = false,
        bool unresolvedOwnership = false, bool skipFollowTurns = false)
    {
        var groups = new List<(string Key, string? Prompt, long First, List<SessionMessage> Records, bool AfterPending)>();
        var index = new Dictionary<string, int>(StringComparer.Ordinal);
        string? prompt = null;
        var afterPending = false;
        foreach (var message in snapshot.Messages.OrderBy(Position))
        {
            if (message.Role == "user" && message.EventType == "text")
            {
                if (message.MessageUid is { } userUid && pendingDelegationPrompts.Contains(userUid)) afterPending = true;
                prompt = message.MessageUid ?? $"record:{message.Id}";
                continue;
            }
            if (message.Role != "assistant") continue;
            var key = message.MessageUid ?? $"record:{message.Id}";
            if (!index.TryGetValue(key, out var position))
            {
                index[key] = position = groups.Count;
                groups.Add((key, prompt, Position(message), [], afterPending));
            }
            groups[position].Records.Add(message);
        }

        var finals = new List<BackendFinal>();
        foreach (var group in groups)
        {
            if (group.First <= watermark || delivered.Contains(group.Key)
                || group.Key.StartsWith("voice:", StringComparison.Ordinal))
                continue;

            // Without exact turn ids (Claude), a user row ends the assistant uid, so a note that joined a voice
            // turn gives the rest of that turn a uid and prompt of its own. Whatever follows a pending voice
            // prompt may be the tail of the delegation's turn: leave it to the delegation, and revisit this
            // snapshot once the delegation has claimed its answer (ReplayDeferredAsync).
            if (!exactVoiceTurns && group.AfterPending) continue;

            var turnId = exactVoiceTurns ? group.Records.Select(message => message.TurnId)
                .FirstOrDefault(id => id is not null) : null;
            // Compute's dedicated queue delivery uses the voice prompt UID as the turn ID.
            // This remains true if later direct speech or a replacement call lands in history.
            if (turnId is not null && turnId.StartsWith("voice:", StringComparison.Ordinal)
                && turnId.EndsWith(":user", StringComparison.Ordinal))
                continue;
            if (exactVoiceTurns && turnId is null && (pendingDelegationPrompts.Count > 0 || unresolvedOwnership))
                continue;
            var promptUid = turnId ?? group.Prompt;
            // A follow reply is a note for the voice, delivered once as a hint by the follow itself.
            // Never a settled final, whether or not its claim has been observed yet.
            if (skipFollowTurns && promptUid is not null
                && promptUid.StartsWith(FollowUidPrefix, StringComparison.Ordinal)) continue;
            if (promptUid is not null && pendingDelegationPrompts.Contains(promptUid)) continue;
            if (promptUid is not null && cancelledDelegationPrompts?.Contains(promptUid) == true)
            {
                delivered.Add(group.Key);
                continue;
            }
            var text = group.Records
                .Where(message => message.EventType == "text" && !string.IsNullOrWhiteSpace(message.Content))
                .ToList();
            var selected = text.Any(message => IsFinalPhase(message.Phase))
                ? text.Where(message => IsFinalPhase(message.Phase))
                : text.Where(message => !string.Equals(message.Phase, "commentary", StringComparison.OrdinalIgnoreCase));
            // A silent settle has nothing to say aloud, and a marker after real words is never read out.
            var content = NovaNoReply.WithoutTrailingMarker(string.Concat(selected.Select(message => message.Content))).Trim();
            if (content.Length > 0) finals.Add(new(group.Key, content));
        }
        // Once its first settled snapshot is observed, retain the skipped assistant UIDs
        // rather than suppressing later independent turns after the same user transcript.
        cancelledDelegationPrompts?.ExceptWith(snapshot.Messages
            .Where(message => message.Role == "user" && message.EventType == "text")
            .Select(message => message.MessageUid).OfType<string>());
        return finals;
    }

    /// <summary>
    /// Everything up to the newest record was given to the voice as initial history, except
    /// an assistant turn still running at admission: its final has not been heard yet.
    /// </summary>
    internal static long BaselineWatermark(SessionSnapshot snapshot)
    {
        if (snapshot.Messages.Count == 0) return long.MinValue;
        var ordered = snapshot.Messages.OrderBy(Position).ToList();
        var watermark = Position(ordered[^1]);
        if (snapshot.Status == "Idle" || ordered[^1].Role != "assistant") return watermark;
        var running = ordered[^1].MessageUid;
        if (running is null) return watermark;
        return ordered.Where(message => message.MessageUid == running).Min(Position) - 1;
    }

    /// <summary>
    /// GPT-Live paraphrases commentary aloud, so hand it prose: no code, links, paths or
    /// markdown syntax, bounded at a sentence boundary.
    /// </summary>
    internal static string PrepareSpokenContent(string content)
    {
        var text = Regex.Replace(content, @"```.*?(```|\z)", " ", RegexOptions.Singleline);
        text = Regex.Replace(text, @"!\[[^\]]*\]\([^)]*\)", " ");
        text = Regex.Replace(text, @"\[([^\]]+)\]\([^)]*\)", "$1");
        text = Regex.Replace(text, @"`([^`\r\n]*)`", match =>
        {
            var code = match.Groups[1].Value;
            return code.Length > 40 || code.IndexOfAny(['/', '\\', '{', '(', '=', '<']) >= 0 ? " " : code;
        });
        text = Regex.Replace(text, @"https?://\S+", " ");
        text = Regex.Replace(text, @"(?<![\w.])(?:[A-Za-z]:[\\/]|\.{0,2}/)?(?:[\w.-]+[\\/]){2,}[\w.-]*", " ");
        text = Regex.Replace(text, @"(?m)^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+", "");
        text = Regex.Replace(text, @"(\*\*|__|~~|\*|(?<!\w)_|_(?!\w))", "");
        text = Regex.Replace(text, @"(?m)^\s*\|?[-:| ]+\|?\s*$", " ");
        text = text.Replace('|', ' ');
        text = Regex.Replace(text, @"\s+", " ").Trim();
        return Bound(text, SpokenMaxChars);
    }

    internal static string PrepareContextContent(string content)
        => Bound(Regex.Replace(content, @"[ \t]+", " ").Trim(), ContextMaxChars);

    private static string Bound(string text, int maxChars)
    {
        if (text.Length <= maxChars) return text;
        var window = text[..maxChars];
        var sentence = window.LastIndexOfAny(['.', '!', '?']);
        if (sentence >= maxChars / 2) return window[..(sentence + 1)];
        var space = window.LastIndexOf(' ');
        return (space > maxChars / 2 ? window[..space] : window).TrimEnd() + "...";
    }

    private static long Position(SessionMessage message) => message.Sequence ?? message.Id;

    private static bool IsFinalPhase(string? phase)
        => string.Equals(phase, "final", StringComparison.OrdinalIgnoreCase)
            || string.Equals(phase, "final_answer", StringComparison.OrdinalIgnoreCase);
}

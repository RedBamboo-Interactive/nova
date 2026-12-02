namespace Leaf.Plugins.Nova;

/// <summary>
/// The one line a discussion shows when its session was stopped for memory. On a small server RedCompute
/// gives every agent session a memory ceiling; when the kernel kills the session's root process at that
/// ceiling RedCompute stops the session with <see cref="StopReason"/>, fails the turn in flight with its own
/// sentence ("This session used more memory than this server allows (1 GB) and was stopped.") and does not
/// resume it on its own. The person must be told, in plain words, where they are.
/// </summary>
/// <remarks>
/// RedCompute owns the stop reason and the sentence; Nova only presents them. The sentence is never
/// reworded here, only followed by the one fact RedCompute cannot know about this app: a message sent in
/// the discussion continues it (the 2026-10-24 "Stopped is stopped" rule: no Resume button, the person's own
/// send resumes). The notice is a persisted, display-only record (never delivered to the session), so it is
/// stored once per stop under <see cref="Key"/> and reload, reconnect and history hydration only read it.
/// </remarks>
public static class MemoryStopNotice
{
    /// <summary>RedCompute's <c>SessionStopReasons.MemoryLimit</c>.</summary>
    public const string StopReason = "memory_limit";

    /// <summary>The discussion record's event source (<c>event:memory-limit</c>).</summary>
    public const string EventSource = "memory-limit";

    /// <summary>What a person reads after RedCompute's sentence: what to do next.</summary>
    public const string Continuation = "Send a message here to continue it.";

    public static bool IsMemoryStop(string? status, string? stopReason)
        => status == "Stopped" && stopReason == StopReason;

    /// <summary>
    /// The notice, or null when RedCompute gave no sentence: the limit is never worded a second time here.
    /// </summary>
    public static string? Content(string? sentence)
    {
        var flat = (sentence ?? "").ReplaceLineEndings(" ").Trim();
        return flat.Length == 0 ? null : $"{flat} {Continuation}";
    }

    /// <summary>
    /// One stop: the session and the turn it ended. A resumed session that is killed again ends another
    /// turn, so it is another stop. A stop with no turn id falls back to when it ended.
    /// </summary>
    public static string? Key(string sessionId, string? turnId, DateTimeOffset? endedAt)
        => !string.IsNullOrWhiteSpace(turnId) ? $"{EventSource}:{sessionId}:{turnId}"
            : endedAt is { } at ? $"{EventSource}:{sessionId}:{at.UtcTicks}"
            : null;

    /// <summary>
    /// The notice for a probe of the session, or null when it is not a fresh memory stop that failed a turn
    /// with a sentence to show (<paramref name="window"/>: an older stop was told when it happened).
    /// </summary>
    public static (string Key, string Content)? From(string sessionId, RedComputeClient.SessionLastTurn probe,
        DateTimeOffset now, TimeSpan window)
    {
        if (!probe.Reachable || !IsMemoryStop(probe.Status, probe.StopReason) || probe.Outcome != "failed") return null;
        if (probe.EndedAt is { } endedAt && now - endedAt > window) return null;
        var content = Content(probe.Error);
        var key = Key(sessionId, probe.TurnId, probe.EndedAt);
        return content is null || key is null ? null : (key, content);
    }
}

namespace Leaf.Plugins.Nova;

/// <summary>
/// The one line a discussion carries when its session was stopped for memory. On a small server RedCompute
/// gives every agent session a memory ceiling; when the kernel kills the session's root process at that
/// ceiling RedCompute stops the session with <see cref="StopReason"/>, fails any turn in flight with its own
/// sentence (shown in the transcript as the turn's error) and does not resume it on its own.
/// </summary>
/// <remarks>
/// RedCompute owns the stop reason and the sentence, and the transcript already shows the sentence, so this
/// never repeats it: it says only what the transcript cannot, that a message here continues the discussion
/// (the 2026-10-24 "Stopped is stopped" rule: no Resume control, the person's own send resumes). It is a
/// persisted, display-only record, never delivered to the session, stored once per stop under
/// <see cref="Key"/>, so reload, reconnect and history hydration only read it.
/// </remarks>
public static class MemoryStopNotice
{
    /// <summary>RedCompute's <c>SessionStopReasons.MemoryLimit</c>.</summary>
    public const string StopReason = "memory_limit";

    /// <summary>The discussion record's event source (<c>event:memory-limit</c>).</summary>
    public const string EventSource = "memory-limit";

    /// <summary>What the record says. Short, so it reads right under the turn's error and also alone.</summary>
    public const string Text = "Stopped for memory. Send a message here to continue.";

    public static bool IsMemoryStop(string? status, string? stopReason)
        => status == "Stopped" && stopReason == StopReason;

    /// <summary>
    /// One stop, identified by the turn it ended (the last turn's id), else by when that turn ended, else, for
    /// a provider with no turn ledger, by the session alone: such a session is told once, and a second memory
    /// stop after a resume stays silent until the provider reports turns. A session killed while idle is keyed
    /// by its last, completed turn, so it is told once per turn it ran. Never null: a stop is always told.
    /// </summary>
    public static string Key(string sessionId, string? turnId, DateTimeOffset? endedAt)
        => !string.IsNullOrWhiteSpace(turnId) ? $"{EventSource}:{sessionId}:{turnId}"
            : endedAt is { } at ? $"{EventSource}:{sessionId}:{at.UtcTicks}"
            : $"{EventSource}:{sessionId}";

    /// <summary>
    /// The notice for a probe of the session, or null when it is not stopped for memory. It does not depend
    /// on how the last turn ended: a failed turn, a turn that never was (OpenCode) and an idle kill all say it.
    /// </summary>
    public static (string Key, string Content)? From(string sessionId, RedComputeClient.SessionLastTurn probe)
        => probe.Reachable && IsMemoryStop(probe.Status, probe.StopReason)
            ? (Key(sessionId, probe.TurnId, probe.EndedAt), Text)
            : null;
}

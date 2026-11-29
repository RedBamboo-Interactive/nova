using System.Security.Claims;
using Leaf.Plugins.Nova.Endpoints;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Whether a discussion's own Agent attaches a Skill or an MCP server to it without asking its owner.
/// A session at Auto or Full attaches anything from the library at once (Laurent, 2026-11-29: "if auto
/// or full, we shouldn't ask for permission"). The level is the one RedCompute reports for the session
/// the Agent's verified token names, and only when that session is this discussion's own: a session
/// elsewhere does not speak for this one. Ask, Plan, no session, a level RedCompute cannot report, or a
/// failed read all fall back to the Agent's own lists, and anything off them becomes a request.
/// Attaching only makes a Skill's instructions or a server's tools reachable here; every tool call still
/// goes through the session's own access level, and the library still decides what exists and is enabled.
/// </summary>
public static class AgentAttachPolicy
{
    /// <summary>Reads one session as RedCompute reports it (<see cref="RedComputeClient.ProbeSessionAsync"/>).</summary>
    public delegate Task<RedComputeClient.SessionProbe> SessionReader(string sessionId, CancellationToken ct);

    internal static async Task<bool> AttachesAtOnceAsync(
        ClaimsPrincipal user, DiscussionRead discussion, SessionReader? readSession, CancellationToken ct)
    {
        if (readSession is null) return false;
        var sessionId = DelegateEndpoints.CallerSessionId(user);
        if (sessionId is null || string.IsNullOrWhiteSpace(discussion.SessionId)
            || !string.Equals(sessionId, discussion.SessionId, StringComparison.Ordinal))
            return false;

        RedComputeClient.SessionProbe session;
        try
        {
            session = await readSession(sessionId, ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return false;
        }

        // Unknown or gone: nothing shows the session runs at Auto or Full. A level above its own cap
        // cannot happen, but if RedCompute ever reported one the cap wins.
        if (!session.Reachable || session.Status is null) return false;
        return IsAutoOrFull(session.AccessLevel) && (session.MaxAccessLevel is null || IsAutoOrFull(session.MaxAccessLevel));
    }

    private static bool IsAutoOrFull(string? level)
        => string.Equals(level, "auto", StringComparison.OrdinalIgnoreCase)
            || string.Equals(level, "full", StringComparison.OrdinalIgnoreCase);
}

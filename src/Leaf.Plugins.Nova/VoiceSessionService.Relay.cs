using System.Text.Json;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed partial class VoiceSessionService
{
    private const string RelayProvider = "voice-pipeline";
    private const int MaxPendingRelayTickets = 1024;
    private sealed record IceServer(string[] Urls, string Username, string Credential);
    private sealed record RelayCredentials(string RelayTicket, IceServer[] IceServers, DateTimeOffset ExpiresAt);
    private sealed record PendingRelay(string ComputeTicket, string DiscussionId, string AgentId,
        string OwnerId, string Subject, bool Confidential, DateTimeOffset ExpiresAt);

    private readonly Dictionary<string, PendingRelay> _relayTickets = new(StringComparer.Ordinal);

    internal async Task<RedComputeClient.ProxyResult> PreflightRelayAsync(DiscussionRead discussion,
        VoiceCallSelection selection, bool? supportsAlternateTurnPorts, string subject, string? cause, CancellationToken ct)
    {
        var (settings, error) = await ResolveCallAsync(discussion, selection, ct);
        if (settings is null) return error!;
        var provider = settings.Provider ?? await GetDefaultCallProviderAsync(ct);
        if (provider is null) return RelayFailure(503);
        if (provider != RelayProvider) return Json(200, new { provider });

        if (!string.Equals(subject, discussion.OwnerId, StringComparison.OrdinalIgnoreCase))
            return RelayFailure(403);
        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, discussion.OwnerId, ct);
        if (beneficiary.Kind != "user") return RelayFailure(403);
        var provenance = await NovaComputeProvenance.CreateAsync(entities, settings.Agent, beneficiary,
            $"/api/apps/nova/discussions/{discussion.Id}/voice-relay-credentials",
            [new ComputeContextReference("discussion", discussion.Id)], method: "POST", ct: ct, cause: cause);

        var result = await redCompute.GetVoiceRelayCredentialsAsync(discussion.Id, supportsAlternateTurnPorts, provenance, ct);
        ct.ThrowIfCancellationRequested();
        if (result.StatusCode != 200) return RelayFailure(result.StatusCode);
        var credentials = ReadJson<RelayCredentials>(result.Content);
        var now = DateTimeOffset.UtcNow;
        if (credentials is null || string.IsNullOrWhiteSpace(credentials.RelayTicket)
            || credentials.RelayTicket.Length > 4096 || credentials.ExpiresAt <= now
            || credentials.IceServers is not { Length: > 0 and <= 16 }
            || !credentials.IceServers.All(IsTurnServer))
            return RelayFailure(502);

        var reference = Guid.NewGuid().ToString("N");
        var expiry = credentials.ExpiresAt < now.AddMinutes(5) ? credentials.ExpiresAt : now.AddMinutes(5);
        lock (_relayTickets)
        {
            foreach (var expired in _relayTickets.Where(entry => entry.Value.ExpiresAt <= now).Select(entry => entry.Key).ToArray())
                _relayTickets.Remove(expired);
            if (_relayTickets.Count >= MaxPendingRelayTickets) return RelayFailure(429);
            _relayTickets.Add(reference, new(credentials.RelayTicket, discussion.Id, settings.Agent.Id,
                discussion.OwnerId!, subject, discussion.Confidential, expiry));
        }
        return Json(200, credentials with { RelayTicket = reference, ExpiresAt = expiry });
    }

    private string? ConsumeRelayTicket(string reference, DiscussionRead discussion, string? provider, string? subject)
    {
        if (provider != RelayProvider || !Guid.TryParseExact(reference, "N", out _)) return null;
        lock (_relayTickets)
        {
            if (!_relayTickets.TryGetValue(reference, out var pending)
                || pending.ExpiresAt <= DateTimeOffset.UtcNow || pending.DiscussionId != discussion.Id
                || pending.AgentId != discussion.AgentId || pending.OwnerId != discussion.OwnerId
                || !string.Equals(pending.Subject, subject, StringComparison.OrdinalIgnoreCase)
                || pending.Confidential != discussion.Confidential)
                return null;
            _relayTickets.Remove(reference);
            return pending.ComputeTicket;
        }
    }

    private async Task<string?> GetDefaultCallProviderAsync(CancellationToken ct)
    {
        var options = await redCompute.GetVoiceCallOptionsAsync(ct);
        return options.StatusCode == 200 ? ReadJson<VoiceCallCatalog>(options.Content)?.DefaultProvider : null;
    }

    private static T? ReadJson<T>(string json)
    {
        try { return JsonSerializer.Deserialize<T>(json, JsonSerializerOptions.Web); }
        catch (JsonException) { return default; }
    }

    private static bool IsTurnServer(IceServer? server) => server is not null
        && server.Urls is { Length: > 0 and <= 16 }
        && server.Urls.All(url => url is { Length: > 5 and <= 2048 }
            && (url.StartsWith("turn:", StringComparison.OrdinalIgnoreCase)
                || url.StartsWith("turns:", StringComparison.OrdinalIgnoreCase)))
        && server.Username is { Length: > 0 and <= 1024 }
        && server.Credential is { Length: > 0 and <= 1024 };

    private static RedComputeClient.ProxyResult RelayFailure(int status) => status switch
    {
        401 or 403 => Json(403, new { error = "voice_relay_forbidden", message = "This account cannot use relay for this discussion." }),
        404 or 405 or 501 => Json(503, new { error = "voice_relay_unsupported", message = "Remote Local Voice is unavailable on this Compute version." }),
        429 => Json(429, new { error = "voice_relay_busy", message = "Remote Local Voice is busy. Try again shortly." }),
        400 or 409 or 410 or 422 => Json(status, new { error = "voice_relay_rejected", message = "Remote Local Voice rejected this attempt. Try again with fresh relay credentials." }),
        _ => Json(status is 502 or 504 ? status : 503, new { error = "voice_relay_unavailable", message = "Remote Local Voice relay is unavailable. Check the server's relay configuration." }),
    };
}

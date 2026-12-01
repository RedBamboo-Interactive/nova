using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Ambient LIVE-timeline enrichment for Smart Home state: polls Spotify, Sonos,
/// and Hue. Other installed extensions may contribute their own events through
/// Nova's generic live-event slot.
/// Polls only while the Smart Home extension is installed and enabled, rechecked every
/// <see cref="RecheckInterval"/>. A source that keeps failing is polled less often.
/// Baseline-first: the initial reading of each source, and the first one after a failure,
/// is swallowed so a boot or an outage never spams the timeline. Runs until
/// ApplicationStopping (plugins have no shutdown hook).
/// </summary>
public sealed class LivePoller
{
    // Same-process kernel API. Local requests pass auth (LocalDefault); the plugin
    // has no way to mint suite JWTs — SDK gap, but loopback doesn't need one.
    private const string KernelBase = CodeWorktreeClient.BaseUrl;
    private const string SonosBase = "http://localhost:5005";
    private const string SmartHomePluginId = "smart-home";

    private static readonly TimeSpan StartDelay = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RecheckInterval = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromMinutes(5);

    private SpotifyState? _lastSpotify;
    private Dictionary<string, SonosRoomState> _lastSonos = [];
    private Dictionary<string, HueGroupState> _lastHueGroups = [];
    private readonly Func<string, string, object, Task> _post;
    private readonly IEntityStore _entities;
    private readonly TimeProvider _time;
    private readonly ILogger? _logger;
    private readonly HttpClient _kernel;
    private readonly HttpClient _http;

    public LivePoller(LiveEvents live, IEntityStore entities, ILogger<LivePoller> logger)
        : this((source, content, data) => live.PostAsync(source, content, data), entities,
            new SocketsHttpHandler(), TimeProvider.System, logger)
    { }

    internal LivePoller(Func<string, string, object, Task> post, IEntityStore entities,
        HttpMessageHandler handler, TimeProvider time, ILogger? logger = null)
    {
        _post = post;
        _entities = entities;
        _time = time;
        _logger = logger;
        _kernel = new(handler, disposeHandler: false) { BaseAddress = new Uri(KernelBase), Timeout = TimeSpan.FromSeconds(10) };
        _http = new(handler, disposeHandler: false) { Timeout = TimeSpan.FromSeconds(10) };
    }

    public async Task RunAsync(CancellationToken ct)
    {
        await Task.Delay(StartDelay, _time, ct);

        while (!ct.IsCancellationRequested)
        {
            if (await IsSmartHomeEnabledAsync(ct) == true)
                await PollWhileEnabledAsync(ct);

            await Task.Delay(RecheckInterval, _time, ct);
        }
    }

    /// <summary>Runs the source loops until Smart Home is removed or disabled, or one of its
    /// kernel routes is not there.</summary>
    private async Task PollWhileEnabledAsync(CancellationToken ct)
    {
        _lastSpotify = null;
        _lastSonos = [];
        _lastHueGroups = [];

        using var session = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var loops = Task.WhenAll(
            PollLoopAsync(TimeSpan.FromSeconds(5), PollSonosAsync, session),
            PollLoopAsync(TimeSpan.FromSeconds(5), PollSpotifyAsync, session),
            PollLoopAsync(TimeSpan.FromSeconds(15), PollHueAsync, session));

        while (!session.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(RecheckInterval, _time, session.Token);
                // Unknown (the read failed) keeps the last answer.
                if (await IsSmartHomeEnabledAsync(session.Token) == false)
                    session.Cancel();
            }
            catch (OperationCanceledException) when (session.IsCancellationRequested) { break; }
        }

        await loops;
    }

    /// <summary>The plugin entity and its status, the rows <c>GET /api/extensions</c> reads.
    /// Null when they could not be read.</summary>
    private async Task<bool?> IsSmartHomeEnabledAsync(CancellationToken ct)
    {
        try
        {
            var plugin = await _entities.GetBySlugAsync("plugin", SmartHomePluginId, ct);
            if (plugin is null) return false;
            var enabled = await _entities.GetBySlugAsync("plugin-status", "enabled", ct);
            return enabled is not null
                && plugin.Data["status"] is JsonValue status
                && status.TryGetValue<string>(out var id)
                && Guid.TryParse(id, out var statusId)
                && statusId == enabled.Id;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger?.LogDebug(ex, "Could not read whether Smart Home is enabled");
            return null;
        }
    }

    private async Task PollLoopAsync(
        TimeSpan interval, Func<CancellationToken, Task<PollResult>> poll, CancellationTokenSource session)
    {
        var ct = session.Token;
        var failures = 0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var result = await poll(ct);
                if (result == PollResult.Gone)
                {
                    session.Cancel();
                    break;
                }
                failures = result == PollResult.Failed ? failures + 1 : 0;
            }
            // The source answered but handling it failed (a LIVE post, say): never kills the loop.
            catch (Exception) { failures = 0; }

            try { await Task.Delay(NextDelay(interval, failures), _time, ct); }
            catch (OperationCanceledException) { break; }
        }
    }

    // The normal interval after the first failure, then doubling up to the ceiling.
    private static TimeSpan NextDelay(TimeSpan interval, int failures)
        => failures <= 1
            ? interval
            : TimeSpan.FromSeconds(Math.Min(
                interval.TotalSeconds * Math.Pow(2, failures - 1), MaxBackoff.TotalSeconds));

    /// <summary>One reading of a source: its JSON when it answered with the expected shape.</summary>
    private static async Task<(PollResult Result, JsonElement Data)> ReadAsync(
        HttpClient client, string url, JsonValueKind expected, CancellationToken ct)
    {
        try
        {
            using var resp = await client.GetAsync(url, ct);
            if (resp.StatusCode == HttpStatusCode.NotFound) return (PollResult.Gone, default);
            if (!resp.IsSuccessStatusCode) return (PollResult.Failed, default);
            var data = await resp.Content.ReadFromJsonAsync<JsonElement>(ct);
            return data.ValueKind == expected ? (PollResult.Ok, data) : (PollResult.Failed, default);
        }
        catch (Exception) when (!ct.IsCancellationRequested) { return (PollResult.Failed, default); }
    }

    // ── Spotify (via smart-home plugin) ────────────────────────────────

    private async Task<PollResult> PollSpotifyAsync(CancellationToken ct)
    {
        var (result, data) = await ReadAsync(
            _kernel, "/api/apps/smart-home/spotify/playback", JsonValueKind.Object, ct);
        if (result != PollResult.Ok)
        {
            _lastSpotify = null;
            return result;
        }

        var playing = data.TryGetProperty("playing", out var p) && p.GetBoolean();
        var trackUri = data.TryGetProperty("track_uri", out var tu) ? tu.GetString() : null;
        var track = data.TryGetProperty("track", out var t) ? t.GetString() : null;
        var artist = data.TryGetProperty("artist", out var a) ? a.GetString() : null;
        var album = data.TryGetProperty("album", out var al) ? al.GetString() : null;
        var albumArt = data.TryGetProperty("album_art", out var art) ? art.GetString() : null;
        var device = data.TryGetProperty("device", out var dev) && dev.TryGetProperty("name", out var dn) ? dn.GetString() : null;

        var current = new SpotifyState(playing, trackUri, track, artist);

        if (_lastSpotify == null)
        {
            _lastSpotify = current;
            return PollResult.Ok;
        }

        if (current.TrackUri != _lastSpotify.TrackUri && current.Playing && current.Track != null)
        {
            await _post("spotify", $"Now playing: {current.Track} — {current.Artist}",
                new { track, artist, album, albumArt, device });
        }
        else if (current.Playing != _lastSpotify.Playing)
        {
            if (!current.Playing)
                await _post("spotify", "Paused playback",
                    new { track = current.Track ?? _lastSpotify.Track, artist = current.Artist ?? _lastSpotify.Artist, albumArt, device, status = "paused" });
            else if (current.Track != null)
                await _post("spotify", $"Resumed: {current.Track} — {current.Artist}",
                    new { track, artist, album, albumArt, device, status = "resumed" });
        }

        _lastSpotify = current;
        return PollResult.Ok;
    }

    // ── Hue (via smart-home plugin) ────────────────────────────────────

    private async Task<PollResult> PollHueAsync(CancellationToken ct)
    {
        var (result, data) = await ReadAsync(
            _kernel, "/api/apps/smart-home/hue/groups", JsonValueKind.Object, ct);
        if (result != PollResult.Ok)
        {
            _lastHueGroups = [];
            return result;
        }

        var current = new Dictionary<string, HueGroupState>();

        foreach (var prop in data.EnumerateObject())
        {
            var id = prop.Name;
            var group = prop.Value;
            var name = group.TryGetProperty("name", out var n) ? n.GetString() ?? id : id;
            var on = group.TryGetProperty("action", out var action)
                     && action.TryGetProperty("on", out var onEl) && onEl.GetBoolean();
            var bri = action.TryGetProperty("bri", out var briEl) ? briEl.GetInt32() : 0;
            var type = group.TryGetProperty("type", out var typeEl) ? typeEl.GetString() : null;

            if (type is not "Room" and not "Zone") continue;

            current[id] = new HueGroupState(name, on, bri);
        }

        if (_lastHueGroups.Count == 0)
        {
            _lastHueGroups = current;
            return PollResult.Ok;
        }

        foreach (var (id, state) in current)
        {
            if (_lastHueGroups.TryGetValue(id, out var prev) && state.On != prev.On)
            {
                var action = state.On ? "turned on" : "turned off";
                await _post("hue", $"{state.Name} lights {action}",
                    new { room = state.Name, id, on = state.On, brightness = state.Brightness });
            }
        }

        _lastHueGroups = current;
        return PollResult.Ok;
    }

    // ── Sonos (node-sonos-http-api bridge, smart-home managed process) ─

    private async Task<PollResult> PollSonosAsync(CancellationToken ct)
    {
        var (result, data) = await ReadAsync(_http, $"{SonosBase}/zones", JsonValueKind.Array, ct);
        if (result != PollResult.Ok)
        {
            _lastSonos = [];
            // The bridge is not a kernel route: its 404 says nothing about the installation.
            return PollResult.Failed;
        }

        var current = new Dictionary<string, SonosRoomState>();

        foreach (var zone in data.EnumerateArray())
        {
            if (!zone.TryGetProperty("coordinator", out var coord)) continue;
            var room = coord.TryGetProperty("roomName", out var rn) ? rn.GetString() : null;
            if (room == null) continue;

            if (!coord.TryGetProperty("state", out var state)) continue;
            var playback = state.TryGetProperty("playbackState", out var ps) ? ps.GetString() : null;
            var playing = playback == "PLAYING";

            string? track = null, artist = null, albumArt = null;
            if (state.TryGetProperty("currentTrack", out var trackEl))
            {
                track = trackEl.TryGetProperty("title", out var tt) ? tt.GetString() : null;
                artist = trackEl.TryGetProperty("artist", out var at) ? at.GetString() : null;
                // May be a LAN-only URL — the renderer hides album art that fails to load.
                albumArt = trackEl.TryGetProperty("absoluteAlbumArtUri", out var aa) ? aa.GetString() : null;
            }

            current[room] = new SonosRoomState(room, playing, track, artist, $"{track}:{artist}", albumArt);
        }

        if (_lastSonos.Count == 0)
        {
            _lastSonos = current;
            return PollResult.Ok;
        }

        foreach (var (room, state) in current)
        {
            if (_lastSonos.TryGetValue(room, out var prev))
            {
                if (state.Playing && state.TrackKey != prev.TrackKey && state.Track != null)
                {
                    await _post("sonos", $"Now playing in {room}: {state.Track} — {state.Artist}",
                        new { room, track = state.Track, artist = state.Artist, albumArt = state.AlbumArt });
                }
                else if (state.Playing != prev.Playing)
                {
                    if (state.Playing && state.Track != null)
                        await _post("sonos", $"{room}: Resumed {state.Track} — {state.Artist}",
                            new { room, track = state.Track, artist = state.Artist, albumArt = state.AlbumArt, status = "resumed" });
                    else
                        await _post("sonos", $"{room}: Paused",
                            new { room, track = state.Track, artist = state.Artist, albumArt = state.AlbumArt, status = "paused" });
                }
            }
            else if (state.Playing && state.Track != null)
            {
                await _post("sonos", $"Now playing in {room}: {state.Track} — {state.Artist}",
                    new { room, track = state.Track, artist = state.Artist, albumArt = state.AlbumArt });
            }
        }

        _lastSonos = current;
        return PollResult.Ok;
    }

    /// <summary><see cref="Gone"/>: the server has no such route.</summary>
    private enum PollResult { Ok, Failed, Gone }

    private record SpotifyState(bool Playing, string? TrackUri, string? Track, string? Artist);
    private record SonosRoomState(string Room, bool Playing, string? Track, string? Artist, string TrackKey, string? AlbumArt);
    private record HueGroupState(string Name, bool On, int Brightness);
}

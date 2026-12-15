using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Hosting;

namespace Leaf.Plugins.Nova;

internal sealed class VoiceRoomCalls(IEnumerable<IVoiceRoomTransport> transports, VoiceSessionService voice,
    AgentDirectory agents, IAssets assets, IHostApplicationLifetime host, ILogger<VoiceRoomCalls> logger)
{
    private static readonly TimeSpan Lease = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan PollRetention = TimeSpan.FromMinutes(2);
    private readonly ConcurrentDictionary<string, Call> _calls = new(StringComparer.Ordinal);

    internal sealed record Destination(string TransportId, string Id, string GroupId,
        string Server, string Channel, string? IconUrl, string? Unavailable);

    internal sealed record AddressInput(string TransportId, string Server, string Label, string? IconUrl);

    internal sealed record RoomEvent(long Sequence, JsonElement Event);
    internal sealed record Snapshot(string State, IReadOnlyList<RoomEvent> Events, string? Error);

    internal sealed class Call(string id, VoiceRoomContext context, AgentInfo? agent, CancellationToken stopping)
    {
        private readonly object _gate = new();
        private readonly Queue<RoomEvent> _events = new();
        private long _sequence;
        private bool _connected;
        private string? _error;
        private DateTimeOffset? _endedAt;

        public string Id { get; } = id;
        public VoiceRoomContext Context { get; } = context;
        public CancellationTokenSource Stop { get; } = StartLease(stopping);

        private static CancellationTokenSource StartLease(CancellationToken stopping)
        {
            var stop = CancellationTokenSource.CreateLinkedTokenSource(stopping);
            stop.CancelAfter(Lease);
            return stop;
        }

        public void Leave()
        {
            lock (_gate)
                if (_endedAt is null) Stop.Cancel();
        }
        public volatile bool Paused;

        public Snapshot Poll(long after)
        {
            lock (_gate)
            {
                if (_endedAt is null && !Stop.IsCancellationRequested) Stop.CancelAfter(Lease);
                return new(_endedAt is not null ? "ended" : _connected ? "connected" : "starting",
                    _events.Where(item => item.Sequence > after).ToArray(), _error);
            }
        }

        public void Publish(JsonElement item)
        {
            lock (_gate)
            {
                if (_events.Count == 256) _events.Dequeue();
                if (agent is not null && item.TryGetProperty("type", out var kind)
                    && kind.GetString() is { } name && name.StartsWith("session.output_transcript.", StringComparison.Ordinal))
                {
                    var attributed = JsonNode.Parse(item.GetRawText())!.AsObject();
                    attributed["voice_speaker"] = new JsonObject
                    {
                        ["key"] = "agent", ["name"] = agent.Name, ["avatarUrl"] = AgentDirectory.BuildAvatarUrl(agent.AvatarFilename),
                    };
                    item = JsonSerializer.SerializeToElement(attributed);
                }
                _events.Enqueue(new(++_sequence, item));
                if (item.TryGetProperty("type", out var type) && type.GetString() == "session.started")
                    _connected = true;
            }
        }

        public void Finish(string? error)
        {
            lock (_gate)
            {
                _error = error;
                _endedAt = DateTimeOffset.UtcNow;
                Stop.Dispose();
            }
        }

        public bool Expired(DateTimeOffset now)
        {
            lock (_gate) return _endedAt is { } ended && now - ended > PollRetention;
        }
    }

    internal async Task<IReadOnlyList<Destination>> ListAsync(VoiceRoomContext context, CancellationToken ct)
    {
        var groups = await Task.WhenAll(transports.Select(async transport =>
        {
            try
            {
                var items = await transport.ListDestinationsAsync(context, ct);
                return items.Select(item => new Destination(transport.Id, item.Id, item.GroupId, item.GroupName,
                    item.Name, item.GroupIconUrl, item.UnavailableReason)).ToArray();
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogWarning("Voice room discovery failed for {TransportId} ({Failure})", transport.Id, ex.GetType().Name);
                return [];
            }
        }));
        return groups.SelectMany(group => group).ToArray();
    }

    internal IReadOnlyList<AddressInput> ListAddressInputs()
        => transports.OfType<IVoiceRoomAddressTransport>().Select(transport =>
        {
            var input = transport.AddressInput;
            return new AddressInput(transport.Id, input.GroupName, input.Label, input.GroupIconUrl);
        }).ToArray();

    internal Call? Find(VoiceRoomContext context, string id)
        => _calls.TryGetValue(id, out var call) && call.Context.DiscussionId == context.DiscussionId
            && call.Context.ControllerUserId == context.ControllerUserId ? call : null;

    internal async Task<RedComputeClient.ProxyResult> StartAsync(DiscussionRead discussion, VoiceRoomContext context,
        string transportId, string destination, bool isAddress, VoiceCallSelection selection, string? cause, CancellationToken ct)
    {
        var transport = transports.FirstOrDefault(candidate => candidate.Id == transportId);
        if (transport is null) return new(404, """{"message":"This room transport is unavailable."}""", "application/json");
        if (isAddress)
        {
            if (transport is not IVoiceRoomAddressTransport byAddress
                || byAddress.ResolveAddress(context, destination) is not { Length: > 0 } resolved)
                return new(400, """{"error":"invalid_room_address","message":"Enter a valid room code or link."}""", "application/json");
            destination = resolved;
        }
        else
        {
            var selected = (await transport.ListDestinationsAsync(context, ct)).FirstOrDefault(item => item.Id == destination);
            if (selected is null || selected.UnavailableReason is not null)
                return new(409, """{"message":"This room is unavailable."}""", "application/json");
        }

        var agent = await agents.GetAgentAsync(context.AgentId, ct);
        VoiceRoomVideoFrame? portrait = null;
        if (transport.SupportsVideo && agent?.AvatarFilename is { } avatar
            && NovaShareEnricher.ResolveAvatarAssetId(avatar) is { } assetId)
        {
            try
            {
                var asset = await assets.ReadAsync(assetId, ct);
                if (asset is { Bytes.Length: > 0 and <= 4_000_000 } && asset.ContentType.StartsWith("image/"))
                    portrait = new(asset.Bytes, asset.ContentType);
            }
            catch (AssetUnavailableException) { }
        }
        var id = Guid.NewGuid().ToString("N");
        foreach (var item in _calls)
            if (item.Value.Expired(DateTimeOffset.UtcNow)) _calls.TryRemove(item);
        var call = new Call(id, context, agent, host.ApplicationStopping);
        _calls[id] = call;
        _ = Task.Run(() => RunAsync(call, transport, discussion, destination, portrait, selection, cause), CancellationToken.None);
        return new(201, JsonSerializer.Serialize(new { id }), "application/json");
    }

    private async Task RunAsync(Call call, IVoiceRoomTransport transport, DiscussionRead discussion, string destinationId,
        VoiceRoomVideoFrame? portrait, VoiceCallSelection selection, string? cause)
    {
        string? error = null, voiceSessionId = null;
        try
        {
            await transport.RunAsync(call.Context, destinationId, async (connection, ct) =>
            {
                var started = await voice.StartAsync(discussion, "", ct, cause, selection,
                    subject: call.Context.ControllerUserId, avatarMode: "portrait", roomCall: true);
                if (started.StatusCode is < 200 or >= 300)
                    throw new InvalidOperationException("Leaf Voice could not open the discussion session.");
                using var body = JsonDocument.Parse(started.Content);
                voiceSessionId = body.RootElement.GetProperty("id").GetString()
                    ?? throw new InvalidOperationException("Leaf Voice returned no session ID.");
                using var socket = await voice.OpenRoomMediaAsync(discussion, voiceSessionId, ct);
                var relay = RelayAsync(call, connection, socket, ct);
                if (portrait is not null && connection is IVoiceRoomVideoConnection camera)
                {
                    try { await camera.SetVideoFrameAsync(portrait, ct); }
                    catch (Exception ex) when (!ct.IsCancellationRequested)
                    {
                        logger.LogWarning("Voice room portrait failed ({Failure})", ex.GetType().Name);
                    }
                }
                await relay;
            }, call.Stop.Token);
        }
        catch (OperationCanceledException) when (call.Stop.IsCancellationRequested) { }
        catch (Exception ex)
        {
            logger.LogWarning("Voice room call {CallId} ended ({Failure})", call.Id, ex.GetType().Name);
            error = "The room connection ended. Check that the room and Leaf Voice are available.";
        }
        finally
        {
            using var close = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            try
            {
                if (voiceSessionId is not null)
                    await voice.CloseAsync(discussion, voiceSessionId, close.Token);
            }
            catch (Exception ex)
            {
                logger.LogWarning("Voice room call {CallId} close failed ({Failure})", call.Id, ex.GetType().Name);
            }
            call.Finish(error);
        }
    }

    private static async Task RelayAsync(Call call, IVoiceRoomConnection connection, WebSocket socket, CancellationToken ct)
    {
        using var life = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var output = new RoomPlayback();
        var uploading = UploadAsync(call, connection, socket, life.Token);
        var receiving = ReceiveAsync(call, socket, output, life.Token);
        var playing = output.RunAsync(connection, life.Token);
        var finished = await Task.WhenAny(uploading, receiving, playing);
        try { await finished; }
        finally
        {
            await life.CancelAsync();
            try { await Task.WhenAll(uploading, receiving, playing); }
            catch (OperationCanceledException) when (life.IsCancellationRequested) { }
            catch (WebSocketException) when (finished.IsCompletedSuccessfully) { }
        }
    }

    private static async Task UploadAsync(Call call, IVoiceRoomConnection connection, WebSocket socket, CancellationToken ct)
    {
        var participants = new Dictionary<string, VoiceRoomParticipant>(StringComparer.Ordinal);
        bool rosterDirty = true;
        bool paused = false;
        await foreach (var item in connection.ReadAsync(ct).WithCancellation(ct))
        {
            switch (item)
            {
                case VoiceRoomInput.Roster roster:
                    participants.Clear();
                    foreach (var participant in roster.Participants) participants.Add(participant.Id, participant);
                    rosterDirty = true;
                    break;
                case VoiceRoomInput.Joined joined:
                    participants[joined.Participant.Id] = joined.Participant;
                    rosterDirty = true;
                    break;
                case VoiceRoomInput.Left left:
                    participants.Remove(left.ParticipantId);
                    rosterDirty = true;
                    break;
            }

            if (rosterDirty || paused != call.Paused)
            {
                paused = call.Paused;
                var roster = participants.Values.Select(p => new { key = p.Id, name = p.Name, avatarUrl = p.AvatarUrl });
                await SendAsync(socket, new { type = "roster", participants = paused ? roster.Take(0) : roster }, ct);
                rosterDirty = false;
            }
            if (!paused && item is VoiceRoomInput.Audio audio && participants.ContainsKey(audio.ParticipantId))
            {
                if (audio.Samples.Length != 320) throw new InvalidDataException("Expected 20 ms of room audio.");
                var pcm = new byte[audio.Samples.Length * sizeof(short)];
                for (var i = 0; i < audio.Samples.Length; i++)
                    BinaryPrimitives.WriteInt16LittleEndian(pcm.AsSpan(i * sizeof(short)), audio.Samples.Span[i]);
                await SendAsync(socket, new { type = "audio", speaker = audio.ParticipantId, pcm }, ct);
            }
        }
    }

    private static ValueTask SendAsync<T>(WebSocket socket, T value, CancellationToken ct)
        => socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(value).AsMemory(), WebSocketMessageType.Text, true, ct);

    private static async Task ReceiveAsync(Call call, WebSocket socket, RoomPlayback output, CancellationToken ct)
    {
        var buffer = new byte[64 * 1024];
        while (!ct.IsCancellationRequested)
        {
            int size = 0;
            ValueWebSocketReceiveResult packet;
            do
            {
                if (size == buffer.Length) throw new InvalidDataException("Room playback message is too large.");
                packet = await socket.ReceiveAsync(buffer.AsMemory(size), ct);
                if (packet.MessageType == WebSocketMessageType.Close) return;
                size += packet.Count;
            }
            while (!packet.EndOfMessage);
            if (packet.MessageType == WebSocketMessageType.Binary)
            {
                if (size != 1920) throw new InvalidDataException("Expected 20 ms of Leaf Voice playback.");
                var frame = new short[960];
                for (var i = 0; i < frame.Length; i++)
                    frame[i] = BinaryPrimitives.ReadInt16LittleEndian(buffer.AsSpan(i * sizeof(short)));
                output.Feed(frame);
                continue;
            }

            using var document = JsonDocument.Parse(buffer.AsMemory(0, size));
            var item = document.RootElement;
            var type = item.GetProperty("type").GetString();
            if (type == "session.output_audio.cleared") output.Interrupt();
            if (type == "error") throw new InvalidOperationException("Leaf Voice room media failed.");
            call.Publish(item.Clone());
        }
    }

    private sealed class RoomPlayback
    {
        private readonly object _gate = new();
        private readonly Channel<ReadOnlyMemory<short>> _frames = Channel.CreateBounded<ReadOnlyMemory<short>>(
            new BoundedChannelOptions(5) { FullMode = BoundedChannelFullMode.DropOldest });
        private CancellationTokenSource? _playing;

        public void Feed(short[] frame) => _frames.Writer.TryWrite(frame);

        public void Interrupt()
        {
            lock (_gate)
            {
                while (_frames.Reader.TryRead(out _)) { }
                _playing?.Cancel();
            }
        }

        public async Task RunAsync(IVoiceRoomConnection connection, CancellationToken ct)
        {
            while (await _frames.Reader.WaitToReadAsync(ct))
            {
                using var playback = CancellationTokenSource.CreateLinkedTokenSource(ct);
                lock (_gate) _playing = playback;
                try { await connection.PlayAsync(_frames.Reader.ReadAllAsync(playback.Token), playback.Token); }
                catch (OperationCanceledException) when (playback.IsCancellationRequested && !ct.IsCancellationRequested) { }
                finally { lock (_gate) _playing = null; }
            }
        }
    }
}

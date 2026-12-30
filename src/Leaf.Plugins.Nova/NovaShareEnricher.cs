using System.Text.RegularExpressions;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

public sealed class NovaShareEnricher(
    DiscussionStore store,
    AgentDirectory agents,
    RedComputeClient redCompute,
    IDiscussions discussions,
    IAssets assets,
    CardStates? cardStates = null) : IShareEnricher
{
    private static readonly Regex ContextTag = new(
        @"<nova-context[^>]*>[\s\S]*?</nova-context>\s*", RegexOptions.Compiled);

    private static readonly Regex PriorTag = new(
        @"<nova-prior-message[s]?[^>]*>[\s\S]*?</nova-prior-message[s]?>\s*", RegexOptions.Compiled);

    public async Task<ShareCustomization?> EnrichAsync(Guid discussionEntityId, CancellationToken ct = default)
    {
        var disc = await store.GetAsync(discussionEntityId, ct);
        if (disc is null) return null;

        string? agentName = null;
        string? avatarBase64 = null;
        string? avatarMediaType = null;

        if (disc.AgentId is not null)
        {
            var agent = await agents.GetAgentAsync(disc.AgentId, ct);
            agentName = agent?.Name;

            if (agent?.AvatarFilename is not null)
            {
                var avatarId = ResolveAvatarAssetId(agent.AvatarFilename);
                var avatar = avatarId is null ? null : await assets.ReadAsync(avatarId, ct);
                if (avatar is not null)
                {
                    avatarBase64 = Convert.ToBase64String(avatar.Bytes);
                    avatarMediaType = avatar.ContentType;
                }
            }
        }

        var messages = await BuildMessagesAsync(disc, agentName, ct);

        return new ShareCustomization
        {
            AgentName = agentName,
            AvatarBase64 = avatarBase64,
            AvatarMediaType = avatarMediaType,
            AppName = "Nova",
            Messages = messages,
        };
    }

    private async Task<List<ShareableMessage>> BuildMessagesAsync(DiscussionRead disc, string? agentName, CancellationToken ct)
    {
        var records = await discussions.GetMessagesAsync(disc.EntityId, ct: ct);
        var snapshot = disc.SessionId is not null
            ? await redCompute.GetSessionAsync(disc.SessionId, ct)
            : null;
        // Read-only: the share opens each card where its person left it and never writes card state.
        var cards = cardStates is null ? [] : await cardStates.ListAsync(disc.EntityId, ct);
        return await ProjectMessagesAsync(records, snapshot, agentName, ct, cards);
    }

    internal async Task<List<ShareableMessage>> ProjectMessagesAsync(
        IReadOnlyList<DiscussionMessage> records, SessionSnapshot? snapshot, string? agentName, CancellationToken ct,
        IReadOnlyList<CardState>? cards = null)
    {
        var messages = new List<ShareableMessage>();
        // A first message still waiting for an update was not delivered, so it is not shared.
        records = records.Where(record => !WaitingPersonMessages.IsWaiting(record)).ToList();
        var cardIndex = new NovaShareCards.StateIndex(cards);
        var userPartsByUid = records
            .Where(m => m.Role == "user")
            .Where(m => !string.IsNullOrWhiteSpace(m.Metadata["uid"]?.GetValue<string>()))
            .GroupBy(m => m.Metadata["uid"]!.GetValue<string>(), StringComparer.Ordinal)
            .ToDictionary(
                group => group.Key,
                group => group
                    .OrderByDescending(m => m.Metadata["source"]?.GetValue<string>() == "user-message")
                    .ThenByDescending(m => m.CreatedAt)
                    .First()
                    .Metadata["parts_json"]?.GetValue<string>(),
                StringComparer.Ordinal);

        if (snapshot is { Messages.Count: > 0 })
        {
            string? pendingRole = null;
            var textBuffer = new System.Text.StringBuilder();
            var textRuns = new List<NovaShareCards.TextRun>();
            var parts = new List<string>();
            var pendingImages = new List<ShareableImage>();
            var pendingCards = new List<ShareableCard>();
            var imageUids = new HashSet<string>(StringComparer.Ordinal);
            var segments = new SegmentTracker();
            DateTime pendingTimestamp = default;
            int toolCount = 0;

            // Assistant text is read for cards once it is whole: a fence can span text events, never a tool call.
            async Task FlushTextAsync()
            {
                if (textBuffer.Length > 0)
                {
                    var text = textBuffer.ToString();
                    if (pendingRole != "user")
                    {
                        var projected = await NovaShareCards.ProjectAsync(text, textRuns, cardIndex, ReadCardImageAsync, ct);
                        text = projected.Text;
                        pendingCards.AddRange(projected.Cards);
                    }
                    parts.Add(text);
                    textBuffer.Clear();
                }
                textRuns.Clear();
            }

            void FlushTools()
            {
                if (toolCount > 0)
                {
                    parts.Add($"{{{{tools:{toolCount}}}}}");
                    toolCount = 0;
                }
            }

            async Task FlushPendingAsync()
            {
                await FlushTextAsync();
                FlushTools();
                if (pendingRole == null || (parts.Count == 0 && pendingImages.Count == 0)) return;
                messages.Add(new ShareableMessage
                {
                    Role = pendingRole == "user" ? "user" : "assistant",
                    Content = string.Join("\n\n", parts),
                    Timestamp = pendingTimestamp.ToString("o"),
                    SenderName = pendingRole != "user" ? agentName : null,
                    Images = pendingImages.Count > 0 ? [.. pendingImages] : null,
                    Cards = pendingCards.Count > 0 ? [.. pendingCards] : null,
                });
                parts.Clear();
                pendingImages.Clear();
                pendingCards.Clear();
                pendingRole = null;
            }

            foreach (var msg in VoiceCues.HideInVoiceTurns(snapshot.Messages))
            {
                segments.Observe(msg);
                if (msg.EventType is "thinking" or "status") continue;

                if (msg.EventType == "tool_result") continue;
                if (msg.EventType == "tool_use")
                {
                    // A tool call belongs to its own role's message, as text does: after a person steers mid-turn,
                    // the turn's next tool calls open the assistant's next message instead of ending the
                    // person's message with a tool marker.
                    if (pendingRole != null && pendingRole != msg.Role)
                        await FlushPendingAsync();
                    await FlushTextAsync();
                    toolCount++;
                    pendingRole ??= msg.Role;
                    if (parts.Count == 0 && textBuffer.Length == 0) pendingTimestamp = msg.Timestamp;
                    continue;
                }
                if (msg.EventType != "text") continue;

                if (msg.Role == "user" && IsInternalInput(msg.Content ?? "", msg.AttachmentsJson)) continue;

                var content = msg.Role == "user" ? StripInjectedTags(msg.Content ?? "") : msg.Content ?? "";
                List<ShareableImage> messageImages = [];
                if (msg.Role == "user" && (msg.MessageUid is null || imageUids.Add(msg.MessageUid)))
                {
                    userPartsByUid.TryGetValue(msg.MessageUid ?? "", out var persistedParts);
                    messageImages = await ResolveShareImagesAsync(msg.AttachmentsJson, persistedParts, ct);
                }
                else if (msg.Role != "user")
                {
                    var assistantContent = await ResolveAssistantShareContentAsync(content, ct);
                    content = assistantContent.Content;
                    messageImages = assistantContent.Images;
                }
                if (string.IsNullOrWhiteSpace(content) && messageImages.Count == 0) continue;

                if (pendingRole != null && pendingRole != msg.Role)
                    await FlushPendingAsync();

                FlushTools();
                pendingRole ??= msg.Role;
                if (parts.Count == 0 && textBuffer.Length == 0) pendingTimestamp = msg.Timestamp;
                if (msg.Role != "user") textRuns.Add(new(textBuffer.Length, msg.MessageUid, segments.MessageKey));
                textBuffer.Append(content);
                pendingImages.AddRange(messageImages);
            }

            await FlushPendingAsync();
        }
        else
        {
            foreach (var m in records)
            {
                var source = m.Metadata["source"]?.GetValue<string>() ?? "";
                if (source.StartsWith("event:", StringComparison.Ordinal)) continue;
                if (m.Role == "user" && source != "user-message"
                    && IsInternalInput(m.Content, m.Metadata["attachments_json"]?.GetValue<string>())) continue;

                var content = ExtractTextContent(m);
                List<ShareableImage> images;
                List<ShareableCard> messageCards = [];
                if (m.Role == "user")
                {
                    images = await ResolveShareImagesAsync(
                        transcriptJson: null,
                        m.Metadata["parts_json"]?.GetValue<string>(), ct);
                }
                else
                {
                    var assistantContent = await ResolveAssistantShareContentAsync(content, ct);
                    var uid = m.Metadata["uid"] is System.Text.Json.Nodes.JsonValue uidValue
                        && uidValue.TryGetValue<string>(out var text) && text.Length > 0 ? text : null;
                    (content, messageCards) = await NovaShareCards.ProjectAsync(assistantContent.Content,
                        [new NovaShareCards.TextRun(0, uid, uid)], cardIndex, ReadCardImageAsync, ct);
                    images = assistantContent.Images;
                }
                if (string.IsNullOrWhiteSpace(content) && images.Count == 0) continue;

                messages.Add(new ShareableMessage
                {
                    Role = m.Role == "user" ? "user" : "assistant",
                    Content = content,
                    Timestamp = m.CreatedAt.UtcDateTime.ToString("o"),
                    SenderName = m.Role != "user" ? agentName : null,
                    Images = images.Count > 0 ? images : null,
                    Cards = messageCards.Count > 0 ? messageCards : null,
                });
            }
        }

        return messages;
    }

    // Same admission rules as web/src/lib/message-order.ts: authored frame text
    // stays a person message; only a whole injector frame is an internal input.
    internal static bool IsInternalInput(string content, string? attachmentsJson)
    {
        if (!Regex.IsMatch(content, @"^\s*<nova-event\s+source=""[^""]+""[^>]*>[\s\S]*</nova-event>\s*$"))
            return false;
        if (string.IsNullOrEmpty(attachmentsJson)) return true;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(attachmentsJson);
            var root = doc.RootElement;
            if (root.TryGetProperty("inputMessageUids", out var uids)
                && uids.ValueKind == System.Text.Json.JsonValueKind.Array && uids.GetArrayLength() > 1)
                return false;
            if (!root.TryGetProperty("metadata", out var metadata)
                || metadata.ValueKind != System.Text.Json.JsonValueKind.Object) return false;
            return metadata.TryGetProperty("novaEvent", out var marker)
                && marker.ValueKind == System.Text.Json.JsonValueKind.True
                && !metadata.TryGetProperty("app", out _);
        }
        catch (System.Text.Json.JsonException) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    internal async Task<List<ShareableImage>> ResolveShareImagesAsync(
        string? transcriptJson, string? persistedPartsJson, CancellationToken ct)
    {
        var sources = ExtractShareImageSources(transcriptJson);
        if (sources.Count == 0)
            sources = ExtractShareImageSources(persistedPartsJson);

        var result = new List<ShareableImage>(sources.Count);
        foreach (var source in sources)
        {
            byte[] bytes;
            string mediaType;
            if (source.Kind == "inline")
            {
                try { bytes = Convert.FromBase64String(source.Base64!); }
                catch (FormatException)
                {
                    throw new ShareSnapshotException("invalid_share_image",
                        "An attached image could not be decoded for sharing");
                }
                mediaType = source.MediaType ?? "image/png";
            }
            else if (source.Kind == "asset")
            {
                var file = await assets.ReadAsync(source.Id!, ct)
                    ?? throw new ShareSnapshotException("share_image_unavailable",
                        "An attached image is no longer available in RedLeaf");
                bytes = file.Bytes;
                mediaType = file.ContentType;
            }
            else
            {
                var file = await redCompute.GetInputAttachmentAsync(source.Id!, ct)
                    ?? throw new ShareSnapshotException("share_image_unavailable",
                        "An attached image is no longer available in RedCompute");
                bytes = file.Bytes;
                mediaType = file.MediaType == "application/octet-stream"
                    ? source.MediaType ?? file.MediaType
                    : file.MediaType;
            }

            if (!IsShareableImageType(mediaType))
                throw new ShareSnapshotException("invalid_share_image",
                    $"Attached image media type '{mediaType}' cannot be shared");

            result.Add(new ShareableImage
            {
                Base64 = Convert.ToBase64String(bytes),
                MediaType = mediaType,
                AltText = source.AltText,
            });
        }
        return result;
    }

    internal async Task<AssistantShareContent> ResolveAssistantShareContentAsync(
        string content, CancellationToken ct)
    {
        var projection = AssistantImageMarkdownProjection.Project(content);
        var images = new List<ShareableImage>();
        foreach (var image in projection.Images)
        {
            var file = await assets.ReadAsync(image.AssetId, ct)
                ?? throw new ShareSnapshotException("share_image_unavailable",
                    "An image authored in the discussion is no longer available in RedLeaf");
            if (!IsShareableImageType(file.ContentType))
                throw new ShareSnapshotException("invalid_share_image",
                    $"Authored image media type '{file.ContentType}' cannot be shared");

            images.Add(new ShareableImage
            {
                Base64 = Convert.ToBase64String(file.Bytes),
                MediaType = file.ContentType,
                AltText = image.Description,
            });
        }
        return new AssistantShareContent(projection.Content, images);
    }

    /// <summary>A Leaf asset a card shows, as immutable bytes; null (the card shows a placeholder) when it is gone.</summary>
    private async Task<ShareableImage?> ReadCardImageAsync(string assetId, CancellationToken ct)
    {
        var file = await assets.ReadAsync(assetId, ct);
        if (file is null || !IsShareableImageType(file.ContentType) || file.Bytes.Length == 0) return null;
        return new ShareableImage { Base64 = Convert.ToBase64String(file.Bytes), MediaType = file.ContentType.ToLowerInvariant() };
    }

    /// <summary>
    /// The message key the chat UI gives the assistant record being read: the turn uid for its first segment and
    /// <c>uid:segment:N</c> for later ones, as <c>rebuild-blocks.ts</c> opens a new block after any person record.
    /// Only a hint (see <see cref="NovaShareCards"/>): ambient events the snapshot does not carry split segments too.
    /// </summary>
    internal sealed class SegmentTracker
    {
        private static readonly HashSet<string> BlockRecordTypes = new(StringComparer.Ordinal)
        {
            "text", "thinking", "tool_use", "tool_result", "error", "image", "audio", "task",
        };

        private readonly Dictionary<string, int> _segments = new(StringComparer.Ordinal);
        private bool _open;
        private string? _turn;

        public string? MessageKey { get; private set; }

        public void Observe(SessionMessage record)
        {
            if (record.Role == "user")
            {
                _open = false;
                _turn = null;
                MessageKey = null;
                return;
            }
            if (record.EventType == "status" || record.ParentToolUseId is not null || !BlockRecordTypes.Contains(record.EventType))
                return;
            var uid = string.IsNullOrEmpty(record.MessageUid) ? null : record.MessageUid;
            if (_open && (uid is null || uid == _turn)) return;
            _open = true;
            _turn = uid;
            if (uid is null)
            {
                MessageKey = null;
                return;
            }
            var segment = _segments.GetValueOrDefault(uid);
            _segments[uid] = segment + 1;
            MessageKey = segment == 0 ? uid : $"{uid}:segment:{segment}";
        }
    }

    internal static List<ShareImageSource> ExtractShareImageSources(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return [];
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(json);
            var result = new List<ShareImageSource>();
            if (doc.RootElement.ValueKind == System.Text.Json.JsonValueKind.Array)
                ExtractImageParts(doc.RootElement, result);
            else if (doc.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object)
            {
                if (doc.RootElement.TryGetProperty("attachments", out var attachments)
                    && attachments.ValueKind == System.Text.Json.JsonValueKind.Array)
                    ExtractImageParts(attachments, result);
                if (doc.RootElement.TryGetProperty("images", out var images)
                    && images.ValueKind == System.Text.Json.JsonValueKind.Array)
                    ExtractLegacyImages(images, result);
            }
            return result;
        }
        catch (System.Text.Json.JsonException)
        {
            throw new ShareSnapshotException("invalid_share_image",
                "Attached image metadata could not be parsed for sharing");
        }
    }

    private static void ExtractImageParts(
        System.Text.Json.JsonElement parts, List<ShareImageSource> result)
    {
        foreach (var part in parts.EnumerateArray())
        {
            if (part.ValueKind != System.Text.Json.JsonValueKind.Object) continue;
            var type = part.TryGetProperty("type", out var typeElement)
                ? typeElement.GetString() : null;
            var kind = part.TryGetProperty("kind", out var kindElement)
                ? kindElement.GetString() : null;
            var mediaType = part.TryGetProperty("mediaType", out var mediaElement)
                ? mediaElement.GetString() : null;
            var name = part.TryGetProperty("name", out var nameElement)
                ? nameElement.GetString() : null;

            if (type == "image")
            {
                var assetId = part.TryGetProperty("assetId", out var assetElement)
                    ? assetElement.GetString() : null;
                if (string.IsNullOrWhiteSpace(assetId)
                    && part.TryGetProperty("url", out var urlElement))
                    assetId = AssetIdFromUrl(urlElement.GetString());
                if (!string.IsNullOrWhiteSpace(assetId))
                    result.Add(new ShareImageSource("asset", assetId, null, mediaType, "Attached image"));
                continue;
            }

            if ((type == "attachment" || type is null)
                && string.Equals(kind, "image", StringComparison.OrdinalIgnoreCase))
            {
                var id = part.TryGetProperty("id", out var idElement) ? idElement.GetString() : null;
                if (!string.IsNullOrWhiteSpace(id))
                    result.Add(new ShareImageSource("attachment", id, null, mediaType,
                        string.IsNullOrWhiteSpace(name) ? "Attached image" : name));
            }
        }
    }

    private static void ExtractLegacyImages(
        System.Text.Json.JsonElement images, List<ShareImageSource> result)
    {
        foreach (var image in images.EnumerateArray())
        {
            if (image.ValueKind != System.Text.Json.JsonValueKind.Object) continue;
            var base64 = image.TryGetProperty("base64", out var data) ? data.GetString() : null;
            if (string.IsNullOrWhiteSpace(base64)) continue;
            var mediaType = image.TryGetProperty("mediaType", out var media)
                ? media.GetString() : "image/png";
            result.Add(new ShareImageSource("inline", null, base64, mediaType, "Attached image"));
        }
    }

    private static string? AssetIdFromUrl(string? url)
    {
        const string prefix = "/api/assets/";
        if (string.IsNullOrWhiteSpace(url) || !url.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var id = url[prefix.Length..];
        return id.Length > 0 && !id.Contains('/') && !id.Contains('?') && !id.Contains('#') ? id : null;
    }

    private static bool IsShareableImageType(string mediaType) => mediaType.ToLowerInvariant() is
        "image/png" or "image/jpeg" or "image/gif" or "image/webp";

    private static string ExtractTextContent(DiscussionMessage m)
    {
        var partsJson = m.Metadata["parts_json"]?.GetValue<string>();
        if (!string.IsNullOrEmpty(partsJson))
        {
            try
            {
                using var doc = System.Text.Json.JsonDocument.Parse(partsJson);
                var texts = new List<string>();
                foreach (var part in doc.RootElement.EnumerateArray())
                {
                    if (part.GetProperty("type").GetString() != "text") continue;
                    if (part.TryGetProperty("content", out var c) && c.GetString() is { } s && !string.IsNullOrWhiteSpace(s))
                        texts.Add(s);
                }
                return StripInjectedTags(string.Join("\n\n", texts));
            }
            catch { }
        }
        return StripInjectedTags(m.Content);
    }

    private static string StripInjectedTags(string content)
    {
        content = ContextTag.Replace(content, "");
        content = PriorTag.Replace(content, "");
        return content.TrimStart();
    }

    /// <summary>
    /// The asset id behind an agent's avatar filename (<c>/api/assets/&lt;id&gt;</c> or a bare id), or null for a
    /// path or URL that is not an asset. The bytes come from <see cref="IAssets"/>: the plugin never builds the
    /// asset folder's path, which moves with RedLeaf's data.
    /// </summary>
    internal static string? ResolveAvatarAssetId(string avatarFilename)
    {
        var name = avatarFilename;
        if (name.StartsWith("/api/assets/"))
            name = name["/api/assets/".Length..];
        if (name.Length == 0 || name.StartsWith('/') || name.Contains("://"))
            return null;
        return name;
    }

    internal sealed record ShareImageSource(
        string Kind, string? Id, string? Base64, string? MediaType, string AltText);

    internal sealed record AssistantShareContent(string Content, List<ShareableImage> Images);
}

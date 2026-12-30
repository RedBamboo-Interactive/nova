using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Markdown export of discussions: the live RedCompute transcript when the session
/// still exists, the persisted stream records otherwise.
/// </summary>
public sealed class ConversationExporter(RedComputeClient redCompute, IDiscussions discussions)
{
    internal static readonly Regex NovaContextTag = new(
        @"<nova-context[^>]*>[\s\S]*?</nova-context>\s*", RegexOptions.Compiled);

    internal static readonly Regex NovaPriorTag = new(
        @"<nova-prior-message[s]?[^>]*>[\s\S]*?</nova-prior-message[s]?>\s*", RegexOptions.Compiled);

    internal static readonly Regex ScratchSpaceTag = new(
        @"<scratch-space[^>]*>[\s\S]*?</scratch-space>\s*", RegexOptions.Compiled);

    internal static readonly Regex VoiceCausalContextTag = new(
        @"<voice-causal-context>[\s\S]*?</voice-causal-context>\s*", RegexOptions.Compiled);

    internal static readonly Regex VoiceLiveCallTag = new(
        @"<voice-live-call>[\s\S]*?</voice-live-call>\s*", RegexOptions.Compiled);

    internal static readonly Regex VoiceCurrentUtteranceTag = new(
        @"<voice-current-utterance>\s*(?<content>[\s\S]*?)\s*</voice-current-utterance>\s*",
        RegexOptions.Compiled);

    public async Task<string> ExportAsync(IReadOnlyList<DiscussionRead> discussionsToExport, DateTime since, CancellationToken ct = default)
    {
        if (discussionsToExport.Count == 0)
            return $"# No conversations since {since:yyyy-MM-dd}\n";

        var sb = new StringBuilder();
        sb.AppendLine($"# Conversations since {since:yyyy-MM-dd}");
        sb.AppendLine($"Exported: {DateTime.UtcNow:yyyy-MM-dd HH:mm} UTC — {discussionsToExport.Count} discussion(s)");
        sb.AppendLine();

        var title = DiscussionDisplayTitle.Resolver(discussionsToExport.Select(DiscussionDisplayTitle.Of));
        foreach (var disc in discussionsToExport)
        {
            await AppendDiscussionAsync(sb, disc, title(DiscussionDisplayTitle.Of(disc)), ct);
            sb.AppendLine("---");
            sb.AppendLine();
        }

        return sb.ToString();
    }

    public async Task<string> ExportSingleAsync(DiscussionRead disc, CancellationToken ct = default)
    {
        var sb = new StringBuilder();
        await AppendDiscussionAsync(sb, disc, DiscussionDisplayTitle.For(disc), ct);
        return sb.ToString();
    }

    private async Task AppendDiscussionAsync(StringBuilder sb, DiscussionRead disc, string? title, CancellationToken ct)
    {
        var heading = $"## {title ?? "Untitled"} [{disc.Id}]";
        var snapshot = disc.SessionId is not null
            ? await redCompute.GetSessionAsync(disc.SessionId, ct)
            : null;

        var records = await discussions.GetMessagesAsync(disc.EntityId, ct: ct);
        var localEvents = records
            .Where(m => (m.Metadata["source"]?.GetValue<string>() ?? "").StartsWith("event:"))
            .ToList();
        // What dreaming reads: the reactions still standing on each message, removals applied.
        var reactions = ReactionContext.Standing(
            (await discussions.GetReactionsAsync(disc.EntityId, ct: ct)).Select(ReactionEntry.Read));

        if (snapshot is { Messages.Count: > 0 })
            AppendSessionExport(sb, disc, heading, snapshot.Messages, records, localEvents, reactions);
        else
            AppendLocalExport(sb, disc, heading, records, reactions);
    }

    private static void AppendSessionExport(StringBuilder sb, DiscussionRead disc, string heading,
        List<SessionMessage> raw, IReadOnlyList<DiscussionMessage> records,
        List<DiscussionMessage> localEvents, IReadOnlyDictionary<string, List<ReactionEntry>> reactions)
    {
        var collapsed = CollapseMessages(raw)
            .Where(message => !(message.Role == "user"
                && message.MessageUid == disc.SetupBootstrapMessageUid))
            .ToList();
        // A silent settle said nothing; a pure context envelope (a reaction note) was never authored.
        var textMessages = collapsed.Where(m => m.EventType == "text" && !string.IsNullOrWhiteSpace(m.Content)
            && !NovaNoReply.IsMarker(m.Content)).ToList();
        var userAttachmentsByUid = records
            .Where(m => m.Metadata["source"]?.GetValue<string>() is "user-message" or "queued-user-message")
            .Where(m => !string.IsNullOrWhiteSpace(m.Metadata["uid"]?.GetValue<string>()))
            .GroupBy(m => m.Metadata["uid"]!.GetValue<string>())
            .ToDictionary(g => g.Key, g => g.OrderByDescending(m => m.CreatedAt).First());

        var eventEntries = localEvents.Select(e => new CollapsedMessage
        {
            Role = "event",
            EventType = "event",
            Content = e.Content,
            Timestamp = e.CreatedAt.UtcDateTime,
            Source = e.Metadata["source"]?.GetValue<string>(),
        }).ToList();

        var sessionAssistantUids = textMessages
            .Where(message => message.Role == "assistant" && !string.IsNullOrWhiteSpace(message.MessageUid))
            .Select(message => message.MessageUid!)
            .ToHashSet(StringComparer.Ordinal);
        var pendingNovaMessages = records
            .Where(message => message.Role == "assistant"
                && message.Metadata["source"]?.GetValue<string>() == "nova-message")
            .Where(message => message.Metadata["uid"]?.GetValue<string>() is { Length: > 0 } uid
                && !sessionAssistantUids.Contains(uid))
            .GroupBy(message => message.Metadata["uid"]!.GetValue<string>())
            .Select(group => group.OrderByDescending(message => message.CreatedAt).First())
            .Select(message => new CollapsedMessage
            {
                Role = "assistant",
                EventType = "text",
                Content = message.Content,
                MessageUid = message.Metadata["uid"]?.GetValue<string>(),
                Timestamp = message.CreatedAt.UtcDateTime,
                Source = "nova-message",
            })
            .ToList();

        var merged = textMessages.Concat(pendingNovaMessages).Concat(eventEntries)
            .OrderBy(m => m.Timestamp).ToList();
        // Commentary and final answer of one turn share its uid: the reactions follow the last.
        var reactionsAfter = merged
            .Select((message, index) => (message.MessageUid, index))
            .Where(item => item.MessageUid is not null && reactions.ContainsKey(item.MessageUid))
            .GroupBy(item => item.MessageUid!)
            .ToDictionary(group => group.Max(item => item.index), group => group.Key);

        var visibleMessageCount = textMessages.Count + pendingNovaMessages.Count;
        var countLabel = eventEntries.Count > 0
            ? $"{visibleMessageCount} message(s), {eventEntries.Count} event(s)"
            : $"{visibleMessageCount} message(s)";

        sb.AppendLine(heading);
        sb.AppendLine($"Created: {disc.CreatedAt:yyyy-MM-dd HH:mm} — {countLabel}");
        sb.AppendLine();

        for (var index = 0; index < merged.Count; index++)
        {
            var msg = merged[index];
            if (msg.EventType == "event")
            {
                var source = msg.Source?.Replace("event:", "") ?? "system";
                sb.AppendLine($"[event:{source}] ({msg.Timestamp:HH:mm}): {msg.Content}");
            }
            else
            {
                var role = msg.Role == "user" ? "user" : "nova";
                sb.AppendLine($"**{role}** ({msg.Timestamp:HH:mm}):");
                var visibleContent = msg.Content;
                if (msg.Role == "user" && msg.MessageUid is not null
                    && userAttachmentsByUid.TryGetValue(msg.MessageUid, out var savedUser))
                    visibleContent = StripInjectedTags(savedUser.Content);
                sb.AppendLine(visibleContent);
                if (msg.Role == "user" && msg.MessageUid is not null
                    && userAttachmentsByUid.TryGetValue(msg.MessageUid, out var saved))
                    AppendImageParts(sb, saved.Metadata["parts_json"]?.GetValue<string>());
            }
            if (reactionsAfter.TryGetValue(index, out var reactedUid))
                AppendReactions(sb, reactions[reactedUid]);
            sb.AppendLine();
        }
    }

    internal static void AppendReactions(StringBuilder sb, IReadOnlyList<ReactionEntry> standing)
        => sb.AppendLine("Reactions: " + string.Join(", ", standing.Select(reaction =>
            $"{reaction.Emoji} {(string.IsNullOrWhiteSpace(reaction.ActorName) ? reaction.ActorType : reaction.ActorName)} ({reaction.At.UtcDateTime:HH:mm})")));

    private static void AppendLocalExport(StringBuilder sb, DiscussionRead disc, string heading,
        IReadOnlyList<DiscussionMessage> messages, IReadOnlyDictionary<string, List<ReactionEntry>> reactions)
    {
        messages = messages
            .Where(message => message.Metadata["source"]?.GetValue<string>() != "queued-user-message")
            .ToArray();
        sb.AppendLine(heading);
        sb.AppendLine($"Created: {disc.CreatedAt:yyyy-MM-dd HH:mm} — {messages.Count} message(s) [persisted records only, session expired]");
        sb.AppendLine();

        foreach (var msg in messages)
        {
            var role = msg.Role == "user" ? "user" : "nova";
            sb.AppendLine($"**{role}** ({msg.CreatedAt:HH:mm}):");

            var partsJson = msg.Metadata["parts_json"]?.GetValue<string>();
            if (msg.Metadata["source"]?.GetValue<string>() == "user-message")
            {
                if (!string.IsNullOrWhiteSpace(msg.Content))
                    sb.AppendLine(msg.Content);
                AppendImageParts(sb, partsJson);
            }
            else if (!string.IsNullOrEmpty(partsJson))
                AppendParts(sb, partsJson);
            else
                sb.AppendLine(msg.Content);

            if (msg.Metadata["uid"]?.GetValue<string>() is { } uid && reactions.TryGetValue(uid, out var standing))
                AppendReactions(sb, standing);
            sb.AppendLine();
        }
    }

    internal static List<CollapsedMessage> CollapseMessages(List<SessionMessage> raw)
    {
        var result = new List<CollapsedMessage>();
        // (epoch, sequence) is one event's identity. RedLeaf may hold two rows for it (a write
        // retried after an ambiguous timeout, before writes were idempotent): keep the first
        // stored, so a final answer is never concatenated with itself. Content is not identity.
        var seenSequences = new HashSet<(string?, long)>();

        foreach (var msg in VoiceCues.HideInVoiceTurns(raw
            .Where(message => message.Sequence is not { } sequence || seenSequences.Add((message.Epoch, sequence)))
            .Select((message, index) => (message, index))
            .OrderBy(item => item.message.Timestamp)
            .ThenBy(item => item.index)
            .Select(item => item.message)))
        {
            if (msg.EventType is "thinking" or "status") continue;

            var last = result.Count > 0 ? result[^1] : null;

            if (msg.EventType == "text"
                && last is { EventType: "text" }
                && last.Role == msg.Role
                && last.Phase == msg.Phase
                && last.MessageUid == msg.MessageUid)
            {
                last.Content = (last.Content ?? "") + (msg.Content ?? "");
                continue;
            }

            var content = msg.Content;
            if (msg.EventType == "text" && msg.Role == "user")
                content = StripInjectedTags(content ?? "");

            result.Add(new CollapsedMessage
            {
                Role = msg.Role,
                EventType = msg.EventType,
                Content = content,
                ToolName = msg.ToolName,
                ToolInput = msg.ToolInput,
                ToolResult = msg.ToolResult,
                PayloadRef = msg.PayloadRef,
                Phase = msg.Phase,
                Timestamp = msg.Timestamp,
                // First record of the run wins, matching how the chat UI derives
                // a block id in rebuildBlocks().
                MessageUid = msg.MessageUid,
            });
        }

        return result;
    }

    internal static string StripInjectedTags(string content)
    {
        content = ExternalAgentConversationProvider.UnwrapApplicationEnvelope(content) ?? "";
        content = NovaContextTag.Replace(content, "");
        content = NovaPriorTag.Replace(content, "");
        content = ScratchSpaceTag.Replace(content, "");
        content = VoiceLiveCallTag.Replace(content, "");
        content = VoiceCausalContextTag.Replace(content, "");
        content = VoiceCurrentUtteranceTag.Replace(content, match => match.Groups["content"].Value);
        return content.TrimStart();
    }

    private static void AppendParts(StringBuilder sb, string partsJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(partsJson);
            foreach (var part in doc.RootElement.EnumerateArray())
            {
                var type = part.GetProperty("type").GetString();
                var content = part.TryGetProperty("content", out var c) ? c.GetString() : null;

                switch (type)
                {
                    case "text":
                        if (!string.IsNullOrWhiteSpace(content))
                            sb.AppendLine(content);
                        break;

                    case "tool_use":
                        var toolName = part.TryGetProperty("toolName", out var tn) ? tn.GetString() : "?";
                        var toolInput = part.TryGetProperty("toolInput", out var ti) ? ti.GetString() : "";
                        sb.AppendLine($"[tool: {toolName}({Truncate(toolInput, 120)})]");
                        break;

                    case "tool_result":
                        sb.AppendLine($"[result: {Truncate(content, 200)}]");
                        break;

                    case "image":
                        AppendImagePart(sb, part);
                        break;

                    case "attachment":
                        AppendAttachmentPart(sb, part);
                        break;
                }
            }
        }
        catch
        {
            sb.AppendLine("[parts could not be parsed]");
        }
    }

    internal static void AppendImageParts(StringBuilder sb, string? partsJson)
    {
        if (string.IsNullOrEmpty(partsJson)) return;

        try
        {
            using var doc = JsonDocument.Parse(partsJson);
            foreach (var part in doc.RootElement.EnumerateArray())
            {
                if (!part.TryGetProperty("type", out var type)) continue;
                if (type.GetString() == "image") AppendImagePart(sb, part);
                if (type.GetString() == "attachment") AppendAttachmentPart(sb, part);
            }
        }
        catch
        {
            sb.AppendLine("[attachment could not be parsed]");
        }
    }

    private static void AppendImagePart(StringBuilder sb, JsonElement part)
    {
        var url = part.TryGetProperty("url", out var u) ? u.GetString() : null;
        var assetId = part.TryGetProperty("assetId", out var a) ? a.GetString() : null;
        var reference = url ?? (assetId is not null ? $"/api/assets/{assetId}" : null);
        sb.AppendLine(reference is not null
            ? $"![attached image]({reference})"
            : "[image attachment]");
    }

    private static void AppendAttachmentPart(StringBuilder sb, JsonElement part)
    {
        var name = part.TryGetProperty("name", out var n) ? n.GetString() : "attachment";
        var kind = part.TryGetProperty("kind", out var k) ? k.GetString() : "file";
        var url = part.TryGetProperty("downloadUrl", out var d) ? d.GetString() : null;
        if (url is null)
        {
            sb.AppendLine($"[attachment: {name}]");
            return;
        }
        if (kind == "image")
            sb.AppendLine($"![{name}]({url})");
        else
            sb.AppendLine($"[{name}]({url}{(url.Contains('?') ? "&" : "?")}download=true)");
    }

    private static string? Truncate(string? s, int max) =>
        s is { Length: > 0 } && s.Length > max ? s[..max] + "..." : s;

    internal sealed class CollapsedMessage
    {
        public string Role { get; set; } = "";
        public string EventType { get; set; } = "";
        public string? Content { get; set; }
        public string? ToolName { get; set; }
        public string? ToolInput { get; set; }
        public string? ToolResult { get; set; }
        public JsonElement? PayloadRef { get; set; }
        public string? Phase { get; set; }
        public DateTime Timestamp { get; set; }
        public string? Source { get; set; }
        public string? MessageUid { get; set; }
    }
}

using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>
/// The latest state of one interactive card: an Agent-written <c>openui-lang</c> block in a message,
/// addressed by the message's stable key and a hash of the block's source.
/// </summary>
public sealed record CardState(
    long RecordId,
    string DiscussionId,
    string MessageKey,
    string BlockKey,
    string Title,
    string Library,
    JsonObject State,
    long Revision,
    DateTimeOffset ChangedAt,
    DateTimeOffset? SentAt,
    string ActorId,
    string ActorName,
    string? ClientId)
{
    /// <summary>The message the card sits in: a later segment of a turn is keyed "uid:segment:N".</summary>
    public string TargetUid => ReactionContext.BaseUid(MessageKey);

    public JsonObject ToJson() => new()
    {
        ["messageKey"] = MessageKey,
        ["blockKey"] = BlockKey,
        ["title"] = Title,
        ["library"] = Library,
        ["state"] = State.DeepClone(),
        ["values"] = CardContext.Values(State),
        ["revision"] = Revision,
        ["changedAt"] = ChangedAt.ToString("O"),
        ["sentAt"] = SentAt?.ToString("O"),
        ["actorName"] = ActorName,
        ["clientId"] = ClientId,
    };

    internal static CardState? Read(LeafRecord record)
    {
        var d = record.Data;
        if (Str(d, "message_key") is not { } messageKey || Str(d, "block_key") is not { } blockKey
            || Str(d, "discussion_id") is not { } discussionId || d["state"] is not JsonObject state)
            return null;
        return new(record.Id, discussionId, messageKey, blockKey,
            Str(d, "title") ?? "Card",
            Str(d, "library") ?? CardStates.Library,
            state.DeepClone().AsObject(),
            d["revision"] is JsonValue r && r.TryGetValue<long>(out var revision) ? revision : 1,
            Time(d, "changed_at") ?? record.CreatedAt,
            Time(d, "sent_at"),
            Str(d, "actor_id") ?? record.UserId ?? "",
            Str(d, "actor_name") ?? "",
            Str(d, "client_id"));
    }

    private static string? Str(JsonObject data, string key)
        => data[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static DateTimeOffset? Time(JsonObject data, string key)
        => Str(data, key) is { } text && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;
}

/// <summary>A person's change to a card, as the routes accept it.</summary>
public sealed class CardStateWrite
{
    public JsonObject? State { get; set; }
    public string? Title { get; set; }
    public string? Library { get; set; }
    /// <summary>Marks the card as sent: the person pressed a sending button and posts the message themselves.</summary>
    public bool Sent { get; set; }
    /// <summary>The writing client, echoed on the event so it can ignore its own change.</summary>
    public string? ClientId { get; set; }
}

/// <summary>
/// The last card-state record a context already carried to the agent. Later records are news; the
/// timestamp bounds the stream read, the id breaks timestamp ties.
/// </summary>
public sealed record CardCursor(long Id, DateTimeOffset At)
{
    public const string DataKey = "cards_noted";

    public JsonObject ToJson() => new() { ["id"] = Id, ["at"] = At.ToString("O") };

    public static CardCursor? Read(JsonObject data)
        => data[DataKey] is JsonObject cursor
            && cursor["id"] is JsonValue id && id.TryGetValue<long>(out var value)
            && cursor["at"] is JsonValue at && at.TryGetValue<string>(out var text)
            && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed)
                ? new(value, parsed)
                : null;
}

/// <summary>
/// Card state on Nova's record streams. Every card has its own entity id (derived from the discussion,
/// message key and block key), so its latest state is one newest-first read; older records of a card
/// are pruned after each write. A <c>card-index</c> record per card, written once, lists a discussion's
/// cards. Only people write card state; Agents read it.
/// </summary>
public sealed partial class CardStates(IRecordStreams records, ILogger<CardStates>? logger = null)
{
    public const string StatesStream = "card-states";
    public const string IndexStream = "card-index";
    public const string Library = "leaf-cards@1";
    public const int MaxStateBytes = 16 * 1024;
    public const int MaxCardsPerDiscussion = 1000;

    // Writes to one card are serialized so revisions stay monotonic; striped to bound the lock set.
    private static readonly SemaphoreSlim[] Stripes = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    public static Guid CardEntity(Guid discussionEntity, string messageKey, string blockKey)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"leaf-card\n{discussionEntity:N}\n{messageKey}\n{blockKey}"));
        var bytes = hash.AsSpan(0, 16).ToArray();
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x80); // RFC 9562 version 8: name-derived, vendor hash
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes);
    }

    public static string CardId(string messageKey, string blockKey) => $"{messageKey}#{blockKey}";

    /// <summary>Why a write is refused, or null when it is well formed.</summary>
    public static string? Validate(string messageKey, string blockKey, CardStateWrite write)
    {
        if (string.IsNullOrWhiteSpace(messageKey) || messageKey.Length > 200 || !MessageKeyPattern().IsMatch(messageKey))
            return "messageKey must be a stable message uid (at most 200 characters, no whitespace or slashes)";
        if (!BlockKeyPattern().IsMatch(blockKey))
            return "blockKey must be the card's 8-hex-digit source hash";
        if (write.State is null)
            return "state must be a JSON object";
        if (Encoding.UTF8.GetByteCount(write.State.ToJsonString()) > MaxStateBytes)
            return $"state is larger than {MaxStateBytes / 1024} KB";
        if (write.Title is { Length: > 200 })
            return "title is longer than 200 characters";
        if (write.Library is { } library && !LibraryPattern().IsMatch(library))
            return "library must be a leaf-cards library id";
        if (write.ClientId is { Length: > 100 })
            return "clientId is longer than 100 characters";
        return null;
    }

    public async Task<CardState?> GetAsync(Guid discussionEntity, string messageKey, string blockKey, CancellationToken ct = default)
    {
        var latest = await records.QueryAsync(StatesStream,
            new RecordQuery { EntityId = CardEntity(discussionEntity, messageKey, blockKey), Limit = 1 }, ct);
        return latest.Count == 0 ? null : CardState.Read(latest[0]);
    }

    /// <summary>Every card of a discussion that has state, oldest card first.</summary>
    public async Task<IReadOnlyList<CardState>> ListAsync(Guid discussionEntity, CancellationToken ct = default)
    {
        var index = await records.QueryAsync(IndexStream,
            new RecordQuery { EntityId = discussionEntity, Ascending = true, Limit = MaxCardsPerDiscussion }, ct);
        var cards = new List<CardState>(index.Count);
        foreach (var entry in index)
        {
            if (entry.Data["message_key"] is not JsonValue m || !m.TryGetValue<string>(out var messageKey)
                || entry.Data["block_key"] is not JsonValue b || !b.TryGetValue<string>(out var blockKey))
                continue;
            if (await GetAsync(discussionEntity, messageKey, blockKey, ct) is { } state)
                cards.Add(state);
        }
        return cards;
    }

    /// <summary>
    /// Stores a person's change as the card's new latest state. The revision follows the stored one;
    /// once sent, a card stays sent (later changes are still visible to the agent).
    /// </summary>
    public async Task<CardState> SaveAsync(DiscussionRead discussion, string messageKey, string blockKey,
        CardStateWrite write, string actorId, string actorName, CancellationToken ct = default)
    {
        var card = CardEntity(discussion.EntityId, messageKey, blockKey);
        var stripe = Stripes[(card.GetHashCode() & int.MaxValue) % Stripes.Length];
        await stripe.WaitAsync(ct);
        try
        {
            var previous = await GetAsync(discussion.EntityId, messageKey, blockKey, ct);
            var now = DateTimeOffset.UtcNow;
            var sentAt = write.Sent ? now : previous?.SentAt;
            var data = new JsonObject
            {
                ["discussion_id"] = discussion.Id,
                ["message_key"] = messageKey,
                ["block_key"] = blockKey,
                ["title"] = string.IsNullOrWhiteSpace(write.Title) ? previous?.Title ?? "Card" : write.Title.Trim(),
                ["library"] = write.Library ?? previous?.Library ?? Library,
                ["state"] = write.State!.DeepClone(),
                ["revision"] = (previous?.Revision ?? 0) + 1,
                ["changed_at"] = now.ToString("O"),
                ["sent_at"] = sentAt?.ToString("O"),
                ["actor_id"] = actorId,
                ["actor_name"] = actorName,
                ["client_id"] = write.ClientId,
            };

            if (previous is null)
                await records.AppendOnceAsync(IndexStream, $"{discussion.EntityId:N}:{CardId(messageKey, blockKey)}", new JsonObject
                {
                    ["discussion_id"] = discussion.Id,
                    ["message_key"] = messageKey,
                    ["block_key"] = blockKey,
                }, discussion.EntityId, actorId, ct);
            await records.AppendAsync(StatesStream, data, card, actorId, ct);

            var stored = await records.QueryAsync(StatesStream, new RecordQuery { EntityId = card, Limit = 1 }, ct);
            var latest = stored.Count > 0 ? CardState.Read(stored[0]) : null;
            if (latest is null)
                throw new InvalidOperationException("The card state was written but could not be read back.");
            await PruneAsync(card, stored[0].CreatedAt, ct);
            return latest;
        }
        finally
        {
            stripe.Release();
        }
    }

    /// <summary>
    /// Card changes in one discussion after <paramref name="cursor"/> (or since <paramref name="fallbackSince"/>
    /// before the first one), the latest per card, and how far this read got.
    /// </summary>
    public async Task<(IReadOnlyList<CardState> Changed, CardCursor? Through)> ChangedSinceAsync(
        string discussionId, CardCursor? cursor, DateTimeOffset fallbackSince, CancellationToken ct = default)
    {
        const int page = 1000;
        var batch = await records.QueryAsync(StatesStream,
            new RecordQuery { Since = cursor?.At ?? fallbackSince, Ascending = true, Limit = page }, ct);
        var fresh = batch.Where(record => record.Id > (cursor?.Id ?? 0)).ToList();
        if (fresh.Count == 0) return ([], cursor);

        var last = fresh[^1];
        var through = new CardCursor(last.Id, last.CreatedAt);
        var changed = fresh
            .Select(CardState.Read)
            .OfType<CardState>()
            .Where(state => state.DiscussionId == discussionId)
            .GroupBy(state => CardId(state.MessageKey, state.BlockKey), StringComparer.Ordinal)
            .Select(group => group.MaxBy(state => state.RecordId)!)
            .OrderBy(state => state.RecordId)
            .ToList();
        return (changed, through);
    }

    // Keeps the latest record; older ones of the same card carry nothing anyone reads.
    private async Task PruneAsync(Guid card, DateTimeOffset latestCreatedAt, CancellationToken ct)
    {
        try
        {
            await records.DeleteAsync(StatesStream, new RecordDeleteScope { EntityId = card, Until = latestCreatedAt }, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger?.LogDebug(ex, "Older states of card {Card} were not pruned", card);
        }
    }

    [GeneratedRegex(@"^[^\s/\\?#]+$")]
    private static partial Regex MessageKeyPattern();

    [GeneratedRegex(@"^[0-9a-f]{8}$")]
    private static partial Regex BlockKeyPattern();

    [GeneratedRegex(@"^leaf-cards@[0-9]{1,4}$")]
    private static partial Regex LibraryPattern();
}

/// <summary>
/// Renders card state for the agent: who set which card, on which message, to what, and whether it
/// was sent. The same <c>name = value</c> line the person sees, so both read the card alike.
/// </summary>
public static class CardContext
{
    public const int MaxValue = 80;
    public const int MaxEntries = 12;

    /// <summary>Card state keys are <c>$name</c>; people and agents read plain names.</summary>
    public static JsonObject Values(JsonObject state)
    {
        var values = new JsonObject();
        foreach (var (key, value) in state)
            values[key.StartsWith('$') ? key[1..] : key] = value?.DeepClone();
        return values;
    }

    /// <summary><c>look = Cobalt merino, accent = #c74b7a</c>, bounded like the chat's own formatter.</summary>
    public static string Format(JsonObject state)
    {
        var entries = Values(state).ToList();
        var shown = entries.Take(MaxEntries).Select(entry => $"{entry.Key} = {FormatValue(entry.Value)}").ToList();
        if (entries.Count > MaxEntries) shown.Add($"+{entries.Count - MaxEntries} more");
        return shown.Count == 0 ? "nothing chosen yet" : string.Join(", ", shown);
    }

    private static string FormatValue(JsonNode? value)
    {
        var text = value switch
        {
            null => "none",
            JsonArray array => string.Join(", ", array.Select(item =>
                item is JsonValue v && v.TryGetValue<string>(out var s) ? s : item?.ToJsonString() ?? "null")),
            JsonValue v when v.TryGetValue<string>(out var s) => s,
            JsonValue v when v.GetValueKind() is JsonValueKind.True or JsonValueKind.False => v.GetValueKind() == JsonValueKind.True ? "true" : "false",
            _ => value.ToJsonString(),
        };
        text = text.ReplaceLineEndings(" ");
        if (text.Length <= MaxValue) return text;
        var cut = MaxValue - 1;
        if (char.IsHighSurrogate(text[cut - 1])) cut--;
        return text[..cut] + "…";
    }

    public static string Line(CardState card, ReactionTranscript? transcript)
    {
        var actor = string.IsNullOrWhiteSpace(card.ActorName) ? "Someone" : card.ActorName;
        var sb = new StringBuilder(actor).Append(" set the card \"").Append(card.Title).Append("\" on ");
        var target = transcript?.Find(card.TargetUid);
        if (target is null)
            sb.Append(transcript is null ? "a message" : "a message that is no longer in this discussion");
        else if (transcript!.IsOwnAgentMessage(target))
            sb.Append(target.Uid == transcript.LatestAgentUid ? "your latest message" : "an earlier message of yours");
        else
            sb.Append("another agent's message");
        sb.Append(": ").Append(Format(card.State));
        sb.Append(card.SentAt is { } sent && sent >= card.ChangedAt
            ? " (sent with their message)"
            : card.SentAt is not null ? " (sent earlier, changed since)" : " (not sent)");
        return sb.ToString();
    }
}

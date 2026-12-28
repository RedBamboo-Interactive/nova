using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

/// <summary>What became of one waiting person's message a drain tried to send.</summary>
internal enum PersonDelivery
{
    /// <summary>RedCompute holds it; it left the queue.</summary>
    Delivered,
    /// <summary>It was cancelled, or it failed and now waits for its person.</summary>
    Settled,
    /// <summary>RedCompute can't take it now. It keeps its place and is tried again.</summary>
    Later,
    /// <summary>The discussion closed or belongs to another application: nothing is sent.</summary>
    Blocked,
}

/// <summary>What the client knows about an uploaded attachment, to show it while the message waits.</summary>
public sealed class SentAttachmentDto
{
    public string Id { get; set; } = "";
    public string? Kind { get; set; }
    public string? Name { get; set; }
    public string? MediaType { get; set; }
    public long Size { get; set; }
}

internal sealed record WaitingImage(string AssetId, string Url, string MediaType);

/// <summary>
/// Everything a person's send carried, so it can go through the normal message path later exactly as
/// it would have gone then. <see cref="Key"/> and <see cref="Uid"/> are the client's own, and the cause
/// is part of RedCompute's admission identity, so a resend is recognised whoever makes it.
/// Images are asset references, never bytes. <see cref="HumanInitiated"/> is false for a message typed in
/// Nova's page with nobody signed in: it goes out as that, never as a signed-in person's. Records without
/// it were saved for signed-in people.
/// </summary>
internal sealed record WaitingSend(
    string Content, string? DisplayContent, WaitingImage[] Images, InputPartDto[]? Input, SentAttachmentDto[] Attachments,
    ResolvedDevice Device, string InputMethod, string? Delivery, string Key, string Uid,
    string? UserId, string? SenderName, string? Cause, bool HumanInitiated = true)
{
    public string VisibleText => DisplayContent ?? Content;
}

/// <summary>
/// A person's first message to a discussion that has no session yet, sent while RedCompute drains for a
/// planned restart. Its place in line is a <see cref="PendingEventDelivery"/> with a
/// <see cref="PersonDeliveryState"/>; what it says is one record of the discussion's own stream, tagged
/// <c>queued-user-message</c> like any message RedCompute has queued, so no reader takes it for a
/// delivered one. Both are written under <see cref="DiscussionEntityGate"/>.
/// </summary>
internal static class WaitingPersonMessages
{
    /// <summary>Stream record field holding the <see cref="WaitingSend"/>; only these records have it.</summary>
    public const string RecordKey = "waiting_send";
    public const string RecordSource = "queued-user-message";
    /// <summary>How waiting messages that left the queue ended, newest last: a resend is answered from it.</summary>
    public const string ReceiptsKey = "waiting_send_receipts";
    public const string Delivered = "delivered";
    public const string Cancelled = "cancelled";
    private const int MaxReceipts = 50;
    private const string ItemPrefix = "wait-";

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    /// <summary>The stream record's own idempotency key, distinct from the one its delivered copy gets.</summary>
    public static string RecordIdempotencyKey(string key) => $"waiting:{key}";

    public static JsonObject ToRecord(WaitingSend send) => new()
    {
        ["source"] = RecordSource,
        ["uid"] = send.Uid,
        ["idempotency_key"] = RecordIdempotencyKey(send.Key),
        [RecordKey] = JsonSerializer.SerializeToNode(send, Json),
    };

    public static bool IsWaiting(DiscussionMessage record) => record.Metadata[RecordKey] is JsonObject;

    public static WaitingSend? Read(DiscussionMessage? record)
    {
        if (record?.Metadata[RecordKey] is not JsonObject stored) return null;
        try { return stored.Deserialize<WaitingSend>(Json); }
        catch (JsonException) { return null; }
    }

    // ── Receipts ───────────────────────────────────────────────────

    /// <summary>How the message with this key or uid ended, or null while it waits or was never here.</summary>
    public static (string Uid, string State)? Receipt(JsonObject data, string keyOrUid)
        => (data[ReceiptsKey] as JsonArray)?.OfType<JsonObject>()
            .LastOrDefault(item => Text(item, "key") == keyOrUid || Text(item, "uid") == keyOrUid) is { } found
            && Text(found, "uid") is { } uid && Text(found, "state") is { } state ? (uid, state) : null;

    public static JsonArray WithReceipts(JsonObject data, IEnumerable<PendingEventDelivery> entries, string state)
    {
        var ended = entries.ToList();
        var kept = (data[ReceiptsKey] as JsonArray)?.OfType<JsonObject>()
            .Where(item => ended.All(entry => entry.Uid != Text(item, "uid")))
            .Select(item => (JsonNode?)item.DeepClone()).ToList() ?? [];
        foreach (var entry in ended)
            kept.Add(new JsonObject
            {
                ["uid"] = entry.Uid, ["key"] = entry.AdmissionKey, ["state"] = state,
                ["at"] = DateTimeOffset.UtcNow.ToString("O"),
            });
        return new JsonArray(kept.Skip(Math.Max(0, kept.Count - MaxReceipts)).ToArray());
    }

    /// <summary>
    /// Under the gate, with the status write that closes a discussion: a waiting message is cancelled for
    /// good, so reopening the discussion later cannot run it.
    /// </summary>
    public static void CancelAll(JsonObject data, JsonObject patch)
    {
        var queue = PendingEventDeliveries.Read(data);
        var people = queue.Where(entry => entry.Person is not null).ToList();
        if (people.Count == 0) return;
        foreach (var (key, value) in PendingEventDeliveries.Patch(queue.Except(people).ToList()))
            patch[key] = value?.DeepClone();
        patch[ReceiptsKey] = WithReceipts(data, people, Cancelled);
    }

    // ── The queue as clients see it ────────────────────────────────

    /// <summary>The queue item id of a waiting message. RedCompute's own ids never start like this.</summary>
    public static string ItemId(string uid) => ItemPrefix + uid;

    public static string? UidOf(string itemId)
        => itemId.StartsWith(ItemPrefix, StringComparison.Ordinal) && itemId.Length > ItemPrefix.Length
            ? itemId[ItemPrefix.Length..] : null;

    /// <summary>
    /// A stop on a discussion without a session is a person's: nothing starts it again but a person. Its
    /// waiting messages say so, with Retry, instead of promising to run after the update.
    /// </summary>
    public static bool StoppedByPerson(DiscussionRead discussion)
        => discussion.SessionId is null && discussion.Status == DiscussionStatus.Stopped;

    /// <summary>One waiting message in the shape of RedCompute's queue items (<c>ChatQueuedItem</c>).</summary>
    public static JsonObject Item(PendingEventDelivery entry, WaitingSend send, DiscussionRead discussion, int sequence)
    {
        var person = entry.Person ?? new PersonDeliveryState();
        if (!person.IsFailed && StoppedByPerson(discussion))
            person = new(PersonDeliveryState.Failed, "discussion_stopped",
                "This discussion was stopped before this message could run. Retry to run it.");
        var at = (entry.QueuedAt ?? DateTimeOffset.UtcNow).ToString("O");
        return Item(send, discussion.SessionId, person.State switch
        {
            PersonDeliveryState.Failed => "failed",
            PersonDeliveryState.Delivering => "delivering",
            _ => "pending",
        }, sequence, at, person.IsFailed
            ? new JsonObject
            {
                ["code"] = person.ErrorCode ?? "delivery_failed",
                ["message"] = person.ErrorMessage ?? "This message could not be sent.",
                ["retryable"] = person.Retryable,
            }
            : null);
    }

    public static JsonObject Item(WaitingSend send, string? sessionId, string state, int sequence, string at, JsonObject? error = null)
        => new()
        {
            ["id"] = ItemId(send.Uid),
            ["clientId"] = send.Key,
            ["sessionId"] = sessionId ?? "",
            ["sequence"] = sequence,
            ["state"] = state,
            ["delivery"] = send.Delivery ?? "after-current",
            ["displayContent"] = send.VisibleText,
            ["messageUid"] = send.Uid,
            ["attachments"] = Attachments(send),
            ["createdAt"] = at,
            ["updatedAt"] = at,
            ["attemptCount"] = 0,
            ["error"] = error,
        };

    /// <summary>
    /// The queue summary over the waiting messages: why the first one waits. Anything not sent yet waits
    /// for the update; behind a failed message, for that one, as RedCompute's own queue reports it.
    /// </summary>
    public static JsonObject Summary(IReadOnlyList<JsonObject> items)
    {
        var head = items.FirstOrDefault();
        var state = head is null ? null : Text(head, "state");
        return new JsonObject
        {
            ["depth"] = items.Count,
            ["state"] = state switch
            {
                null => "empty", "failed" => "failed", "delivering" => "delivering", _ => "waiting_for_session",
            },
            ["blockedReason"] = state switch
            {
                null or "delivering" => null, "failed" => "failed_head", _ => "maintenance_drain",
            },
            ["headItemId"] = head is null ? null : Text(head, "id"),
            ["errorCode"] = head?["error"] is JsonObject error ? Text(error, "code") : null,
        };
    }

    private static JsonArray Attachments(WaitingSend send)
    {
        var shown = new List<JsonNode?>();
        for (var index = 0; index < send.Images.Length; index++)
            shown.Add(new JsonObject
            {
                ["id"] = send.Images[index].AssetId, ["kind"] = "image", ["name"] = $"Image {index + 1}",
                ["mediaType"] = send.Images[index].MediaType, ["size"] = 0, ["downloadUrl"] = send.Images[index].Url,
            });
        // The parts decide what is attached and in which order; the client only told us what to call it.
        foreach (var part in send.Input ?? [])
        {
            if (!string.Equals(part.Type, "attachment", StringComparison.OrdinalIgnoreCase)
                || string.IsNullOrWhiteSpace(part.AttachmentId)) continue;
            var known = send.Attachments.FirstOrDefault(item => item.Id == part.AttachmentId);
            shown.Add(new JsonObject
            {
                ["id"] = part.AttachmentId,
                ["kind"] = known?.Kind == "image" ? "image" : "file",
                ["name"] = string.IsNullOrWhiteSpace(known?.Name) ? "Attachment" : known.Name,
                ["mediaType"] = known?.MediaType ?? "application/octet-stream",
                ["size"] = known?.Size ?? 0,
                ["downloadUrl"] = $"/ai-session/input-attachments/{Uri.EscapeDataString(part.AttachmentId)}",
            });
        }
        return new JsonArray(shown.ToArray());
    }

    private static string? Text(JsonObject item, string key)
        => item[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}

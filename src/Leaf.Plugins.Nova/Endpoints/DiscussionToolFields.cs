using System.Globalization;
using System.Net.Http.Headers;
using Microsoft.AspNetCore.Http;

namespace Leaf.Plugins.Nova.Endpoints;

public static partial class DiscussionEndpoints
{
    private const int ToolFieldPreviewLimit = 32 * 1024;

    internal static async Task<IResult> GetToolFieldAsync(
        string id, string recordId, string field, HttpContext ctx, DiscussionStore store, RedComputeClient redCompute)
    {
        ctx.Response.Headers.CacheControl = "private, no-store";
        ctx.Response.Headers.XContentTypeOptions = "nosniff";

        var discussion = await store.GetAsync(id, ctx.RequestAborted);
        if (discussion is null) return NotFound();
        if (!DiscussionAccessPolicy.CanRead(discussion, ctx)) return AccessDenied(discussion);
        if (string.IsNullOrWhiteSpace(discussion.SessionId))
            return Results.NotFound(new { error = "session_not_found" });
        if (!long.TryParse(recordId, NumberStyles.None, CultureInfo.InvariantCulture, out var record) || record <= 0)
            return HistoryError(400, "invalid_record_id", "A positive record id is required");
        if (field is not ("arguments" or "result")) return NotFound();

        var epochs = ctx.Request.Query["epoch"];
        if (epochs.Count != 1 || epochs[0] is not { Length: > 0 and <= 512 } epoch || string.IsNullOrWhiteSpace(epoch))
            return HistoryError(400, "invalid_epoch", "One current transcript epoch is required");

        var downloads = ctx.Request.Query["download"];
        var download = downloads.Count == 1 && downloads[0] == "true";
        if (downloads.Count > 1 || (downloads.Count == 1 && downloads[0] is not ("true" or "false")))
            return HistoryError(400, "invalid_download", "download must be true or false");

        var rangeHeader = ctx.Request.Headers.Range.ToString();
        RangeItemHeaderValue? range = null;
        if (download)
        {
            if (rangeHeader.Length > 0)
                return HistoryError(416, "invalid_range", "Downloads cannot specify a byte range");
        }
        else if (RangeHeaderValue.TryParse(rangeHeader, out var parsed)
            && string.Equals(parsed.Unit, "bytes", StringComparison.OrdinalIgnoreCase) && parsed.Ranges.Count == 1
            && parsed.Ranges.Single() is { From: >= 0, To: { } to } closed
            && to >= closed.From.Value && to - closed.From.Value < ToolFieldPreviewLimit)
        {
            range = closed;
        }
        else
        {
            return HistoryError(416, "invalid_range", "One closed byte range of at most 32 KiB is required");
        }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
        timeout.CancelAfter(download ? TimeSpan.FromMinutes(5) : TimeSpan.FromSeconds(30));
        var ct = timeout.Token;
        try
        {
            using var upstream = await redCompute.OpenToolFieldAsync(discussion.SessionId, record, field, epoch,
                range is null ? null : $"bytes={range}", download, ct);
            var status = (int)upstream.StatusCode;
            var headers = upstream.Content.Headers;

            if (status is >= 400 and < 600)
            {
                await upstream.Content.LoadIntoBufferAsync(ToolFieldPreviewLimit, ct);
                var error = await upstream.Content.ReadAsByteArrayAsync(ct);
                if (headers.ContentRange is { } errorRange)
                    ctx.Response.Headers.ContentRange = errorRange.ToString();
                ctx.Response.StatusCode = status;
                var mediaType = headers.ContentType?.MediaType;
                return Results.Bytes(error, mediaType is "application/json" or "application/problem+json"
                    ? headers.ContentType!.ToString() : "text/plain; charset=utf-8");
            }

            if (headers.ContentEncoding.Any(encoding => encoding != "identity") || status != (download ? 200 : 206))
                return InvalidToolFieldResponse();

            if (download)
            {
                ctx.Response.ContentType = "text/plain; charset=utf-8";
                ctx.Response.ContentLength = headers.ContentLength;
                ctx.Response.Headers.ContentDisposition = $"attachment; filename=tool-{field}.txt";
                if (upstream.Headers.ETag is { } downloadTag) ctx.Response.Headers.ETag = downloadTag.ToString();
                await upstream.Content.CopyToAsync(ctx.Response.Body, ct);
                return Results.Empty;
            }

            if (headers.ContentRange is not { Unit: "bytes", From: { } from, To: { } end, Length: { } length } served
                || from != range!.From || length <= from || end != Math.Min(range.To!.Value, length - 1))
                return InvalidToolFieldResponse();

            var expectedBytes = (int)(end - from + 1);
            if (headers.ContentLength is { } declared && declared != expectedBytes)
                return InvalidToolFieldResponse();

            // Validate the complete ranged response within its admitted budget before sending headers.
            var buffer = new byte[expectedBytes + 1];
            await using var input = await upstream.Content.ReadAsStreamAsync(ct);
            if (await input.ReadAtLeastAsync(buffer, buffer.Length, false, ct) != expectedBytes)
                return InvalidToolFieldResponse();

            ctx.Response.StatusCode = 206;
            ctx.Response.Headers.ContentRange = served.ToString();
            ctx.Response.Headers.AcceptRanges = "bytes";
            if (upstream.Headers.ETag is { } etag) ctx.Response.Headers.ETag = etag.ToString();
            return Results.Bytes(buffer.AsMemory(0, expectedBytes), "text/plain; charset=utf-8");
        }
        catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConfigurationLimitExceeded)
        {
            return InvalidToolFieldResponse();
        }
        catch (Exception ex) when (!ctx.RequestAborted.IsCancellationRequested && !ctx.Response.HasStarted
            && ex is HttpRequestException or IOException or OperationCanceledException)
        {
            ctx.Response.ContentLength = null;
            ctx.Response.Headers.Remove("Content-Disposition");
            return HistoryError(503, "redcompute_unavailable", "The tool field service is temporarily unavailable");
        }
    }

    private static IResult InvalidToolFieldResponse() =>
        HistoryError(502, "invalid_tool_field_response", "RedCompute returned an invalid tool field response");
}

using System.Net.Http.Headers;
using Microsoft.AspNetCore.Http;

namespace Leaf.Plugins.Nova;

/// <summary>Same-origin access to the optional local avatar renderer.</summary>
public sealed class VoiceVisualRenderer : IDisposable
{
    private readonly Uri? _baseUri = ParseAddress(Environment.GetEnvironmentVariable("NOVA_VOICE_VISUAL_RENDERER"));
    private readonly HttpClient _client = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        ConnectTimeout = TimeSpan.FromSeconds(2)
    }) { Timeout = Timeout.InfiniteTimeSpan };

    internal static Uri? ParseAddress(string? value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttp
        && uri.Host == "127.0.0.1"
        && string.IsNullOrEmpty(uri.UserInfo)
        && uri.AbsolutePath == "/"
        && string.IsNullOrEmpty(uri.Query)
        && string.IsNullOrEmpty(uri.Fragment) ? uri : null;

    internal async Task<IResult> OptionsAsync(CancellationToken ct)
    {
        if (_baseUri is null) return Results.Json(new { modes = Array.Empty<string>() });
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            using var response = await _client.GetAsync(new Uri(_baseUri, "options"),
                HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength is > 4096)
                return Results.Json(new { modes = Array.Empty<string>() });
            using var body = await response.Content.ReadAsStreamAsync(timeout.Token);
            var bytes = new byte[4097];
            await body.ReadExactlyAsync(bytes.AsMemory(0, (int)(response.Content.Headers.ContentLength ?? 0)), timeout.Token);
            var count = (int)(response.Content.Headers.ContentLength ?? 0);
            if (count == 0)
                for (int next; count < bytes.Length && (next = await body.ReadAsync(bytes.AsMemory(count), timeout.Token)) > 0;)
                    count += next;
            if (count > 4096) return Results.Json(new { modes = Array.Empty<string>() });
            using var json = System.Text.Json.JsonDocument.Parse(bytes.AsMemory(0, count));
            var modes = json.RootElement.GetProperty("modes").EnumerateArray()
                .Where(mode => mode.ValueKind == System.Text.Json.JsonValueKind.String)
                .Select(mode => mode.GetString())
                .Where(mode => mode is "liveportrait" or "locavatar").Distinct().ToArray();
            var preparableModes = json.RootElement.TryGetProperty("preparableModes", out var preparable)
                && preparable.ValueKind == System.Text.Json.JsonValueKind.Array
                && preparable.EnumerateArray().Any(mode => mode.ValueKind == System.Text.Json.JsonValueKind.String
                    && mode.GetString() == "locavatar")
                ? new[] { "locavatar" } : Array.Empty<string>();
            return Results.Json(new { modes, preparableModes });
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException
            or System.Text.Json.JsonException or InvalidOperationException or IOException or KeyNotFoundException)
        {
            return Results.Json(new { modes = Array.Empty<string>() });
        }
    }

    internal async Task ProxyAsync(HttpContext ctx, string voiceSessionId, string action, CancellationToken retired)
    {
        if (_baseUri is null) { ctx.Response.StatusCode = StatusCodes.Status503ServiceUnavailable; return; }
        using var call = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted, retired);
        using var connect = CancellationTokenSource.CreateLinkedTokenSource(call.Token);
        connect.CancelAfter(TimeSpan.FromSeconds(action == "frames" ? 6 : 15));
        var leg = Uri.EscapeDataString(voiceSessionId);
        var relative = action == "close" ? $"calls/{leg}" : $"calls/{leg}/{action}";
        using var request = new HttpRequestMessage(new HttpMethod(ctx.Request.Method), new Uri(_baseUri, relative));
        if (ctx.Request.ContentLength is > 0)
        {
            // The bounded body is already authenticated and validated by the route.
            request.Content = new StreamContent(ctx.Request.Body);
            request.Content.Headers.ContentLength = ctx.Request.ContentLength;
            request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(ctx.Request.ContentType!);
        }
        try
        {
            using var response = await _client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, connect.Token);
            ctx.Response.StatusCode = (int)response.StatusCode;
            ctx.Response.ContentType = response.Content.Headers.ContentType?.ToString();
            if (action != "frames" || !response.IsSuccessStatusCode)
            {
                await response.Content.CopyToAsync(ctx.Response.Body, call.Token);
                return;
            }
            ctx.Response.Headers["X-Accel-Buffering"] = "no";
            await using var frames = await response.Content.ReadAsStreamAsync(call.Token);
            var buffer = new byte[32 * 1024];
            for (int count; (count = await frames.ReadAsync(buffer, call.Token)) > 0;)
            {
                await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, count), call.Token);
                await ctx.Response.Body.FlushAsync(call.Token);
            }
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or IOException)
        {
            if (ctx.Response.HasStarted) ctx.Abort();
            else if (!ctx.RequestAborted.IsCancellationRequested)
                ctx.Response.StatusCode = retired.IsCancellationRequested ? StatusCodes.Status404NotFound : StatusCodes.Status503ServiceUnavailable;
        }
    }

    public void Dispose() => _client.Dispose();
}
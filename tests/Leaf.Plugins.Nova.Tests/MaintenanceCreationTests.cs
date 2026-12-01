using System.Net;
using System.Net.Sockets;
using System.Text;
using Leaf.Plugins.Nova;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class MaintenanceCreationTests
{
    [Fact]
    public async Task Specific_503_refusal_survives_creation_with_local_draft_guidance()
    {
        var client = new RedComputeClient(new Gateway(HttpStatusCode.ServiceUnavailable,
            "{\"error\":\"maintenance_draining\",\"message\":\"raw upstream message\"}"));
        var failure = await Assert.ThrowsAsync<ComputeMaintenanceException>(() => client.CreateSessionAsync(new(), null!));
        Assert.Contains("Not sent", failure.Message);
        Assert.Contains("this device", failure.Message);
        Assert.DoesNotContain("raw upstream", failure.Message);
    }

    [Theory]
    [InlineData(503, "{\"error\":\"provider_unavailable\"}")]
    [InlineData(503, "not json")]
    [InlineData(403, "{\"error\":\"maintenance_draining\"}")]
    public async Task Other_failures_are_not_misclassified_as_maintenance(int status, string body)
    {
        var client = new RedComputeClient(new Gateway((HttpStatusCode)status, body));
        Assert.Null(await client.CreateSessionAsync(new(), null!));
    }

    [Fact]
    public async Task Success_keeps_session_contract_and_status_read_uses_gateway()
    {
        var gateway = new Gateway(HttpStatusCode.OK, "{\"id\":\"session-a\"}");
        var client = new RedComputeClient(gateway);
        Assert.Equal("session-a", await client.CreateSessionAsync(new(), null!));
        var status = await client.GetMaintenanceStatusAsync();
        Assert.Equal("/maintenance/status", gateway.Path);
        Assert.Equal(200, status.StatusCode);
    }

    [Theory]
    [InlineData("refused")]
    [InlineData("reset")]
    [InlineData("timeout")]
    public async Task Unreachable_compute_reads_as_503_compute_unavailable(string failure)
    {
        var client = new RedComputeClient(new FailingGateway(failure switch
        {
            "refused" => new HttpRequestException("Connection refused",
                new SocketException((int)SocketError.ConnectionRefused)),
            "reset" => new IOException("Connection reset",
                new SocketException((int)SocketError.ConnectionReset)),
            _ => new TaskCanceledException("Timed out", new TimeoutException()),
        }));
        using var caller = new CancellationTokenSource();
        var status = await client.GetMaintenanceStatusAsync(caller.Token);
        Assert.Equal(503, status.StatusCode);
        Assert.Equal("application/json", status.ContentType);
        Assert.Equal("{\"error\":\"compute_unavailable\"}", status.Content);
    }

    [Fact]
    public async Task Caller_cancellation_of_the_status_read_stays_a_cancellation()
    {
        using var caller = new CancellationTokenSource();
        caller.Cancel();
        var client = new RedComputeClient(new FailingGateway(new TaskCanceledException()));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => client.GetMaintenanceStatusAsync(caller.Token));
    }

    [Theory]
    [InlineData(200, "{\"state\":\"idle\"}")]
    [InlineData(503, "{\"error\":\"provider_unavailable\"}")]
    public async Task Status_answers_from_compute_pass_through_unchanged(int code, string body)
    {
        var client = new RedComputeClient(new Gateway((HttpStatusCode)code, body));
        var status = await client.GetMaintenanceStatusAsync();
        Assert.Equal(code, status.StatusCode);
        Assert.Equal(body, status.Content);
        Assert.Equal("application/json; charset=utf-8", status.ContentType);
    }

    private sealed class FailingGateway(Exception failure) : IComputeGateway
    {
        public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
            => Task.FromException<HttpResponseMessage>(failure);
    }

    private sealed class Gateway(HttpStatusCode status, string body) : IComputeGateway
    {
        public string? Path { get; private set; }
        public Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            ComputeProvenance? provenance = null, CancellationToken ct = default)
        {
            Path = request.RequestUri?.OriginalString;
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }
}

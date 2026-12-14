using Leaf.Plugins.Nova;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

/// <summary>Nova's app switcher line: how many of the person's discussions are thinking.</summary>
public sealed class NovaAppStatusTests
{
    private const string Laurent = "11111111-1111-1111-1111-111111111111";
    private const string Kev = "22222222-2222-2222-2222-222222222222";

    [Fact]
    public async Task Counts_the_thinking_discussions_the_person_can_read()
    {
        var status = Provider(
            Thinking(Laurent),
            Thinking(Laurent),
            Thinking(Kev),
            Thinking(ownerId: null),          // unowned: the installation owner's
            Thinking("local-user"));          // local: the installation owner's

        var laurent = await status.GetAsync(new PluginAppStatusRequest(Laurent), default);
        var kev = await status.GetAsync(new PluginAppStatusRequest(Kev), default);

        Assert.Equal(new PluginAppStatus("4 working", PluginAppStatusTone.Active), laurent);
        Assert.Equal(new PluginAppStatus("1 working", PluginAppStatusTone.Active), kev);
    }

    [Fact]
    public async Task Says_nothing_when_no_discussion_is_thinking()
    {
        Assert.Null(await Provider().GetAsync(new PluginAppStatusRequest(Laurent), default));
        Assert.Null(await Provider(Thinking(Kev)).GetAsync(new PluginAppStatusRequest(Laurent), default));
    }

    [Fact]
    public void A_confidential_discussion_counts_only_for_its_explicit_owner()
    {
        var confidential = Thinking(Laurent) with { Confidential = true };
        Assert.True(NovaAppStatus.Visible(confidential, Laurent, Laurent));
        Assert.False(NovaAppStatus.Visible(confidential, "local-user", Laurent));
        Assert.False(NovaAppStatus.Visible(confidential, Kev, Laurent));
    }

    [Fact]
    public async Task Reads_thinking_discussions_once_per_request()
    {
        var reads = 0;
        var status = new NovaAppStatus(
            _ => { reads++; return Task.FromResult<IReadOnlyList<DiscussionRead>>([Thinking(Laurent)]); },
            _ => Task.FromResult<string?>(Laurent));
        await status.GetAsync(new PluginAppStatusRequest(Laurent), default);
        Assert.Equal(1, reads);
    }

    [Fact]
    public void Manifest_declares_the_kernel_app_status_extension()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root != null && !File.Exists(Path.Combine(root.FullName, "plugin.json"))) root = root.Parent;
        var manifest = PluginManifest.Load(Path.Combine(root!.FullName, "plugin.json"));
        var extension = Assert.Single(manifest.Backend!.Extensions, item => item.Id == NovaAppStatus.ExtensionId);
        Assert.Equal("kernel", extension.Target);
        Assert.Equal("app-status", extension.Slot);
        Assert.Equal(PluginExtensionContracts.AppStatusV1, extension.Contract);
    }

    [Fact]
    public void Start_keeps_Nova_running_when_the_kernel_cannot_take_an_app_status()
    {
        using var status = new NovaAppStatus(
            _ => Task.FromResult<IReadOnlyList<DiscussionRead>>([]), _ => Task.FromResult<string?>(null),
            new ExtensionsWithoutAppStatus());
        status.Start();
    }

    /// <summary>An extensions service compiled before RegisterAppStatusProvider existed.</summary>
    private sealed class ExtensionsWithoutAppStatus : IPluginExtensions
    {
        public IDisposable RegisterContextProvider(string extensionId,
            Func<PluginContextRequest, CancellationToken, Task<PluginContextFragment?>> provider) => throw new NotImplementedException();
        public IDisposable RegisterEventProjector(string extensionId, string eventType,
            Func<PluginEvent, CancellationToken, Task<PluginLiveEventProjection?>> projector) => throw new NotImplementedException();
        public Task<IReadOnlyList<PluginContextFragment>> CollectContextAsync(string slotId,
            PluginContextRequest request, CancellationToken ct = default) => throw new NotImplementedException();
        public IDisposable SubscribeLiveEvents(string slotId,
            Func<PluginLiveEventProjection, CancellationToken, Task> handler) => throw new NotImplementedException();
    }

    private static NovaAppStatus Provider(params DiscussionRead[] thinking)
        => new(_ => Task.FromResult<IReadOnlyList<DiscussionRead>>(thinking), _ => Task.FromResult<string?>(Laurent));

    private static DiscussionRead Thinking(string? ownerId)
        => new(Guid.NewGuid().ToString("N"), "t", null, DiscussionStatus.Thinking,
            DateTime.UtcNow, DateTime.UtcNow, 1, null, ownerId, Guid.NewGuid(), Guid.NewGuid().ToString());
}

using System.Runtime.CompilerServices;
using Leaf.Sdk.Services;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Nova's line in the app switcher (leaf.app-status/1): "2 working" while discussions the person can
/// read are thinking, nothing otherwise. One indexed query: the discussions whose stored status is
/// thinking, the same field the discussion list's indicator reads.
/// </summary>
public sealed class NovaAppStatus(
    Func<CancellationToken, Task<IReadOnlyList<DiscussionRead>>> listThinking,
    Func<CancellationToken, Task<string?>> installationOwner,
    IPluginExtensions? extensions = null,
    ILogger<NovaAppStatus>? logger = null) : IDisposable
{
    /// <summary>The backend extension id in plugin.json (target kernel, slot app-status).</summary>
    public const string ExtensionId = "app-status";

    private IDisposable? _registration;

    public NovaAppStatus(DiscussionStore store, InstallationOwner owner, IPluginExtensions extensions,
        ILogger<NovaAppStatus>? logger = null)
        : this(async ct => await store.ListByStatusAsync(DiscussionStatus.Thinking, ct: ct),
            owner.ResolveAsync, extensions, logger)
    {
    }

    /// <summary>
    /// Registers with the kernel. A kernel before KernelApi 0.1.24 has no app-status slot: Nova then
    /// runs without a status line.
    /// </summary>
    public void Start()
    {
        if (_registration != null || extensions == null) return;
        try
        {
            _registration = Register(extensions);
        }
        catch (Exception ex) when (ex is MissingMethodException or TypeLoadException or NotSupportedException)
        {
            logger?.LogInformation("This kernel has no app status slot; Nova shows no status in the app switcher ({Error})",
                ex.GetType().Name);
        }
    }

    // Only this method names the 0.1.24 SDK surface, so an older kernel fails here, where Start catches it.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private IDisposable Register(IPluginExtensions target)
        => target.RegisterAppStatusProvider(ExtensionId, GetAsync);

    public async Task<PluginAppStatus?> GetAsync(PluginAppStatusRequest request, CancellationToken ct)
    {
        var thinking = await listThinking(ct);
        if (thinking.Count == 0) return null;
        var owner = await installationOwner(ct);
        return Describe(thinking.Count(discussion => Visible(discussion, request.OwnerUserId, owner)));
    }

    /// <summary>
    /// Whether the discussion list shows this discussion to the person: the owner rule, and a
    /// confidential discussion only to its explicit human owner.
    /// </summary>
    internal static bool Visible(DiscussionRead discussion, string userId, string? installationOwnerId)
    {
        if (!OwnerScope.CanAccess(discussion.OwnerId, userId, installationOwnerId)) return false;
        if (!discussion.Confidential) return true;
        return !OwnerScope.IsLocalUser(userId)
            && string.Equals(discussion.OwnerId, userId, StringComparison.OrdinalIgnoreCase);
    }

    internal static PluginAppStatus? Describe(int working)
        => working > 0 ? new PluginAppStatus($"{working} working", PluginAppStatusTone.Active) : null;

    public void Dispose()
    {
        _registration?.Dispose();
        _registration = null;
    }
}

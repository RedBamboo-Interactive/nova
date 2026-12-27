using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class DiscordServiceRegistrationTests
{
    [Fact]
    public void External_conversation_services_resolve_with_the_plugin_keyed_entity_store()
    {
        var plugin = new NovaAppPlugin();
        var services = new ServiceCollection();
        plugin.ConfigureServices(services, new PluginContext
        {
            Manifest = plugin.Manifest,
            PluginDirectory = AppContext.BaseDirectory,
            DevMode = true,
        });

        services.AddLogging();
        services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, new NoIoEntityStore());
        // The kernel registers both for every plugin; the public self-context needs them.
        services.AddKeyedSingleton<IRecordStreams>(NovaAppPlugin.PluginId, new NoIoRecordStreams());
        services.AddSingleton<IAgentWorkspacePathResolver>(new NoIoWorkspacePaths());
        services.AddSingleton<IAgentScratchSpace>(new NoIoScratchSpace());
        // Provided by cap-sentinel, which Nova's manifest requires.
        services.AddSingleton<IUntrustedContentReview>(new NoIoSentinel());
        services.AddSingleton(Uninitialized<RedComputeClient>());
        services.AddSingleton(Uninitialized<AgentDirectory>());
        services.AddSingleton(Uninitialized<MessagePipeline>());

        var provider = services.BuildServiceProvider();

        Assert.NotNull(provider.GetRequiredService<DiscordPromptInjectionVerifier>());
        var external = provider.GetRequiredService<ExternalAgentConversationProvider>();
        Assert.Same(external, provider.GetRequiredService<IExternalAgentConversationProvider>());
    }

    [Fact]
    public void External_conversation_services_resolve_without_cap_sentinel_installed()
    {
        var plugin = new NovaAppPlugin();
        var services = new ServiceCollection();
        plugin.ConfigureServices(services, new PluginContext
        {
            Manifest = plugin.Manifest,
            PluginDirectory = AppContext.BaseDirectory,
            DevMode = true,
        });

        services.AddLogging();
        services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, new NoIoEntityStore());
        // The kernel registers both for every plugin; the public self-context needs them.
        services.AddKeyedSingleton<IRecordStreams>(NovaAppPlugin.PluginId, new NoIoRecordStreams());
        services.AddSingleton<IAgentWorkspacePathResolver>(new NoIoWorkspacePaths());
        services.AddSingleton<IAgentScratchSpace>(new NoIoScratchSpace());
        services.AddSingleton(Uninitialized<RedComputeClient>());
        services.AddSingleton(Uninitialized<AgentDirectory>());
        services.AddSingleton(Uninitialized<MessagePipeline>());

        var provider = services.BuildServiceProvider();

        Assert.Null(provider.GetService<IUntrustedContentReview>());
        Assert.NotNull(provider.GetRequiredService<DiscordPromptInjectionVerifier>());
        Assert.NotNull(provider.GetRequiredService<ExternalAgentConversationProvider>());
    }

    // 2026-11-25: the archive lifecycle asked for an unkeyed IEntityStore, which the kernel never
    // registers, and the next in-process restart failed with Leaf down until the tray restarted it.
    [Fact]
    public void Discussion_lifecycle_resolves_with_the_plugin_keyed_entity_store()
    {
        var plugin = new NovaAppPlugin();
        var services = new ServiceCollection();
        plugin.ConfigureServices(services, new PluginContext
        {
            Manifest = plugin.Manifest,
            PluginDirectory = AppContext.BaseDirectory,
            DevMode = true,
        });

        services.AddLogging();
        services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, new NoIoEntityStore());
        services.AddSingleton(Uninitialized<DiscussionStore>());
        services.AddSingleton(Uninitialized<RedComputeClient>());
        services.AddSingleton(Uninitialized<AgentDirectory>());

        var provider = services.BuildServiceProvider();

        Assert.NotNull(provider.GetRequiredService<DiscussionLifecycle>());
    }

    [Fact]
    public void Voice_settings_and_call_service_resolve_with_kernel_keyed_services()
    {
        var plugin = new NovaAppPlugin();
        var services = new ServiceCollection();
        plugin.ConfigureServices(services, new PluginContext
        {
            Manifest = plugin.Manifest,
            PluginDirectory = AppContext.BaseDirectory,
            DevMode = true,
        });

        services.AddLogging();
        services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, new NoIoEntityStore());
        services.AddKeyedSingleton<IRecordStreams>(NovaAppPlugin.PluginId, new NoIoRecordStreams());
        services.AddKeyedSingleton<IPluginEvents>(NovaAppPlugin.PluginId,
            CallbackDeliveryTests.Proxy.Create<IPluginEvents>((method, _) => method == "Subscribe" ? new CancellationTokenSource() : throw new NotSupportedException()));
        services.AddSingleton(Uninitialized<DiscussionStore>());
        services.AddSingleton(Uninitialized<RedComputeClient>());
        services.AddSingleton(Uninitialized<EventInjector>());
        services.AddSingleton(Uninitialized<MessagePipeline>());

        using var provider = services.BuildServiceProvider();
        Assert.Same(provider.GetRequiredService<VoiceSettingsStore>(), provider.GetRequiredService<VoiceSettingsStore>());
        Assert.NotNull(provider.GetRequiredService<VoiceSessionService>());
    }

    // The loop that sends messages waiting for an update asks for the message pipeline, and the pipeline
    // for the discussion activity: both must resolve with what the kernel registers, keyed where it is keyed.
    [Fact]
    public void Message_pipeline_and_its_waiting_message_loop_resolve_with_kernel_keyed_services()
    {
        var plugin = new NovaAppPlugin();
        var services = new ServiceCollection();
        plugin.ConfigureServices(services, new PluginContext
        {
            Manifest = plugin.Manifest,
            PluginDirectory = AppContext.BaseDirectory,
            DevMode = true,
        });

        services.AddLogging();
        services.AddKeyedSingleton<IEntityStore>(NovaAppPlugin.PluginId, new NoIoEntityStore());
        services.AddKeyedSingleton<IRecordStreams>(NovaAppPlugin.PluginId, new NoIoRecordStreams());
        services.AddKeyedSingleton(NovaAppPlugin.PluginId, Kernel<IPluginEvents>());
        services.AddKeyedSingleton(NovaAppPlugin.PluginId, Kernel<IPluginExtensions>());
        services.AddSingleton(Kernel<IDiscussions>());
        services.AddSingleton(Kernel<IAssets>());
        services.AddSingleton(Kernel<IComputeGateway>());
        services.AddSingleton<IAgentWorkspacePathResolver>(new NoIoWorkspacePaths());
        services.AddSingleton<IAgentScratchSpace>(new NoIoScratchSpace());

        using var provider = services.BuildServiceProvider();

        Assert.NotNull(provider.GetRequiredService<OrchestrationSweeper>());
        Assert.NotNull(provider.GetRequiredService<MessagePipeline>());
        Assert.NotNull(provider.GetRequiredService<EventInjector>().PersonMessages);
    }

    private static T Kernel<T>() where T : class
        => CallbackDeliveryTests.Proxy.Create<T>((method, _) => method.StartsWith("Subscribe", StringComparison.Ordinal)
            || method.StartsWith("Contribute", StringComparison.Ordinal) || method.StartsWith("Register", StringComparison.Ordinal)
                ? new CancellationTokenSource() : throw new NotSupportedException(method));

    [Fact]
    public void Nova_treats_sentinel_as_optional_and_needs_the_kernel_api_that_declares_it()
    {
        var manifest = new NovaAppPlugin().Manifest;

        // A missing, disabled or incompatible cap-sentinel must not disable Nova, and with it
        // leaf-discord and leaf-commons, which require nova.
        Assert.DoesNotContain("sentinel", manifest.Requires);
        // Nova references IUntrustedContentReview (kernel API 0.1.2) and reviews Leaf Community
        // images with UntrustedContentReviewRequest.Images and ImagesReviewed (0.1.4). Its
        // frontend uses the Leaf context menu exports (0.1.7). It reads
        // UntrustedContentReviewResult.ReviewedFrames to show the model video frames (0.1.8). It
        // records who started each job with ComputeProvenance.Cause (0.1.9). It marks a rewound
        // conversation's records with IDiscussions.MarkRolledBackAsync (0.1.11).
        // Nova reads the effective Agent skill selection with IAgentSkillSelectionReader (0.1.21).
        // The room picker requires the optional one-off room address transport contract.
        Assert.Equal("^0.1.25", manifest.KernelApi);
        Assert.True(KernelApi.Satisfies(manifest.KernelApi));
        Assert.False(SemverRange.Satisfies("0.1.24", manifest.KernelApi));
        Assert.True(SemverRange.Satisfies("0.1.25", manifest.KernelApi));
        Assert.False(SemverRange.Satisfies("0.1.21", manifest.KernelApi));
    }

    private static T Uninitialized<T>() where T : class
        => (T)RuntimeHelpers.GetUninitializedObject(typeof(T));

    private sealed class NoIoSentinel : IUntrustedContentReview
    {
        public Task<UntrustedContentReviewResult> ReviewAsync(
            UntrustedContentReviewRequest request, CancellationToken ct = default)
            => throw new NotSupportedException();

        public UntrustedContentScreening Screen(
            string content, UntrustedContentFormat format = UntrustedContentFormat.Text,
            string? ownerDisplayName = null)
            => throw new NotSupportedException();
    }

    private sealed class NoIoRecordStreams : IRecordStreams
    {
        public Task AppendAsync(string stream, JsonObject data, Guid? entityId = null, string? userId = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<IReadOnlyList<LeafRecord>> QueryAsync(string stream, RecordQuery? query = null,
            CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed class NoIoWorkspacePaths : IAgentWorkspacePathResolver
    {
        public Task<string?> ResolveAsync(Guid agentId, CancellationToken ct = default)
            => throw new NotSupportedException();
    }

    private sealed class NoIoScratchSpace : IAgentScratchSpace
    {
        public AgentScratchAllocation PrepareExecution(string owner, string executionKey)
            => throw new NotSupportedException();
    }

    private sealed class NoIoEntityStore : IEntityStore
    {
        public Task<LeafEntity?> GetAsync(Guid id, CancellationToken ct = default)
            => throw new NotSupportedException();
        public Task<LeafEntity?> GetBySlugAsync(string slug, CancellationToken ct = default)
            => throw new NotSupportedException();
        public Task<IReadOnlyList<LeafEntity>> QueryAsync(EntityQuery query, CancellationToken ct = default)
            => throw new NotSupportedException();
        public Task<LeafEntity> CreateAsync(string typeSlug, string name, JsonObject? data = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> UpsertBySlugAsync(string typeSlug, string slug, string name,
            JsonObject? data = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> PatchAsync(Guid id, JsonObject dataPatch, string? name = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<LeafEntity> ReplaceDataAsync(Guid id, JsonObject data, string? name = null,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task DeleteAsync(Guid id, CancellationToken ct = default)
            => throw new NotSupportedException();
    }
}

using System.Reflection;
using Leaf.Plugins.Nova.Endpoints;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Nova-the-APP as a Leaf plugin: the chat/discussion UI and its glue endpoints
/// (send, delegate, ask, callbacks, and journal). Nova-the-AGENT —
/// the agent entity, workspace VFS mount, and memory are kernel capabilities. This
/// plugin contributes Nova-specific defaults without owning those primitives.
/// </summary>
public sealed class NovaAppPlugin : ILeafPlugin
{
    public const string PluginId = "nova";

    public PluginManifest Manifest { get; } = LoadManifest();

    private static PluginManifest LoadManifest()
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("plugin.json")
            ?? throw new InvalidOperationException("Embedded plugin.json is missing");
        using var reader = new StreamReader(stream);
        return PluginManifest.Parse(reader.ReadToEnd());
    }

    public void ConfigureServices(IServiceCollection services, PluginContext ctx)
    {
        services.AddSingleton<IAgentTemplateProvider, NovaAgentTemplateProvider>();
        services.AddSingleton<IAgentWelcomeProvider>(sp =>
            new NovaAgentWelcomeProvider(
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<AgentWorkspaces>(),
                sp.GetRequiredService<MessagePipeline>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<ILogger<NovaAgentWelcomeProvider>>(),
                sp.GetRequiredService<HeartbeatService>()));
        services.AddSingleton<RedComputeClient>();
        services.AddSingleton(sp => new DiscussionGrouping(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredKeyedService<IRecordStreams>(PluginId),
            sp.GetRequiredService<AgentDirectory>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<IDiscussions>(),
            assets: sp.GetService<IAssets>(),
            logger: sp.GetService<ILogger<DiscussionGrouping>>()));
        services.AddSingleton(sp => new DiscussionSummaries(
            sp.GetRequiredService<DiscussionStore>(), sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredKeyedService<IRecordStreams>(PluginId), sp.GetRequiredService<AgentDirectory>(),
            sp.GetRequiredService<RedComputeClient>(), sp.GetRequiredKeyedService<IPluginEvents>(PluginId),
            sp.GetRequiredService<ILogger<DiscussionSummaries>>(),
            delegations: sp.GetRequiredService<DelegationActivity>()));
        services.AddSingleton<CodeWorktreeClient>();
        services.AddSingleton<IJournalPeers, JournalPeers>();
        services.AddSingleton(sp => new JournalReadModel(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<IDiscussions>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<IAgentWorkspacePathResolver>(),
            sp.GetRequiredService<IJournalPeers>(),
            () => sp.GetRequiredService<AgentDirectory>().NovaAgentId));
        services.AddSingleton(sp =>
            new DiscordPromptInjectionVerifier(
                // Optional: provided by cap-sentinel when installed. Without it every review is
                // the advisory Unavailable verdict and messages are still admitted.
                sp.GetService<IUntrustedContentReview>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<ILogger<DiscordPromptInjectionVerifier>>()));
        services.AddSingleton(sp =>
            new ExternalAgentConversationProvider(
                sp.GetRequiredService<MessagePipeline>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<DiscordPromptInjectionVerifier>(),
                sp.GetRequiredService<ILogger<ExternalAgentConversationProvider>>(),
                // Without Assets, Leaf Community images cannot be read, so such messages are refused.
                sp.GetService<IAssets>(),
                sp.GetRequiredService<PublicSelfContext>()));
        services.AddSingleton(sp =>
            new PublicSelfContext(
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredKeyedService<IRecordStreams>(PluginId),
                sp.GetRequiredService<ILogger<PublicSelfContext>>(),
                sp.GetService<IAssets>(),
                sp.GetRequiredService<AgentWorkspaces>()));
        services.AddSingleton<IExternalAgentConversationProvider>(sp =>
            sp.GetRequiredService<ExternalAgentConversationProvider>());
        services.AddSingleton(sp =>
            new AgentDirectory(
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredKeyedService<IPluginEvents>(PluginId)));
        services.AddSingleton<IEntityDisplayEnricher>(sp =>
            new NovaAgentEntityDisplayEnricher(sp.GetRequiredService<AgentDirectory>()));
        services.AddSingleton(sp =>
            new AgentWorkspaces(
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<IAgentWorkspacePathResolver>()));
        // Content-free nova.agent.activity signals for peripheral displays.
        services.AddSingleton(sp =>
            new AgentActivitySignals(
                sp.GetRequiredKeyedService<IPluginEvents>(PluginId),
                new RedComputeAgentActivityProbe(sp.GetRequiredService<RedComputeClient>()),
                sp.GetRequiredService<ILogger<AgentActivitySignals>>()));
        services.AddSingleton(sp =>
            new DiscussionStore(sp.GetRequiredKeyedService<IEntityStore>(PluginId), sp.GetRequiredService<IDiscussions>(),
                sp.GetRequiredService<AgentActivitySignals>()));
        services.AddSingleton<VoiceBackendForwarder>();
        services.AddSingleton<ConversationUnread>();
        services.AddSingleton(sp => new DelegationActivity(sp.GetRequiredService<IDiscussions>(),
            sp.GetRequiredService<RedComputeClient>(), sp.GetRequiredKeyedService<IEntityStore>(PluginId)));
        services.AddSingleton(sp => new LiveRotationSeeder(
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredKeyedService<IWorkflowAutomations>(PluginId),
            sp.GetRequiredService<ILogger<LiveRotationSeeder>>()));
        services.AddSingleton(sp => new DreamCycleProvisioner(
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredKeyedService<IWorkflowAutomations>(PluginId),
            sp.GetRequiredService<ILogger<DreamCycleProvisioner>>()));
        services.AddSingleton(sp => new ConfidentialSessionBackfill(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<AgentDirectory>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<ILogger<ConfidentialSessionBackfill>>()));
        services.AddSingleton(sp =>
            new EventInjector(
                sp.GetRequiredService<IDiscussions>(),
                sp.GetRequiredKeyedService<IPluginEvents>(PluginId),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<ConversationUnread>(),
                sp.GetRequiredService<AgentActivitySignals>(),
                sp.GetRequiredService<ILogger<EventInjector>>()));
        services.AddSingleton(sp =>
            new LiveEvents(
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<EventInjector>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<InstallationOwner>()));
        services.AddSingleton<DiscussionActivity>();
        services.AddSingleton(sp =>
        {
            var entities = sp.GetRequiredKeyedService<IEntityStore>(PluginId);
            var agents = sp.GetRequiredService<AgentDirectory>();
            return new DiscussionLifecycle(sp.GetRequiredService<DiscussionStore>(), sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<ILogger<DiscussionLifecycle>>(),
                sweepIdentity: (discussion, ct) => ArchiveSweepIdentity.CreateAsync(entities, agents, discussion, ct));
        });
        // Automation action "nova-session" — collected by the kernel after build and
        // dispatched from its AutomationService for entities with that action_type.
        services.AddSingleton(sp =>
            new NovaSessionActionHandler(
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<AgentWorkspaces>(),
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<EventInjector>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<IAgentScratchSpace>()));
        services.AddSingleton<IAutomationActionHandler>(sp =>
            sp.GetRequiredService<NovaSessionActionHandler>());
        services.AddSingleton<IFlowNodeHandler>(sp => new AutomationActionFlowNodeHandler(
            "nova-session",
            new FlowNodeExecutionContract(
                "nova-session/1", FlowNodeEffect.External,
                FlowNodeDeterminism.Nondeterministic, FlowNodeCachePolicy.Never,
                FlowNodeRecoveryPolicy.AtLeastOnce,
                FlowNodeCancellationPolicy.Cooperative, 7_200),
            sp.GetRequiredService<NovaSessionActionHandler>()));
        services.AddSingleton(sp => new DiscordReplyCallbacks(
            sp.GetRequiredKeyedService<IPluginEvents>(PluginId),
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<EventInjector>(),
            sp.GetRequiredService<ILogger<DiscordReplyCallbacks>>(),
            sp.GetRequiredService<InstallationOwner>()));
        services.AddSingleton(sp => new RestartRecovery(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredService<EventInjector>(),
            sp.GetRequiredService<ILogger<RestartRecovery>>()));
        services.AddSingleton(sp => new TransientTurnRecovery(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredService<EventInjector>(),
            sp.GetRequiredService<LiveEvents>(),
            sp.GetRequiredService<ILogger<TransientTurnRecovery>>(),
            sp.GetRequiredKeyedService<IPluginEvents>(PluginId)));
        services.AddSingleton(sp => new ExtensionContributions(
            sp.GetRequiredKeyedService<IPluginExtensions>(PluginId),
            sp.GetRequiredService<LiveEvents>()));
        services.AddSingleton(sp => new NovaAppStatus(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredService<InstallationOwner>(),
            sp.GetRequiredKeyedService<IPluginExtensions>(PluginId),
            sp.GetService<ILogger<NovaAppStatus>>()));
        services.AddSingleton<DeviceResolver>();
        services.AddSingleton<VoiceSettingsStore>();
        services.AddSingleton<VoiceSessionService>();
        services.AddSingleton<VoiceRoomCalls>();
        services.AddSingleton<VoiceVisualRenderer>();
        services.AddSingleton(sp =>
            new ConversationExporter(sp.GetRequiredService<RedComputeClient>(), sp.GetRequiredService<IDiscussions>()));
        services.AddSingleton<IShareEnricher>(sp =>
            new NovaShareEnricher(
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<IDiscussions>(),
                sp.GetRequiredService<IAssets>(),
                sp.GetRequiredService<CardStates>()));
        services.AddSingleton(sp => new LivePoller(
            sp.GetRequiredService<LiveEvents>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<ILogger<LivePoller>>()));
        services.AddSingleton(sp =>
            new HeartbeatService(
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredKeyedService<IWorkflowAutomations>(PluginId),
                sp.GetRequiredService<IDiscussions>(),
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<DiscussionLifecycle>(),
                sp.GetRequiredService<MessagePipeline>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<EventInjector>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<ExtensionContributions>(),
                sp.GetRequiredService<ILogger<HeartbeatService>>(),
                sp.GetRequiredService<LiveRotationSeeder>()));
        // Automation action "heartbeat-tick" — one tick of the per-agent heartbeat.
        services.AddSingleton(sp =>
            new HeartbeatTickHandler(
                sp.GetRequiredService<HeartbeatService>(),
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<EventInjector>()));
        services.AddSingleton<IAutomationActionHandler>(sp =>
            sp.GetRequiredService<HeartbeatTickHandler>());
        services.AddSingleton<IFlowNodeHandler>(sp => new AutomationActionFlowNodeHandler(
            "heartbeat-tick",
            new FlowNodeExecutionContract(
                "heartbeat-tick/1", FlowNodeEffect.External,
                FlowNodeDeterminism.Nondeterministic, FlowNodeCachePolicy.Never,
                FlowNodeRecoveryPolicy.AtLeastOnce,
                FlowNodeCancellationPolicy.Cooperative, 3_600),
            sp.GetRequiredService<HeartbeatTickHandler>()));
        services.AddSingleton(sp =>
            new MessagePipeline(
                sp.GetRequiredService<DiscussionStore>(),
                sp.GetRequiredService<IDiscussions>(),
                sp.GetRequiredKeyedService<IEntityStore>(PluginId),
                sp.GetRequiredService<IAssets>(),
                sp.GetRequiredService<RedComputeClient>(),
                sp.GetRequiredService<AgentDirectory>(),
                sp.GetRequiredService<AgentWorkspaces>(),
                sp.GetRequiredService<IAgentScratchSpace>(),
                sp.GetRequiredService<ExtensionContributions>(),
                sp.GetRequiredService<ConversationUnread>(),
                sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<MessagePipeline>>(),
                sp.GetRequiredService<AgentActivitySignals>(),
                sp.GetRequiredService<EventInjector>(),
                sp.GetRequiredService<ExtensionReadinessContext>(),
                sp.GetRequiredService<InstallationOwner>(),
                sp.GetRequiredService<DiscussionSkillService>(),
                sp.GetRequiredService<CardStates>(),
                sp.GetRequiredService<VoiceSettingsStore>(),
                sp.GetRequiredService<DiscussionActivity>()).ServeWaitingMessages());
        services.AddSingleton(sp => new CardStates(sp.GetRequiredKeyedService<IRecordStreams>(PluginId),
            sp.GetService<Microsoft.Extensions.Logging.ILogger<CardStates>>()));
        services.AddSingleton(sp => new InstallationOwner(sp.GetRequiredKeyedService<IEntityStore>(PluginId)));
        // Soft dependency: kernels before KernelApi 0.1.6 have no extension catalog, and then no line.
        services.AddSingleton(sp =>
        {
            var logger = sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<ExtensionReadinessContext>>();
            return new ExtensionReadinessContext(KernelExtensionCatalog.TryResolve(sp, logger), TimeProvider.System, logger);
        });
        services.AddSingleton<ReactionTriggers>();
        services.AddSingleton(sp => new DiscussionSkillService(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<AgentDirectory>(),
            sp.GetRequiredService<IAgentScratchSpace>(),
            sp.GetRequiredService<EventInjector>(),
            sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<DiscussionSkillService>>(),
            sp.GetService<IAssets>(),
            sp.GetService<IAgentSkillSelectionReader>()));
        services.AddSingleton(sp => new OrchestrationSweeper(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<EventInjector>(),
            sp.GetRequiredService<RedComputeClient>(),
            sp.GetRequiredService<Microsoft.Extensions.Logging.ILogger<OrchestrationSweeper>>(),
            summaries: sp.GetRequiredService<DiscussionSummaries>(),
            events: sp.GetRequiredKeyedService<IPluginEvents>(PluginId),
            waitingMessages: sp.GetRequiredService<MessagePipeline>().DeliverWaitingMessagesAsync));
        services.AddSingleton(sp => new DiscussionMcpService(
            sp.GetRequiredService<DiscussionStore>(),
            sp.GetRequiredKeyedService<IEntityStore>(PluginId),
            sp.GetRequiredService<DiscussionSkillService>()));
    }

    public void MapEndpoints(RouteGroupBuilder group)
    {
        // Discussion responses can contain private conversational state. Keep the
        // whole app surface out of intermediary and browser HTTP caches.
        group.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "private, no-store";
            // The access policy is synchronous: record up front who owns this installation, so it
            // knows whom unowned and local discussions belong to and whom local-user stands for.
            // Required: an unstamped request would fall back to the open rule for those rows.
            await context.HttpContext.RequestServices.GetRequiredService<InstallationOwner>()
                .StampAsync(context.HttpContext);
            try
            {
                return await next(context);
            }
            catch (DiscussionOwnedByApplicationException ex)
                when (!context.HttpContext.Response.HasStarted)
            {
                return DiscussionApplicationOwner.Refusal(ex.Discussion);
            }
        });
        DiscussionEndpoints.Map(group);
        DiscussionGroupingEndpoints.Map(group);
        DiscussionSummaryEndpoints.Map(group);
        DiscussionRollbackEndpoints.Map(group);
        DiscussionSkillEndpoints.Map(group);
        DiscussionMcpEndpoints.Map(group);
        CardEndpoints.Map(group);
        DiscussionJobEndpoints.Map(group);
        JournalEndpoints.Map(group);
        VoiceSessionEndpoints.Map(group);
        VoiceVisualEndpoints.Map(group);
        AskEndpoints.Map(group);
        DelegateEndpoints.Map(group);
        CallbackEndpoints.Map(group);
        AgentEndpoints.Map(group);
        HeartbeatEndpoints.Map(group);
        MiscEndpoints.Map(group);
    }

    public async Task OnStartupAsync(IPluginHost host, CancellationToken ct)
    {
        var store = host.GetRequiredService<IEntityStore>();
        var agents = host.GetRequiredService<AgentDirectory>();

        // The old standalone Nova config duplicated Agent quality/workspace settings.
        // Agent entities and RedLeaf's VFS are now authoritative. Preserve unrelated
        // legacy integration data until its owning extensions migrate it.
        var legacyConfigs = await store.QueryAsync(
            new EntityQuery { TypeSlug = "nova-config", Limit = 10 }, ct);
        foreach (var legacyConfig in legacyConfigs)
        {
            var data = legacyConfig.Data.DeepClone().AsObject();
            var changed = data.Remove("default_quality_mode");
            changed |= data.Remove("workspace_path");
            if (changed)
                await store.ReplaceDataAsync(legacyConfig.Id, data, ct: ct);
        }

        // Discussions another plugin stamped as its own are read-only here; Nova's own
        // stamp must never count as foreign.
        var self = await store.GetBySlugAsync("plugin", PluginId, ct);
        DiscussionApplicationOwner.NovaPluginEntityId = self?.Id;

        // Resolve Nova's agent entity (kernel-seeded). The agent system is kernel-level;
        // the app only needs the id for defaults (new discussions and LIVE timeline).
        var agentEntities = await store.QueryAsync(new EntityQuery { TypeSlug = "agent", Limit = 50 }, ct);
        var nova = agentEntities.FirstOrDefault(a => a.Slug == "nova");
        agents.NovaAgentId = nova?.Id.ToString();
        if (nova is not null)
        {
            try
            {
                await host.GetRequiredService<DreamCycleProvisioner>()
                    .EnsureDefaultAsync(nova, ct);
            }
            catch (Exception ex)
            {
                host.GetRequiredService<ILogger<NovaAppPlugin>>()
                    .LogWarning(ex, "Nova dream-cycle provisioning failed");
            }
        }

        // data.live owns the paired LIVE + Heartbeat lifecycle. The canonical
        // automation owns its schedule and workflow action configuration.
        var heartbeat = host.GetRequiredService<HeartbeatService>();
        var lifetime = host.GetRequiredService<Microsoft.Extensions.Hosting.IHostApplicationLifetime>();
        _ = Task.Run(
            () => heartbeat.RunStartupReconciliationAsync(lifetime.ApplicationStopping),
            CancellationToken.None);

        // Optional extensions attach through generic backend slots. Nova does not
        // know which contributors are installed.
        host.GetRequiredService<ExtensionContributions>().Start();
        // The app switcher's live line: "N working" (kernel app-status slot).
        host.GetRequiredService<NovaAppStatus>().Start();

        // Replies to messages a discussion sent through Leaf Discord come back to it.
        host.GetRequiredService<DiscordReplyCallbacks>().Start(lifetime.ApplicationStopping);

        // Keep the remaining Smart Home poller independent of Presence availability.

        // Ambient LIVE timeline (Spotify/Sonos/Hue). Plugins have no
        // shutdown hook, so the loop binds to ApplicationStopping, not the boot ct.
        var confidentialBackfill = host.GetRequiredService<ConfidentialSessionBackfill>();
        _ = Task.Run(() => confidentialBackfill.RunAsync(lifetime.ApplicationStopping),
            CancellationToken.None);
        // A discussion whose own turn the restart killed: wake it once, after RedCompute is back.
        // Started here so its boot snapshot of `thinking` precedes any client sync.
        var restartRecovery = host.GetRequiredService<RestartRecovery>();
        _ = Task.Run(() => restartRecovery.RunAsync(lifetime.ApplicationStopping), CancellationToken.None);
        // A discussion whose own turn failed on a network or provider blip: wake it with backoff.
        var transientRecovery = host.GetRequiredService<TransientTurnRecovery>();
        _ = Task.Run(() => transientRecovery.RunAsync(lifetime.ApplicationStopping), CancellationToken.None);

        // Events queued before a session existed, whose drain a restart interrupted.
        var injector = host.GetRequiredService<EventInjector>();
        _ = Task.Run(() => injector.DeliverAllPendingAsync(lifetime.ApplicationStopping),
            CancellationToken.None);
        var poller = host.GetRequiredService<LivePoller>();
        _ = Task.Run(() => poller.RunAsync(lifetime.ApplicationStopping), CancellationToken.None);

        // Archive reconciler: finishes archives whose session stop was never confirmed
        // (RedCompute down, restart between intent and finalization).
        var lifecycle = host.GetRequiredService<DiscussionLifecycle>();
        _ = Task.Run(() => lifecycle.RunReconcilerAsync(lifetime.ApplicationStopping), CancellationToken.None);

        // Orchestrated discussions whose quiet window ended: their Heartbeat is told they are idle.
        var orchestration = host.GetRequiredService<OrchestrationSweeper>();
        _ = Task.Run(() => orchestration.RunAsync(lifetime.ApplicationStopping), CancellationToken.None);
    }

}

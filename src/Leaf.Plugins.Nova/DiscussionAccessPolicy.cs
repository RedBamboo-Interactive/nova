using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Confidential discussions are a direct owner/owning-Agent channel. They never
/// inherit the ambient localhost superuser shortcut used by ordinary local data.
/// </summary>
public static class DiscussionAccessPolicy
{
    private const string TokenUseClaim = "token_use";
    private const string ExecutionTokenUse = "execution";
    private const string ExecutionIdentityClaim = "execution_identity";
    private const string LocalDefaultAuthenticationType = "LocalDefault";
    private const string LocalDefaultSubjectId = "local-user";
    private const string NovaAppId = NovaAppPlugin.PluginId;
    private const string NovaRoute = "/apps/nova";

    /// <summary>
    /// The name the kernel gives the browser step of a token minted by an app's shell-hosted surface
    /// away from its own route (RedLeaf <c>ExecutionIdentityEndpoints.ShellServiceStepName</c>). Nova's
    /// shell services (Home, Leaf Voice, anchored panes) stay mounted on every page, so such a step still
    /// means "Nova, at the browser"; the route only records which page sat behind it.
    /// </summary>
    internal const string ShellServiceStepName = "shell-service";

    public static bool CanRead(DiscussionRead discussion, HttpContext context)
    {
        var userId = context.User.FindFirstValue("sub");
        if (!OwnerScope.CanAccess(discussion.OwnerId, userId, InstallationOwner.ForRequest(context)))
            return false;
        if (!discussion.Confidential) return true;
        if (string.IsNullOrWhiteSpace(discussion.OwnerId)
            || string.IsNullOrWhiteSpace(discussion.AgentId))
            return false;

        if (IsExecution(context.User))
            return TryReadExecution(context.User, out var execution)
                && execution is not null
                && (IsOwningAgentExecution(execution, discussion)
                    || (string.Equals(userId, discussion.OwnerId,
                            StringComparison.OrdinalIgnoreCase)
                        && IsOwnerOperatedNovaBrowserExecution(
                            execution, discussion.OwnerId)));

        return IsExplicitHuman(context.User)
            && string.Equals(userId, discussion.OwnerId, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Who may see a discussion's delegation activity: the direct owner/owning-Agent policy, never
    /// ambient local access or another Agent's authority. A confidential parent keeps
    /// <see cref="CanRead"/>'s rule. For any other parent Nova at the browser counts on whatever page
    /// is open: its shell services (Home, Leaf Voice, anchored panes in other apps) mint away from
    /// /apps/nova, and the person sees the same discussion list there.
    /// </summary>
    public static bool CanReadDelegationActivity(DiscussionRead discussion, HttpContext context)
    {
        if (CanRead(discussion with { Confidential = true }, context)) return true;
        if (discussion.Confidential
            || string.IsNullOrWhiteSpace(discussion.OwnerId)
            || string.IsNullOrWhiteSpace(discussion.AgentId))
            return false;

        var userId = context.User.FindFirstValue("sub");
        return OwnerScope.CanAccess(discussion.OwnerId, userId, InstallationOwner.ForRequest(context))
            && string.Equals(userId, discussion.OwnerId, StringComparison.OrdinalIgnoreCase)
            && IsExecution(context.User)
            && TryReadExecution(context.User, out var execution)
            && execution is not null
            && IsOwnerOperatedNovaBrowserExecution(execution, discussion.OwnerId, allowShellService: true);
    }

    public static bool CanManageConfidentiality(DiscussionRead discussion, HttpContext context)
        => CanManageNovaOwnerSettings(discussion.OwnerId, context);

    internal static bool CanManageNovaOwnerSettings(string? ownerId, HttpContext context)
    {
        if (string.IsNullOrWhiteSpace(ownerId)) return false;

        var userId = context.User.FindFirstValue("sub");
        if (!string.Equals(userId, ownerId, StringComparison.OrdinalIgnoreCase))
            return false;

        if (!IsExecution(context.User)) return IsExplicitHuman(context.User);
        if (string.Equals(userId, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase))
            return false;

        return TryReadExecution(context.User, out var execution)
            && execution is not null
            && IsOwnerOperatedNovaBrowserExecution(execution, ownerId);
    }

    internal static bool CanManageDiscussionProjection(DiscussionRead discussion, HttpContext context)
        => CanManageNovaOwnerSettings(discussion.OwnerId, context)
            || IsExecution(context.User) && TryReadExecution(context.User, out var execution) && execution is not null
                && IsOwningAgentExecution(execution, discussion);

    /// <summary>
    /// Whether the request is the install's owner or an administrator: an identity holding the admin
    /// role, never a system subject. The loopback LocalDefault identity counts, because it is only ever
    /// given to a request from this machine, whose user can read these files anyway. An Agent execution
    /// carries its beneficiary as the subject, so one acting for someone else is judged by that person's roles.
    /// </summary>
    public static bool IsInstallOwnerOrAdministrator(ClaimsPrincipal principal)
    {
        var subject = principal.FindFirstValue("sub");
        if (principal.Identity?.IsAuthenticated != true
            || string.IsNullOrWhiteSpace(subject)
            || string.Equals(subject, "system", StringComparison.OrdinalIgnoreCase))
            return false;

        // The local subject means something only on the identity the loopback path builds.
        if (string.Equals(subject, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase)
            && !string.Equals(principal.Identity.AuthenticationType,
                LocalDefaultAuthenticationType, StringComparison.Ordinal))
            return false;

        return principal.FindAll("roles").SelectMany(RoleValues)
            .Any(role => string.Equals(role, "admin", StringComparison.OrdinalIgnoreCase));
    }

    // A JWT splits a JSON array claim into one claim per role; a directly built identity keeps the array whole.
    private static IEnumerable<string> RoleValues(Claim claim)
    {
        if (!claim.Value.StartsWith('[')) return [claim.Value];
        try { return JsonSerializer.Deserialize<string[]>(claim.Value) ?? []; }
        catch (JsonException) { return [claim.Value]; }
    }

    public static bool IsExplicitHuman(ClaimsPrincipal principal)
        => principal.Identity?.IsAuthenticated == true
            && !string.Equals(principal.Identity.AuthenticationType,
                LocalDefaultAuthenticationType, StringComparison.Ordinal)
            && !IsExecution(principal);

    /// <summary>
    /// Whether a person, rather than an Agent or automation, initiated the request:
    /// any non-execution principal, a user actor, or an app acting at a browser for
    /// its signed user beneficiary. Agent executions, automation workers and derived
    /// child executions are not.
    /// </summary>
    public static bool IsHumanInitiated(ClaimsPrincipal principal)
    {
        if (!IsExecution(principal)) return true;
        if (!TryReadExecution(principal, out var execution) || execution is null) return false;
        if (execution.ParentExecutionId is not null
            || !execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase))
            return false;
        return execution.ActorKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            || (execution.ActorKind.Equals("app", StringComparison.OrdinalIgnoreCase)
                && execution.HasBrowserContext);
    }

    /// <summary>
    /// Whether a message this request sends may be kept in Nova when an update refuses it: a signed-in
    /// person's, or one typed in Nova's own page with nobody signed in. Only that. The unsigned page stays
    /// outside <see cref="IsHumanInitiated"/> and gets nothing else from it, while a script or a service,
    /// which that rule lets through, sends again by itself and is refused.
    /// </summary>
    internal static bool MayKeepMessage(ClaimsPrincipal principal, string discussionId)
        => IsExecution(principal)
            ? IsHumanInitiated(principal) || IsPersonAtNovaBrowser(principal, discussionId)
            : IsExplicitHuman(principal) && !IsServiceSubject(principal.FindFirstValue("sub"));

    private static bool IsServiceSubject(string? subject)
        => string.IsNullOrWhiteSpace(subject)
            || subject.Equals("system", StringComparison.OrdinalIgnoreCase)
            || subject.StartsWith("service:", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Whether a person, at a browser, is doing this themselves. For an action only a person may take,
    /// and that Nova then has to carry to RedCompute. <see cref="IsHumanInitiated"/> is about who a
    /// conversation is with, and is too wide here: it passes every service token and tokenless local
    /// request, and refuses the loopback owner's browser, whose token benefits <c>system</c> and keeps
    /// <c>local-user</c> as its subject. <see cref="IsExplicitHuman"/> refuses every browser token.
    /// A login with no browser token is refused too: the kernel's gateway has no identity to send on for it.
    /// </summary>
    public static bool IsPersonAtBrowser(ClaimsPrincipal principal)
        => PersonAtBrowserRefusal(principal, out _) is null;

    // LocalDefault browser tokens cannot approve commands in RedCompute.
    internal static bool CanAttendSession(ClaimsPrincipal principal)
        => IsPersonAtBrowser(principal) && IsHumanInitiated(principal);

    /// <summary>
    /// <see cref="IsPersonAtBrowser"/>, from Nova itself: Nova's own pages, or one of its shell
    /// services (Home, Leaf Voice, anchored panes) on whatever page is open. Not another app's surface.
    /// </summary>
    internal static bool IsPersonAtNovaBrowser(ClaimsPrincipal principal, string discussionId)
        => CheckNovaBrowser(principal, discussionId).Refusal is null;

    /// <summary>
    /// Why <see cref="IsPersonAtNovaBrowser"/> refuses, with the attribution an operator needs to
    /// tell a stale page from a forged one. Never carries the token.
    /// </summary>
    internal static NovaBrowserCheck CheckNovaBrowser(ClaimsPrincipal principal, string discussionId)
    {
        var refusal = PersonAtBrowserRefusal(principal, out var execution);
        if (refusal is null)
        {
            if (!string.Equals(execution!.AppId, NovaAppId, StringComparison.Ordinal))
                refusal = "not_nova_app";
            else if (!execution.HasNovaBrowserContext)
                refusal = "not_nova_surface";
            else if (execution.DiscussionId is not null && execution.DiscussionId != discussionId)
                refusal = "other_discussion";
        }
        return new(refusal, execution?.AppId, execution?.BrowserRoute, execution?.IsShellService == true);
    }

    internal readonly record struct NovaBrowserCheck(
        string? Refusal, string? AppId, string? BrowserRoute, bool ShellService);

    // The one definition of IsPersonAtBrowser, naming the first condition that fails.
    private static string? PersonAtBrowserRefusal(ClaimsPrincipal principal, out ParsedExecution? execution)
    {
        execution = null;
        if (!IsExecution(principal)) return "not_execution";
        if (!TryReadExecution(principal, out execution) || execution is null) return "unreadable_execution";
        if (execution.ParentExecutionId is not null) return "child_execution";
        if (!execution.HasBrowserContext) return "no_browser_context";
        if (!execution.ActorKind.Equals("app", StringComparison.OrdinalIgnoreCase)) return "actor_not_app";
        if (!string.Equals(execution.ActorStableId, execution.AppId, StringComparison.OrdinalIgnoreCase))
            return "actor_not_its_app";

        var subject = principal.FindFirstValue("sub");
        var beneficiaryMatches = execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            ? !string.Equals(subject, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(subject)
                && string.Equals(execution.BeneficiaryId, subject, StringComparison.OrdinalIgnoreCase)
            : execution.BeneficiaryKind.Equals("system", StringComparison.OrdinalIgnoreCase)
                && string.Equals(subject, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase);
        return beneficiaryMatches ? null : "beneficiary_mismatch";
    }

    /// <summary>
    /// Who a signed execution says is acting (an Agent, an automation, an app at a browser), or
    /// null for a request without a verified execution identity. The id is the actor's entity id
    /// when it has one, as Nova stores Agent ids.
    /// </summary>
    public static SignedActor? ReadSignedActor(ClaimsPrincipal principal)
        => IsExecution(principal) && TryReadExecution(principal, out var execution) && execution is not null
            ? new SignedActor(execution.ActorKind, execution.ActorId, execution.ActorName, execution.DiscussionId)
            : null;

    public sealed record SignedActor(string Kind, string Id, string? Name, string? DiscussionId = null)
    {
        public bool IsAgent => Kind.Equals("agent", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsExecution(ClaimsPrincipal principal)
        => string.Equals(principal.FindFirstValue(TokenUseClaim), ExecutionTokenUse,
            StringComparison.OrdinalIgnoreCase);

    private static bool IsOwningAgentExecution(
        ParsedExecution execution,
        DiscussionRead discussion)
        => execution.ActorKind.Equals("agent", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.ActorId, discussion.AgentId,
                StringComparison.OrdinalIgnoreCase)
            && execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.BeneficiaryId, discussion.OwnerId,
                StringComparison.OrdinalIgnoreCase);

    private static bool IsOwnerOperatedNovaBrowserExecution(
        ParsedExecution execution,
        string ownerId,
        bool allowShellService = false)
        => string.Equals(execution.AppId, NovaAppId, StringComparison.OrdinalIgnoreCase)
            && execution.ActorKind.Equals("app", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.ActorStableId, NovaAppId, StringComparison.OrdinalIgnoreCase)
            && execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.BeneficiaryId, ownerId,
                StringComparison.OrdinalIgnoreCase)
            && !string.Equals(execution.BeneficiaryId, LocalDefaultSubjectId,
                StringComparison.OrdinalIgnoreCase)
            && (allowShellService ? execution.HasNovaBrowserContext : execution.HasNovaRouteContext)
            && execution.ParentExecutionId is null;

    private static bool TryReadExecution(
        ClaimsPrincipal principal,
        out ParsedExecution? execution)
    {
        execution = null;
        var raw = principal.FindFirstValue(ExecutionIdentityClaim);
        if (string.IsNullOrWhiteSpace(raw)) return false;

        try
        {
            using var document = JsonDocument.Parse(raw);
            var root = document.RootElement;
            if (!root.TryGetProperty("actor", out var actor)
                || !root.TryGetProperty("beneficiary", out var beneficiary))
                return false;

            var appId = root.TryGetProperty("app", out var app)
                ? String(app, "id")
                : null;
            var actorKind = String(actor, "kind");
            var actorStableId = String(actor, "id");
            var actorId = String(actor, "entityId") ?? actorStableId;
            var beneficiaryKind = String(beneficiary, "kind");
            var beneficiaryId = String(beneficiary, "id");
            if (actorKind is null || actorId is null || beneficiaryKind is null)
                return false;

            var browserSteps = root.TryGetProperty("context", out var contexts)
                && contexts.ValueKind == JsonValueKind.Array
                    ? contexts.EnumerateArray()
                        .Where(item => string.Equals(String(item, "kind"), "browser",
                            StringComparison.OrdinalIgnoreCase))
                        .Select(item => (Route: String(item, "route"), Name: String(item, "name")))
                        .ToList()
                    : [];
            var hasNovaRouteContext = browserSteps.Any(step => IsNovaRoute(step.Route));
            // The kernel names a shell-service step only for an app that declares shell services,
            // and only Nova's own token may stand for Nova's shell surfaces.
            var isShellService = string.Equals(appId, NovaAppId, StringComparison.Ordinal)
                && browserSteps.Any(step => string.Equals(step.Name, ShellServiceStepName, StringComparison.Ordinal));
            var discussionId = contexts.ValueKind == JsonValueKind.Array
                ? contexts.EnumerateArray()
                    .Where(item => string.Equals(String(item, "kind"), "discussion",
                        StringComparison.OrdinalIgnoreCase))
                    .Select(item => String(item, "id"))
                    .FirstOrDefault(id => !string.IsNullOrWhiteSpace(id))
                : null;
            execution = new ParsedExecution(
                appId, actorKind, actorStableId, actorId,
                beneficiaryKind, beneficiaryId, hasNovaRouteContext, isShellService,
                String(root, "parentExecutionId"), browserSteps.Count > 0,
                String(actor, "name"), discussionId, browserSteps.Select(step => step.Route).FirstOrDefault());
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static string? String(JsonElement element, string property)
        => element.TryGetProperty(property, out var value)
            && value.ValueKind == JsonValueKind.String
                ? value.GetString()
                : null;

    private static bool IsNovaRoute(string? route)
        => string.Equals(route, NovaRoute, StringComparison.OrdinalIgnoreCase)
            || route?.StartsWith(NovaRoute + "/", StringComparison.OrdinalIgnoreCase) == true;

    private sealed record ParsedExecution(
        string? AppId,
        string ActorKind,
        string? ActorStableId,
        string ActorId,
        string BeneficiaryKind,
        string? BeneficiaryId,
        bool HasNovaRouteContext,
        bool IsShellService,
        string? ParentExecutionId,
        bool HasBrowserContext,
        string? ActorName = null,
        string? DiscussionId = null,
        string? BrowserRoute = null)
    {
        /// <summary>Nova at the browser: its own route, or one of its shell services on any page.</summary>
        public bool HasNovaBrowserContext => HasNovaRouteContext || IsShellService;
    }
}

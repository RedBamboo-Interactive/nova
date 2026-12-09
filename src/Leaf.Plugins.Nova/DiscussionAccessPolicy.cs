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
    /// Whether a person, at a browser, is doing this themselves. For an action only a person may take,
    /// and that Nova then has to carry to RedCompute. <see cref="IsHumanInitiated"/> is about who a
    /// conversation is with, and is too wide here: it passes every service token and tokenless local
    /// request, and refuses the loopback owner's browser, whose token benefits <c>system</c> and keeps
    /// <c>local-user</c> as its subject. <see cref="IsExplicitHuman"/> refuses every browser token.
    /// A login with no browser token is refused too: the kernel's gateway has no identity to send on for it.
    /// </summary>
    public static bool IsPersonAtBrowser(ClaimsPrincipal principal)
    {
        if (!IsExecution(principal) || !TryReadExecution(principal, out var execution) || execution is null)
            return false;
        if (execution.ParentExecutionId is not null
            || !execution.HasBrowserContext
            || !execution.ActorKind.Equals("app", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(execution.ActorStableId, execution.AppId, StringComparison.OrdinalIgnoreCase))
            return false;

        var subject = principal.FindFirstValue("sub");
        return execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            ? !string.Equals(subject, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(subject)
                && string.Equals(execution.BeneficiaryId, subject, StringComparison.OrdinalIgnoreCase)
            : execution.BeneficiaryKind.Equals("system", StringComparison.OrdinalIgnoreCase)
                && string.Equals(subject, LocalDefaultSubjectId, StringComparison.OrdinalIgnoreCase);
    }

    // LocalDefault browser tokens cannot approve commands in RedCompute.
    internal static bool CanAttendSession(ClaimsPrincipal principal)
        => IsPersonAtBrowser(principal) && IsHumanInitiated(principal);

    internal static bool IsPersonAtNovaBrowser(ClaimsPrincipal principal, string discussionId)
        => IsPersonAtBrowser(principal)
            && TryReadExecution(principal, out var execution) && execution is not null
            && execution.AppId == NovaAppId && execution.HasNovaBrowserContext
            && (execution.DiscussionId is null || execution.DiscussionId == discussionId);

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
        string ownerId)
        => string.Equals(execution.AppId, NovaAppId, StringComparison.OrdinalIgnoreCase)
            && execution.ActorKind.Equals("app", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.ActorStableId, NovaAppId, StringComparison.OrdinalIgnoreCase)
            && execution.BeneficiaryKind.Equals("user", StringComparison.OrdinalIgnoreCase)
            && string.Equals(execution.BeneficiaryId, ownerId,
                StringComparison.OrdinalIgnoreCase)
            && !string.Equals(execution.BeneficiaryId, LocalDefaultSubjectId,
                StringComparison.OrdinalIgnoreCase)
            && execution.HasNovaBrowserContext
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

            var browserRoutes = root.TryGetProperty("context", out var contexts)
                && contexts.ValueKind == JsonValueKind.Array
                    ? contexts.EnumerateArray()
                        .Where(item => string.Equals(String(item, "kind"), "browser",
                            StringComparison.OrdinalIgnoreCase))
                        .Select(item => String(item, "route"))
                        .ToList()
                    : [];
            var hasNovaBrowserContext = browserRoutes.Any(IsNovaRoute);
            var discussionId = contexts.ValueKind == JsonValueKind.Array
                ? contexts.EnumerateArray()
                    .Where(item => string.Equals(String(item, "kind"), "discussion",
                        StringComparison.OrdinalIgnoreCase))
                    .Select(item => String(item, "id"))
                    .FirstOrDefault(id => !string.IsNullOrWhiteSpace(id))
                : null;
            execution = new ParsedExecution(
                appId, actorKind, actorStableId, actorId,
                beneficiaryKind, beneficiaryId, hasNovaBrowserContext,
                String(root, "parentExecutionId"), browserRoutes.Count > 0,
                String(actor, "name"), discussionId);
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
        bool HasNovaBrowserContext,
        string? ParentExecutionId,
        bool HasBrowserContext,
        string? ActorName = null,
        string? DiscussionId = null);
}

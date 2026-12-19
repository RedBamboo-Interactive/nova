using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk;
using Leaf.Sdk.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Leaf.Plugins.Nova.Endpoints;

public class DelegateRequest
{
    public string? SessionId { get; set; }
    public string? ProjectPath { get; set; }
    public string? Repository { get; set; }
    // A new repository session may work on a branch: Code finds or creates the worktree for it.
    public string? Branch { get; set; }
    // Where a branch that does not exist yet starts from (default: the repository's default branch).
    public string? Base { get; set; }
    public string? Agent { get; set; }
    public string Prompt { get; set; } = "";
    public string? DiscussionId { get; set; }
    // Legacy opt-in hint. Delegation never broadcasts navigation; an explicit
    // human caller receives a local route in the response instead.
    public bool? Navigate { get; set; }
    public string? Model { get; set; }
    public string? QualityTier { get; set; }
    // Compatibility for callers using the old provider-specific terminology.
    public string? QualityMode { get; set; }
    public string? Provider { get; set; }
    // RedCompute's delivery policy, forwarded verbatim: after-current (default), steer-current or
    // interrupt-current. Only a continuation has a turn to steer or interrupt.
    public string? Delivery { get; set; }
    public DelegationDeploymentTarget? DeploymentVerificationTarget { get; set; }
}

public sealed record DelegationDeploymentTarget(string Service, string RunId);

/// <summary>
/// POST /delegate — delegate work to a CodeRed session: creates the session on
/// RedCompute, delivers the prompt, records it in the requesting discussion, and registers a
/// completion callback that reports back into the given discussion. Delegation
/// records a semantic discussion event but never changes a browser route.
/// </summary>
public static class DelegateEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapPost("/delegate", HandleDelegateAsync)
            .WithSummary("Delegates work to a Code session: starts one on a repository or Agent workspace, or continues one with sessionId, delivers the prompt, and registers a callback that reports the result into discussionId. Body: prompt (required); needs a signed user or execution identity.");
    }

    internal static async Task<IResult> HandleDelegateAsync(HttpContext ctx, DelegateRequest request, RedComputeClient redCompute,
        AgentDirectory agentDir, AgentWorkspaces workspaces, DiscussionStore discussions,
        [FromKeyedServices(NovaAppPlugin.PluginId)] IEntityStore entities,
        EventInjector injector, CodeWorktreeClient? worktrees = null)
    {
        bool isContinuation = !string.IsNullOrWhiteSpace(request.SessionId);
        if (string.IsNullOrWhiteSpace(request.Prompt))
            return Results.BadRequest(new { error = "prompt is required" });
        if (DeliveryError(request.Delivery, isContinuation) is { } deliveryError)
            return Results.BadRequest(deliveryError);
        var delivery = request.Delivery ?? AfterCurrent;
        if (request.DeploymentVerificationTarget is { } target
            && (target.Service is not ("redleaf" or "redcompute") || string.IsNullOrWhiteSpace(target.RunId)
                || target.RunId.Length > 100 || target.RunId.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-')))
            return Results.BadRequest(new { error = "invalid_deployment_target" });

        var callerId = TrustedCallerId(ctx.User);
        if (callerId == null)
            return Results.Json(new
            {
                error = "authentication_required",
                message = "Delegation requires a signed user or execution identity; local-user is not delegated authority",
            }, statusCode: StatusCodes.Status401Unauthorized);

        if (BranchError(request, isContinuation) is { } branchError)
            return Results.BadRequest(branchError);

        var hasExplicitProjectPath = !isContinuation
            && !string.IsNullOrWhiteSpace(request.ProjectPath);
        LeafEntity? resolvedRepository = null;
        if (!isContinuation && !string.IsNullOrWhiteSpace(request.Repository))
        {
            var (repositoryEntity, repositoryError) = await ResolveRepositoryAsync(entities, request.Repository, ctx.RequestAborted);
            if (repositoryError is not null) return repositoryError;
            resolvedRepository = repositoryEntity;
            var repositoryPath = StringValue(resolvedRepository!.Data, "local_path");
            request.ProjectPath = Path.GetFullPath(repositoryPath);
        }

        // Compatibility for callers that still send a physical path. Code sessions are
        // repository-backed, so resolve the path to one exact active Repository entity
        // instead of creating a session whose membership has to be guessed later.
        if (resolvedRepository is null && hasExplicitProjectPath)
        {
            var repositories = await entities.QueryAsync(new EntityQuery
            {
                TypeSlug = "repository",
                Limit = 500,
            }, ctx.RequestAborted);
            var matches = FindMatchingActiveRepositories(repositories, request.ProjectPath!);
            if (matches.Count == 0)
                return Results.Json(new
                {
                    error = "repository_not_found_for_path",
                    message = "projectPath must exactly match an active Repository entity checkout",
                }, statusCode: StatusCodes.Status422UnprocessableEntity);
            if (matches.Count > 1)
                return Results.Json(new
                {
                    error = "repository_path_ambiguous",
                    message = "projectPath matches more than one active Repository entity",
                }, statusCode: StatusCodes.Status409Conflict);

            resolvedRepository = matches[0];
            var repositoryPath = StringValue(resolvedRepository.Data, "local_path");
            if (!Directory.Exists(repositoryPath))
                return Results.Json(new
                {
                    error = "repository_checkout_unavailable",
                    message = $"Repository '{resolvedRepository.Name}' has no available local checkout",
                }, statusCode: StatusCodes.Status409Conflict);
            request.ProjectPath = Path.GetFullPath(repositoryPath);
        }

        // Resolve agent if specified: provides workspace, provider, quality defaults.
        AgentInfo? resolvedAgent = null;
        string? workspaceAgentId = null;
        if (!isContinuation && !string.IsNullOrWhiteSpace(request.Agent))
        {
            var agents = await agentDir.GetAgentsAsync(ct: ctx.RequestAborted);
            resolvedAgent = agents.FirstOrDefault(a =>
                a.Id == request.Agent || a.Slug == request.Agent);
            if (resolvedAgent == null)
                return Results.Json(new { error = "agent_not_found", message = $"Agent '{request.Agent}' not found" }, statusCode: 404);

            var ws = await workspaces.GetAsync(resolvedAgent.Id, ctx.RequestAborted);
            ws.GenerateClaudeMd();

            // The session works in this Agent's workspace only when nothing else named a folder.
            if (request.ProjectPath is null) workspaceAgentId = resolvedAgent.Id;
            request.ProjectPath ??= ws.WorkspacePath;
            request.Provider ??= resolvedAgent.Provider;
            if (string.IsNullOrWhiteSpace(request.Model)
                && string.IsNullOrWhiteSpace(request.QualityTier)
                && string.IsNullOrWhiteSpace(request.QualityMode))
                request.QualityTier = resolvedAgent.QualityTier;
        }

        if (!isContinuation && string.IsNullOrWhiteSpace(request.ProjectPath))
            return Results.BadRequest(new { error = "Either sessionId, repository, projectPath, or agent is required" });

        DiscussionRead? discussion = null;
        if (!string.IsNullOrWhiteSpace(request.DiscussionId))
        {
            discussion = await discussions.GetAsync(request.DiscussionId, ctx.RequestAborted);
            if (discussion == null)
                return Results.Json(new
                {
                    error = "discussion_not_found",
                    message = $"Discussion '{request.DiscussionId}' not found",
                }, statusCode: StatusCodes.Status404NotFound);
            if (!DiscussionAccessPolicy.CanRead(discussion, ctx))
                return discussion.Confidential
                    ? Results.Json(new
                    {
                        error = "discussion_not_found",
                        message = $"Discussion '{request.DiscussionId}' not found",
                    }, statusCode: StatusCodes.Status404NotFound)
                    : Results.Json(new
                    {
                        error = "forbidden",
                        message = "You do not have access to this discussion",
                    }, statusCode: StatusCodes.Status403Forbidden);
        }
        resolvedAgent ??= discussion?.AgentId != null
            ? await agentDir.GetAgentAsync(discussion.AgentId, ctx.RequestAborted)
            : agentDir.NovaAgentId != null
                ? await agentDir.GetAgentAsync(agentDir.NovaAgentId, ctx.RequestAborted)
                : null;
        if (resolvedAgent == null)
            return Results.Json(new { error = "agent_not_found", message = "No linked Agent entity is available for delegation" }, statusCode: 422);

        if (!isContinuation)
            request.Provider = EffectiveProvider(request, discussion, resolvedAgent);

        // A branch is resolved last among the checks and first among the effects: nothing is
        // created in Code before the request is otherwise known to be good, and a Code that
        // cannot answer stops the delegation before any session exists.
        ResolvedWorktree? branchWorktree = null;
        if (!isContinuation && !string.IsNullOrWhiteSpace(request.Branch))
        {
            if (worktrees is null)
                return Results.Json(new
                {
                    error = "code_unavailable",
                    message = "Code is not available, so branches and worktrees cannot be resolved.",
                }, statusCode: StatusCodes.Status503ServiceUnavailable);
            var outcome = await worktrees.ResolveAsync(ctx, resolvedRepository!, request.Branch, request.Base, ctx.RequestAborted);
            if (outcome.Failure is { } failure)
                return Results.Json(new { error = failure.Error, message = failure.Message }, statusCode: failure.StatusCode);
            branchWorktree = outcome.Worktree;
            request.ProjectPath = branchWorktree!.Path;
        }
        var branch = branchWorktree?.Branch;
        var worktreePath = branchWorktree is { IsCheckout: false } ? branchWorktree.Path.Replace('\\', '/') : null;

        var ownerId = discussion?.OwnerId ?? callerId;
        var beneficiary = await NovaComputeProvenance.ResolveBeneficiaryAsync(entities, ownerId, ctx.RequestAborted);
        var baseContext = new List<ComputeContextReference>();
        if (request.DiscussionId != null)
            baseContext.Add(new("discussion", request.DiscussionId));
        if (resolvedRepository != null)
            baseContext.Add(new ComputeContextReference(
                "repository",
                Id: resolvedRepository.Slug,
                EntityId: resolvedRepository.Id.ToString(),
                NameSnapshot: resolvedRepository.Name));

        // 1. Create session on RedCompute (skip if continuing an existing session)
        string sessionId;
        if (isContinuation)
        {
            sessionId = request.SessionId!;
            // A session the caller's own level could not have started cannot be steered from it either.
            if (await SessionLevelGuard.RefuseUpwardAsync(ctx.User, sessionId, redCompute, ctx.RequestAborted) is { } upward)
                return upward;
            using var raw = await redCompute.GetSessionRawAsync(sessionId);
            if (raw == null)
                return Results.Json(new { error = "session_not_found", message = $"Session '{sessionId}' not found on RedCompute" }, statusCode: 404);

            var status = raw.RootElement.TryGetProperty("session", out var s)
                && s.TryGetProperty("status", out var st) ? st.GetString() : null;
            if (status is "Stopped" or "Error")
            {
                var resumeProvenance = await NovaComputeProvenance.CreateAsync(entities, resolvedAgent, beneficiary,
                    "/api/apps/nova/delegate",
                    [.. baseContext, new ComputeContextReference("session", sessionId)],
                    method: "POST", ct: ctx.RequestAborted, cause: ComputeCauses.Agent);
                if (!await redCompute.ResumeAsync(sessionId, resumeProvenance, ctx.RequestAborted))
                    return Results.Json(new { error = "resume_failed", message = $"Session '{sessionId}' could not be resumed" }, statusCode: 502);
            }
        }
        else
        {
            try
            {
                var createBody = new Dictionary<string, object?> { ["projectPath"] = request.ProjectPath };
                if (resolvedRepository is not null)
                    createBody["repositoryId"] = resolvedRepository.Id;
                if (!string.IsNullOrWhiteSpace(request.Provider))
                    createBody["provider"] = request.Provider;
                if (!string.IsNullOrWhiteSpace(request.Model))
                    createBody["model"] = request.Model;
                else
                    createBody["qualityTier"] = request.QualityTier
                        ?? request.QualityMode
                        ?? "standard";

                // Nobody to approve anything: from the verified token only, never the body.
                if (StartsUnattended(ctx.User))
                    createBody["unattended"] = true;
                // Placement by reference, stage A: the same repository (and branch worktree) or Agent workspace,
                // by reference, after every legacy member (which RedCompute still uses).
                ComputePlacement.AddTo(createBody, DelegatePlacement(resolvedRepository, request.Branch,
                    branchWorktree?.Branch, workspaceAgentId));

                // The delegating session, from the caller's verified token only, so RedCompute starts the
                // worker at that session's access level and caps it there. Never from the request body.
                var createContext = new List<ComputeContextReference>(baseContext);
                if (CallerSessionId(ctx.User) is { } parentSessionId)
                    createContext.Add(new ComputeContextReference("session", parentSessionId));
                var createProvenance = await NovaComputeProvenance.CreateAsync(
                    entities, resolvedAgent, beneficiary,
                    "/api/apps/nova/delegate", createContext, method: "POST", ct: ctx.RequestAborted,
                    cause: ComputeCauses.Agent);
                var created = await redCompute.CreateSessionAsync(createBody,
                    createProvenance, ctx.RequestAborted);
                if (created == null)
                    return Results.Json(new { error = "session_create_failed", message = "RedCompute refused to create the session" }, statusCode: 502);
                sessionId = created;
            }
            catch (Exception ex) when (IsExecutionIdentityFailure(ex))
            {
                return Results.Json(new
                {
                    error = "execution_identity_rejected",
                    message = ex.Message,
                }, statusCode: StatusCodes.Status403Forbidden);
            }
            catch (TaskCanceledException ex)
            {
                return Results.Json(new
                {
                    error = "redcompute_timeout",
                    message = ex.Message,
                }, statusCode: StatusCodes.Status504GatewayTimeout);
            }
            catch (HttpRequestException ex)
            {
                return Results.Json(new { error = "redcompute_unavailable", message = ex.Message }, statusCode: 502);
            }
            catch (Exception ex)
            {
                return Results.Json(new { error = "delegation_failed", message = ex.Message }, statusCode: 500);
            }
        }

        // The requesting discussion's session now waits on this one. Binding it before the prompt
        // keeps idle parking from stopping the supervisor while the delegate works. A refusal
        // only costs a cold resume when the completion arrives, so it never blocks delegation.
        var supervisorBound = false;
        if (discussion?.SessionId is { Length: > 0 } supervisorSessionId
            && !string.Equals(supervisorSessionId, sessionId, StringComparison.Ordinal))
        {
            try
            {
                var supervisorProvenance = await NovaComputeProvenance.CreateAsync(
                    entities, resolvedAgent, beneficiary,
                    "/api/apps/nova/delegate",
                    [.. baseContext, new ComputeContextReference("session", sessionId)],
                    method: "POST", ct: ctx.RequestAborted, cause: ComputeCauses.Agent);
                supervisorBound = await redCompute.SetSupervisorAsync(
                    sessionId, supervisorSessionId, supervisorProvenance, ctx.RequestAborted);
            }
            catch { }
        }

        // 2. Send prompt and verify delivery
        bool promptSent = false;
        bool admissionUncertain = false;
        RedComputeClient.SendMessageResult? lastPromptResult = null;
        var promptMessageUid = Guid.NewGuid().ToString("N");
        var promptIdempotencyKey = $"nova-delegate:{sessionId}:{promptMessageUid}";
        // Every attempt sends this same body under the same key, so a retry is an idempotent
        // replay: RedCompute interrupts or steers only on a fresh admission, never on a replay.
        // Built once, before the first attempt: every retry carries the same bytes under the same key.
        var promptBody = new Dictionary<string, object?>
        {
            ["content"] = discussion is null ? request.Prompt : WithParentLink(request.Prompt, discussion, sessionId),
            ["messageUid"] = promptMessageUid,
            ["delivery"] = delivery,
        };
        if (request.DeploymentVerificationTarget is not null)
            promptBody["deploymentVerificationTarget"] = request.DeploymentVerificationTarget;
        // Subscribe before dispatch so a fast prompt completion cannot outrun registration.
        // Compute binds this exact UID to its durable accepted input; no queued input means no completion.
        if (!string.IsNullOrWhiteSpace(request.DiscussionId))
        {
            try
            {
                var (completionUrl, questionUrl) = CallbackUrls(request.DiscussionId);
                await redCompute.RegisterCallbackAsync(sessionId, completionUrl, force: true, callbackId: promptMessageUid, promptMessageUid: promptMessageUid,
                    questionUrl: questionUrl);
            }
            catch { /* The post-admission registration below retries the same identity. */ }
        }
        for (int attempt = 0; attempt < 3 && !promptSent; attempt++)
        {
            try
            {
                var messageProvenance = await NovaComputeProvenance.CreateAsync(
                    entities, resolvedAgent, beneficiary,
                    "/api/apps/nova/delegate",
                    [.. baseContext, new ComputeContextReference("session", sessionId)],
                    method: "POST", ct: ctx.RequestAborted, cause: ComputeCauses.Agent);
                var result = await redCompute.SendMessageDetailedAsync(sessionId, promptBody,
                    messageProvenance, ctx.RequestAborted,
                    idempotencyKey: promptIdempotencyKey);
                lastPromptResult = result;
                if (result.StatusCode >= 500 || result.Success && !IsPromptAccepted(result.Payload)) admissionUncertain = true;
                if (result.Success && IsPromptAccepted(result.Payload))
                {
                    promptSent = true;
                    break;
                }
                if (result.ErrorCode == "execution_identity_rejected") break;
            }
            catch { admissionUncertain = true; }

            if (!promptSent)
                await Task.Delay(500);
        }

        if (!promptSent)
        {
            var definitivelyRejected = IsAdmissionDefinitivelyRejected(lastPromptResult, admissionUncertain);
            var unacceptedConfirmed = false;
            if (definitivelyRejected && request.DiscussionId is not null)
            {
                try { unacceptedConfirmed = await redCompute.RemoveUnacceptedCallbackAsync(sessionId, promptMessageUid, promptMessageUid, ctx.RequestAborted); }
                catch { }
            }
            // A lost admission response must never cancel accepted work.
            if (!isContinuation && unacceptedConfirmed)
            {
                try
                {
                    await redCompute.StopAsync(sessionId);
                    await redCompute.DismissAsync(sessionId);
                }
                catch { }
            }

            if (lastPromptResult is { ErrorCode: "execution_identity_rejected" })
                return Results.Json(new
                {
                    error = lastPromptResult.ErrorCode,
                    message = lastPromptResult.ErrorMessage,
                }, statusCode: StatusCodes.Status403Forbidden);

            if (lastPromptResult is { ErrorCode: "redcompute_timeout" })
                return Results.Json(new
                {
                    error = lastPromptResult.ErrorCode,
                    message = lastPromptResult.ErrorMessage,
                }, statusCode: StatusCodes.Status504GatewayTimeout);

            return Results.Json(new
            {
                error = "prompt_send_failed",
                message = isContinuation
                    ? $"Prompt could not be delivered to session '{sessionId}' after 3 attempts."
                    : unacceptedConfirmed ? "Session created but prompt admission was rejected. Session cleaned up." : "Prompt acceptance could not be confirmed. Session retained for inspection.",
                upstreamError = lastPromptResult?.ErrorCode,
            }, statusCode: 502);
        }

        var deliveryReport = ReportDelivery(delivery, lastPromptResult?.Payload);

        // 3. Record the delegation where it was requested. This is a system
        // event: it belongs in the visible discussion timeline but must not
        // become another model-facing user turn.
        bool delegationEventRecorded = false;
        if (discussion is not null)
        {
            try
            {
                var eventData = JsonSerializer.SerializeToElement(new
                {
                    sessionId,
                    repositoryId = resolvedRepository?.Id,
                    repository = resolvedRepository?.Name,
                    branch,
                    worktreePath,
                    continued = isContinuation,
                    agent = resolvedAgent.Name,
                    agentId = resolvedAgent.Id,
                    promptMessageUid,
                    status = "started",
                    delivery = deliveryReport,
                }, ReportJson);
                // Interrupting or steering changes what the session's other turns mean, so the
                // timeline says it was requested; a later completion is read against this.
                await injector.InjectAsync(
                    discussion,
                    delivery == AfterCurrent
                        ? $"Delegated to Code session {sessionId}{PlacementText(resolvedRepository?.Name, branch, worktreePath)}"
                        : $"Delegated to Code session {sessionId}{PlacementText(resolvedRepository?.Name, branch, worktreePath)} ({delivery} requested)",
                    "system",
                    "delegation",
                    metadata: eventData,
                    idempotencyKey: $"delegation:{sessionId}:{promptMessageUid}",
                    ct: ctx.RequestAborted);
                delegationEventRecorded = true;
            }
            catch { }
        }

        // Navigation is a client concern. A global plugin event would route
        // every connected Leaf window, including windows that did not make
        // this request. Explicit human callers can follow this returned path
        // locally; Agent executions never receive a navigation instruction.
        var navigationPath = RequestedNavigationPath(
            ctx.User, request.Navigate, sessionId);

        // 4. Register completion callback with RedCompute
        bool callbackRegistered = false;
        if (request.DiscussionId != null)
        {
            try
            {
                var (callbackUrl, questionUrl) = CallbackUrls(request.DiscussionId);
                callbackRegistered = await redCompute.RegisterCallbackAsync(sessionId, callbackUrl, callbackId: promptMessageUid, promptMessageUid: promptMessageUid,
                    questionUrl: questionUrl);
            }
            catch { }
        }

        return Results.Ok(new
        {
            sessionId,
            promptSent,
            callbackRegistered,
            supervisorBound,
            continued = isContinuation,
            agent = resolvedAgent?.Name,
            repository = resolvedRepository?.Id,
            branch,
            worktreePath,
            delegationEventRecorded,
            navigationPath,
            delivery = deliveryReport,
        });
    }

    /// <summary>
    /// The first line of the parent link; a prompt that already carries it for this discussion gets no second copy.
    /// </summary>
    internal static string ParentLinkHeader(string discussionId) => $"[Delegated by Nova discussion {discussionId}]";

    /// <summary>
    /// The prompt with its parent link appended: which discussion delegated this session, that the session's final
    /// message each turn reaches that discussion by itself, and how to raise a blocker there mid-task with its own
    /// execution token (the event route reads the delegating discussion from that token, so the note lands there and
    /// nowhere else). 2026-12-19: a worker with no named parent guessed one through ListAgents and its note landed in
    /// the wrong discussion. Deterministic from its inputs, so a retry under the same admission key sends the same
    /// bytes. A confidential discussion's title stays out of the worker's transcript; its id is already in the token.
    /// </summary>
    internal static string WithParentLink(string prompt, DiscussionRead discussion, string sessionId)
    {
        var header = ParentLinkHeader(discussion.Id);
        if (prompt.Contains(header, StringComparison.Ordinal)) return prompt;
        var title = discussion.Confidential ? null : NovaEventText.Field(DiscussionDisplayTitle.For(discussion), 120);
        var eventUrl = $"http://127.0.0.1:18804/api/apps/nova/discussions/{Uri.EscapeDataString(discussion.Id)}/event";
        var note = JsonSerializer.Serialize(new { content = $"Session {sessionId}: <your blocker or question>", delivery = SteerCurrent }, ParentLinkJson);
        return prompt.TrimEnd() + $"""


            ---
            {header}
            - You are Code session {sessionId}, delegated by Nova discussion {discussion.Id}{(title is null ? "" : $" (“{title}”)")}.
            - Your final message at the end of each turn is relayed to that discussion automatically: you don't need to send it yourself.
            - To raise a blocker or a question mid-task (or while you wait on background work), POST {eventUrl}
              with the header `Authorization: Bearer $REDLEAF_EXECUTION_TOKEN` and the JSON body {note}
            - Never use ListAgents or SendMessage, and never guess a session, to find your delegator: it is that discussion.
            """.ReplaceLineEndings("\n");
    }

    /// <summary>
    /// Whether the worker starts unattended (its permission asks are denied, never parked), decided
    /// from the caller's verified token only. RedCompute already inherits the level, the cap and
    /// <c>unattended</c> from a parent session named in the token, so this covers the callers that
    /// have none: an automation, and an Agent execution with neither a session nor a discussion
    /// (a one-shot, or a token that cannot be read), where an approval would park in a Code
    /// session nobody opens. A person, a person's browser, and an Agent working in a discussion
    /// stay attended.
    /// </summary>
    internal static bool StartsUnattended(ClaimsPrincipal user)
    {
        if (DiscussionAccessPolicy.IsHumanInitiated(user)) return false;
        var actor = DiscussionAccessPolicy.ReadSignedActor(user);
        if (actor is null || actor.Kind.Equals("automation", StringComparison.OrdinalIgnoreCase)) return true;
        if (CallerSessionId(user) is not null) return false;
        return string.IsNullOrWhiteSpace(actor.DiscussionId);
    }

    /// <summary>
    /// The RedCompute session the caller runs in, read from its verified execution identity (the
    /// <c>execution_identity</c> claim the auth middleware validated). Null for a person, a token
    /// without exactly one <c>session</c> context entry, or anything unreadable: then the worker
    /// resolves its level from the policy instead of inheriting one.
    /// </summary>
    internal static string? CallerSessionId(ClaimsPrincipal user)
    {
        if (!string.Equals(user.FindFirst("token_use")?.Value, "execution", StringComparison.OrdinalIgnoreCase))
            return null;
        var raw = user.FindFirst("execution_identity")?.Value;
        if (string.IsNullOrWhiteSpace(raw)) return null;
        try
        {
            using var document = JsonDocument.Parse(raw);
            if (!document.RootElement.TryGetProperty("context", out var context) || context.ValueKind != JsonValueKind.Array)
                return null;
            string? found = null;
            foreach (var item in context.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object
                    || !item.TryGetProperty("kind", out var kind) || kind.GetString() != "session")
                    continue;
                if (found is not null) return null;
                found = item.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String ? id.GetString() : null;
                if (string.IsNullOrWhiteSpace(found)) return null;
            }
            return found;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>
    /// Null when the branch fields are acceptable. A branch needs a new repository session: a
    /// continuation keeps its original folder, and a physical path already names its folder.
    /// </summary>
    /// <summary>
    /// The delegation's <c>placement</c>: the resolved Repository, with the branch Code resolved when one was
    /// asked for, else the Agent workspace the session works in. Null (no placement at all) when a branch was
    /// asked for but Code's answer names none, or when nothing is well formed: the checkout would be the
    /// wrong folder, and RedCompute refuses a malformed placement.
    /// </summary>
    internal static System.Text.Json.Nodes.JsonObject? DelegatePlacement(LeafEntity? repository, string? requestedBranch,
        string? resolvedBranch, string? workspaceAgentId)
    {
        if (repository is not null)
        {
            if (string.IsNullOrWhiteSpace(requestedBranch)) return ComputePlacement.ForRepository(repository.Id, null);
            return ComputePlacement.IsText(resolvedBranch) ? ComputePlacement.ForRepository(repository.Id, resolvedBranch) : null;
        }
        return workspaceAgentId is null ? null : ComputePlacement.ForAgentWorkspace(workspaceAgentId);
    }

    internal static object? BranchError(DelegateRequest request, bool isContinuation)
    {
        var hasBranch = !string.IsNullOrWhiteSpace(request.Branch);
        if (!hasBranch && string.IsNullOrWhiteSpace(request.Base)) return null;
        if (!hasBranch)
            return new { error = "base_requires_branch", message = "base only applies together with branch" };
        if (isContinuation)
            return new
            {
                error = "branch_requires_new_session",
                message = "branch applies to a new session; a continued session keeps the folder it started in",
            };
        if (!string.IsNullOrWhiteSpace(request.ProjectPath))
            return new
            {
                error = "branch_conflicts_with_project_path",
                message = "Send repository with branch; projectPath already names a folder and cannot be combined with a branch",
            };
        if (string.IsNullOrWhiteSpace(request.Repository))
            return new { error = "branch_requires_repository", message = "branch needs the repository it belongs to" };
        return null;
    }

    private static string PlacementText(string? repository, string? branch, string? worktreePath)
        => branch is null ? ""
            : $" on {(repository is null ? "" : repository + " · ")}{branch}{(worktreePath is null ? "" : " (worktree)")}";

    /// <summary>An active repository by entity id or slug, with a usable local checkout.</summary>
    internal static async Task<(LeafEntity? Repository, IResult? Error)> ResolveRepositoryAsync(
        IEntityStore entities, string repository, CancellationToken ct)
    {
        var entity = Guid.TryParse(repository, out var repositoryId)
            ? await entities.GetAsync(repositoryId, ct)
            : await entities.GetBySlugAsync("repository", repository, ct);
        if (entity is not { TypeSlug: "repository" })
            return (null, Results.Json(new
            {
                error = "repository_not_found",
                message = $"Repository '{repository}' not found",
            }, statusCode: 404));

        var status = StringValue(entity.Data, "status", "active");
        if (!string.Equals(status, "active", StringComparison.OrdinalIgnoreCase))
            return (null, Results.Json(new
            {
                error = "repository_inactive",
                message = $"Repository '{entity.Name}' is not active",
            }, statusCode: 409));

        var repositoryPath = StringValue(entity.Data, "local_path");
        if (string.IsNullOrWhiteSpace(repositoryPath) || !Directory.Exists(repositoryPath))
            return (null, Results.Json(new
            {
                error = "repository_checkout_unavailable",
                message = $"Repository '{entity.Name}' has no available local checkout",
            }, statusCode: 409));
        return (entity, null);
    }

    internal const string AfterCurrent = "after-current";
    internal const string SteerCurrent = "steer-current";
    internal const string InterruptCurrent = "interrupt-current";
    /// <summary>Nova's own event delivery, never sent to RedCompute: hold the event for the session's
    /// next turn (see <see cref="HeldEventDeliveries"/>).</summary>
    internal const string WithNext = "with-next";
    private static readonly JsonSerializerOptions ReportJson = new(JsonSerializerDefaults.Web);
    // Readable in a prompt: "<" stays "<" (quotes and control characters are still escaped).
    private static readonly JsonSerializerOptions ParentLinkJson = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>
    /// Null when the delivery is acceptable. Values are RedCompute's own vocabulary and are never
    /// translated or defaulted: an unknown value is refused rather than sent as another mode. A new
    /// session has no turn to steer or interrupt, so only the default is accepted there.
    /// </summary>
    internal static object? DeliveryError(string? delivery, bool isContinuation)
    {
        if (delivery is null) return null;
        if (delivery is not (AfterCurrent or SteerCurrent or InterruptCurrent))
            return new
            {
                error = "invalid_delivery",
                message = $"delivery must be '{AfterCurrent}', '{SteerCurrent}' or '{InterruptCurrent}'",
            };
        if (!isContinuation && delivery != AfterCurrent)
            return new
            {
                error = "delivery_requires_session",
                message = $"delivery '{delivery}' needs an existing session with a turn to act on; a new session accepts only '{AfterCurrent}'",
            };
        return null;
    }

    /// <summary>The same vocabulary for an event, which is always about a session and never kills a turn.</summary>
    internal static object? EventDeliveryError(string? delivery)
        => delivery != WithNext && (delivery == InterruptCurrent || DeliveryError(delivery, isContinuation: true) is not null)
            ? new { error = "invalid_delivery", message = $"delivery must be '{AfterCurrent}', '{SteerCurrent}' or '{WithNext}'" }
            : null;

    /// <summary>
    /// What RedCompute's admission response says happened to the prompt, never inferred.
    /// <para><c>effective</c> is the policy RedCompute holds for the queue item and
    /// <c>deliveryReason</c> why it differs from the one requested: <c>steer_unavailable</c> when a
    /// steer was demoted (session starting, provider or turn cannot steer, maintenance), or
    /// <c>no_active_turn</c> when no turn was running and the steer ran as the next turn. Only a
    /// pending steer can still change, so <c>effectiveFinal</c> is false while one is pending.
    /// <c>demotionReason</c> is the same value, kept for callers of the first contract.</para>
    /// <para><c>turnInterrupted</c> is false for after-current and steer-current, which never
    /// interrupt. For interrupt-current it is RedCompute's answer: true when a running turn accepted
    /// the interrupt (<c>interruptResult</c> says what happened otherwise: not_active, maintenance,
    /// unsupported, ...). The interrupted turn's own completion reports whether it really ended
    /// interrupted. Null only from a RedCompute that does not report it.</para>
    /// <para><c>inputsAhead</c> is true when other caller inputs will be delivered before this one.
    /// interrupt-current overtakes ordinary queued input, so it is false for one unless an input is
    /// in flight or failed, or an earlier interrupt-current input is still queued. Null when the queue
    /// position cannot decide it (a pending steer overtakes ordinary input).</para>
    /// </summary>
    internal static DeliveryReport ReportDelivery(string requested, JsonElement? payload)
    {
        JsonElement item = default;
        var hasItem = payload is { ValueKind: JsonValueKind.Object } p
            && p.TryGetProperty("item", out item) && item.ValueKind == JsonValueKind.Object;
        var effective = hasItem ? Text(item, "delivery") : null;
        var state = hasItem ? Text(item, "state") : null;
        var itemId = hasItem ? Text(item, "id") : null;
        var errorCode = hasItem && item.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object
            ? Text(error, "code") : null;
        // Current RedCompute names the reason; an older one only left the demotion's error code.
        var deliveryReason = hasItem ? Text(item, "deliveryReason") : null;
        deliveryReason ??= requested != effective && effective is not null ? errorCode : null;
        var interruptResult = payload is { ValueKind: JsonValueKind.Object } i ? Text(i, "interruptResult") : null;
        bool? reportedInterrupted = payload is { ValueKind: JsonValueKind.Object } t
            && t.TryGetProperty("turnInterrupted", out var interrupted)
            && interrupted.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? interrupted.GetBoolean() : null;
        var replayed = payload is { ValueKind: JsonValueKind.Object } r
            && r.TryGetProperty("existing", out var existing) && existing.ValueKind == JsonValueKind.True;
        var head = payload is { ValueKind: JsonValueKind.Object } q
            && q.TryGetProperty("queue", out var queue) && queue.ValueKind == JsonValueKind.Object
                ? Text(queue, "headItemId") : null;

        bool? inputsAhead = state switch
        {
            null => null,
            "delivered" or "cancelled" => false,
            "pending" when effective is (AfterCurrent or InterruptCurrent) && itemId is not null =>
                head is not null && head != itemId,
            _ => null,
        };
        return new DeliveryReport(
            requested,
            effective,
            EffectiveFinal: effective is not null && (effective != SteerCurrent || state is "delivered" or "cancelled"),
            state,
            deliveryReason,
            DemotionReason: deliveryReason,
            TurnInterrupted: requested == InterruptCurrent ? reportedInterrupted : false,
            InterruptResult: requested == InterruptCurrent ? interruptResult : null,
            inputsAhead,
            itemId,
            replayed);
    }

    public sealed record DeliveryReport(
        string Requested, string? Effective, bool EffectiveFinal, string? State, string? DeliveryReason,
        string? DemotionReason, bool? TurnInterrupted, string? InterruptResult, bool? InputsAhead,
        string? QueueItemId, bool Replayed);

    private static string? Text(JsonElement element, string name)
        => element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    /// <summary>
    /// The webhooks a delegation registers for its discussion: completion, and the opt-in question
    /// notification so a worker parked on a question is surfaced instead of timing out.
    /// </summary>
    internal static (string Completion, string Question) CallbackUrls(string discussionId)
        => ($"http://127.0.0.1:18804/api/apps/nova/callbacks/session-complete?discussionId={discussionId}",
            $"http://127.0.0.1:18804/api/apps/nova/callbacks/session-question?discussionId={discussionId}");

    /// <summary>
    /// Provider for a new delegated session. An explicit provider (or one supplied by an
    /// explicitly named Agent) wins. Otherwise the session runs on the same provider as the
    /// calling discussion, resolved the way that discussion's own session is created. An explicit
    /// model without a provider is left to RedCompute so a provider is never paired with another
    /// provider's model. Null falls through to the suite default.
    /// </summary>
    internal static string? EffectiveProvider(DelegateRequest request, DiscussionRead? discussion, AgentInfo callingAgent)
    {
        if (!string.IsNullOrWhiteSpace(request.Provider)) return request.Provider;
        if (!string.IsNullOrWhiteSpace(request.Model)) return null;
        if (!string.IsNullOrWhiteSpace(discussion?.Provider)) return discussion.Provider;
        return string.IsNullOrWhiteSpace(callingAgent.Provider) ? null : callingAgent.Provider;
    }

    private static string StringValue(JsonObject data, string key, string fallback = "") =>
        data[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : fallback;

    internal static IReadOnlyList<LeafEntity> FindMatchingActiveRepositories(
        IEnumerable<LeafEntity> repositories,
        string projectPath) => repositories
        .Where(repository => repository.TypeSlug == "repository")
        .Where(repository => string.Equals(
            StringValue(repository.Data, "status", "active"),
            "active",
            StringComparison.OrdinalIgnoreCase))
        .Where(repository => PathsEqual(
            StringValue(repository.Data, "local_path"),
            projectPath))
        .ToList();

    internal static bool PathsEqual(string? left, string? right)
    {
        if (string.IsNullOrWhiteSpace(left) || string.IsNullOrWhiteSpace(right)) return false;
        try
        {
            var leftPath = Path.GetFullPath(left)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            var rightPath = Path.GetFullPath(right)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return string.Equals(leftPath, rightPath, StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    internal static string? TrustedCallerId(ClaimsPrincipal principal)
    {
        if (principal.Identity?.IsAuthenticated != true) return null;
        var subject = principal.FindFirstValue("sub");
        return string.IsNullOrWhiteSpace(subject)
            || subject.Equals("local-user", StringComparison.OrdinalIgnoreCase)
                ? null : subject;
    }

    internal static string? RequestedNavigationPath(
        ClaimsPrincipal principal, bool? navigate, string sessionId)
        => navigate == true && DiscussionAccessPolicy.IsExplicitHuman(principal)
            ? $"/apps/codered/sessions/{Uri.EscapeDataString(sessionId)}"
            : null;

    internal static bool IsExecutionIdentityFailure(Exception exception)
        => exception.GetType().Name.Equals(
            "ExecutionIdentityValidationException", StringComparison.Ordinal);

    internal static bool IsAdmissionDefinitivelyRejected(RedComputeClient.SendMessageResult? result, bool earlierOutcomeUnknown)
        => !earlierOutcomeUnknown && result is { Success: false, StatusCode: >= 400 and < 500 };

    internal static bool IsPromptAccepted(JsonElement? payload)
    {
        if (payload is not { ValueKind: JsonValueKind.Object } value) return false;
        return value.TryGetProperty("accepted", out var accepted)
                && accepted.ValueKind == JsonValueKind.True
            || value.TryGetProperty("sent", out var sent)
                && sent.ValueKind == JsonValueKind.True;
    }
}

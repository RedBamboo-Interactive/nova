using System.Text.Json;
using System.Text.Json.Nodes;
using Leaf.Sdk.Services;

namespace Leaf.Plugins.Nova;

/// <summary>
/// Automation action <c>nova-session</c> — the kernel's <c>ai-session</c> plus the
/// Nova-specific delivery flow the standalone app used to provide server-side:
/// an optional pre-created discussion announced to the session via a
/// <c>&lt;nova-context&gt;</c> header, and an optional completion report injected
/// into a target discussion (<c>report_to_discussion_id</c>).
///
/// Entity data shape (same keys as kernel ai-session automations):
///   agent   — agent entity id or slug (defaults to Nova)
///   prompt  — the task prompt
///   action_config { preCreateDiscussion?, qualityMode?, timeout? }
/// </summary>
public sealed class NovaSessionActionHandler(
    AgentDirectory agents,
    AgentWorkspaces workspaces,
    DiscussionStore discussions,
    EventInjector injector,
    RedComputeClient redCompute,
    IEntityStore entities,
    IAgentScratchSpace scratchSpace) : IAutomationActionHandler
{
    internal const string DreamingContinuationConfig = "continueMemoryDreaming";

    private static readonly string[] DefaultTools =
        ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "WebFetch", "WebSearch", "TodoWrite"];

    public string ActionType => "nova-session";

    public async Task<JsonObject?> ExecuteAsync(AutomationActionContext context, CancellationToken ct)
    {
        var automation = context.Automation;
        var data = automation.Data;
        var config = context.ActionConfig;

        var prompt = Str(data, "prompt");
        if (string.IsNullOrWhiteSpace(prompt))
            throw new InvalidOperationException("nova-session automation has no prompt");

        var agent = await ResolveAgentAsync(Str(data, "agent"), ct)
            ?? throw new InvalidOperationException($"Agent not found: {Str(data, "agent") ?? "(default)"}");

        var isCodex = agent.Provider?.StartsWith("codex", StringComparison.OrdinalIgnoreCase) == true;

        var continueDreaming = Bool(config, DreamingContinuationConfig);
        if (continueDreaming && (!isCodex || string.IsNullOrWhiteSpace(context.NodeId)))
            throw new InvalidOperationException("Memory Dreaming continuation requires a Codex workflow node");

        // Pre-create the delivery discussion and tell the session about it — same
        // contract the standalone app's automations relied on.
        DiscussionRead? preCreated = null;
        if (Bool(config, "preCreateDiscussion"))
        {
            if (context.Beneficiary.Kind != "user"
                || string.IsNullOrWhiteSpace(context.Beneficiary.Id))
                throw new InvalidOperationException(
                    "nova-session preCreateDiscussion requires an authored, verified user beneficiary");
            preCreated = await discussions.GetOrCreateAutomationDeliveryAsync(
                context.AttemptJobId, agent.Id, context.Beneficiary.Id,
                context.Confidential, ct);
            if (!string.Equals(preCreated.OwnerId, context.Beneficiary.Id,
                    StringComparison.Ordinal))
                throw new InvalidOperationException(
                    $"Automation delivery discussion '{preCreated.Id}' belongs to '{preCreated.OwnerId}', not beneficiary '{context.Beneficiary.Id}'");
        }

        var executionKey = context.NodeId is { Length: > 0 }
            ? $"{context.AttemptJobId:N}-{SanitizeSegment(context.NodeId)}"
            : context.AttemptJobId.ToString("N");
        var scratch = scratchSpace.PrepareExecution(agent.Name, executionKey);
        var workspace = await workspaces.GetForSessionAsync(agent, scratch, ct);
        workspace.GenerateClaudeMd();
        var provenanceContext = new List<ComputeContextReference>
        {
            new("automation", automation.Id.ToString(), automation.Id.ToString(), automation.Name),
        };
        if (preCreated != null)
            provenanceContext.Add(new("discussion", preCreated.Id));
        var provenance = await NovaComputeProvenance.CreateAsync(entities, agent, context.Beneficiary,
            $"automation:{automation.Id}:nova-session", provenanceContext,
            entrypointKind: "automation", method: "POST",
            correlationId: context.CorrelationId,
            parentJobId: context.AttemptJobId.ToString(), ct: ct, cause: ComputeCauses.Agent);

        var childJobs = new JsonArray();
        var timeout = IntOr(config, "timeout") ?? 3600;
        async Task<RedComputeClient.ExecuteResult> ExecutePassAsync(
            string instruction, int passTimeout, string idempotencyKey, bool checkpointContract = false)
        {
            var fullPrompt = ComposePrompt(automation.Name, agent, preCreated, instruction, isCodex,
                scratch.Path, checkpointContract);
            var body = new Dictionary<string, object?>
            {
                ["prompt"] = fullPrompt,
                ["qualityTier"] = Str2(config, "qualityMode"),
                ["provider"] = agent.Provider,
                ["workingDir"] = workspace.WorkspacePath,
                ["allowedTools"] = DefaultTools,
                ["maxTurns"] = 50,
                ["timeout"] = passTimeout,
                ["sandbox"] = isCodex ? "danger-full-access" : null,
                ["networkAccess"] = isCodex,
                ["env"] = scratch.Environment,
                ["addDirs"] = new[] { scratch.Path },
                ["confidential"] = context.Confidential,
                ["unattended"] = true,
            };
            // Keep the placement references after the legacy members for older Compute builds.
            ComputePlacement.AddTo(body, ComputePlacement.ForAgent(agent.Id, agent.Name, executionKey,
                ComputePlacement.ScratchAsAddDir));
            var execution = await redCompute.ExecuteAsync(body, $"Nova: {automation.Name}",
                context.Beneficiary.Id, passTimeout, provenance, ct, idempotencyKey);
            if (execution.JobId is { } childJobId)
                childJobs.Add(childJobId.ToString());
            return execution;
        }

        RedComputeClient.ExecuteResult result;
        if (continueDreaming)
        {
            // Reserve each Compute call's transport grace within the outer workflow budget.
            var passTimeout = Math.Min(1500, timeout / 2 - 120);
            if (passTimeout <= 0)
                throw new InvalidOperationException("Memory Dreaming continuation requires more than four minutes");
            result = await DreamingContinuation.RunAsync(workspace, executionKey,
                (instructions, pass) => ExecutePassAsync($"{prompt}\n\n{instructions}", passTimeout,
                    $"workflow:{context.AttemptJobId}:node:{context.NodeId}:dreaming-pass:{pass}",
                    checkpointContract: true),
                ParseDreamingResult, ct);
        }
        else
        {
            result = await ExecutePassAsync(prompt, timeout, context.IdempotencyKey
                ?? $"automation:{context.AttemptJobId:N}:nova-session");
        }

        if (!result.Success)
            throw new InvalidOperationException(result.Error ?? "AI session reported failure");
        var summary = string.IsNullOrWhiteSpace(result.Text) ? "(no output)" : result.Text;
        var silent = false;
        if (isCodex)
        {
            if (!TryParseAutomationResult(result.Text, out var contractSuccess, out summary, out silent, out _))
                throw new InvalidOperationException("Codex automation returned no valid result contract");
            if (!contractSuccess)
                throw new InvalidOperationException(summary);
        }

        if (Str(data, "report_to_discussion_id") is { } reportTo)
        {
            var target = await discussions.GetAsync(reportTo, ct);
            if (target != null)
            {
                if (context.Confidential
                    && (!target.Confidential
                        || !string.Equals(target.OwnerId, context.Beneficiary.Id,
                            StringComparison.Ordinal)
                        || !string.Equals(target.AgentId, agent.Id,
                            StringComparison.Ordinal)))
                    throw new InvalidOperationException(
                        "Confidential automation output cannot be delivered to a non-confidential or differently owned discussion");
                await injector.InjectAsync(target, summary, null, $"automation:{automation.Name}",
                    idempotencyKey: $"{context.IdempotencyKey ?? $"automation:{context.AttemptJobId:N}:nova-session"}:completion-report", ct: ct);
            }
        }

        var output = new JsonObject
        {
            ["summary"] = summary,
            ["sessionId"] = result.SessionId,
            ["discussionId"] = preCreated?.Id,
            ["silent"] = silent,
        };
        if (childJobs.Count != 0)
            output["child_job_ids"] = childJobs;
        return output;
    }

    private async Task<AgentInfo?> ResolveAgentAsync(string? reference, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(reference))
        {
            var all = await agents.GetAgentsAsync(ct: ct);
            var match = all.FirstOrDefault(a => a.Id == reference || a.Slug == reference);
            if (match != null) return match;
        }
        return agents.NovaAgentId != null ? await agents.GetAgentAsync(agents.NovaAgentId, ct) : null;
    }

    private static string ComposePrompt(string automationName, AgentInfo agent, DiscussionRead? preCreated, string prompt, bool isCodex, string scratchPath, bool checkpointContract)
    {
        // /ai-session/execute takes a single prompt — fold the agent identity in ahead
        // of the task, then the run context, then the task itself. CLAUDE.md in the
        // workspace carries the full protocol; the fold-in keeps identity primary.
        var now = DateTimeOffset.Now;
        var parts = new List<string>();

        if (!string.IsNullOrWhiteSpace(agent.Identity))
            parts.Add(agent.Identity);

        parts.Add($"""
            # Automation: {automationName}
            {(checkpointContract ? "Use the current local clock when the Dreaming skill requires a timestamp." : $"Current date: {now:yyyy-MM-dd} ({now:dddd}), {now:HH:mm} local time.")}
            You are running an automated task. Be concise.
            If there is nothing to do, say so briefly.
            """);

        if (preCreated != null)
        {
            parts.Add($"""
                <nova-context pre-created-discussion="{preCreated.Id}">
                A discussion has already been created for you with ID: {preCreated.Id}.
                Post your content to it using: POST http://127.0.0.1:18804/api/apps/nova/discussions/{preCreated.Id}/nova-message with -H "Authorization: Bearer $REDLEAF_EXECUTION_TOKEN"
                Do NOT create a new discussion — use the one provided.
                </nova-context>
                """);
        }

        parts.Add(prompt);
        parts.Add($"""
            SCRATCH SPACE: Put every disposable artifact, download, probe, generated intermediate,
            and temporary script in {scratchPath}. Never create temp, tmp, or scratch folders inside
            the persistent workspace. Move only deliberate final work into the workspace.
            """);
        if (isCodex)
        {
            parts.Add("""
                AUTOMATION RESULT CONTRACT: Your final response must be exactly one JSON object
                with this shape: {"success":true|false,"summary":"concise result","silent":false}.
                Set success=false when a required check or action was blocked, denied, or incomplete.
                A deliberate skip after verifying its condition counts as success.
                """);
        }
        if (checkpointContract)
        {
            parts.Add("""
                MEMORY DREAMING RESULT CONTRACT: On a partial pass with newly saved reviews,
                add "checkpoint":true to the final JSON object and set "success":false.
                Genuine failure or no progress uses "success":false without "checkpoint".
                Use "success":true only after receipt and cutoff readback.
                """);
        }
        return string.Join("\n\n---\n\n", parts);
    }

    private static DreamingContinuation.Result ParseDreamingResult(string? text)
    {
        if (!TryParseAutomationResult(text, out var success, out var summary, out _, out var checkpoint))
            throw new InvalidOperationException("Codex automation returned no valid result contract");
        return new(success, summary, checkpoint);
    }

    private static bool TryParseAutomationResult(string? text, out bool success, out string summary,
        out bool silent, out bool checkpoint)
    {
        success = false;
        summary = "Codex automation returned an empty result";
        silent = false;
        checkpoint = false;
        if (string.IsNullOrWhiteSpace(text)) return false;

        var candidate = text.Trim();
        if (candidate.StartsWith("```", StringComparison.Ordinal))
        {
            var firstNewline = candidate.IndexOf('\n');
            var lastFence = candidate.LastIndexOf("```", StringComparison.Ordinal);
            if (firstNewline >= 0 && lastFence > firstNewline)
                candidate = candidate[(firstNewline + 1)..lastFence].Trim();
        }

        try
        {
            using var contract = JsonDocument.Parse(candidate);
            var root = contract.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("success", out var successProp)
                || successProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                || !root.TryGetProperty("summary", out var summaryProp)
                || summaryProp.ValueKind != JsonValueKind.String)
                return false;

            success = successProp.GetBoolean();
            summary = summaryProp.GetString() ?? "(no output)";
            silent = root.TryGetProperty("silent", out var silentProp)
                && silentProp.ValueKind == JsonValueKind.True;
            checkpoint = root.TryGetProperty("checkpoint", out var checkpointProp)
                && checkpointProp.ValueKind == JsonValueKind.True;
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static string? Str(JsonObject data, string key)
        => data[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static string? Str2(JsonObject? data, string key)
        => data?[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static string SanitizeSegment(string value)
        => string.Concat(value.Select(character =>
            char.IsAsciiLetterOrDigit(character) || character is '-' or '_'
                ? character
                : '-'));

    private static bool Bool(JsonObject? obj, string key)
    {
        if (obj?[key] is not JsonValue v) return false;
        if (v.TryGetValue<bool>(out var b)) return b;
        return v.TryGetValue<string>(out var s) && string.Equals(s, "true", StringComparison.OrdinalIgnoreCase);
    }

    private static int? IntOr(JsonObject? obj, string key)
    {
        if (obj?[key] is not JsonValue v) return null;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<double>(out var d)) return (int)d;
        if (v.TryGetValue<string>(out var s) && int.TryParse(s, out var parsed)) return parsed;
        return null;
    }
}

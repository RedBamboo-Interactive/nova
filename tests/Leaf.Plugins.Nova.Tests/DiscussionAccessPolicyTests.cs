using System.Security.Claims;
using System.Text.Json;
using Leaf.Plugins.Nova;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Leaf.Plugins.Nova.Tests;

public sealed class DiscussionAccessPolicyTests
{
    private const string Owner = "user-owner";
    private const string Agent = "agent-nova";

    [Fact]
    public void ConfidentialDiscussionAllowsOnlyExplicitOwnerOrOwningAgent()
    {
        var discussion = ConfidentialDiscussion();

        Assert.True(DiscussionAccessPolicy.CanRead(discussion, Human(Owner)));
        Assert.False(DiscussionAccessPolicy.CanRead(discussion, Human("someone-else")));
        Assert.False(DiscussionAccessPolicy.CanRead(discussion, LocalDefault()));
        Assert.True(DiscussionAccessPolicy.CanRead(discussion, BrowserExecution(Owner)));
        Assert.True(DiscussionAccessPolicy.CanRead(discussion, AgentExecution(Agent, Owner)));
        Assert.True(DiscussionAccessPolicy.CanRead(discussion, LegacyAgentExecution(Agent, Owner)));
        Assert.False(DiscussionAccessPolicy.CanRead(discussion, AgentExecution("another-agent", Owner)));
        Assert.False(DiscussionAccessPolicy.CanRead(discussion, AgentExecution(Agent, "another-user")));
    }

    [Fact]
    public void ExternalConversationExecutionCanReadOnlyItsOwningAgentsOwnersDiscussion()
    {
        var discussion = ConfidentialDiscussion();

        Assert.True(DiscussionAccessPolicy.CanRead(
            discussion, AgentExecution(Agent, Owner, "external-conversation")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, AgentExecution("another-agent", Owner, "external-conversation")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, AgentExecution(Agent, "another-user", "external-conversation")));
    }

    [Fact]
    public void BrowserReadRequiresRootNovaAppContextAndExactOwner()
    {
        var discussion = ConfidentialDiscussion();

        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution("another-user")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, subjectId: "local-user")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, appId: "codered", actorId: "nova")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, actorId: "codered")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, actorKind: "agent")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, route: "/apps/codered")));
        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution(Owner, parentExecutionId: Guid.NewGuid().ToString())));
    }

    [Fact]
    public void OnlyExplicitHumanOwnerCanChangeConfidentiality()
    {
        var discussion = ConfidentialDiscussion();

        Assert.True(DiscussionAccessPolicy.CanManageConfidentiality(discussion, Human(Owner)));
        Assert.True(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner)));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(discussion, LocalDefault()));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, AgentExecution(Agent, Owner)));
    }

    [Fact]
    public void BrowserMutationRequiresRootNovaAppContextAndExactOwner()
    {
        var discussion = ConfidentialDiscussion();

        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution("another-user")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner, appId: "codered", actorId: "nova")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner, actorId: "codered")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner, actorKind: "agent")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner, route: "/apps/codered")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution(Owner, parentExecutionId: Guid.NewGuid().ToString())));
    }

    [Fact]
    public void OnlyASignedInRootBrowserCanOpenSessionAttendance()
    {
        Assert.True(DiscussionAccessPolicy.CanAttendSession(BrowserExecution(Owner).User));
        Assert.False(DiscussionAccessPolicy.CanAttendSession(LocalDefault().User));
        Assert.False(DiscussionAccessPolicy.CanAttendSession(BrowserExecution("local-user").User));
        Assert.False(DiscussionAccessPolicy.CanAttendSession(AgentExecution(Agent, Owner, "external-conversation").User));
        Assert.False(DiscussionAccessPolicy.CanAttendSession(BrowserExecution(Owner, actorKind: "automation").User));
        Assert.False(DiscussionAccessPolicy.CanAttendSession(BrowserExecution(Owner, parentExecutionId: Guid.NewGuid().ToString()).User));
    }

    [Fact]
    public void NovaShellServiceOnAnyPageIsNovaAtTheBrowser()
    {
        const string home = "/apps/home";
        const string shell = DiscussionAccessPolicy.ShellServiceStepName;

        // Nova's Home, Float Nova and Leaf Voice mint away from /apps/nova; the kernel names that step.
        Assert.True(DiscussionAccessPolicy.IsPersonAtNovaBrowser(
            BrowserExecution(Owner, route: home, stepName: shell).User, "discussion-1"));
        Assert.True(DiscussionAccessPolicy.IsPersonAtNovaBrowser(
            BrowserExecution(Owner).User, "discussion-1"));

        // An unmarked step on another page, or another app's shell service, is not Nova.
        Assert.Equal("not_nova_surface", DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, route: home).User, "discussion-1").Refusal);
        var codered = DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, appId: "codered", actorId: "codered", route: home, stepName: shell).User,
            "discussion-1");
        Assert.Equal("not_nova_app", codered.Refusal);
        Assert.False(codered.ShellService);
        Assert.False(DiscussionAccessPolicy.IsPersonAtNovaBrowser(
            BrowserExecution(Owner, appId: "codered", actorId: "nova", route: home, stepName: shell).User, "discussion-1"));

        // Every other condition still holds for a shell-service step.
        Assert.Equal("child_execution", DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, route: home, stepName: shell, parentExecutionId: Guid.NewGuid().ToString()).User,
            "discussion-1").Refusal);
        Assert.False(DiscussionAccessPolicy.IsPersonAtNovaBrowser(
            BrowserExecution("local-user", route: home, stepName: shell).User, "discussion-1"));
        Assert.Equal("beneficiary_mismatch", DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, route: home, stepName: shell, subjectId: "someone-else").User, "discussion-1").Refusal);
        Assert.Equal("actor_not_app", DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, actorKind: "agent", route: home, stepName: shell).User, "discussion-1").Refusal);
        Assert.Equal("other_discussion", DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, route: home, stepName: shell, discussionId: "discussion-2").User, "discussion-1").Refusal);
        Assert.Equal("not_execution", DiscussionAccessPolicy.CheckNovaBrowser(Human(Owner).User, "discussion-1").Refusal);

        var passed = DiscussionAccessPolicy.CheckNovaBrowser(
            BrowserExecution(Owner, route: home, stepName: shell).User, "discussion-1");
        Assert.Equal(new DiscussionAccessPolicy.NovaBrowserCheck(null, "nova", home, true), passed);
    }

    [Fact]
    public void NovaShellServiceDoesNotOpenConfidentialDiscussionsOrOwnerSettings()
    {
        var discussion = ConfidentialDiscussion();
        var shell = BrowserExecution(Owner, route: "/apps/home", stepName: DiscussionAccessPolicy.ShellServiceStepName);

        Assert.False(DiscussionAccessPolicy.CanRead(discussion, shell));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(discussion, shell));
        Assert.True(DiscussionAccessPolicy.CanRead(ConfidentialDiscussion() with { Confidential = false }, shell));
    }

    [Fact]
    public void NovaShellServiceSeesDelegationActivityOnlyForNonConfidentialDiscussions()
    {
        // 2026-12-21: a tab opened on Home minted Nova's token as a shell-service step, and the
        // delegations read answered {} there, in Float Nova and in anchored panes on other apps.
        const string home = "/apps/home";
        const string shell = DiscussionAccessPolicy.ShellServiceStepName;
        var open = ConfidentialDiscussion() with { Confidential = false };
        var confidential = ConfidentialDiscussion();
        var service = BrowserExecution(Owner, route: home, stepName: shell);

        Assert.True(DiscussionAccessPolicy.CanReadDelegationActivity(open, service));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(confidential, service));

        // Nova's own route and the owning Agent keep reading both, as before.
        Assert.True(DiscussionAccessPolicy.CanReadDelegationActivity(open, BrowserExecution(Owner)));
        Assert.True(DiscussionAccessPolicy.CanReadDelegationActivity(confidential, BrowserExecution(Owner)));
        Assert.True(DiscussionAccessPolicy.CanReadDelegationActivity(confidential, AgentExecution(Agent, Owner)));
        Assert.True(DiscussionAccessPolicy.CanReadDelegationActivity(open, Human(Owner)));

        // Still the direct policy: not ambient local access, another Agent, another app or another page's plain step.
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open, LocalDefault()));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open, AgentExecution("another-agent", Owner)));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open, BrowserExecution(Owner, route: home)));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open,
            BrowserExecution(Owner, appId: "codered", actorId: "codered", route: home, stepName: shell)));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open,
            BrowserExecution(Owner, route: home, stepName: shell, parentExecutionId: Guid.NewGuid().ToString())));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open,
            BrowserExecution("another-user", route: home, stepName: shell)));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open,
            BrowserExecution(Owner, route: home, stepName: shell, subjectId: "local-user")));
        Assert.False(DiscussionAccessPolicy.CanReadDelegationActivity(open with { AgentId = null }, service));
    }

    [Fact]
    public void LocalDefaultCannotLaunderItselfThroughANovaBrowserToken()
    {
        var discussion = ConfidentialDiscussion("local-user");

        Assert.False(DiscussionAccessPolicy.CanRead(
            discussion, BrowserExecution("local-user")));
        Assert.False(DiscussionAccessPolicy.CanManageConfidentiality(
            discussion, BrowserExecution("local-user")));
    }

    [Fact]
    public void LocalFileAccessIsForTheInstallOwnerOrAdministratorOnly()
    {
        static ClaimsPrincipal With(string sub, string authType, params Claim[] extra)
            => new(new ClaimsIdentity([new Claim("sub", sub), .. extra], authType));

        Assert.True(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With(Owner, "Bearer", new Claim("roles", "admin"))));
        Assert.True(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With(Owner, "Bearer", new Claim("roles", "[\"viewer\",\"Admin\"]"))));
        // An Agent execution acting for the owner carries the owner's subject and roles.
        Assert.True(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With(Owner, "Bearer", new Claim("token_use", "execution"), new Claim("roles", "admin"))));

        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With("someone-else", "Bearer", new Claim("roles", "viewer"))));
        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(With("someone-else", "Bearer")));
        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With("someone-else", "Bearer", new Claim("token_use", "execution"), new Claim("roles", "[\"viewer\"]"))));
        // A browser on this machine before sign-in: local images in chat must keep working.
        Assert.True(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With("local-user", "LocalDefault", new Claim("roles", "[\"admin\"]"))));
        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With("local-user", "Bearer", new Claim("roles", "admin"))));
        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(
            With("system", "Bearer", new Claim("roles", "admin"))));
        Assert.False(DiscussionAccessPolicy.IsInstallOwnerOrAdministrator(new ClaimsPrincipal(new ClaimsIdentity())));
    }

    private static DiscussionRead ConfidentialDiscussion(string owner = Owner) => new(
        "discussion-1", "Private", "session-1", DiscussionStatus.Idle,
        DateTime.UtcNow, DateTime.UtcNow, 1, null, owner, Guid.NewGuid(), Agent,
        Confidential: true);

    private static DefaultHttpContext Human(string userId)
        => Context(new ClaimsIdentity([new Claim("sub", userId)], "Bearer"));

    private static DefaultHttpContext LocalDefault()
        => Context(new ClaimsIdentity([new Claim("sub", "local-user")], "LocalDefault"));

    private static DefaultHttpContext AgentExecution(
        string agentId, string beneficiaryId, string? contextKind = null)
    {
        var identity = JsonSerializer.Serialize(new
        {
            app = new { id = "nova", name = "Nova" },
            actor = new { kind = "agent", id = "nova", entityId = agentId },
            beneficiary = new { kind = "user", id = beneficiaryId },
            context = contextKind is null
                ? Array.Empty<object>()
                : [new { kind = contextKind, id = "binding-1" }],
        });
        return ExecutionContext(beneficiaryId, identity);
    }

    private static DefaultHttpContext LegacyAgentExecution(string agentId, string beneficiaryId)
    {
        var identity = JsonSerializer.Serialize(new
        {
            actor = new { kind = "agent", entityId = agentId },
            beneficiary = new { kind = "user", id = beneficiaryId },
        });
        return ExecutionContext(beneficiaryId, identity);
    }

    private static DefaultHttpContext BrowserExecution(
        string beneficiaryId,
        string appId = "nova",
        string actorId = "nova",
        string actorKind = "app",
        string route = "/apps/nova/chat/discussion-1",
        string? parentExecutionId = null,
        string? subjectId = null,
        string? stepName = null,
        string? discussionId = null)
    {
        var context = new List<object> { new { kind = "browser", name = stepName, route } };
        if (discussionId is not null) context.Add(new { kind = "discussion", id = discussionId });
        var identity = JsonSerializer.Serialize(new
        {
            app = new { id = appId, name = appId },
            actor = new { kind = actorKind, id = actorId, name = actorId },
            beneficiary = new { kind = "user", id = beneficiaryId },
            context,
            parentExecutionId,
        });
        return ExecutionContext(subjectId ?? beneficiaryId, identity);
    }

    private static DefaultHttpContext ExecutionContext(string subjectId, string identity)
    {
        return Context(new ClaimsIdentity([
            new Claim("sub", subjectId),
            new Claim("token_use", "execution"),
            new Claim("execution_identity", identity),
        ], "Bearer"));
    }

    private static DefaultHttpContext Context(ClaimsIdentity identity)
        => new() { User = new ClaimsPrincipal(identity) };
}

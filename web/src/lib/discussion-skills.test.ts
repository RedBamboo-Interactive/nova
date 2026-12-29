import test from "node:test"
import assert from "node:assert/strict"
import {
  filterSkills,
  pendingSkillRequests,
  readSkillAttachments,
  skillAvailability,
  skillAvailabilityLabel,
  skillChipTitle,
  skillOriginLabel,
  skillRequestApproval,
  skillRequestPath,
  skillsPath,
  capabilityPath,
  attachmentOrigin,
  infoAttachments,
  infoRequests,
  type SkillAttachment,
  type SkillRequest,
} from "./discussion-skills.ts"

const mine: SkillAttachment = { kind: "skill", entityId: "e1", slug: "mail", name: "Mail", attachedBy: "user", attachedAt: "2026-11-24T19:00:00Z" }
const hers: SkillAttachment = { ...mine, entityId: "e2", slug: "outfit", name: "Outfit", attachedBy: "agent" }
const request: SkillRequest = {
  id: "r1", kind: "skill", entityId: "e3", slug: "voice", name: "Voice", reason: "Laurent asked for a voice note",
  requestedById: "nova", requestedAt: "2026-11-24T19:00:00Z", status: "pending",
}

test("a chip says who put the Skill here", () => {
  assert.equal(skillOriginLabel(mine, "Nova"), "you")
  assert.equal(skillOriginLabel(hers, "Nova"), "Nova")
  assert.equal(skillOriginLabel(hers, null), "agent")
  assert.match(skillChipTitle({ ...hers, approvedById: "me" }, "Nova"), /Nova asked, you approved\. This discussion only\./)
})

test("a waiting request becomes the shared approval card with attach-or-not only", () => {
  const approval = skillRequestApproval(request)
  assert.equal(approval.requestId, "r1")
  assert.equal(approval.outcome, null)
  assert.equal(approval.request.toolName, "Attach Skill · Voice")
  assert.deepEqual(approval.request.presentation, {
    icon: "ph-puzzle-piece", kind: "Skill", title: "Attach Voice to this discussion", reason: "Laurent asked for a voice note",
  })
  assert.deepEqual(approval.request.options, ["allow_once", "deny"])
})

test("only pending requests draw a card", () => {
  assert.deepEqual(pendingSkillRequests([request, { ...request, id: "r2", status: "declined" }]).map(r => r.id), ["r1"])
  assert.deepEqual(pendingSkillRequests(undefined), [])
})

test("the picker says where each Skill stands for this discussion", () => {
  const view = { items: [mine], defaults: [{ entityId: "d", slug: "d", name: "D", description: "" }], optional: [{ entityId: "o", slug: "o", name: "O", description: "" }] }
  assert.equal(skillAvailability({ entityId: "e1" }, view), "attached")
  assert.equal(skillAvailability({ entityId: "d" }, view), "default")
  assert.equal(skillAvailability({ entityId: "o" }, view), "optional")
  assert.equal(skillAvailability({ entityId: "x" }, view), null)
  assert.equal(skillAvailabilityLabel("optional", "Nova"), "Nova may attach it")
  assert.equal(skillAvailabilityLabel(null, "Nova"), undefined)
})

test("search matches name, slug and description", () => {
  const skills = [
    { entityId: "1", slug: "smart-home", name: "Smart home", description: "Sonos and Hue" },
    { entityId: "2", slug: "mail", name: "Mail", description: "Gmail, read-only" },
  ]
  assert.deepEqual(filterSkills(skills, "hue").map(s => s.slug), ["smart-home"])
  assert.deepEqual(filterSkills(skills, "MAIL").map(s => s.slug), ["mail"])
  assert.equal(filterSkills(skills, "  ").length, 2)
})

test("records from the server are read defensively", () => {
  assert.deepEqual(readSkillAttachments([mine, null, { slug: "x" }]).map(s => s.slug), ["mail"])
  assert.deepEqual(readSkillAttachments("nope"), [])
})

test("routes escape the ids", () => {
  assert.equal(skillsPath("d 1"), "/api/apps/nova/discussions/d%201/skills")
  assert.equal(skillRequestPath("d1", "r/1"), "/api/apps/nova/discussions/d1/capability-requests/r%2F1")
  assert.equal(capabilityPath("d 1", "mcp"), "/api/apps/nova/discussions/d%201/mcp-servers")
  assert.equal(capabilityPath("d1", "skill"), "/api/apps/nova/discussions/d1/skills")
})

test("an MCP server request and chip say MCP server", () => {
  const approval = skillRequestApproval({ ...request, kind: "mcp", name: "Galaxus" })
  assert.equal(approval.request.toolName, "Attach MCP server · Galaxus")
  assert.equal(approval.key, "mcp-request:r1")
  assert.match(skillChipTitle({ ...hers, kind: "mcp" }, "Nova"), /Leaf's MCP gateway/)
})

test("the Capabilities tab lists Skills then MCP servers, says who attached each, and shows a server's host", () => {
  const galaxus: SkillAttachment = { kind: "mcp", entityId: "s1", slug: "galaxus", name: "Galaxus", attachedBy: "agent", attachedAt: "2026-11-29T09:00:00Z" }
  const about = new Map([
    ["e1", { description: " Read the owner's mail. " }],
    ["s1", { description: "Swiss shop catalogue", url: "https://mcp.galaxus.ch/" }],
  ])
  const items = infoAttachments([mine, { ...hers, approvedById: "me" }], [galaxus], about, "Nova")
  assert.deepEqual(items.map(item => [item.kind, item.name, item.origin, item.description, item.detail]), [
    ["skill", "Mail", "You attached it", "Read the owner's mail.", null],
    ["skill", "Outfit", "Nova asked, you approved", null, null],
    ["mcp", "Galaxus", "Nova attached it", "Swiss shop catalogue", "mcp.galaxus.ch"],
  ])
  assert.equal(attachmentOrigin(hers, null), "The agent attached it")
  assert.equal(infoAttachments([], [{ ...galaxus, kind: "skill" }], new Map([["s1", { url: "not a url" }]]), "Nova")[0]!.detail, null)
})

test("the Capabilities tab shows pending requests only, an MCP server's as one", () => {
  const server: SkillRequest = { ...request, id: "r2", kind: "skill", name: "Weather" }
  const cards = infoRequests([request, { ...request, id: "r0", status: "declined" }], [server])
  assert.deepEqual(cards.map(card => card.id), ["r1", "r2"])
  assert.match(cards[1]!.approval.request.toolName, /MCP server/)
})

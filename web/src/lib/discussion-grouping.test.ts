import { test } from "node:test"
import assert from "node:assert/strict"
import { discussionGroupingMode, discussionLabel, discussionSections, metadataDiscussionGroup, groupingInputKey, groupingStillVisible, moveDiscussionGroup, sidebarDiscussionTitle, type DiscussionGroupingSort, type DiscussionGroupSortMode, type DiscussionGroupingView } from "./discussion-grouping.ts"
import { getAdjacentSidebarDiscussion, getSidebarDiscussionOrder } from "./discussion-navigation.ts"
import type { DiscussionInfo } from "./types.ts"
const make = (id: string, title = id, extra: Partial<DiscussionInfo> = {}): DiscussionInfo => ({ id, entityId: id, title, type: "chat", status: "idle", sessionId: null, agentId: "nova", messageCount: 1, lastReadAt: null, createdAt: "2026-11-19T00:00:00Z", lastActivity: "2026-11-19T00:00:00Z", ...extra })
const rows = [make("triage"), make("hud"), make("icons"), make("roleplay"), make("cloud"), make("live", "Live", { type: "live" }), make("heartbeat", "Heartbeat", { type: "heartbeat" })]
const view: DiscussionGroupingView = { fingerprint: "f", sourceFingerprint: "f", updatedAt: null, retryAfterSeconds: 0, groupOrder: ["Lands of Lore", "Leaf"], assignments: [
  { discussionId: "hud", sourceTitle: "hud", group: "Lands of Lore", label: "Inventory", icon: "layout" },
  { discussionId: "icons", sourceTitle: "icons", group: "Lands of Lore", label: "Icons", icon: "image" },
  { discussionId: "triage", sourceTitle: "triage", group: "Leaf", label: "Grouping", icon: "chats-circle" },
  { discussionId: "cloud", sourceTitle: "cloud", group: "Leaf", label: "Nodes", icon: "cloud" },
] }
test("groups every visible chat once and keeps live outside groups", () => {
  const order = getSidebarDiscussionOrder(rows, null, view).map(d => d.id)
  assert.deepEqual(order, ["live", "hud", "icons", "triage", "cloud", "roleplay"])
  assert.equal(new Set(order).size, order.length)
  assert.deepEqual(getSidebarDiscussionOrder(rows, null).map(d => d.id), ["live", "triage", "hud", "icons", "roleplay", "cloud"])
})
test("new grouping choices preserve the legacy project preference", () => {
  assert.equal(discussionGroupingMode({ groupDiscussions: true }), "project")
  assert.equal(discussionGroupingMode({ groupDiscussions: false }), "none")
  assert.equal(discussionGroupingMode({ groupDiscussions: true, discussionGrouping: "none" }), "none")
  assert.equal(discussionGroupingMode({ groupDiscussions: true, discussionGrouping: "node" }), "node")
})

test("Agent grouping uses stable identity and shares filtered and collapsed order with navigation", () => {
  const data = [
    make("one"), make("two", "two", { agentId: "other" }), make("three", "three", { confidential: true }),
    rows[5], rows[6],
  ]
  const names = new Map([["nova", "Same name"], ["other", "Same name"]])
  const sort: DiscussionGroupingSort = {
    mode: "manual", manualOrder: ["agent:other", "agent:nova"],
    groupFor: discussion => metadataDiscussionGroup(discussion, "agent", names),
  }
  const sections = discussionSections(data, null, sort)
  assert.deepEqual(sections.slice(0, 2).map(section => [section.key, section.name]), [
    ["agent:other", "Same name"], ["agent:nova", "Same name"],
  ])
  assert.deepEqual(getSidebarDiscussionOrder(data, null, null, [], sort).map(row => row.id), ["live", "two", "one", "three"])
  assert.equal(getAdjacentSidebarDiscussion(data, "live", 1, null, null, ["agent:other"], sort)?.id, "one")
  assert.deepEqual(getSidebarDiscussionOrder(data, "nova", null, [], sort).map(row => row.id), ["live", "one", "three"])
})

test("Node grouping follows configured placement and handles automatic and unavailable nodes", () => {
  const names = new Map([["studio", "Studio PC"]])
  const data = [make("automatic"), make("pinned", "Pinned", { nodeId: "studio" }), make("missing", "Missing", { nodeId: "retired" })]
  const sort: DiscussionGroupingSort = {
    mode: "alphabetical", manualOrder: [],
    groupFor: discussion => metadataDiscussionGroup(discussion, "node", names),
  }
  assert.deepEqual(discussionSections(data, null, sort).map(section => [section.name, section.items[0].id]), [
    ["Automatic", "automatic"], ["Studio PC", "pinned"], ["Unavailable node", "missing"],
  ])
  assert.equal(metadataDiscussionGroup({ ...data[1], status: "archiving" }, "node", names), undefined)
  assert.equal(discussionLabel(data[1], null), undefined)
})

test("keyboard navigation follows grouped visible order", () => {
  assert.equal(getAdjacentSidebarDiscussion(rows, "icons", 1, null, view)?.id, "triage")
  assert.equal(getAdjacentSidebarDiscussion(rows, "hud", -1, null, view)?.id, "live")
  assert.equal(getAdjacentSidebarDiscussion(rows, "roleplay", 1, null, view)?.id, "live")
})
test("flat sorting and keyboard navigation share the visible order", () => {
  const sort: DiscussionGroupingSort = { mode: "activity", manualOrder: [], discussionMode: "alphabetical" }
  assert.deepEqual(discussionSections(rows.filter(row => row.type === "chat"), null, sort)[0].items.map(row => row.id),
    ["cloud", "hud", "icons", "roleplay", "triage"])
  assert.equal(getAdjacentSidebarDiscussion(rows, "live", 1, null, null, [], sort)?.id, "cloud")
})
test("one visible discussion keeps its project heading while uncertain rows stay loose", () => {
  const subset = [make("new"), rows[1], rows[3]]
  const sections = discussionSections(subset, view)
  assert.deepEqual(sections.map(section => section.name), ["Lands of Lore", null])
  assert.deepEqual(sections[0].items.map(d => d.id), ["hud"])
  assert.deepEqual(sections[1].items.map(d => d.id), ["new", "roleplay"])
})
test("agent filtering cannot introduce hidden discussion IDs", () => {
  const mixed = rows.map(d => d.id === "icons" ? { ...d, agentId: "another" } : d)
  assert.equal(getSidebarDiscussionOrder(mixed, "nova", view).some(d => d.id === "icons"), false)
})
test("labels never replace canonical titles or decorate confidential rows; a renamed row keeps only its group", () => {
  assert.equal(discussionLabel(rows[1], view)?.label, "Inventory")
  assert.equal(rows[1].title, "hud")
  assert.equal(discussionLabel({ ...rows[1], confidential: true }, view), undefined)
  const renamed = discussionLabel({ ...rows[1], title: "New subject" }, view)
  assert.equal(renamed?.group, "Lands of Lore")
  assert.equal(renamed?.icon, "layout")
  assert.equal(renamed?.label, "")
  assert.equal(sidebarDiscussionTitle({ ...rows[1], title: "New subject" }, renamed?.label), "New subject")
  assert.equal(discussionLabel({ ...rows[1], status: "archiving" }, view), undefined)
})
test("status, read markers and activity do not cause classifier work", () => {
  const key = groupingInputKey(rows)
  assert.equal(groupingInputKey(rows.map(d => ({ ...d, status: "thinking", lastActivity: "2026-11-20", readConversationRevision: 10 }))), key)
  assert.equal(groupingInputKey([...rows].reverse()), key)
  assert.notEqual(groupingInputKey(rows.map(d => d.id === "hud" ? { ...d, title: "Renamed" } : d)), key)
})
test("grouping refreshes only when a discussion crosses the 1, 3 and 8 message steps", () => {
  const key = (messageCount: number) => groupingInputKey([make("stable", "Stable title", { messageCount })])
  assert.notEqual(key(0), key(1))
  assert.equal(key(1), key(2))
  assert.notEqual(key(2), key(3))
  assert.equal(key(3), key(7))
  assert.notEqual(key(7), key(8))
  assert.equal(key(8), key(9))
  assert.equal(key(8), key(500))
  assert.notEqual(key(20), groupingInputKey([make("stable", "Stable title", { messageCount: 20, sessionId: "new-session" })]))
})
test("closing a row leaves the other sections visible through the pending archive and undo", () => {
  const closing = rows.map(row => row.id === "hud" ? { ...row, status: "archiving" as const } : row)
  const without = rows.filter(row => row.id !== "hud")
  assert.equal(groupingStillVisible(view, closing), true)
  assert.equal(groupingStillVisible(view, without), true)
  assert.deepEqual(discussionSections(closing, view).map(section => section.name), ["Lands of Lore", "Leaf", null])
  assert.equal(discussionSections(closing, view)[0].items.some(row => row.id === "hud"), false)
  assert.equal(groupingStillVisible(view, rows), true)
  assert.equal(groupingStillVisible(view, closing.map(row => row.id === "hud" ? { ...row, confidential: true } : row)), false)
})
test("an added row stays loose and a renamed row keeps its section with its live title", () => {
  const latest = [...rows.map(row => row.id === "hud" ? { ...row, title: "Renamed subject" } : row), make("new")]
  assert.equal(groupingStillVisible(view, latest), true)
  const sections = discussionSections(latest, view)
  assert.deepEqual(sections.map(section => section.name), ["Lands of Lore", "Leaf", null])
  assert.deepEqual(sections[0].items.map(row => row.id), ["hud", "icons"])
  assert.deepEqual(sections[2].items.map(row => row.id), ["roleplay", "live", "heartbeat", "new"])
  const hud = sections[0].items.find(row => row.id === "hud")!
  assert.equal(sidebarDiscussionTitle(hud, discussionLabel(hud, view)?.label), "Renamed subject")
  // Alphabetical row sorting also uses the live title rather than the stale label "Inventory".
  const sorted = discussionSections(latest, view, { mode: "activity", manualOrder: [], discussionMode: "alphabetical" })
  assert.deepEqual(sorted.find(section => section.name === "Lands of Lore")!.items.map(row => row.id), ["icons", "hud"])
})
test("one missing row no longer blanks the other groups; a newly confidential source still withdraws the view", () => {
  assert.equal(groupingStillVisible(view, rows), true)
  const deleted = rows.filter(d => d.id !== "hud")
  assert.equal(groupingStillVisible(view, deleted), true)
  const sections = discussionSections(deleted, view)
  assert.deepEqual(sections.map(section => section.name), ["Lands of Lore", "Leaf", null])
  assert.deepEqual(sections[0].items.map(row => row.id), ["icons"])
  assert.deepEqual(sections[1].items.map(row => row.id), ["triage", "cloud"])
  assert.equal(groupingStillVisible(view, rows.map(d => d.id === "hud" ? { ...d, confidential: true } : d)), false)
  assert.equal(groupingStillVisible(view, rows.map(d => d.id === "hud" ? { ...d, type: "live" as const } : d)), false)
})
test("a group whose only member left draws no empty section or foreign thumbnail", () => {
  const withThumbnail: DiscussionGroupingView = { ...view, groups: [{ name: "Leaf", icon: "cloud", thumbnailDiscussionId: "cloud" }] }
  const remaining = rows.filter(d => d.id !== "hud" && d.id !== "icons" && d.id !== "cloud")
  const sections = discussionSections(remaining, withThumbnail)
  assert.deepEqual(sections.map(section => section.name), ["Leaf", null])
  assert.equal(sections[0].thumbnailDiscussionId, undefined)
})


test("group visuals are explicit and independent of row activity order", () => {
  const visuals: DiscussionGroupingView = { ...view, groups: [
    { name: "Lands of Lore", icon: "mountains", thumbnailDiscussionId: "icons" },
    { name: "Leaf", icon: "leaf", thumbnailDiscussionId: null },
  ] }
  const groups = discussionSections(rows, visuals)
  assert.equal(groups[0].icon, "mountains")
  assert.equal(groups[0].thumbnailDiscussionId, "icons")
  assert.equal(groups[1].icon, "leaf")
  assert.equal(groups[1].thumbnailDiscussionId, undefined)
  assert.equal(discussionSections([...rows].reverse(), visuals)[0].icon, "mountains")
  assert.equal(discussionSections(rows, view)[0].icon, "chats-circle")
})

test("filtered out or foreign group representatives cannot trigger thumbnail reads", () => {
  const visuals: DiscussionGroupingView = { ...view, groups: [
    { name: "Lands of Lore", icon: "mountains", thumbnailDiscussionId: "cloud" },
  ] }
  assert.equal(discussionSections(rows, visuals)[0].thumbnailDiscussionId, undefined)
})


test("sorts project headings without changing rows, Live, or Ungrouped", () => {
  const dated = rows.map(row => row.id === "cloud" ? { ...row, lastActivity: "2026-11-21T00:00:00Z" } : row)
  const groups = (mode: DiscussionGroupSortMode, manualOrder: string[] = []) =>
    discussionSections(dated, view, { mode, manualOrder }).map(section => [section.name, section.items.map(row => row.id)])

  const lands = ["Lands of Lore", ["hud", "icons"]]
  const leaf = ["Leaf", ["triage", "cloud"]]
  assert.deepEqual(groups("activity").slice(0, 2), [leaf, lands])
  assert.deepEqual(groups("alphabetical").slice(0, 2), [lands, leaf])
  assert.deepEqual(groups("manual", ["Leaf", "Unavailable"]).slice(0, 2), [leaf, lands])

  const sort = { mode: "activity", manualOrder: [] } as const
  assert.deepEqual(getSidebarDiscussionOrder(dated, null, view, [], sort).map(row => row.id),
    ["live", "triage", "cloud", "hud", "icons", "roleplay"])
  assert.equal(getAdjacentSidebarDiscussion(dated, "cloud", 1, null, view, [], sort)?.id, "hud")
  assert.equal(getAdjacentSidebarDiscussion(dated, "cloud", 1, null, view, ["Lands of Lore"], sort)?.id, "roleplay")

  const updates = dated.map(row => row.id === "icons" ? { ...row, lastActivity: "2026-11-22T00:00:00Z" } : row)
  assert.equal(discussionSections(updates, view, sort)[0].name, "Lands of Lore")
  const scoped = dated.filter(row => row.id !== "triage")
  assert.equal(discussionSections(scoped, view, { mode: "size", manualOrder: [] })[0].name, "Lands of Lore")
})

test("manual reorder keeps filtered and temporarily absent projects in their saved slots", () => {
  const order = ["First", "Filtered", "Second", "Temporarily absent", "Third"]
  const visible = ["First", "Second", "Third"]
  assert.deepEqual(moveDiscussionGroup(order, visible, "Third", "First"),
    ["Third", "Filtered", "First", "Temporarily absent", "Second"])
  assert.deepEqual(moveDiscussionGroup(order, visible, "First", "Second"),
    ["Second", "Filtered", "First", "Temporarily absent", "Third"])
  assert.equal(moveDiscussionGroup(order, visible, "First", "Filtered"), null)
  assert.equal(moveDiscussionGroup(order, visible, "First", "First"), null)
})


test("sorts rows independently of manual heading order and uses the visible title", () => {
  const data = [
    ...rows.filter(row => row.type === "chat").map(row => row.id === "hud" ? { ...row, lastActivity: "2026-11-23T00:00:00Z" } :
      row.id === "icons" ? { ...row, createdAt: "2026-11-21T00:00:00Z" } : row),
    make("other", "Another topic"),
  ]
  const sort: DiscussionGroupingSort = { mode: "manual", manualOrder: ["Leaf", "Lands of Lore"], discussionMode: "alphabetical" }
  const rowOrder = (options: DiscussionGroupingSort) =>
    discussionSections(data, view, options).map(section => [section.name, section.items.map(row => row.id)])

  assert.deepEqual(rowOrder(sort).slice(0, 2), [
    ["Leaf", ["triage", "cloud"]],
    ["Lands of Lore", ["icons", "hud"]],
  ])
  assert.deepEqual(rowOrder({ ...sort, refineTitles: false }).slice(0, 2), [
    ["Leaf", ["cloud", "triage"]],
    ["Lands of Lore", ["hud", "icons"]],
  ])
  assert.deepEqual(rowOrder(sort).at(-1), [null, ["other", "roleplay"]])
  assert.deepEqual(rowOrder({ ...sort, discussionMode: "activity" })[1], ["Lands of Lore", ["hud", "icons"]])
  assert.deepEqual(rowOrder({ ...sort, discussionMode: "newest" })[1], ["Lands of Lore", ["icons", "hud"]])
  assert.deepEqual(rowOrder({ ...sort, discussionMode: "oldest" })[1], ["Lands of Lore", ["hud", "icons"]])
  assert.equal(getAdjacentSidebarDiscussion(data, "cloud", 1, null, view, [], sort)?.id, "icons")
  assert.equal(getAdjacentSidebarDiscussion(data, "cloud", 1, null, view, ["Lands of Lore"], sort)?.id, "other")
  assert.equal(getAdjacentSidebarDiscussion(data, "cloud", 1, null, null, [], sort)?.id, "hud")
})

test("a single failed grouping pass retries quietly after the server backoff", async () => {
  const { groupingAutoRetryDelayMs, groupingFailureVisible, GROUPING_MAX_AUTO_RETRIES } = await import("./discussion-grouping.ts")
  assert.equal(groupingFailureVisible(0), false)
  assert.equal(groupingFailureVisible(1), false)
  assert.equal(groupingFailureVisible(2), true)
  assert.equal(groupingAutoRetryDelayMs(0, 120), null)
  assert.equal(groupingAutoRetryDelayMs(1, 120), 121_000)
  assert.equal(groupingAutoRetryDelayMs(1, 0), 6_000)
  assert.equal(groupingAutoRetryDelayMs(GROUPING_MAX_AUTO_RETRIES, 120), 121_000)
  assert.equal(groupingAutoRetryDelayMs(GROUPING_MAX_AUTO_RETRIES + 1, 120), null)
})

async function groupingRefreshHarness(t: import("node:test").TestContext) {
  const { createGroupingRefresh } = await import("./discussion-grouping.ts")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const state = { reads: 0, posts: 0, key: "k0", loading: [] as boolean[], unavailable: [] as boolean[], retryPending: [] as boolean[] }
  const views = { read: [] as DiscussionGroupingView[], refresh: [] as DiscussionGroupingView[] }
  const refresh = createGroupingRefresh({
    read: async () => { state.reads++; return views.read.shift() ?? fail("unexpected read") },
    refresh: async () => { state.posts++; return views.refresh.shift() ?? fail("unexpected refresh") },
    inputKey: () => state.key,
    accept: () => {},
    setLoading: value => state.loading.push(value),
    setUnavailable: value => state.unavailable.push(value),
    setRetryPending: value => state.retryPending.push(value),
  })
  t.after(() => refresh.dispose())
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush() }
  return { refresh, state, views, flush, tick }
}
function fail(message: string): never { throw new Error(message) }
const groupingView = (over: Partial<DiscussionGroupingView>): DiscussionGroupingView =>
  ({ ...view, fingerprint: "now", sourceFingerprint: "before", retryAfterSeconds: 0, ...over })

test("a stale view inside the pass floor waits for exactly one re-check without counting a failure", async t => {
  const { refresh, state, views, flush, tick } = await groupingRefreshHarness(t)
  views.read.push(groupingView({ nextPassAfterSeconds: 120 }))
  refresh.start()
  await flush()
  assert.equal(state.reads, 1)

  // Changes and a Retry press during the wait start no request and never bypass the floor.
  for (let i = 1; i <= 3; i++) {
    state.key = "k" + i
    refresh.listChanged()
  }
  refresh.retry()
  await tick(120_999)
  assert.equal(state.reads, 1)
  assert.equal(state.posts, 0)

  // The re-check finds the floor over; the first pass still waits for the 600 ms debounce.
  views.read.push(groupingView({}))
  views.refresh.push(groupingView({ sourceFingerprint: "now" }))
  await tick(1)
  assert.equal(state.reads, 2)
  await tick(599)
  assert.equal(state.posts, 0)
  await tick(1)
  assert.equal(state.posts, 1)
  assert.equal(state.unavailable.includes(true), false)
  assert.equal(state.retryPending.at(-1), false)
  assert.equal(state.loading.at(-1), false)
  assert.equal(state.loading.filter(Boolean).length, 1)
})

test("repeated pass-floor waits never exhaust the automatic failure retries or show the banner", async t => {
  const { GROUPING_MAX_AUTO_RETRIES } = await import("./discussion-grouping.ts")
  const { refresh, state, views, flush, tick } = await groupingRefreshHarness(t)
  const rounds = GROUPING_MAX_AUTO_RETRIES + 2
  // A pass that succeeded while the list moved on, then floors seen by GET.
  views.read.push(groupingView({}))
  views.refresh.push(groupingView({ nextPassAfterSeconds: 180, attemptFailed: null }))
  for (let i = 0; i < rounds; i++) views.read.push(groupingView({ nextPassAfterSeconds: 30 }))
  views.read.push(groupingView({ sourceFingerprint: "now" }))
  refresh.start()
  await flush()
  await tick(600)
  assert.equal(state.posts, 1)
  await tick(181_000)
  for (let i = 0; i < rounds; i++) await tick(31_000)
  assert.equal(state.reads, rounds + 2)
  assert.equal(state.posts, 1)
  assert.equal(state.unavailable.includes(true), false)
  assert.equal(views.read.length, 0)
})

test("a failure waits for the longer of its backoff and the pass floor and still counts", async t => {
  const { refresh, state, views, flush, tick } = await groupingRefreshHarness(t)
  views.read.push(groupingView({}))
  views.refresh.push(groupingView({ retryAfterSeconds: 120, nextPassAfterSeconds: 150, attemptFailed: true }))
  refresh.start()
  await flush()
  await tick(600)
  assert.equal(state.posts, 1)
  views.read.push(groupingView({ sourceFingerprint: "now" }))
  await tick(150_999)
  assert.equal(state.reads, 1)
  await tick(1)
  assert.equal(state.reads, 2)
  // One failure retries quietly; the banner is for repeated failures.
  assert.equal(state.unavailable.includes(true), false)
})

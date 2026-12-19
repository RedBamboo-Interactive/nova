import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { test } from "node:test"

const pane = readFileSync(new URL("./DiscussionPane.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")

test("the pane is memoised and reads no runtime context, so only its props re-render it", () => {
  assert.match(pane, /export const DiscussionPane = memo\(function DiscussionPane\(/)
  // AppContext changes on every runtime render: a pane reading it would re-render with every discussion.
  assert.doesNotMatch(pane, /\buseDisc\(|\buseNovaAgents\(|\buseSidebarGrouping\(|\buseNovaPendingContext\(/)
})

test("the centre renders through the pane with its own view from the runtime", () => {
  assert.match(chatView, /const activeView = viewOf\(activeDiscussionId\)/)
  assert.match(chatView, /<DiscussionPane\s+discussionId=\{activeDiscussionId\}\s+focused=\{centreFocused\}\s+view=\{activeView\}/)
  // One pane in the chat's place whatever the selection state: its hooks keep their state across a switch.
  assert.match(chatView, /ready=\{!!activeDiscussion && !discussionSelectionPending\}\s+placeholder=\{chatPlaceholder\}/)
  assert.doesNotMatch(chatView, /<ChatPanel\b/)
})

test("voice, Journal, avatar, title editing and shortcuts stay with ChatView", () => {
  assert.doesNotMatch(pane, /VoiceSessionPanel|JournalView|TransitioningAgentAvatar|EditableTitle|useCommand|useConversationShortcuts|DiscussionSidebar/)
  // The Voice panel sits beside the chat (the centre's, or an anchored pane's), never inside DiscussionPane.
  assert.match(chatView, /<DiscussionVoicePanel/)
  assert.match(chatView, /<JournalView/)
  assert.match(chatView, /<EditableTitle/)
})

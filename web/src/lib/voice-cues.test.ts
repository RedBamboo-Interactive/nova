import { test } from "node:test"
import assert from "node:assert/strict"
import type { MessageBlock, MessagePart } from "@redbamboo/chat"
import { INTERNAL_INPUT_KEY } from "./silent-settle.ts"
import { hideVoiceCues, withoutVoiceCues } from "./voice-cues.ts"

const text = (content: string, extra: Partial<MessagePart> = {}): MessagePart => ({ type: "text", content, ...extra })
const block = (id: string, role: MessageBlock["role"], ...parts: MessagePart[]): MessageBlock =>
  ({ id, role, parts, timestamp: "2026-12-30T10:00:00.000Z", metadata: { messageUid: id } })
const event = (id: string) => block(id, "assistant",
  { type: "tool_use", content: "", toolName: "event:heartbeat", toolInput: "{}" })
const final = { phase: "final_answer" } as const
const spoken = block("voice:vs_1:deleg_1:user", "user", text("Hi [there]"))
const shown = (blocks: MessageBlock[]) => hideVoiceCues(blocks).map(item => item.parts.map(part => part.content).join("|"))

test("cues go, other brackets stay", () => {
  for (const [written, expected] of [
    ["[chuckles] Okay, yeah.", "Okay, yeah."],
    ["Well [sighs] okay [laughs].", "Well okay."],
    ["[laughs] [clicks tongue] Right.\n\n[quietly] Yes.", "Right.\n\nYes."],
    ["[rit doucement]\n\nD'accord.", "D'accord."],
    ["See [the page](https://x.y) and [1] and [a, b].", "See [the page](https://x.y) and [1] and [a, b]."],
    ["- [x] done\n- [ ] open", "- [x] done\n- [ ] open"],
    ["Use `items[index]`.\n```\na[key] = 1\n```", "Use `items[index]`.\n```\na[key] = 1\n```"],
  ]) assert.equal(withoutVoiceCues(written!), expected)
})

test("a cue never flashes while it streams in pieces", () => {
  let streamed = ""
  for (const delta of ["Well", " [chu", "ckles", "]", " okay"]) {
    streamed += delta
    const [, reply] = shown([spoken, block("a", "assistant", text(streamed, { isPartial: true }))])
    assert.equal(reply, streamed.endsWith("okay") ? "Well okay" : "Well", streamed)
  }
})

test("a voice turn hides its cues across a joined note; text chat keeps its brackets", () => {
  assert.deepEqual(shown([
    block("t0", "assistant", text("[x] before")),
    spoken,
    block("a", "assistant", text("[sighs] One second.", { phase: "commentary" })),
    event("note"),
    block("b", "assistant", text("[laughs] Done.", final)),
    event("later"),
    block("b", "assistant", text("[laughs] Same turn.", final)),
    block("c", "assistant", text("[x] event turn", final)),
    block("typed", "user", text("Typed")),
    block("d", "assistant", text("[x] typed turn", final)),
  ]), ["[x] before", "Hi [there]", "One second.", "", "Done.", "", "Same turn.", "[x] event turn", "Typed", "[x] typed turn"])
})

test("an internal note ends a voice turn only after its final", () => {
  const note = block("note", "user", text(""))
  note.metadata = { ...note.metadata, [INTERNAL_INPUT_KEY]: true }
  assert.deepEqual(shown([spoken, note, block("a", "assistant", text("[sighs] Yes.", final)), note,
    block("b", "assistant", text("[x] reaction"))]), ["Hi [there]", "", "Yes.", "", "[x] reaction"])
})

test("a reply that is only a cue leaves no block, and an unchanged list is the same list", () => {
  assert.equal(hideVoiceCues([spoken, block("a", "assistant", text("[chuckles]", final))]).length, 1)
  const plain = [spoken, block("a", "assistant", text("Yes.", final))]
  assert.equal(hideVoiceCues(plain), plain)
})

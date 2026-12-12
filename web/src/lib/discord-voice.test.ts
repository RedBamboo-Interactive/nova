import test from "node:test"
import assert from "node:assert/strict"
import { captionEvent, groupDestinations, runRoomCall } from "./discord-voice.ts"

const room = { guildId: "10", botId: "20", channelId: "30", server: "Test", channel: "salon" }
const selection = { provider: "voice-pipeline", voice: "v", speechProvider: "engine" }

test("two salons on separate servers stay separate and channels are grouped in order", () => {
  const groups = groupDestinations([room, { ...room, guildId: "11" }, { ...room, channelId: "31" }])
  assert.deepEqual(groups.map(([key, rooms]) => [key, rooms.length]), [["20/10", 2], ["20/11", 1]])
})

test("late join after cancel leaves the exact bot call and never connects", async () => {
  const ctrl = new AbortController()
  const closed: string[] = []
  await runRoomCall({
    async post<T>() { ctrl.abort(); return { id: "late" } as T },
    async postKeepAlive(path) { closed.push(path) },
  }, "agent", room, selection, ctrl.signal, () => assert.fail(), () => assert.fail())
  assert.deepEqual(closed, ["/api/apps/leaf-discord/voice/calls/late/leave"])
})

test("captions carry attribution and duplicates never replay after a disconnect", async () => {
  const ctrl = new AbortController()
  const speaker = { name: "A", key: "one" }
  const event = { id: "42", sequence: 1, role: "user" as const, speaker, text: "Hi", final: true }
  const received: unknown[] = []
  let closed = 0
  await runRoomCall({
    async post<T>(url: string) {
      return (url.endsWith("/calls") ? { id: "test" } :
        { state: "ended", events: [event, event] }) as T
    },
    async postKeepAlive() { closed++ },
  }, "agent", room, selection, ctrl.signal, () => assert.fail(), e => received.push(e))
  assert.deepEqual(received, [captionEvent(event)])
  assert.equal(closed, 1)
})

test("a cut reply ends the same caption and reports the interruption", () => {
  const part = { id: "answer", sequence: 8, role: "assistant" as const, speaker: { key: "agent", name: "Nova" },
    final: false, text: "I think" }
  const start = captionEvent(part)
  const end = captionEvent({ ...part, sequence: 9, final: true, text: "" })
  assert.equal(start.type, "session.output_transcript.delta")
  assert.equal(end.type, "session.output_transcript.ended")
  assert.equal(end.caption_id, start.caption_id)
  assert.equal(end.caption_reason, "barge_in")
})

test("unsupported providers fail before making a request", async () => {
  await assert.rejects(runRoomCall({
    post: async () => assert.fail(), postKeepAlive: async () => assert.fail(),
  }, "agent", room, undefined, new AbortController().signal, () => assert.fail(), () => assert.fail()), /Select Leaf Voice/)
})

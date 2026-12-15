import test from "node:test"
import assert from "node:assert/strict"
import { groupDestinations, roomAddressDestination, roomBase, runRoomCall } from "./voice-rooms.ts"

const room = { transportId: "discord", groupId: "10", id: "30", server: "Test", channel: "salon" }
const selection = { provider: "voice-pipeline", voice: "v", speechProvider: "engine" }

test("rooms stay grouped by transport and provider group", () => {
  const groups = groupDestinations([room, { ...room, transportId: "visio" }, { ...room, id: "31" }])
  assert.deepEqual(groups.map(([, rooms]) => rooms.length), [2, 1])
})

test("late admission after cancel closes the exact discussion call", async () => {
  const ctrl = new AbortController()
  const closed: string[] = []
  await runRoomCall({
    async post<T>() { ctrl.abort(); return { id: "late" } as T },
    async postKeepAlive(path) { closed.push(path) },
  }, "discussion", room, selection, ctrl.signal, () => assert.fail(), () => assert.fail())
  assert.deepEqual(closed, [roomBase("discussion") + "/calls/late/leave"])
})

test("room events keep speaker attribution and ignore duplicate sequences", async () => {
  const ctrl = new AbortController()
  const event = { type: "session.input_transcript.committed", voice_speaker: { name: "A", key: "one" }, delta: "Hi" }
  const received: unknown[] = []
  let closed = 0
  await runRoomCall({
    async post<T>(url: string, body?: unknown) {
      if (url.endsWith("/calls")) {
        assert.deepEqual(body, { transportId: "discord", destinationId: "30", selection })
        return { id: "test" } as T
      }
      return { state: "ended", events: [{ sequence: 1, event }, { sequence: 1, event }] } as T
    },
    async postKeepAlive() { closed++ },
  }, "discussion", room, selection, ctrl.signal, () => assert.fail(), e => received.push(e))
  assert.deepEqual(received, [event])
  assert.equal(closed, 1)
})

test("one-off addresses are trimmed and sent only with room admission", async () => {
  const input = { transportId: "visio", server: "Visio", label: "Room code or link" }
  assert.equal(roomAddressDestination(input, "  "), null)
  const address = "https://visio.numerique.gouv.fr/pcg-pkub-wnl"
  const destination = roomAddressDestination(input, "  " + address + "  ")
  assert.ok(destination)
  const posted: unknown[] = []
  await runRoomCall({
    async post<T>(url: string, body?: unknown) {
      if (!url.endsWith("/calls")) return { state: "ended", events: [] } as T
      posted.push(body)
      return { id: "test" } as T
    },
    async postKeepAlive() {},
  }, "discussion", destination, selection, new AbortController().signal, () => assert.fail(), () => {})
  assert.deepEqual(posted, [{ transportId: "visio", roomAddress: address, selection }])
})

test("unsupported providers fail before making a request", async () => {
  await assert.rejects(runRoomCall({
    post: async () => assert.fail(), postKeepAlive: async () => assert.fail(),
  }, "discussion", room, undefined, new AbortController().signal, () => assert.fail(), () => assert.fail()), /Select Leaf Voice/)
})

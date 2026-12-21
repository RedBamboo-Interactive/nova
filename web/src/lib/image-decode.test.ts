import test from "node:test"
import assert from "node:assert/strict"
import { decodeImage, isImageDecoded, portraitEntrance, resetImageDecodes } from "./image-decode.ts"

function fakeImage(outcome: "ok" | "broken" | "quirk") {
  const created: { src: string }[] = []
  const create = () => {
    const image = {
      src: "", decoding: "", complete: outcome !== "broken", naturalWidth: outcome === "broken" ? 0 : 640,
      decode: () => outcome === "ok" ? Promise.resolve() : Promise.reject(new Error("EncodingError")),
    }
    created.push(image)
    return image
  }
  return { create, created }
}

test("decodes once, shares concurrent reads and remembers success", async () => {
  resetImageDecodes()
  const { create, created } = fakeImage("ok")
  const [first, second] = await Promise.all([decodeImage("/a.png", create), decodeImage("/a.png", create)])
  assert.deepEqual([first, second], [true, true])
  assert.equal(created.length, 1)
  assert.equal(created[0].src, "/a.png")
  assert.equal(isImageDecoded("/a.png"), true)
  assert.equal(await decodeImage("/a.png", create), true)
  assert.equal(created.length, 1)
})

test("a broken image resolves false and is retried next time", async () => {
  resetImageDecodes()
  const { create, created } = fakeImage("broken")
  assert.equal(await decodeImage("/b.png", create), false)
  assert.equal(isImageDecoded("/b.png"), false)
  assert.equal(await decodeImage("/b.png", create), false)
  assert.equal(created.length, 2)
})

test("a loaded image whose decode() rejects still counts as paintable", async () => {
  resetImageDecodes()
  assert.equal(await decodeImage("/c.png", fakeImage("quirk").create), true)
})

const after = { reducedMotion: false, bootPending: false, replacing: false, alreadyDecoded: false }

test("a portrait arriving after the curtain lifted fades in", () => {
  assert.equal(portraitEntrance(after), "fade")
})

test("a portrait ready behind the curtain, or already decoded, shows at once", () => {
  assert.equal(portraitEntrance({ ...after, bootPending: true }), "show")
  assert.equal(portraitEntrance({ ...after, alreadyDecoded: true }), "show")
})

test("a new avatar crossfades even when it was already decoded", () => {
  assert.equal(portraitEntrance({ ...after, replacing: true, alreadyDecoded: true }), "fade")
  assert.equal(portraitEntrance({ ...after, replacing: true, bootPending: true }), "show")
})

test("reduced motion never fades", () => {
  assert.equal(portraitEntrance({ ...after, reducedMotion: true }), "show")
  assert.equal(portraitEntrance({ ...after, reducedMotion: true, replacing: true }), "show")
})

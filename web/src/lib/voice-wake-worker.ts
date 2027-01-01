import "@sherpaw/kws/worker"
import { watchDownload } from "./voice-wake-download"

// The detector's worker downloads its own 12 MB binary and says nothing until it is ready. Home needs
// to know whether that download is still moving, and when only this device's own work is left.
export type WakeDownload = { wakeDownload: "moving" | "complete" }

const download = self.fetch.bind(self)
const tell = (wakeDownload: WakeDownload["wakeDownload"]) => self.postMessage({ wakeDownload } satisfies WakeDownload)

self.fetch = async (input, init) =>
  watchDownload(await download(input, init), () => tell("moving"), () => tell("complete"))

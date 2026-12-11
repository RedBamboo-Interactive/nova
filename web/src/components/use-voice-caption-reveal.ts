import { useEffect, useMemo, useState } from "react"
import type { VoiceTranscriptRow } from "../hooks/voice-session-events"

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function useVoiceCaptionReveal(rows: VoiceTranscriptRow[], browser: Window, ended: boolean) {
  const targets = useMemo(() => new Map(rows.flatMap(row =>
    row.role === "user" ? [[row.id, Array.from(segmenter.segment(row.text), part => part.segment)] as const] : []
  )), [rows])
  // A panel opened mid-call already has a transcript. Only new text should animate.
  const [visible, setVisible] = useState(() => new Map(
    Array.from(targets, ([id, text]) => [id, text.length]),
  ))
  const motion = useMemo(() => browser.matchMedia("(prefers-reduced-motion: reduce)"), [browser])

  useEffect(() => {
    const next = new Map<string, number>()
    const pending = Array.from(targets).some(([id, text]) => (visible.get(id) ?? 0) < text.length)
    if (!pending && visible.size === targets.size && Array.from(targets).every(
      ([id, text]) => visible.get(id) === text.length,
    )) return

    const reveal = (instant: boolean) => {
      for (const [id, text] of targets) {
        const start = visible.get(id) ?? 0
        // Match chat's three characters per frame and catch up on longer batches.
        const step = Math.max(3, Math.ceil((text.length - start) / 8))
        next.set(id, instant ? text.length : Math.min(start + step, text.length))
      }
      setVisible(next)
    }
    if (ended || motion.matches) {
      reveal(true)
      return
    }
    const frame = browser.requestAnimationFrame(() => reveal(motion.matches))
    return () => browser.cancelAnimationFrame(frame)
  }, [browser, ended, motion, targets, visible])

  return useMemo(() => {
    if (ended || motion.matches) return rows
    return rows.map(row => {
      if (row.role !== "user") return row
      const text = targets.get(row.id)!
      const count = visible.get(row.id) ?? 0
      return count < text.length ? { ...row, text: text.slice(0, count).join("") } : row
    })
  }, [ended, motion, rows, targets, visible])
}

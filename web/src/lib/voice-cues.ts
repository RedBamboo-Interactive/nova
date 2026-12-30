import { isEventBlock } from "@redbamboo/chat/event-parts"
import type { MessageBlock } from "@redbamboo/chat"
import { INTERNAL_INPUT_KEY } from "./silent-settle.ts"

/**
 * Sounds and deliveries an Agent writes in square brackets on a call, such as "[chuckles]". Speech
 * models perform them; a person never sees them. RedCompute keeps the record as written and only this
 * projection hides them. The backend's VoiceCues.cs applies the same rules to export, share and journal.
 *
 * Code and task-list checkboxes match first, so a bracket inside them is never taken for a cue.
 */
const CUE = /(```[\s\S]*?(?:```|(?![\s\S]))|`[^`\r\n]*`|^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\](?=[ \t]))|[ \t]*(?:\[(?=[^\]]*\p{L})[\p{L} '’-]{1,40}\](?!\()[ \t]*)+/gmu
const UNFINISHED_CUE = /[ \t]*\[[\p{L} '’-]{0,40}$/u
const VOICE_PROMPT = /^voice:[^:]+:[^:]+:user$/

/** `streaming`: the text is still arriving, so the start of a cue at its end must not flash. */
export function withoutVoiceCues(text: string, streaming = false): string {
  if (!text.includes("[")) return text
  const whole = streaming ? text.replace(UNFINISHED_CUE, "") : text
  const shown = whole.replace(CUE, (match: string, keep: string | undefined, at: number) => {
    if (keep !== undefined) return match
    const next = whole[at + match.length]
    if (at === 0 || whole[at - 1] === "\n" || next === undefined || /[\r\n.,!?;:…]/.test(next)) return ""
    return /^[ \t]|[ \t]$/.test(match) ? " " : ""
  })
  return shown === text ? text : shown.replace(/^[\r\n]+/, "")
}

/**
 * Assistant text of voice turns without its cues; every other block is the same object, and so is the
 * array when nothing changed. A voice turn runs from its spoken prompt to a person's next input. A note
 * or event can join the turn, so it ends one only after the turn's final.
 */
export function hideVoiceCues(blocks: MessageBlock[]): MessageBlock[] {
  const voiceUids = new Set<unknown>()
  let voice = false
  let settled = false
  let changed = false
  const visible: MessageBlock[] = []
  for (const block of blocks) {
    if (block.role !== "assistant" || isEventBlock(block)) {
      if (block.role === "user" && [block.id, ...(block.inputMessageUids ?? [])].some(uid => VOICE_PROMPT.test(uid))) {
        voice = true
        settled = false
      } else if (settled || (block.role === "user" && block.metadata?.[INTERNAL_INPUT_KEY] !== true)) voice = false
      visible.push(block)
      continue
    }
    const uid = block.metadata?.messageUid
    if (voice && uid) voiceUids.add(uid)
    if (!voice && !voiceUids.has(uid)) {
      visible.push(block)
      continue
    }
    settled ||= block.parts.some(part => part.type === "text" && part.phase === "final_answer")
    let touched = false
    const parts = block.parts.flatMap(part => {
      if (part.type !== "text") return [part]
      const content = withoutVoiceCues(part.content, part.isPartial)
      if (content === part.content) return [part]
      touched = true
      return content.trim() ? [{ ...part, content }] : []
    })
    changed ||= touched
    if (!touched) visible.push(block)
    else if (parts.length > 0) visible.push({ ...block, parts })
  }
  return changed ? visible : blocks
}

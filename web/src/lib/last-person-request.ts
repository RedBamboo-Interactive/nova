import type { MessageBlock } from "@redbamboo/chat"

/** The text of a block's text parts, one message. */
function textOf(block: MessageBlock) {
  return block.parts.filter(part => part.type === "text").map(part => part.content).join("\n").trim()
}

/**
 * The last thing the person typed into the discussion, for a Retry: the newest user block that is their own words,
 * not an event another Agent or an automation wrapped for the session.
 */
export function lastPersonRequest(blocks: readonly MessageBlock[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block.role !== "user" || block.senderAgentId) continue
    const text = textOf(block)
    if (text && !text.startsWith("<nova-event")) return text
  }
  return null
}

/** "Retry “the request in a few words”", at most 48 characters, one line. */
export function retryLabel(request: string | null): string {
  const words = (request ?? "").replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean)
  if (words.length === 0) return "Retry the last request"
  let phrase = words.slice(0, 5).join(" ")
  const clipped = words.length > 5
  const room = 48 - "Retry “”".length - (clipped ? 1 : 0)
  if (phrase.length > room) phrase = phrase.slice(0, room - 1).trimEnd() + "…"
  else if (clipped) phrase += "…"
  return `Retry “${phrase}”`
}

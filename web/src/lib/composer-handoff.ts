/**
 * Files on their way to a discussion's composer, by discussion id. They stay in memory from the moment the
 * discussion exists until its chat is on screen; the text travels as the composer's stored draft.
 */
export class ComposerHandoffStore {
  private readonly waiting = new Map<string, readonly File[]>()

  /** The discussion opens for the person to write in: its composer takes the focus, and these files. */
  put(discussionId: string, files: readonly File[]): void {
    this.waiting.set(discussionId, files)
  }

  take(discussionId: string): readonly File[] | null {
    const files = this.waiting.get(discussionId) ?? null
    this.waiting.delete(discussionId)
    return files
  }
}

export const composerHandoffs = new ComposerHandoffStore()

const COMPOSER = '[data-slot="composer"]'
/** The paperclip's input; the image button's is limited by `accept`. */
export const COMPOSER_FILE_INPUT = `${COMPOSER} input[type="file"]:not([accept])`

/**
 * Attaches the files as the paperclip does, so upload, limits, progress, errors and Retry are the composer's
 * own. `@redbamboo/chat` has no call for this: its composer takes files only from its inputs, a drop or a paste.
 */
export function attachToComposer(root: ParentNode, files: readonly File[]): void {
  const input = root.querySelector<HTMLInputElement>(COMPOSER_FILE_INPUT)
  if (!input || files.length === 0) return
  const transfer = new DataTransfer()
  for (const file of files) transfer.items.add(file)
  input.files = transfer.files
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

/** False while the composer can't take the focus, as in a dock panel that is not laid out yet. */
export function focusComposer(root: ParentNode): boolean {
  const input = root.querySelector<HTMLTextAreaElement>(`${COMPOSER} textarea`)
  input?.focus({ preventScroll: true })
  return !!input && input.ownerDocument.activeElement === input
}

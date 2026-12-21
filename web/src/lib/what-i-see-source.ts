// Import-free for node tests.

/** Where "Capture RedLeaf page" reads the page from. */
export interface RedLeafPageSource {
  sourceWindow: Window
  sourceDocument: Document
}

/**
 * The RedLeaf page a "What I see" capture shows: always the shell's own window and document, never the document
 * the chat renders into. An anchored chat popped out as the dock overlay renders into the overlay window, but its
 * script runs in the shell's window, so `shell` (the realm's `window`) is still the RedLeaf page behind it.
 */
export function redLeafPageSource(shell: Window, _renderedIn?: Window): RedLeafPageSource {
  return { sourceWindow: shell, sourceDocument: shell.document }
}

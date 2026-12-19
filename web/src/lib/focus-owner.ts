import { ExternalStore } from "./external-store.ts"

export interface FocusOwnerState {
  /** The discussion whose pane was last pressed, focused or typed in; null when none owns the keyboard. */
  owner: string | null
  /** The page's centre chat is mounted: Nova's own page is on screen. */
  centreMounted: boolean
  /** The discussion in the centre, when the page shows one: the default owner while it is mounted. */
  centreId: string | null
  /** The centre's chat is visible (a discussion is open and the Journal is not covering it). */
  centreOnScreen: boolean
}

const PANE_SELECTOR = '[data-slot="nova-anchored-pane"]'

/**
 * Who owns the keyboard among Nova's chats. Shared by the page (the centre and, on a shell that does not host
 * the panes service in the dock, the panes) and the panes service.
 *
 * In Nova the owner is whichever chat was last pressed or focused, and the centre when none was. Away from
 * Nova no centre is mounted: no pane owns the keyboard until one is pressed or typed in, and a press or focus
 * outside Nova's panes releases it again, so a pane never autofocuses or listens for push-to-talk by default.
 */
export class FocusOwnerStore extends ExternalStore<FocusOwnerState> {
  private centres = 0
  private centre: string | null = null
  private centreVisible = false

  constructor() {
    super({ owner: null, centreMounted: false, centreId: null, centreOnScreen: false })
  }

  readonly claim = (id: string | null): void => {
    const state = this.getSnapshot()
    if (state.owner !== id) this.set({ ...state, owner: id })
  }

  readonly release = (): void => this.claim(null)

  /** The page's centre chat is on screen until the returned function runs. */
  readonly mountCentre = (): (() => void) => {
    this.centres++
    this.sync()
    let mounted = true
    return () => {
      if (!mounted) return
      mounted = false
      this.centres--
      this.sync()
    }
  }

  /** A press or focus outside Nova's panes while no centre is mounted releases ownership. */
  readonly pressedOutside = (target: EventTarget | null): void => {
    if (this.getSnapshot().centreMounted) return
    const element = target as Element | null
    if (element?.closest?.(PANE_SELECTOR)) return
    this.release()
  }

  /** Listens on the document for the presses and focus moves that release ownership; returns the cleanup. */
  watch(document: Document): () => void {
    const onEvent = (event: Event) => this.pressedOutside(event.target)
    document.addEventListener("pointerdown", onEvent, true)
    document.addEventListener("focusin", onEvent, true)
    return () => {
      document.removeEventListener("pointerdown", onEvent, true)
      document.removeEventListener("focusin", onEvent, true)
    }
  }

  /** The page's centre now shows this discussion (or none). */
  readonly setCentre = (id: string | null, onScreen = id !== null): void => {
    this.centre = id
    this.centreVisible = id !== null && onScreen
    this.sync()
  }

  private sync() {
    const state = this.getSnapshot()
    const centreMounted = this.centres > 0
    const centreId = centreMounted ? this.centre : null
    const centreOnScreen = centreMounted && this.centreVisible
    if (state.centreMounted !== centreMounted || state.centreId !== centreId || state.centreOnScreen !== centreOnScreen)
      this.set({ ...state, centreMounted, centreId, centreOnScreen })
  }
}

export const focusOwnerStore = new FocusOwnerStore()

const COMPOSER_INPUT = '[data-slot="composer"] textarea'

/** Gives an anchored pane the keyboard: it owns focus and its composer takes the caret. */
export function focusAnchoredPane(document: Document, id: string): void {
  focusOwnerStore.claim(id)
  const pane = [...document.querySelectorAll<HTMLElement>(PANE_SELECTOR)].find(element => element.dataset.discussionId === id)
  pane?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT)?.focus({ preventScroll: true })
}

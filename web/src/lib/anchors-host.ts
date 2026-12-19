import { ExternalStore } from "./external-store.ts"

export interface AnchorsHostState {
  /**
   * Whether the panes service renders inside the shell's dock: true once it does, false once it is known
   * not to (a shell whose services sit outside the dock host), null before the service has mounted.
   */
  serviceInDock: boolean | null
}

/**
 * Who renders the anchored panes. Dock panels register only where there is a dock host. On a shell that
 * renders its services inside the dock host the service renders them, and they live in every app. On a shell
 * that renders services outside it the service cannot, and Nova's page renders them (as before: only in Nova).
 */
export class AnchorsHostStore extends ExternalStore<AnchorsHostState> {
  constructor() {
    super({ serviceInDock: null })
  }

  /** The service reports where it renders until the returned function runs. */
  readonly publish = (inDock: boolean): (() => void) => {
    this.set({ serviceInDock: inDock })
    return () => this.set({ serviceInDock: null })
  }

  /** The page renders the panes itself only when the service is known not to be in the dock. */
  static pageRendersPanes(state: AnchorsHostState): boolean {
    return state.serviceInDock === false
  }
}

export const anchorsHostStore = new AnchorsHostStore()
